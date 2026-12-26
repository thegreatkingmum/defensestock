"""Server-side price log recorder and daily PDF report store for Defence Watch.

The recorder runs as a daemon thread inside ``server.py``. While NSE is open
(09:15-15:30 IST, Monday-Friday) it polls Yahoo Finance every few seconds for
all five stocks and logs every price change with an IST timestamp. Any stretch
the poller could not cover (server restart, network drop, host sleep) is
reconciled against Yahoo Finance 1-minute intraday bars, and a PDF report for
the trading day is generated automatically after the close.

Everything is stored under ``data/`` by default (override with the
``DEFENCE_WATCH_DATA`` environment variable) using only the standard library.
When ``DATABASE_URL`` (or ``DEFENCE_WATCH_DATABASE_URL``) is set, ``server.py``
swaps the store for ``postgres_store.PostgresPriceLogStore`` so daily logs,
stock price changes and PDF reports live in PostgreSQL instead.
"""

from __future__ import annotations

import json
import os
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
from concurrent.futures import ThreadPoolExecutor
from datetime import date, datetime, timedelta, timezone
from pathlib import Path

from report_pdf import build_price_log_pdf

IST = timezone(timedelta(hours=5, minutes=30))

COMPANIES = [
    {"symbol": "HAL.NS", "code": "HAL", "name": "Hindustan Aeronautics"},
    {"symbol": "BEL.NS", "code": "BEL", "name": "Bharat Electronics"},
    {"symbol": "BDL.NS", "code": "BDL", "name": "Bharat Dynamics"},
    {"symbol": "MAZDOCK.NS", "code": "MAZDOCK", "name": "Mazagon Dock Shipbuilders"},
    {"symbol": "COCHINSHIP.NS", "code": "COCHINSHIP", "name": "Cochin Shipyard"},
]
SYMBOLS = [c["symbol"] for c in COMPANIES]
CODE_BY_SYMBOL = {c["symbol"]: c["code"] for c in COMPANIES}

OPEN_TIME = (9, 15, 0)
CLOSE_TIME = (15, 30, 0)
REPORT_DELAY = 20          # seconds after 15:30 IST before the PDF is built
LIVE_GRACE = 5             # keep polling for a few seconds after the close
POLL_SECONDS = 5           # default live polling interval
RECONCILE_SECONDS = 300    # periodic 1-minute-bar gap fill while the market is open
BACKFILL_WEEKDAYS = 5      # previous weekdays checked for missing reports on startup
HTTP_TIMEOUT = 8
USER_AGENT = (
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) "
    "AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Safari/537.36"
)


class QuoteError(Exception):
    """Raised when Yahoo Finance cannot be reached or returns junk."""


def now_ist() -> datetime:
    return datetime.now(IST)


def ms_to_ist(ms: int) -> datetime:
    return datetime.fromtimestamp(ms / 1000.0, IST)


def iso_ist(moment: datetime | None = None) -> str:
    return (moment or now_ist()).astimezone(IST).isoformat(timespec="seconds")


def is_weekday(day: date) -> bool:
    return day.weekday() < 5


def session_bounds(day: date) -> tuple[datetime, datetime]:
    open_dt = datetime(day.year, day.month, day.day, *OPEN_TIME, tzinfo=IST)
    close_dt = datetime(day.year, day.month, day.day, *CLOSE_TIME, tzinfo=IST)
    return open_dt, close_dt


def day_bounds_ms(day: date) -> tuple[int, int]:
    open_dt, close_dt = session_bounds(day)
    return int(open_dt.timestamp() * 1000), int(close_dt.timestamp() * 1000)


def market_info(now: datetime | None = None) -> dict:
    """Describe the NSE session state for the dashboard and reports API."""
    now = (now or now_ist()).astimezone(IST)
    day = now.date()
    open_dt, close_dt = session_bounds(day)
    minutes = now.hour * 60 + now.minute

    if not is_weekday(day):
        status = "weekend"
    elif now < open_dt:
        status = "pre-open" if minutes >= 9 * 60 else "closed"
    elif now < close_dt:
        status = "open"
    else:
        status = "closed"

    return {
        "open": status == "open",
        "status": status,
        "date": day.isoformat(),
        "now": iso_ist(now),
        "close_at": iso_ist(close_dt),
        "report_delay_seconds": REPORT_DELAY,
    }


def default_data_dir(root: Path) -> Path:
    override = os.environ.get("DEFENCE_WATCH_DATA")
    return Path(override).expanduser() if override else root / "data"


# ---------------------------------------------------------------------------
# Yahoo Finance helpers
# ---------------------------------------------------------------------------


def _yahoo_json(path: str) -> dict:
    """GET a Yahoo Finance API path, trying both API hosts."""
    errors: list[str] = []
    for host in ("query1", "query2"):
        request = urllib.request.Request(
            f"https://{host}.finance.yahoo.com{path}",
            headers={
                "User-Agent": USER_AGENT,
                "Accept": "application/json,text/plain,*/*",
                "Accept-Language": "en-IN,en;q=0.9",
            },
        )
        try:
            with urllib.request.urlopen(request, timeout=HTTP_TIMEOUT) as response:
                if response.status != 200:
                    raise QuoteError(f"HTTP {response.status}")
                return json.load(response)
        except Exception as exc:  # noqa: BLE001 - try the next host
            errors.append(f"{host}: {exc}")
    raise QuoteError("; ".join(errors))


def fetch_spark(symbols: list[str] | None = None) -> tuple[dict[str, tuple[float, int | None]], dict[str, float]]:
    """Fetch live prices for all stocks in one request.

    Returns ``(quotes, previous_close)`` where ``quotes`` maps symbol to
    ``(price, regularMarketTime_seconds)``.
    """
    symbols = list(symbols or SYMBOLS)
    path = (
        "/v7/finance/spark?symbols="
        + urllib.parse.quote(",".join(symbols))
        + "&range=1d&interval=1m"
    )
    payload = _yahoo_json(path)
    results = ((payload.get("spark") or {}).get("result")) or []
    quotes: dict[str, tuple[float, int | None]] = {}
    previous: dict[str, float] = {}
    for item in results:
        symbol = item.get("symbol")
        if symbol not in CODE_BY_SYMBOL:
            continue
        responses = item.get("response") or []
        if not responses:
            continue
        meta = responses[0].get("meta") or {}
        price = meta.get("regularMarketPrice")
        if not isinstance(price, (int, float)) or price <= 0:
            continue
        market_time = meta.get("regularMarketTime")
        quotes[symbol] = (
            round(float(price), 2),
            int(market_time) if isinstance(market_time, (int, float)) else None,
        )
        prev = meta.get("previousClose")
        if isinstance(prev, (int, float)) and prev > 0:
            previous[symbol] = round(float(prev), 2)
    if not quotes:
        raise QuoteError("Yahoo Finance returned no live quotes")
    return quotes, previous


def fetch_day_bars(day: date, period_end_ms: int | None = None) -> tuple[dict[str, list[tuple[int, float]]], dict[str, float]]:
    """Fetch 1-minute closes for one session, per symbol.

    Returns ``(bars, previous_close)`` where ``bars[symbol]`` is a list of
    ``(timestamp_ms, close)`` inside 09:15-15:30 IST. Raises ``QuoteError``
    when every symbol fails.
    """
    open_ms, close_ms = day_bounds_ms(day)
    end_ms = min(period_end_ms if period_end_ms is not None else close_ms + 60000, close_ms + 60000)
    period1 = open_ms // 1000
    period2 = max(period1 + 60, end_ms // 1000)

    def one(symbol: str) -> tuple[list[tuple[int, float]], float | None]:
        path = (
            f"/v8/finance/chart/{urllib.parse.quote(symbol)}"
            f"?period1={period1}&period2={period2}&interval=1m&includePrePost=false"
        )
        payload = _yahoo_json(path)
        results = (payload.get("chart") or {}).get("result") or []
        if not results:
            return [], None
        result = results[0]
        meta = result.get("meta") or {}
        timestamps = result.get("timestamp") or []
        closes = ((result.get("indicators") or {}).get("quote") or [{}])[0].get("close") or []
        bars: list[tuple[int, float]] = []
        seen: set[int] = set()
        for ts, close in zip(timestamps, closes):
            if not isinstance(close, (int, float)) or close <= 0:
                continue
            ts_ms = int(ts) * 1000
            if ts_ms < open_ms or ts_ms > close_ms or ts_ms in seen:
                continue
            seen.add(ts_ms)
            bars.append((ts_ms, round(float(close), 2)))
        bars.sort(key=lambda item: item[0])
        prev = meta.get("previousClose")
        return bars, round(float(prev), 2) if isinstance(prev, (int, float)) and prev > 0 else None

    bars_map: dict[str, list[tuple[int, float]]] = {}
    previous: dict[str, float] = {}
    errors: list[str] = []
    with ThreadPoolExecutor(max_workers=5, thread_name_prefix="bars") as pool:
        futures = {symbol: pool.submit(one, symbol) for symbol in SYMBOLS}
        for symbol, future in futures.items():
            try:
                bars, prev = future.result(timeout=HTTP_TIMEOUT * 2 + 4)
            except Exception as exc:  # noqa: BLE001 - report if all fail
                errors.append(f"{symbol}: {exc}")
                continue
            bars_map[symbol] = bars
            if prev is not None:
                previous[symbol] = prev
    if not bars_map:
        raise QuoteError("Yahoo Finance did not return intraday bars (" + "; ".join(errors) + ")")
    return bars_map, previous


# ---------------------------------------------------------------------------
# Storage
# ---------------------------------------------------------------------------


def _atomic_write(path: Path, data: bytes) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_name(f"{path.name}.tmp-{os.getpid()}-{threading.get_ident()}")
    tmp.write_bytes(data)
    os.replace(tmp, path)


def _merge_intervals(intervals: list[list[int]]) -> list[list[int]]:
    if not intervals:
        return []
    ordered = sorted(([int(a), int(b)] for a, b in intervals), key=lambda pair: pair[0])
    merged: list[list[int]] = [ordered[0][:]]
    for start, end in ordered[1:]:
        if start <= merged[-1][1] + 1000:
            if end > merged[-1][1]:
                merged[-1][1] = end
        else:
            merged.append([start, end])
    return merged


def _empty_day(day_str: str, poll_seconds: int) -> dict:
    return {
        "date": day_str,
        "poll_seconds": int(poll_seconds),
        "previous_close": {},
        "baseline": {},   # symbol -> { t, price } first observation of the day
        "last": {},       # symbol -> latest observed price
        "entries": [],    # { t, symbol, code, price, prev, source }
        "coverage": {},   # symbol -> [[start_ms, end_ms], ...]
        "updated_at": iso_ist(),
    }


class PriceLogStore:
    """Thread-safe daily logs and generated PDF reports stored on disk."""

    storage_kind = "files"

    def __init__(self, data_dir: Path, poll_seconds: int = POLL_SECONDS) -> None:
        self.data_dir = Path(data_dir)
        self.logs_dir = self.data_dir / "logs"
        self.reports_dir = self.data_dir / "reports"
        self.poll_seconds = int(poll_seconds)
        self._lock = threading.RLock()
        self._logs: dict[str, dict] = {}

    def close(self) -> None:
        """Release any backing resources (no-op for local files)."""

    # -- daily logs ---------------------------------------------------------

    def _load(self, day_str: str) -> dict | None:
        if day_str in self._logs:
            return self._logs[day_str]
        path = self.logs_dir / f"{day_str}.json"
        if not path.exists():
            return None
        try:
            data = json.loads(path.read_text(encoding="utf-8"))
            if not isinstance(data, dict):
                return None
        except (OSError, ValueError):
            return None
        data.setdefault("baseline", {})
        data.setdefault("last", {})
        data.setdefault("entries", [])
        data.setdefault("coverage", {})
        data.setdefault("previous_close", {})
        self._logs[day_str] = data
        return data

    def _save(self, log: dict) -> None:
        log["updated_at"] = iso_ist()
        self._logs[log["date"]] = log
        payload = json.dumps(log, separators=(",", ":")).encode("utf-8")
        _atomic_write(self.logs_dir / f"{log['date']}.json", payload)

    def load_day(self, day_str: str) -> dict | None:
        with self._lock:
            return self._load(day_str)

    def save_day(self, log: dict) -> None:
        with self._lock:
            self._save(log)

    def record_tick(
        self,
        observations: dict[str, float],
        t_ms: int,
        previous_close: dict[str, float] | None = None,
    ) -> dict:
        """Record one live poll. Only prices that moved since the last poll
        become log entries; the first observation of the day seeds the baseline."""
        day_str = ms_to_ist(t_ms).strftime("%Y-%m-%d")
        gap_ms = self.poll_seconds * 1000 * 3
        with self._lock:
            log = self._load(day_str)
            if log is None:
                log = _empty_day(day_str, self.poll_seconds)
            if previous_close:
                log["previous_close"].update(previous_close)

            for symbol, raw_price in observations.items():
                code = CODE_BY_SYMBOL.get(symbol)
                if not code:
                    continue
                price = round(float(raw_price), 2)
                coverage = log["coverage"].setdefault(symbol, [])
                if coverage and t_ms - coverage[-1][1] <= gap_ms:
                    if t_ms > coverage[-1][1]:
                        coverage[-1][1] = t_ms
                else:
                    coverage.append([t_ms, t_ms])

                if symbol not in log["last"]:
                    log["baseline"][symbol] = {"t": t_ms, "price": price}
                    log["last"][symbol] = price
                    continue

                prev = log["last"][symbol]
                if abs(price - prev) > 0.001:
                    log["entries"].append({
                        "t": t_ms,
                        "symbol": symbol,
                        "code": code,
                        "price": price,
                        "prev": prev,
                        "source": "live",
                    })
                    log["last"][symbol] = price

            self._save(log)
            return log

    def reconcile(
        self,
        day_str: str,
        bars_map: dict[str, list[tuple[int, float]]],
        previous_close: dict[str, float] | None = None,
        complete_before_ms: int | None = None,
    ) -> dict | None:
        """Fill minutes the live poller did not cover using 1-minute bars.

        Existing live entries are kept; bar closes are only added for minutes
        outside the recorded coverage. The merged timeline is then normalised so
        every entry's ``prev`` is the price of the previous entry.
        """
        try:
            day = datetime.strptime(day_str, "%Y-%m-%d").date()
        except ValueError:
            return None
        _, close_ms = day_bounds_ms(day)

        with self._lock:
            has_bars = any(bars_map.get(symbol) for symbol in SYMBOLS)
            log = self._load(day_str)
            if log is None:
                if not has_bars:
                    return None
                log = _empty_day(day_str, self.poll_seconds)
            if previous_close:
                log["previous_close"].update(previous_close)

            for symbol in SYMBOLS:
                code = CODE_BY_SYMBOL[symbol]
                raw_bars = bars_map.get(symbol) or []
                if complete_before_ms is not None and complete_before_ms < close_ms:
                    raw_bars = [(t, p) for t, p in raw_bars if t + 60000 <= complete_before_ms]
                raw_bars.sort(key=lambda item: item[0])

                coverage = _merge_intervals(log["coverage"].get(symbol) or [])

                def covered(bar_ms: int) -> bool:
                    # A minute is covered when live polling was active in the
                    # later part of the minute (or at the closing bell).
                    need_start = bar_ms + 30000
                    need_end = min(bar_ms + 55000, close_ms + 5000)
                    for start, end in coverage:
                        if start <= need_start and end >= need_end:
                            return True
                        if start > need_end:
                            break
                    return False

                points: list[dict] = []
                baseline = log["baseline"].get(symbol)
                if baseline:
                    points.append({"t": baseline["t"], "price": baseline["price"], "source": "live"})
                for entry in log["entries"]:
                    if entry.get("symbol") == symbol:
                        points.append({
                            "t": entry["t"],
                            "price": entry["price"],
                            "source": "live" if entry.get("source") != "backfill" else "backfill",
                        })

                added = 0
                for bar_ms, price in raw_bars:
                    if covered(bar_ms):
                        continue
                    points.append({"t": bar_ms, "price": price, "source": "backfill"})
                    coverage.append([bar_ms, bar_ms + 59999])
                    added += 1
                if added:
                    coverage = _merge_intervals(coverage)

                # Collapse duplicate timestamps (prefer live) and sort.
                priority = {"live": 2, "backfill": 1}
                by_time: dict[int, dict] = {}
                for point in points:
                    current = by_time.get(point["t"])
                    if current is None or priority[point["source"]] > priority[current["source"]]:
                        by_time[point["t"]] = point
                ordered = sorted(by_time.values(), key=lambda item: item["t"])
                if not ordered:
                    log["coverage"][symbol] = coverage
                    continue

                new_entries: list[dict] = []
                running: float | None = None
                first = ordered[0]
                log["baseline"][symbol] = {"t": first["t"], "price": round(float(first["price"]), 2)}
                for point in ordered:
                    price = round(float(point["price"]), 2)
                    if running is None:
                        running = price
                        continue
                    if abs(price - running) > 0.001:
                        new_entries.append({
                            "t": point["t"],
                            "symbol": symbol,
                            "code": code,
                            "price": price,
                            "prev": running,
                            "source": "backfill" if point["source"] == "backfill" else "live",
                        })
                        running = price

                log["entries"] = [e for e in log["entries"] if e.get("symbol") != symbol] + new_entries
                log["last"][symbol] = running if running is not None else round(float(first["price"]), 2)
                log["coverage"][symbol] = coverage

            log["entries"].sort(key=lambda entry: (entry["t"], entry["symbol"]))
            self._save(log)
            return log

    # -- reports ------------------------------------------------------------

    def report_meta(self, day_str: str) -> dict | None:
        path = self.reports_dir / f"{day_str}.json"
        if not path.exists():
            return None
        try:
            meta = json.loads(path.read_text(encoding="utf-8"))
            return meta if isinstance(meta, dict) else None
        except (OSError, ValueError):
            return None

    def report_exists(self, day_str: str) -> bool:
        return (self.reports_dir / f"price-log-{day_str}.pdf").exists() and self.report_meta(day_str) is not None

    def report_pdf(self, day_str: str) -> bytes | None:
        path = self.reports_dir / f"price-log-{day_str}.pdf"
        if not path.exists():
            return None
        try:
            return path.read_bytes()
        except OSError:
            return None

    def list_reports(self) -> list[dict]:
        if not self.reports_dir.exists():
            return []
        reports: list[dict] = []
        for path in sorted(self.reports_dir.glob("*.json"), reverse=True):
            try:
                meta = json.loads(path.read_text(encoding="utf-8"))
            except (OSError, ValueError):
                continue
            if isinstance(meta, dict) and meta.get("date") and self.report_exists(str(meta["date"])):
                reports.append(meta)
        reports.sort(key=lambda item: str(item.get("date")), reverse=True)
        return reports

    def generate_report(self, day_str: str, generated_at: datetime | None = None) -> dict:
        """Build the PDF for a stored day log and persist PDF + metadata."""
        with self._lock:
            log = self._load(day_str)
            if log is None:
                raise ValueError(f"No price log stored for {day_str}")
            entries = sorted(log.get("entries", []), key=lambda entry: (entry["t"], entry["symbol"]))
            generated = (generated_at or now_ist()).astimezone(IST)
            closing: dict[str, float | None] = {}
            counts = {symbol: 0 for symbol in SYMBOLS}
            for entry in entries:
                symbol = entry.get("symbol")
                if symbol in counts:
                    counts[symbol] += 1
            for symbol in SYMBOLS:
                price = log.get("last", {}).get(symbol)
                if price is None:
                    price = (log.get("baseline", {}).get(symbol) or {}).get("price")
                closing[symbol] = round(float(price), 2) if isinstance(price, (int, float)) else None
            report = {
                "date": day_str,
                "generated_at": generated,
                "companies": COMPANIES,
                "entries": entries,
                "closing_prices": closing,
                "poll_seconds": int(log.get("poll_seconds") or self.poll_seconds),
            }
            pdf = build_price_log_pdf(report)
            filename = f"price-log-{day_str}.pdf"
            _atomic_write(self.reports_dir / filename, pdf)
            meta = {
                "date": day_str,
                "filename": filename,
                "generated_at": iso_ist(generated),
                "total_changes": len(entries),
                "counts": counts,
                "closing_prices": closing,
                "poll_seconds": report["poll_seconds"],
                "size_bytes": len(pdf),
                "backfilled": any(entry.get("source") == "backfill" for entry in entries),
            }
            _atomic_write(
                self.reports_dir / f"{day_str}.json",
                json.dumps(meta, indent=2).encode("utf-8"),
            )
            return meta


def entry_counts(log: dict | None) -> dict:
    """Summarise a day log for the reports API."""
    counts = {symbol: 0 for symbol in SYMBOLS}
    last: dict[str, float | None] = {symbol: None for symbol in SYMBOLS}
    total = 0
    if log:
        for entry in log.get("entries") or []:
            symbol = entry.get("symbol")
            if symbol in counts:
                counts[symbol] += 1
                total += 1
        for symbol in SYMBOLS:
            price = (log.get("last") or {}).get(symbol)
            if price is None:
                price = ((log.get("baseline") or {}).get(symbol) or {}).get("price")
            last[symbol] = price
    return {"counts": counts, "last": last, "total_changes": total}


def reports_payload(store: PriceLogStore, recorder: "Recorder | None" = None) -> dict:
    """Data for GET /api/reports and the Reports sidebar."""
    now = now_ist()
    today = now.date().isoformat()
    market = market_info(now)
    log = store.load_day(today)
    summary = entry_counts(log)
    reports = store.list_reports()
    return {
        "ok": True,
        "now": iso_ist(now),
        "market": market,
        "storage": store.storage_kind,
        "today": {
            "date": today,
            "has_report": store.report_exists(today),
            "total_changes": summary["total_changes"],
            "counts": summary["counts"],
            "last": summary["last"],
            "backfilled": bool(log and any(e.get("source") == "backfill" for e in log.get("entries") or [])),
        },
        "recorder": {
            "running": bool(recorder and recorder.is_alive()),
            "poll_seconds": int(recorder.poll_seconds if recorder else store.poll_seconds),
            "reconcile_seconds": int(recorder.reconcile_seconds if recorder else RECONCILE_SECONDS),
        },
        "reports": reports,
    }


# ---------------------------------------------------------------------------
# Background recorder
# ---------------------------------------------------------------------------


def _log(message: str) -> None:
    print(f"[recorder] {message}", flush=True)


class Recorder(threading.Thread):
    """Polls live quotes while NSE is open and builds a daily PDF after close."""

    def __init__(
        self,
        store: PriceLogStore,
        poll_seconds: int = POLL_SECONDS,
        reconcile_seconds: int = RECONCILE_SECONDS,
    ) -> None:
        super().__init__(name="price-recorder", daemon=True)
        self.store = store
        self.poll_seconds = max(1, int(poll_seconds))
        self.reconcile_seconds = max(5, int(reconcile_seconds))
        self._stop = threading.Event()
        self._last_reconcile_ms = 0
        self._last_report_attempt_ms = 0
        self._settled_days: set[str] = set()  # days with a report, or with no trading data
        self._had_gap = False
        self.last_poll_ms: int | None = None
        self.last_error: str | None = None

    def stop(self) -> None:
        self._stop.set()

    # -- lifecycle ----------------------------------------------------------

    def run(self) -> None:
        try:
            self.bootstrap()
        except Exception as exc:  # noqa: BLE001 - keep the recorder alive
            self.last_error = str(exc)
            _log(f"startup backfill skipped: {exc}")
        while not self._stop.is_set():
            try:
                self.step()
            except Exception as exc:  # noqa: BLE001
                self.last_error = str(exc)
                _log(f"cycle error: {exc}")
            self._stop.wait(self.poll_seconds)

    def bootstrap(self) -> None:
        """Catch up on missed sessions and the current day when the server starts."""
        now = now_ist()
        today = now.date()

        # Previous weekdays without a stored report: rebuild from 1-minute bars.
        cursor = today - timedelta(days=1)
        weekdays_checked = 0
        while weekdays_checked < BACKFILL_WEEKDAYS and (today - cursor).days <= 14:
            if is_weekday(cursor):
                weekdays_checked += 1
                day_str = cursor.isoformat()
                if not self.store.report_exists(day_str):
                    try:
                        meta = self._ensure_report(cursor)
                        if meta:
                            self._settled_days.add(day_str)
                        else:
                            self._settled_days.add(day_str)  # no trading data for that date
                    except Exception as exc:  # noqa: BLE001 - try the remaining days
                        _log(f"history backfill for {day_str} failed: {exc}")
            cursor -= timedelta(days=1)

        if not is_weekday(today):
            return
        open_dt, close_dt = session_bounds(today)
        today_str = today.isoformat()
        if now >= close_dt + timedelta(seconds=REPORT_DELAY):
            if self.store.report_exists(today_str):
                self._settled_days.add(today_str)
            else:
                try:
                    meta = self._ensure_report(today)
                    if meta is None:
                        self._settled_days.add(today_str)
                except Exception as exc:  # noqa: BLE001 - retried by step()
                    _log(f"closing report for {today_str} deferred: {exc}")
        elif now >= open_dt and now < close_dt:
            # Fill the earlier part of today's session, then poll live.
            try:
                self._reconcile_session(today, now, periodic=False)
            except Exception as exc:  # noqa: BLE001
                _log(f"startup gap fill for {today_str} failed: {exc}")

    # -- main cycle ---------------------------------------------------------

    def step(self) -> None:
        now = now_ist()
        day = now.date()
        if not is_weekday(day):
            return
        day_str = day.isoformat()
        open_dt, close_dt = session_bounds(day)
        open_ms = int(open_dt.timestamp() * 1000)
        close_ms = int(close_dt.timestamp() * 1000)
        now_ms = int(now.timestamp() * 1000)

        if open_ms <= now_ms <= close_ms + LIVE_GRACE * 1000:
            self._poll_live(day, now, open_ms, close_ms, now_ms)
            if now_ms > open_ms + 60000 and now_ms - self._last_reconcile_ms >= self.reconcile_seconds * 1000:
                self._last_reconcile_ms = now_ms
                try:
                    self._reconcile_session(day, now, periodic=True)
                    self._had_gap = False
                except Exception as exc:  # noqa: BLE001 - next cycle will retry
                    self.last_error = str(exc)
                    _log(f"gap fill failed: {exc}")

        if now_ms >= close_ms + REPORT_DELAY * 1000 and day_str not in self._settled_days:
            if self.store.report_exists(day_str):
                self._settled_days.add(day_str)
                return
            if now_ms - self._last_report_attempt_ms >= 30000:
                self._last_report_attempt_ms = now_ms
                try:
                    meta = self._ensure_report(day)
                    self._settled_days.add(day_str)
                    if meta is None:
                        _log(f"no NSE data for {day_str}; no report generated")
                except Exception as exc:  # noqa: BLE001 - retried every 30s
                    self.last_error = str(exc)
                    _log(f"closing report for {day_str} failed (will retry): {exc}")

    def _poll_live(self, day: date, now: datetime, open_ms: int, close_ms: int, now_ms: int) -> None:
        try:
            quotes, previous_close = fetch_spark()
        except Exception as exc:  # noqa: BLE001 - gap will be backfilled
            self.last_error = str(exc)
            self._had_gap = True
            _log(f"live poll failed: {exc}")
            return

        min_time = open_ms // 1000
        max_time = close_ms // 1000 + 120
        observations: dict[str, float] = {}
        for symbol, (price, market_time) in quotes.items():
            # Drop stale prints (previous session, holiday, pre-open) so the
            # log only ever contains prices observed during today's session.
            if market_time is not None and not (min_time <= market_time <= max_time):
                continue
            observations[symbol] = price

        if not observations:
            self._had_gap = True
            return
        if len(observations) < len(SYMBOLS):
            self._had_gap = True

        self.store.record_tick(observations, now_ms, previous_close)
        self.last_poll_ms = now_ms
        self.last_error = None

        # Something was missing from this poll: reconcile at the next cycle
        # rather than waiting for the periodic 5-minute sweep.
        if self._had_gap and self._last_reconcile_ms and now_ms - self._last_reconcile_ms > 60000:
            self._last_reconcile_ms = 0

    def _reconcile_session(self, day: date, now: datetime, periodic: bool) -> dict | None:
        """Backfill completed 1-minute bars up to now (or the full day at close)."""
        open_dt, close_dt = session_bounds(day)
        now_ms = int(now.timestamp() * 1000)
        close_ms = int(close_dt.timestamp() * 1000)
        if now_ms >= close_ms:
            period_end_ms = close_ms + 60000
            complete_before_ms = None
        else:
            floored = now.replace(second=0, microsecond=0)
            period_end_ms = int(floored.timestamp() * 1000)
            if period_end_ms <= int(open_dt.timestamp() * 1000):
                return None
            complete_before_ms = now_ms
        bars, previous_close = fetch_day_bars(day, period_end_ms)
        log = self.store.reconcile(day.isoformat(), bars, previous_close, complete_before_ms)
        self._had_gap = False
        return log

    def _ensure_report(self, day: date) -> dict | None:
        day_str = day.isoformat()
        if not is_weekday(day):
            return None
        if self.store.report_exists(day_str):
            return self.store.report_meta(day_str)
        bars, previous_close = fetch_day_bars(day)
        has_bars = any(bars.get(symbol) for symbol in SYMBOLS)
        existing = self.store.load_day(day_str)
        if not has_bars and existing is None:
            return None  # holiday: no session data for that date
        if has_bars:
            self.store.reconcile(day_str, bars, previous_close, complete_before_ms=None)
        log = self.store.load_day(day_str)
        if log is None:
            return None
        if not log.get("entries") and not has_bars:
            return None
        meta = self.store.generate_report(day_str)
        _log(f"daily report ready: {meta['filename']} ({meta['total_changes']} changes, {meta['size_bytes']} bytes)")
        return meta
