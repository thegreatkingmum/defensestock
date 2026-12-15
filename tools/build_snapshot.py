#!/usr/bin/env python3
"""Fetch a snapshot of the five tracked defence stocks and write assets/snapshot.js.

The snapshot is a graceful fallback for when the live API (server.py) is not
running, for example when index.html is opened directly from disk.

Usage:
    python tools/build_snapshot.py
"""

from __future__ import annotations

import json
import sys
import time
import urllib.parse
import urllib.request
from datetime import datetime, timezone
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
OUT = ROOT / "assets" / "snapshot.js"

SYMBOLS = ["HAL.NS", "BEL.NS", "BDL.NS", "MAZDOCK.NS", "COCHINSHIP.NS"]

# range -> Yahoo interval. Keep in sync with server.py.
RANGES = {
    "1d": "5m",
    "5d": "15m",
    "1mo": "1d",
    "3mo": "1d",
    "6mo": "1d",
    "1y": "1wk",
}

UA = (
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) "
    "AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Safari/537.36"
)


def fetch_chart(symbol: str, range_: str, interval: str) -> dict:
    last_error: Exception | None = None
    for host in ("query1", "query2"):
        url = (
            f"https://{host}.finance.yahoo.com/v8/finance/chart/"
            f"{urllib.parse.quote(symbol)}?range={range_}&interval={interval}"
            "&includePrePost=false&events=div%2Csplit"
        )
        request = urllib.request.Request(
            url, headers={"User-Agent": UA, "Accept": "application/json"}
        )
        try:
            with urllib.request.urlopen(request, timeout=15) as response:
                payload = json.load(response)
            result = payload["chart"]["result"][0]
            return result
        except Exception as exc:  # noqa: BLE001 - fall through to next host
            last_error = exc
            time.sleep(0.4)
    raise RuntimeError(f"{symbol} {range_}: {last_error}")


def clean(value: float | None) -> float | None:
    return round(value, 2) if isinstance(value, (int, float)) else None


def quote_from_result(result: dict, range_: str) -> tuple[dict, list[list[float]]]:
    meta = result["meta"]
    timestamps = result.get("timestamp") or []
    closes = result["indicators"]["quote"][0].get("close") or []
    points = [
        [ts * 1000, round(close, 2)]
        for ts, close in zip(timestamps, closes)
        if isinstance(close, (int, float))
    ]

    price = meta.get("regularMarketPrice")
    if price is None and points:
        price = points[-1][1]

    # Day figures stay day-based for every chart range. chartPreviousClose is
    # the close *before the requested range*, which is only yesterday for 1d.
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

    quote_meta = {
        "symbol": meta.get("symbol"),
        "name": meta.get("longName") or meta.get("shortName"),
        "currency": meta.get("currency", "INR"),
        "exchange": meta.get("fullExchangeName", "NSE"),
        "price": clean(price),
        "previousClose": clean(previous),
        "change": clean(change),
        "changePct": clean(change_pct),
        "dayHigh": clean(meta.get("regularMarketDayHigh")),
        "dayLow": clean(meta.get("regularMarketDayLow")),
        "fiftyTwoWeekHigh": clean(meta.get("fiftyTwoWeekHigh")),
        "fiftyTwoWeekLow": clean(meta.get("fiftyTwoWeekLow")),
        "volume": meta.get("regularMarketVolume"),
        "marketTime": meta.get("regularMarketTime"),
        "timezone": meta.get("exchangeTimezoneName", "Asia/Kolkata"),
    }
    return quote_meta, points


def main() -> int:
    snapshot: dict[str, dict] = {}
    for index, symbol in enumerate(SYMBOLS, start=1):
        entry: dict = {"meta": None, "series": {}}
        for range_, interval in RANGES.items():
            try:
                result = fetch_chart(symbol, range_, interval)
                meta, points = quote_from_result(result, range_)
                if not entry["meta"]:
                    entry["meta"] = meta
                entry["series"][range_] = points
                print(f"[{index}/{len(SYMBOLS)}] {symbol:12s} {range_:4s} {len(points):4d} points")
            except Exception as exc:  # noqa: BLE001
                print(f"[{index}/{len(SYMBOLS)}] {symbol:12s} {range_:4s} FAILED: {exc}", file=sys.stderr)
            time.sleep(0.35)
        if entry["meta"] and entry["series"]:
            snapshot[symbol] = entry

    if not snapshot:
        print("No data fetched; snapshot not written.", file=sys.stderr)
        return 1

    payload = {
        "generatedAt": datetime.now(timezone.utc).isoformat(timespec="seconds"),
        "source": "Yahoo Finance",
        "quotes": snapshot,
    }
    OUT.parent.mkdir(parents=True, exist_ok=True)
    OUT.write_text(
        "// Auto-generated by tools/build_snapshot.py. Do not edit by hand.\n"
        "window.DEFENCE_SNAPSHOT = "
        + json.dumps(payload, separators=(",", ":"))
        + ";\n",
        encoding="utf-8",
    )
    print(f"\nWrote {OUT} ({OUT.stat().st_size / 1024:.1f} KB)")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
