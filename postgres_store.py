"""PostgreSQL-backed price logs and daily PDF reports for Defence Watch.

When ``DATABASE_URL`` (or ``DEFENCE_WATCH_DATABASE_URL``) is set, ``server.py``
uses :class:`PostgresPriceLogStore` instead of the local-file
:class:`price_log.PriceLogStore`:

* ``price_log_days``    one row per trading day: poll interval, previous close,
  per-symbol baseline/last price and recorded coverage intervals.
* ``stock_changes``     one row per observed price change (trade date, timestamp,
  symbol, price, previous price, computed change amount and change %).
* ``price_log_reports`` generated daily PDF bytes and report metadata.

Without ``DATABASE_URL`` the app keeps using local JSON files under ``data/``,
so local development needs no database and no third-party packages. This
module (and psycopg) is imported only when a database URL is configured.
"""

from __future__ import annotations

from datetime import date, datetime, timezone

import psycopg
from psycopg.rows import dict_row
from psycopg.types.json import Jsonb

import price_log

SCHEMA_STATEMENTS = (
    """
    CREATE TABLE IF NOT EXISTS price_log_days (
        day date PRIMARY KEY,
        poll_seconds integer NOT NULL,
        previous_close jsonb NOT NULL DEFAULT '{}'::jsonb,
        baseline jsonb NOT NULL DEFAULT '{}'::jsonb,
        last_price jsonb NOT NULL DEFAULT '{}'::jsonb,
        coverage jsonb NOT NULL DEFAULT '{}'::jsonb,
        updated_at timestamptz NOT NULL DEFAULT now()
    )
    """,
    """
    CREATE TABLE IF NOT EXISTS stock_changes (
        id bigserial PRIMARY KEY,
        trade_date date NOT NULL REFERENCES price_log_days(day) ON DELETE CASCADE,
        ts_ms bigint NOT NULL,
        changed_at timestamptz NOT NULL,
        symbol text NOT NULL,
        code text NOT NULL,
        price numeric(14, 2) NOT NULL,
        prev_price numeric(14, 2) NOT NULL,
        change_amount numeric(14, 2) GENERATED ALWAYS AS (price - prev_price) STORED,
        change_pct numeric(10, 2) GENERATED ALWAYS AS (
            CASE WHEN prev_price = 0 THEN NULL
                 ELSE round((price - prev_price) / prev_price * 100, 2) END
        ) STORED,
        source text NOT NULL DEFAULT 'live',
        UNIQUE (trade_date, symbol, ts_ms)
    )
    """,
    "CREATE INDEX IF NOT EXISTS stock_changes_trade_date_idx ON stock_changes (trade_date, ts_ms)",
    "CREATE INDEX IF NOT EXISTS stock_changes_symbol_idx ON stock_changes (symbol, trade_date)",
    """
    CREATE TABLE IF NOT EXISTS price_log_reports (
        day date PRIMARY KEY,
        filename text NOT NULL,
        generated_at timestamptz NOT NULL,
        total_changes integer NOT NULL,
        meta jsonb NOT NULL,
        pdf bytea NOT NULL,
        updated_at timestamptz NOT NULL DEFAULT now()
    )
    """,
)

UPSERT_DAY = """
    INSERT INTO price_log_days (day, poll_seconds, previous_close, baseline, last_price, coverage, updated_at)
    VALUES (%s, %s, %s, %s, %s, %s, now())
    ON CONFLICT (day) DO UPDATE SET
        poll_seconds = EXCLUDED.poll_seconds,
        previous_close = EXCLUDED.previous_close,
        baseline = EXCLUDED.baseline,
        last_price = EXCLUDED.last_price,
        coverage = EXCLUDED.coverage,
        updated_at = now()
"""

UPSERT_CHANGE = """
    INSERT INTO stock_changes (trade_date, ts_ms, changed_at, symbol, code, price, prev_price, source)
    VALUES (%s, %s, %s, %s, %s, %s, %s, %s)
    ON CONFLICT (trade_date, symbol, ts_ms) DO UPDATE SET
        changed_at = EXCLUDED.changed_at,
        code = EXCLUDED.code,
        price = EXCLUDED.price,
        prev_price = EXCLUDED.prev_price,
        source = EXCLUDED.source
"""

UPSERT_REPORT = """
    INSERT INTO price_log_reports (day, filename, generated_at, total_changes, meta, pdf, updated_at)
    VALUES (%s, %s, %s, %s, %s, %s, now())
    ON CONFLICT (day) DO UPDATE SET
        filename = EXCLUDED.filename,
        generated_at = EXCLUDED.generated_at,
        total_changes = EXCLUDED.total_changes,
        meta = EXCLUDED.meta,
        pdf = EXCLUDED.pdf,
        updated_at = now()
"""


def _parse_day(day_str: str) -> date | None:
    try:
        return date.fromisoformat(day_str)
    except (TypeError, ValueError):
        return None


class PostgresPriceLogStore(price_log.PriceLogStore):
    """Thread-safe price-log store persisted in PostgreSQL."""

    storage_kind = "postgres"

    def __init__(self, dsn: str, data_dir, poll_seconds: int = price_log.POLL_SECONDS) -> None:
        super().__init__(data_dir, poll_seconds=poll_seconds)
        dsn = str(dsn or "").strip()
        if not dsn:
            raise ValueError("PostgreSQL connection string is empty")
        if dsn.startswith("postgres://"):
            # Render can hand out the older `postgres://` scheme; psycopg wants
            # `postgresql://`.
            dsn = "postgresql://" + dsn[len("postgres://"):]
        self.dsn = dsn
        self._conn: psycopg.Connection | None = None
        self._persisted: dict[str, dict[tuple[str, int], dict]] = {}
        # Fail fast on a bad connection string or unreachable database.
        with self._lock:
            self._conn = self._open()

    # -- connection handling ------------------------------------------------

    def __repr__(self) -> str:  # keep credentials out of logs/tracebacks
        return "<PostgresPriceLogStore storage_kind='postgres'>"

    def _open(self) -> psycopg.Connection:
        conn = psycopg.connect(
            self.dsn,
            connect_timeout=10,
            autocommit=True,
            row_factory=dict_row,
            prepare_threshold=None,
            application_name="defence-watch",
        )
        try:
            with conn.cursor() as cursor:
                for statement in SCHEMA_STATEMENTS:
                    cursor.execute(statement)
        except Exception:
            conn.close()
            raise
        return conn

    def _reset_connection(self) -> None:
        conn, self._conn = self._conn, None
        if conn is not None:
            try:
                conn.close()
            except Exception:  # noqa: BLE001 - already broken
                pass

    def _run(self, operation):
        """Run a DB operation, reconnecting once if the connection dropped."""
        last_error: Exception | None = None
        for attempt in range(2):
            try:
                if self._conn is None or self._conn.closed:
                    self._conn = self._open()
                return operation(self._conn)
            except (psycopg.OperationalError, psycopg.InterfaceError) as exc:
                last_error = exc
                self._reset_connection()
                if attempt == 1:
                    raise
        raise last_error  # pragma: no cover - unreachable

    def close(self) -> None:
        with self._lock:
            self._reset_connection()

    # -- daily logs ---------------------------------------------------------

    def _load(self, day_str: str) -> dict | None:
        if day_str in self._logs:
            return self._logs[day_str]
        day = _parse_day(day_str)
        if day is None:
            return None

        def fetch(conn: psycopg.Connection):
            day_row = conn.execute(
                "SELECT poll_seconds, previous_close, baseline, last_price, coverage "
                "FROM price_log_days WHERE day = %s",
                (day,),
            ).fetchone()
            if day_row is None:
                return None
            rows = conn.execute(
                "SELECT ts_ms, symbol, code, price, prev_price, source "
                "FROM stock_changes WHERE trade_date = %s ORDER BY ts_ms, symbol",
                (day,),
            ).fetchall()
            return day_row, rows

        result = self._run(fetch)
        if result is None:
            return None
        day_row, rows = result
        entries = [
            {
                "t": int(row["ts_ms"]),
                "symbol": row["symbol"],
                "code": row["code"],
                "price": round(float(row["price"]), 2),
                "prev": round(float(row["prev_price"]), 2),
                "source": row["source"],
            }
            for row in rows
        ]
        log = {
            "date": day_str,
            "poll_seconds": int(day_row["poll_seconds"]),
            "previous_close": day_row["previous_close"] or {},
            "baseline": day_row["baseline"] or {},
            "last": day_row["last_price"] or {},
            "entries": entries,
            "coverage": day_row["coverage"] or {},
            "updated_at": price_log.iso_ist(),
        }
        self._logs[day_str] = log
        self._persisted[day_str] = {
            (entry["symbol"], entry["t"]): dict(entry) for entry in entries
        }
        return log

    def _save(self, log: dict) -> None:
        day_str = log["date"]
        day = date.fromisoformat(day_str)
        entries = sorted(log.get("entries") or [], key=lambda entry: (entry["t"], entry["symbol"]))
        new_map = {(entry["symbol"], int(entry["t"])): entry for entry in entries}
        old_map = self._persisted.get(day_str, {})

        removed = [
            (day, symbol, ts_ms)
            for (symbol, ts_ms) in old_map
            if (symbol, ts_ms) not in new_map
        ]
        upserts = []
        for (symbol, ts_ms), entry in new_map.items():
            previous = old_map.get((symbol, ts_ms))
            if previous is None or any(
                previous.get(field) != entry.get(field)
                for field in ("code", "price", "prev", "source")
            ):
                upserts.append((
                    day,
                    ts_ms,
                    datetime.fromtimestamp(ts_ms / 1000.0, tz=timezone.utc),
                    symbol,
                    entry["code"],
                    float(entry["price"]),
                    float(entry["prev"]),
                    entry.get("source") or "live",
                ))

        def write(conn: psycopg.Connection) -> None:
            with conn.transaction():
                conn.execute(
                    UPSERT_DAY,
                    (
                        day,
                        int(log.get("poll_seconds") or self.poll_seconds),
                        Jsonb(log.get("previous_close") or {}),
                        Jsonb(log.get("baseline") or {}),
                        Jsonb(log.get("last") or {}),
                        Jsonb(log.get("coverage") or {}),
                    ),
                )
                if removed:
                    with conn.cursor() as cursor:
                        cursor.executemany(
                            "DELETE FROM stock_changes "
                            "WHERE trade_date = %s AND symbol = %s AND ts_ms = %s",
                            removed,
                        )
                if upserts:
                    with conn.cursor() as cursor:
                        cursor.executemany(UPSERT_CHANGE, upserts)

        self._run(write)
        log["updated_at"] = price_log.iso_ist()
        self._logs[day_str] = log
        self._persisted[day_str] = {
            key: dict(entry) for key, entry in new_map.items()
        }

    # -- reports ------------------------------------------------------------

    def report_meta(self, day_str: str) -> dict | None:
        day = _parse_day(day_str)
        if day is None:
            return None
        with self._lock:
            def fetch(conn: psycopg.Connection):
                row = conn.execute(
                    "SELECT meta FROM price_log_reports WHERE day = %s", (day,)
                ).fetchone()
                return row["meta"] if row else None

            meta = self._run(fetch)
            return meta if isinstance(meta, dict) else None

    def report_exists(self, day_str: str) -> bool:
        day = _parse_day(day_str)
        if day is None:
            return False
        with self._lock:
            row = self._run(
                lambda conn: conn.execute(
                    "SELECT 1 FROM price_log_reports WHERE day = %s", (day,)
                ).fetchone()
            )
            return row is not None

    def report_pdf(self, day_str: str) -> bytes | None:
        day = _parse_day(day_str)
        if day is None:
            return None
        with self._lock:
            def fetch(conn: psycopg.Connection):
                row = conn.execute(
                    "SELECT pdf FROM price_log_reports WHERE day = %s", (day,)
                ).fetchone()
                return bytes(row["pdf"]) if row else None

            return self._run(fetch)

    def list_reports(self) -> list[dict]:
        with self._lock:
            rows = self._run(
                lambda conn: conn.execute(
                    "SELECT meta FROM price_log_reports ORDER BY day DESC"
                ).fetchall()
            )
            return [row["meta"] for row in rows if isinstance(row["meta"], dict)]

    def generate_report(self, day_str: str, generated_at: datetime | None = None) -> dict:
        with self._lock:
            log = self._load(day_str)
            if log is None:
                raise ValueError(f"No price log stored for {day_str}")
            entries = sorted(log.get("entries", []), key=lambda entry: (entry["t"], entry["symbol"]))
            generated = (generated_at or price_log.now_ist()).astimezone(price_log.IST)
            closing: dict[str, float | None] = {}
            counts = {symbol: 0 for symbol in price_log.SYMBOLS}
            for entry in entries:
                symbol = entry.get("symbol")
                if symbol in counts:
                    counts[symbol] += 1
            for symbol in price_log.SYMBOLS:
                price = log.get("last", {}).get(symbol)
                if price is None:
                    price = (log.get("baseline", {}).get(symbol) or {}).get("price")
                closing[symbol] = round(float(price), 2) if isinstance(price, (int, float)) else None
            report = {
                "date": day_str,
                "generated_at": generated,
                "companies": price_log.COMPANIES,
                "entries": entries,
                "closing_prices": closing,
                "poll_seconds": int(log.get("poll_seconds") or self.poll_seconds),
            }
            pdf = price_log.build_price_log_pdf(report)
            filename = f"price-log-{day_str}.pdf"
            meta = {
                "date": day_str,
                "filename": filename,
                "generated_at": price_log.iso_ist(generated),
                "total_changes": len(entries),
                "counts": counts,
                "closing_prices": closing,
                "poll_seconds": report["poll_seconds"],
                "size_bytes": len(pdf),
                "backfilled": any(entry.get("source") == "backfill" for entry in entries),
            }
            day = date.fromisoformat(day_str)

            def write(conn: psycopg.Connection) -> None:
                with conn.transaction():
                    conn.execute(
                        UPSERT_REPORT,
                        (
                            day,
                            filename,
                            generated,
                            len(entries),
                            Jsonb(meta),
                            psycopg.Binary(pdf),
                        ),
                    )

            self._run(write)
            return meta
