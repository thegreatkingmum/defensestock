#!/usr/bin/env python3
"""Defence Watch - static site + Yahoo Finance proxy + server-side price log.

Run:
    python server.py

The server serves this folder on http://127.0.0.1:8000 and exposes:
  /api/quotes?range=1d[&symbol=HAL.NS]  live NSE quotes for the dashboard
  /api/news[?symbol=HAL.NS&limit=12]     recent company news headlines
  /api/predict[?symbol=HAL.NS]           next-minute ridge-regression forecast
  /api/reports                           daily PDF report index (Reports sidebar)
  /api/reports/<date>.pdf                generated daily price-log PDF
  /api/health                            health check

A background recorder (price_log.py) logs every observed price change for all
five stocks while NSE is open and writes a PDF report after the 15:30 IST close.
If DATABASE_URL (or DEFENCE_WATCH_DATABASE_URL) is set, the price changes and
reports are stored in PostgreSQL instead of the local data/ folder.

The dashboard itself needs no third-party packages; psycopg is installed from
requirements.txt only for PostgreSQL storage.
"""

from __future__ import annotations

import argparse
import json
import os
import re
import socket
import sys
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
import webbrowser
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timezone
from functools import partial
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

import news_feed
import price_log
import price_predict

ROOT = Path(__file__).resolve().parent
DATE_RE = re.compile(r"^\d{4}-\d{2}-\d{2}$")

# Keep in sync with assets/app.js.
SYMBOLS = {
    "HAL.NS": "Hindustan Aeronautics",
    "BEL.NS": "Bharat Electronics",
    "BDL.NS": "Bharat Dynamics",
    "MAZDOCK.NS": "Mazagon Dock Shipbuilders",
    "COCHINSHIP.NS": "Cochin Shipyard",
}

# Supported chart ranges and the Yahoo interval used for each.
RANGES = {
    "1d": "5m",
    "5d": "15m",
    "1mo": "1d",
    "3mo": "1d",
    "6mo": "1d",
    "1y": "1wk",
}

CACHE_TTL = 25          # seconds a fresh quote stays cached
STALE_TTL = 15 * 60     # how long an old quote may be served if Yahoo fails
HTTP_TIMEOUT = 8
USER_AGENT = (
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) "
    "AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Safari/537.36"
)

_cache: dict[tuple[str, str], dict] = {}
_cache_lock = threading.Lock()
_pool = ThreadPoolExecutor(max_workers=5, thread_name_prefix="quote")
_store: price_log.PriceLogStore | None = None


class QuoteError(Exception):
    """Raised when Yahoo Finance cannot be reached or returns junk."""


def create_store(poll_seconds: int = price_log.POLL_SECONDS) -> price_log.PriceLogStore:
    """Use PostgreSQL when DATABASE_URL is configured, else local JSON files."""
    data_dir = price_log.default_data_dir(ROOT)
    dsn = (
        os.environ.get("DATABASE_URL")
        or os.environ.get("DEFENCE_WATCH_DATABASE_URL")
        or ""
    ).strip()
    if dsn:
        try:
            from postgres_store import PostgresPriceLogStore

            store = PostgresPriceLogStore(dsn, data_dir, poll_seconds=poll_seconds)
            print("[storage] using PostgreSQL for price changes and reports", flush=True)
            return store
        except Exception as exc:  # noqa: BLE001 - keep the dashboard available
            message = re.sub(
                r"(postgres(?:ql)?://[^:/@\s]+):[^@\s]+@",
                r"\1:***@",
                str(exc),
            )
            print(
                f"[storage] PostgreSQL unavailable ({message}); using local files in {data_dir}",
                flush=True,
            )
    return price_log.PriceLogStore(data_dir, poll_seconds=poll_seconds)


def _get_json(url: str) -> dict:
    request = urllib.request.Request(
        url,
        headers={
            "User-Agent": USER_AGENT,
            "Accept": "application/json,text/plain,*/*",
            "Accept-Language": "en-IN,en;q=0.9",
        },
    )
    with urllib.request.urlopen(request, timeout=HTTP_TIMEOUT) as response:
        if response.status != 200:
            raise QuoteError(f"HTTP {response.status}")
        return json.load(response)


def _round(value, digits: int = 2):
    return round(value, digits) if isinstance(value, (int, float)) else None


def _fetch_chart(symbol: str, range_: str, interval: str) -> dict:
    """Fetch one chart payload, trying both Yahoo hosts."""
    errors: list[str] = []
    for host in ("query1", "query2"):
        url = (
            f"https://{host}.finance.yahoo.com/v8/finance/chart/"
            f"{urllib.parse.quote(symbol)}?range={range_}&interval={interval}"
            "&includePrePost=false&events=div%2Csplit"
        )
        try:
            payload = _get_json(url)
            result = payload["chart"]["result"][0]
            if not result.get("meta"):
                raise QuoteError("empty chart result")
            return result
        except Exception as exc:  # noqa: BLE001 - try the next host
            errors.append(f"{host}: {exc}")
            time.sleep(0.15)
    raise QuoteError("; ".join(errors))


def _build_quote(symbol: str, range_: str) -> dict:
    interval = RANGES[range_]
    result = _fetch_chart(symbol, range_, interval)
    meta = result["meta"]

    timestamps = result.get("timestamp") or []
    closes = (result.get("indicators", {}).get("quote") or [{}])[0].get("close") or []
    points = [
        [int(ts) * 1000, round(close, 2)]
        for ts, close in zip(timestamps, closes)
        if isinstance(close, (int, float))
    ]

    price = meta.get("regularMarketPrice")
    if price is None and points:
        price = points[-1][1]

    # Day change must always be day-based, even when a longer range is requested:
    # Yahoo's chartPreviousClose is the close *before that range*, not yesterday.
    day_change = meta.get("regularMarketChange")
    if day_change is None:
        day_change = meta.get("fulldayChange")
    day_pct = meta.get("regularMarketChangePercent")
    if day_pct is None:
        day_pct = meta.get("fulldayChangePercent")

    previous = meta.get("previousClose")
    if previous is None and range_ == "1d":
        previous = meta.get("chartPreviousClose")
    if previous is None and price is not None and day_change is not None:
        previous = price - day_change

    change = day_change
    if change is None and price is not None and previous is not None:
        change = price - previous
    change_pct = day_pct
    if change_pct is None and change is not None and previous:
        change_pct = change / previous * 100

    return {
        "meta": {
            "symbol": meta.get("symbol", symbol),
            "name": meta.get("longName") or meta.get("shortName") or SYMBOLS.get(symbol, symbol),
            "currency": meta.get("currency", "INR"),
            "exchange": meta.get("fullExchangeName", "NSE"),
            "price": _round(price),
            "previousClose": _round(previous),
            "change": _round(change),
            "changePct": _round(change_pct),
            "dayHigh": _round(meta.get("regularMarketDayHigh")),
            "dayLow": _round(meta.get("regularMarketDayLow")),
            "fiftyTwoWeekHigh": _round(meta.get("fiftyTwoWeekHigh")),
            "fiftyTwoWeekLow": _round(meta.get("fiftyTwoWeekLow")),
            "volume": meta.get("regularMarketVolume"),
            "marketTime": meta.get("regularMarketTime"),
            "timezone": meta.get("exchangeTimezoneName", "Asia/Kolkata"),
        },
        "points": points,
    }


def _get_quote(symbol: str, range_: str) -> tuple[dict, float, bool]:
    """Return (quote, cached_at, is_stale), using cache + stale fallback."""
    key = (symbol, range_)
    now = time.time()
    with _cache_lock:
        cached = _cache.get(key)

    if cached and now - cached["at"] < CACHE_TTL:
        return cached["data"], cached["at"], False

    try:
        data = _build_quote(symbol, range_)
    except Exception as exc:  # noqa: BLE001 - stale data is better than nothing
        if cached and now - cached["at"] < STALE_TTL:
            return cached["data"], cached["at"], True
        raise QuoteError(str(exc)) from exc

    fetched_at = time.time()
    with _cache_lock:
        _cache[key] = {"at": fetched_at, "data": data}
    return data, fetched_at, False


def build_payload(range_: str, symbol: str | None = None) -> dict:
    symbols = [symbol] if symbol else list(SYMBOLS)
    futures = {s: _pool.submit(_get_quote, s, range_) for s in symbols}

    quotes: dict[str, dict] = {}
    errors: dict[str, str] = {}
    stale = False
    cached_at = 0.0

    for sym, future in futures.items():
        try:
            data, at, was_stale = future.result(timeout=HTTP_TIMEOUT * 2 + 4)
        except Exception as exc:  # noqa: BLE001
            errors[sym] = str(exc)
            continue
        quotes[sym] = {"meta": data["meta"], "series": {range_: data["points"]}}
        stale = stale or was_stale
        cached_at = max(cached_at, at)

    if not quotes:
        raise QuoteError("Yahoo Finance did not return data for any symbol")

    return {
        "ok": True,
        "source": "Yahoo Finance",
        "range": range_,
        "fetchedAt": datetime.now(timezone.utc).isoformat(timespec="seconds"),
        "dataTime": datetime.fromtimestamp(cached_at, timezone.utc).isoformat(timespec="seconds") if cached_at else None,
        "stale": stale,
        "quotes": quotes,
        "errors": errors,
    }


class DefenceHandler(SimpleHTTPRequestHandler):
    extensions_map = {
        **SimpleHTTPRequestHandler.extensions_map,
        ".html": "text/html; charset=utf-8",
        ".css": "text/css; charset=utf-8",
        ".js": "text/javascript; charset=utf-8",
        ".json": "application/json; charset=utf-8",
        ".svg": "image/svg+xml",
        ".ico": "image/x-icon",
        ".webmanifest": "application/manifest+json",
    }

    def __init__(self, *args, directory=None, store=None, recorder=None, **kwargs):
        self.store = store
        self.recorder = recorder
        super().__init__(*args, directory=directory, **kwargs)

    def _store(self) -> price_log.PriceLogStore:
        global _store
        if self.store is None:
            if _store is None:
                _store = create_store()
            return _store
        return self.store

    def send_json(self, payload: dict, status: int = 200) -> None:
        body = json.dumps(payload).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.send_header("Access-Control-Allow-Origin", "*")
        self.end_headers()
        self.wfile.write(body)

    def send_pdf(self, pdf: bytes, filename: str, attachment: bool = False) -> None:
        self.send_response(200)
        self.send_header("Content-Type", "application/pdf")
        disposition = "attachment" if attachment else "inline"
        self.send_header("Content-Disposition", f'{disposition}; filename="{filename}"')
        self.send_header("Content-Length", str(len(pdf)))
        self.send_header("Cache-Control", "no-store")
        self.send_header("Access-Control-Allow-Origin", "*")
        self.end_headers()
        self.wfile.write(pdf)

    def end_headers(self) -> None:
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("Referrer-Policy", "no-referrer")
        if not self.path.startswith("/api/"):
            self.send_header("Cache-Control", "no-cache")
        super().end_headers()

    def _handle_reports(self, parsed: urllib.parse.ParseResult) -> bool:
        """Serve the reports index and daily PDF files. Returns True if handled."""
        path = parsed.path
        if path == "/api/reports":
            payload = price_log.reports_payload(self._store(), self.recorder)
            self.send_json(payload)
            return True
        if not path.startswith("/api/reports/"):
            return False

        name = urllib.parse.unquote(path[len("/api/reports/"):])
        if not name.endswith(".pdf"):
            self.send_json({"ok": False, "error": "Report not found"}, status=404)
            return True
        day_str = name[:-4]
        if not DATE_RE.match(day_str):
            self.send_json({"ok": False, "error": "Invalid report date"}, status=400)
            return True
        pdf = self._store().report_pdf(day_str)
        if pdf is None:
            self.send_json(
                {"ok": False, "error": f"No report stored for {day_str}"},
                status=404,
            )
            return True
        params = urllib.parse.parse_qs(parsed.query)
        attachment = (params.get("download") or ["0"])[0] in {"1", "true", "yes"}
        self.send_pdf(pdf, f"defence-watch-price-log-{day_str}.pdf", attachment)
        return True

    def do_GET(self) -> None:  # noqa: N802 - stdlib naming
        parsed = urllib.parse.urlparse(self.path)

        if parsed.path == "/api/health":
            self.send_json({
                "ok": True,
                "service": "defence-watch",
                "symbols": list(SYMBOLS),
                "storage": self._store().storage_kind,
            })
            return

        if self._handle_reports(parsed):
            return

        # Internal recorder data is never served as static files.
        if parsed.path == "/data" or parsed.path.startswith("/data/"):
            self.send_json({"ok": False, "error": "Not found"}, status=404)
            return

        if parsed.path == "/api/news":
            params = urllib.parse.parse_qs(parsed.query)
            symbol = (params.get("symbol") or [None])[0]
            if symbol:
                symbol = symbol.upper()
                if symbol not in SYMBOLS:
                    self.send_json({"ok": False, "error": f"Unknown symbol: {symbol}"}, status=404)
                    return

            limit = None
            raw_limit = (params.get("limit") or [None])[0]
            if raw_limit is not None:
                try:
                    limit = int(raw_limit)
                except ValueError:
                    self.send_json({"ok": False, "error": "Invalid limit parameter"}, status=400)
                    return

            force = (params.get("refresh") or ["0"])[0] in {"1", "true", "yes"}
            try:
                self.send_json(news_feed.build_payload(symbol=symbol, limit=limit, force=force))
            except news_feed.NewsError as exc:
                self.send_json({"ok": False, "error": str(exc)}, status=502)
            except Exception as exc:  # noqa: BLE001
                self.send_json({"ok": False, "error": f"Unexpected error: {exc}"}, status=500)
            return

        if parsed.path == "/api/predict":
            params = urllib.parse.parse_qs(parsed.query)
            symbol = (params.get("symbol") or [None])[0]
            if symbol:
                symbol = symbol.upper()
                if symbol not in SYMBOLS:
                    self.send_json({"ok": False, "error": f"Unknown symbol: {symbol}"}, status=404)
                    return
            force = (params.get("refresh") or ["0"])[0] in {"1", "true", "yes"}
            try:
                self.send_json(price_predict.build_payload(symbol=symbol, force=force))
            except price_predict.PredictionError as exc:
                self.send_json({"ok": False, "error": str(exc)}, status=502)
            except Exception as exc:  # noqa: BLE001
                self.send_json({"ok": False, "error": f"Unexpected error: {exc}"}, status=500)
            return

        if parsed.path == "/api/quotes":
            params = urllib.parse.parse_qs(parsed.query)
            range_ = (params.get("range") or ["1d"])[0].lower()
            symbol = (params.get("symbol") or [None])[0]
            if symbol:
                symbol = symbol.upper()

            if range_ not in RANGES:
                self.send_json(
                    {"ok": False, "error": f"Unsupported range. Use one of: {', '.join(RANGES)}"},
                    status=400,
                )
                return
            if symbol and symbol not in SYMBOLS:
                self.send_json({"ok": False, "error": f"Unknown symbol: {symbol}"}, status=404)
                return

            try:
                self.send_json(build_payload(range_, symbol))
            except QuoteError as exc:
                self.send_json({"ok": False, "error": str(exc)}, status=502)
            except Exception as exc:  # noqa: BLE001
                self.send_json({"ok": False, "error": f"Unexpected error: {exc}"}, status=500)
            return

        super().do_GET()

    def log_message(self, format: str, *args) -> None:  # noqa: A002
        # Keep the console clean: only surface API failures.
        if self.path.startswith("/api/") and args and str(args[0]).startswith(("4", "5")):
            print(f"[api] {self.path} -> {args[0]}", flush=True)


def _pick_port(host: str, start: int, span: int) -> int:
    for port in range(start, start + span):
        with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as probe:
            try:
                probe.bind((host, port))
                return port
            except OSError:
                continue
    raise SystemExit(f"No free port found between {start} and {start + span - 1}.")


def _is_loopback(host: str) -> bool:
    return host in {"127.0.0.1", "localhost", "::1"}


class DefenceServer(ThreadingHTTPServer):
    daemon_threads = True

    def handle_error(self, request, client_address):
        """Ignore connections the browser aborted (tab closed, reload, shutdown)."""
        exc = sys.exc_info()[1]
        if isinstance(exc, (BrokenPipeError, ConnectionAbortedError, ConnectionResetError)):
            return
        super().handle_error(request, client_address)


def main() -> None:
    parser = argparse.ArgumentParser(description="Serve Defence Watch with live NSE quotes.")
    parser.add_argument("--host", default=None, help="bind address (default: 127.0.0.1, or 0.0.0.0 in the cloud)")
    parser.add_argument("--port", type=int, default=None, help="preferred port (default: $PORT or 8000)")
    parser.add_argument("--no-open", action="store_true", help="do not open a browser window")
    parser.add_argument("--no-recorder", action="store_true", help="disable the background price log recorder")
    args = parser.parse_args()

    # Render (and most PaaS hosts) set $PORT and require binding to 0.0.0.0.
    hosted = bool(os.environ.get("PORT"))
    host = args.host or ("0.0.0.0" if hosted else "127.0.0.1")
    base_port = args.port or (int(os.environ["PORT"]) if hosted else 8000)
    port = _pick_port(host, base_port, 1 if hosted else 12)
    handler = partial(DefenceHandler, directory=str(ROOT))

    poll_seconds = price_log.POLL_SECONDS
    reconcile_seconds = price_log.RECONCILE_SECONDS
    try:
        poll_seconds = max(2, int(os.environ.get("DW_POLL_SECONDS", poll_seconds)))
        reconcile_seconds = max(15, int(os.environ.get("DW_RECONCILE_SECONDS", reconcile_seconds)))
    except ValueError:
        pass

    store = create_store(poll_seconds=poll_seconds)
    recorder = None
    if not args.no_recorder and os.environ.get("DW_NO_RECORDER") != "1":
        recorder = price_log.Recorder(store, poll_seconds=poll_seconds, reconcile_seconds=reconcile_seconds)

    handler = partial(DefenceHandler, directory=str(ROOT), store=store, recorder=recorder)
    server = DefenceServer((host, port), handler)
    if recorder is not None:
        recorder.start()

    loopback = _is_loopback(host)
    url = f"http://127.0.0.1:{port}/" if loopback else f"http://{host}:{port}/"
    print("=" * 58)
    print("  DEFENCE WATCH  |  Indian defence stock tracker")
    print("=" * 58)
    print(f"  Listening : {host}:{port}")
    print(f"  Dashboard : {url}")
    print("  Live data : Yahoo Finance (NSE, may be delayed up to 15 min)")
    if store.storage_kind == "postgres":
        print("  Storage   : PostgreSQL (stock changes + daily PDF reports)")
    else:
        print(f"  Storage   : local files -> {store.data_dir}")
    if recorder is not None:
        print(f"  Recorder  : logging every {poll_seconds}s while NSE is open")
        if store.storage_kind != "postgres":
            print(f"  Reports   : daily PDF after 15:30 IST close -> {store.reports_dir}")
    else:
        print("  Recorder  : disabled (no daily PDF reports will be generated)")
    print("  Stop      : Ctrl+C")
    print("=" * 58, flush=True)

    if not args.no_open and loopback and not hosted:
        threading.Timer(0.9, lambda: webbrowser.open(url)).start()

    try:
        server.serve_forever()
    except KeyboardInterrupt:
        print("\nStopping server...", flush=True)
    finally:
        if recorder is not None:
            recorder.stop()
        server.server_close()
        store.close()
        _pool.shutdown(wait=False, cancel_futures=True)
        news_feed.shutdown()
        price_predict.shutdown()


if __name__ == "__main__":
    main()
