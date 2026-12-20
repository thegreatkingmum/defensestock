"""Next-minute price forecast for Defence Watch.

The model is a regularised linear regression (ridge) trained on the last 30
days of Yahoo Finance 1-minute OHLCV bars for each tracked NSE symbol. Thirty
days is the provider's limit for 1-minute history, and bars are fetched in
8-day chunks (the provider's per-request cap) so every available session in the
window is used. It predicts the next-minute *return*, not the absolute price, so
the estimate adapts to each stock's price level. The prediction is converted
back to rupees using the latest live/last-traded price.

Features include short-horizon returns, moving-average gaps, realised volatility,
intraday range position, bar shape, relative volume and time-of-day. A
chronological holdout is used to select the ridge penalty and to report honest
out-of-sample MAE, RMSE and directional accuracy. No third-party packages are
required.

The endpoint is deliberately cached and read-only; this is an experimental
signal, not investment advice.
"""

from __future__ import annotations

import json
import math
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime

import price_log

LOOKBACK_DAYS = 30         # Yahoo Finance's limit for 1-minute history
CHUNK_DAYS = 8             # Yahoo Finance's per-request 1-minute limit
WINDOW_BUFFER_SECONDS = 600  # keep the oldest request safely inside Yahoo's window
CACHE_SECONDS = 30
HTTP_TIMEOUT = 8
MIN_SAMPLES = 60
HISTORY_BARS = 20
MODEL_VERSION = "ridge-v2"
ALPHAS = (0.1, 0.3, 1.0, 3.0, 10.0, 30.0)

USER_AGENT = (
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) "
    "AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Safari/537.36"
)

FEATURE_NAMES = [
    "return_1m",
    "return_2m",
    "return_3m",
    "return_5m",
    "return_10m",
    "ma_gap_5m",
    "ma_gap_10m",
    "volatility_5m",
    "volatility_10m",
    "range_position_10m",
    "range_width_10m",
    "bar_close_position",
    "bar_range",
    "volume_ratio_5m",
    "volume_ratio_20m",
    "session_return",
    "time_sin",
    "time_cos",
]

_pool = ThreadPoolExecutor(max_workers=5, thread_name_prefix="predict")
_fetch_pool = ThreadPoolExecutor(max_workers=8, thread_name_prefix="predict-fetch")
_cache: dict[str, dict] = {}
_cache_lock = threading.Lock()


class PredictionError(Exception):
    """Raised when there is not enough clean intraday data to train."""


# ---------------------------------------------------------------------------
# Yahoo Finance
# ---------------------------------------------------------------------------


def _yahoo_json(path: str) -> dict:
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
                    raise PredictionError(f"HTTP {response.status}")
                return json.load(response)
        except Exception as exc:  # noqa: BLE001 - try the other host
            errors.append(f"{host}: {exc}")
    raise PredictionError("; ".join(errors))


def _window_ranges(now: int | None = None) -> list[tuple[int, int]]:
    """Split the lookback window into oldest-first Yahoo-safe request chunks."""
    end = int(now if now is not None else time.time()) - 60
    start = end - LOOKBACK_DAYS * 86400 + WINDOW_BUFFER_SECONDS
    step = CHUNK_DAYS * 86400
    windows: list[tuple[int, int]] = []
    cursor = end
    while cursor > start:
        chunk_start = max(start, cursor - step)
        windows.append((chunk_start, cursor))
        cursor = chunk_start
    windows.reverse()
    return windows


def _fetch_window(symbol: str, period1: int, period2: int) -> tuple[dict, list[dict]]:
    encoded = urllib.parse.quote(symbol)
    path = (
        f"/v8/finance/chart/{encoded}"
        f"?period1={period1}&period2={period2}&interval=1m&includePrePost=false"
    )
    payload = _yahoo_json(path)
    results = (payload.get("chart") or {}).get("result") or []
    if not results:
        raise PredictionError("Yahoo returned no chart result")

    result = results[0]
    meta = result.get("meta") or {}
    timestamps = result.get("timestamp") or []
    quote = ((result.get("indicators") or {}).get("quote") or [{}])[0] or {}
    opens = quote.get("open") or []
    highs = quote.get("high") or []
    lows = quote.get("low") or []
    closes = quote.get("close") or []
    volumes = quote.get("volume") or []

    bars: list[dict] = []
    seen: set[int] = set()
    for ts, open_, high, low, close, volume in zip(
        timestamps, opens, highs, lows, closes, volumes
    ):
        if not isinstance(close, (int, float)) or close <= 0:
            continue
        ts_ms = int(ts) * 1000
        if ts_ms in seen:
            continue
        moment = price_log.ms_to_ist(ts_ms)
        if moment.weekday() >= 5:
            continue
        minutes = moment.hour * 60 + moment.minute
        if minutes < 9 * 60 + 15 or minutes > 15 * 60 + 29:
            continue
        seen.add(ts_ms)
        bars.append(
            {
                "t": ts_ms,
                "o": float(open_) if isinstance(open_, (int, float)) and open_ > 0 else float(close),
                "h": float(high) if isinstance(high, (int, float)) and high > 0 else float(close),
                "l": float(low) if isinstance(low, (int, float)) and low > 0 else float(close),
                "c": float(close),
                "v": float(volume) if isinstance(volume, (int, float)) and volume > 0 else 0.0,
            }
        )
    bars.sort(key=lambda bar: bar["t"])
    return meta, bars


def _fetch_symbol(symbol: str) -> dict:
    windows = _window_ranges()
    requests = [
        _fetch_pool.submit(_fetch_window, symbol, start, end) for start, end in windows
    ]
    merged: dict[int, dict] = {}
    meta: dict = {}
    errors: list[str] = []
    succeeded = 0
    for index, request in enumerate(requests):
        try:
            chunk_meta, chunk_bars = request.result(timeout=HTTP_TIMEOUT * 2 + 4)
        except Exception as exc:  # noqa: BLE001 - one bad chunk shouldn't discard the rest
            errors.append(str(exc))
            continue
        succeeded += 1
        if index == len(windows) - 1:
            meta = chunk_meta
        for bar in chunk_bars:
            merged[bar["t"]] = bar
    if not succeeded:
        detail = "; ".join(dict.fromkeys(errors))
        raise PredictionError(f"Yahoo 1-minute history unavailable: {detail}")

    bars = [merged[ts] for ts in sorted(merged)]
    if len(bars) < HISTORY_BARS + 2:
        raise PredictionError("Not enough 1-minute bars returned")
    return {"meta": meta, "bars": bars}


# ---------------------------------------------------------------------------
# Feature engineering
# ---------------------------------------------------------------------------


def _segments(bars: list[dict]) -> list[list[dict]]:
    """Split bars into contiguous same-session runs (no overnight joins)."""
    segments: list[list[dict]] = []
    current: list[dict] = []
    for bar in bars:
        if current:
            same_day = price_log.ms_to_ist(current[-1]["t"]).date() == price_log.ms_to_ist(bar["t"]).date()
            if not same_day or bar["t"] - current[-1]["t"] > 120_000:
                segments.append(current)
                current = []
        current.append(bar)
    if current:
        segments.append(current)
    return segments


def _mean(values: list[float]) -> float:
    return sum(values) / len(values) if values else 0.0


def _std(values: list[float]) -> float:
    if len(values) < 2:
        return 0.0
    avg = _mean(values)
    return math.sqrt(sum((value - avg) ** 2 for value in values) / (len(values) - 1))


def _features(segment: list[dict], index: int) -> list[float]:
    price = segment[index]["c"]

    def ret(period: int) -> float:
        previous = segment[index - period]["c"]
        return price / previous - 1.0 if previous > 0 else 0.0

    returns_5 = [
        segment[pos]["c"] / segment[pos - 1]["c"] - 1.0
        for pos in range(index - 4, index + 1)
        if segment[pos - 1]["c"] > 0
    ]
    returns_10 = [
        segment[pos]["c"] / segment[pos - 1]["c"] - 1.0
        for pos in range(index - 9, index + 1)
        if segment[pos - 1]["c"] > 0
    ]

    closes_10 = [segment[pos]["c"] for pos in range(index - 9, index + 1)]
    ma_5 = _mean(closes_10[-5:])
    ma_10 = _mean(closes_10)
    high_10 = max(segment[pos]["h"] for pos in range(index - 9, index + 1))
    low_10 = min(segment[pos]["l"] for pos in range(index - 9, index + 1))
    range_10 = high_10 - low_10
    bar_range = segment[index]["h"] - segment[index]["l"]
    volume_logs_5 = [math.log1p(segment[pos]["v"]) for pos in range(index - 4, index + 1)]
    volume_logs_20 = [math.log1p(segment[pos]["v"]) for pos in range(index - 19, index + 1)]

    moment = price_log.ms_to_ist(segment[index]["t"])
    minute = moment.hour * 60 + moment.minute
    phase = max(0.0, min(1.0, (minute - (9 * 60 + 15)) / 375.0))
    session_open = segment[0]["c"]

    return [
        ret(1),
        ret(2),
        ret(3),
        ret(5),
        ret(10),
        price / ma_5 - 1.0 if ma_5 > 0 else 0.0,
        price / ma_10 - 1.0 if ma_10 > 0 else 0.0,
        _std(returns_5),
        _std(returns_10),
        (price - low_10) / range_10 - 0.5 if range_10 > 0 else 0.0,
        range_10 / price if price > 0 else 0.0,
        (price - segment[index]["l"]) / bar_range - 0.5 if bar_range > 0 else 0.0,
        bar_range / price if price > 0 else 0.0,
        math.log1p(segment[index]["v"]) - _mean(volume_logs_5),
        math.log1p(segment[index]["v"]) - _mean(volume_logs_20),
        price / session_open - 1.0 if session_open > 0 else 0.0,
        math.sin(2.0 * math.pi * phase),
        math.cos(2.0 * math.pi * phase),
    ]


def _build_samples(segments: list[list[dict]]) -> list[tuple[list[float], float, float]]:
    samples: list[tuple[list[float], float, float]] = []
    for segment in segments:
        if len(segment) < HISTORY_BARS + 2:
            continue
        for index in range(HISTORY_BARS, len(segment) - 1):
            current = segment[index]["c"]
            following = segment[index + 1]["c"]
            if current <= 0:
                continue
            target = following / current - 1.0
            # Ignore corrupt prints; normal NSE minute moves are far below this.
            if abs(target) > 0.08:
                continue
            samples.append((_features(segment, index), target, current))
    return samples


# ---------------------------------------------------------------------------
# Ridge regression
# ---------------------------------------------------------------------------


def _solve_linear(matrix: list[list[float]], vector: list[float]) -> list[float]:
    """Gaussian elimination with partial pivoting."""
    size = len(vector)
    a = [row[:] + [vector[i]] for i, row in enumerate(matrix)]
    for col in range(size):
        pivot = max(range(col, size), key=lambda row: abs(a[row][col]))
        if abs(a[pivot][col]) < 1e-12:
            continue
        a[col], a[pivot] = a[pivot], a[col]
        divisor = a[col][col]
        for pos in range(col, size + 1):
            a[col][pos] /= divisor
        for row in range(size):
            if row == col:
                continue
            factor = a[row][col]
            if factor == 0.0:
                continue
            for pos in range(col, size + 1):
                a[row][pos] -= factor * a[col][pos]
    return [a[i][size] for i in range(size)]


def _standardise(samples: list[tuple[list[float], float, float]]) -> dict:
    rows = [sample[0] for sample in samples]
    targets = [sample[1] for sample in samples]
    width = len(rows[0])
    means = []
    scales = []
    for col in range(width):
        column = [row[col] for row in rows]
        means.append(_mean(column))
        scale = _std(column)
        scales.append(scale if scale > 1e-9 else 1.0)
    target_mean = _mean(targets)
    return {
        "means": means,
        "scales": scales,
        "target_mean": target_mean,
        "rows": [
            [(row[col] - means[col]) / scales[col] for col in range(width)]
            for row in rows
        ],
        "targets": [target - target_mean for target in targets],
    }


def _gram(prepared: dict) -> tuple[list[list[float]], list[float]]:
    rows = prepared["rows"]
    targets = prepared["targets"]
    width = len(prepared["means"])
    matrix = [[0.0] * width for _ in range(width)]
    vector = [0.0] * width
    for row, centred in zip(rows, targets):
        for left in range(width):
            value = row[left]
            if value == 0.0:
                continue
            vector[left] += value * centred
            for right in range(left, width):
                matrix[left][right] += value * row[right]
    for left in range(width):
        for right in range(left):
            matrix[left][right] = matrix[right][left]
    return matrix, vector


def _weights_for_alpha(
    gram: list[list[float]], vector: list[float], alpha: float
) -> list[float]:
    matrix = [row[:] for row in gram]
    for index in range(len(matrix)):
        matrix[index][index] += alpha
    return _solve_linear(matrix, vector)


def _model_from_prepared(prepared: dict, weights: list[float]) -> dict:
    return {
        "means": prepared["means"],
        "scales": prepared["scales"],
        "weights": weights,
        "target_mean": prepared["target_mean"],
    }


def _fit_ridge(
    samples: list[tuple[list[float], float, float]], alpha: float
) -> dict:
    prepared = _standardise(samples)
    matrix, vector = _gram(prepared)
    return _model_from_prepared(prepared, _weights_for_alpha(matrix, vector, alpha))


def _predict(model: dict, features: list[float]) -> float:
    total = model["target_mean"]
    for value, mean, scale, weight in zip(
        features, model["means"], model["scales"], model["weights"]
    ):
        total += weight * ((value - mean) / scale)
    return total


def _evaluate(model: dict, samples: list[tuple[list[float], float, float]]) -> dict:
    absolute_errors = []
    squared_errors = []
    baseline_errors = []
    direction_hits = 0
    direction_total = 0

    for features, actual_return, price in samples:
        predicted = _predict(model, features)
        error = abs(predicted - actual_return) * price
        absolute_errors.append(error)
        squared_errors.append(error * error)
        baseline_errors.append(abs(actual_return) * price)

        if abs(actual_return) > 1e-7:
            direction_total += 1
            if (predicted > 0 and actual_return > 0) or (predicted < 0 and actual_return < 0):
                direction_hits += 1

    return {
        "mae": _mean(absolute_errors),
        "rmse": math.sqrt(_mean(squared_errors)),
        "baselineMae": _mean(baseline_errors),
        "directionAccuracy": direction_hits / direction_total if direction_total else None,
    }


def _train(samples: list[tuple[list[float], float, float]]) -> tuple[dict, dict]:
    count = len(samples)
    if count < MIN_SAMPLES:
        raise PredictionError(f"Only {count} training samples available")

    train_end = int(count * 0.7)
    validation_end = int(count * 0.85)
    if validation_end - train_end < 20 or count - validation_end < 20:
        train_end = int(count * 0.75)
        validation_end = count
        if validation_end - train_end < 20:
            train_end = max(1, count - 20)

    best_alpha = 1.0
    best_validation = None
    if train_end >= MIN_SAMPLES and validation_end > train_end:
        train_prepared = _standardise(samples[:train_end])
        train_gram, train_vector = _gram(train_prepared)
        for alpha in ALPHAS:
            weights = _weights_for_alpha(train_gram, train_vector, alpha)
            candidate = _model_from_prepared(train_prepared, weights)
            score = _evaluate(candidate, samples[train_end:validation_end])["rmse"]
            if best_validation is None or score < best_validation:
                best_validation = score
                best_alpha = alpha

    metrics: dict = {}
    if validation_end > train_end and count > validation_end:
        evaluation_model = _fit_ridge(samples[:validation_end], best_alpha)
        holdout = _evaluate(evaluation_model, samples[validation_end:])
        metrics = {
            **holdout,
            "trainSamples": validation_end,
            "testSamples": count - validation_end,
        }
    else:
        metrics = {
            "mae": None,
            "rmse": None,
            "baselineMae": None,
            "directionAccuracy": None,
            "trainSamples": count,
            "testSamples": 0,
        }

    model = _fit_ridge(samples, best_alpha)
    metrics.update({"alpha": best_alpha, "samples": count})
    return model, metrics


# ---------------------------------------------------------------------------
# Public payload
# ---------------------------------------------------------------------------


def _build_symbol(symbol: str) -> dict:
    data = _fetch_symbol(symbol)
    bars = data["bars"]
    segments = _segments(bars)
    samples = _build_samples(segments)
    model, metrics = _train(samples)

    latest = next((segment for segment in reversed(segments) if len(segment) >= HISTORY_BARS + 1), None)
    if latest is None:
        raise PredictionError("No usable latest session")

    index = len(latest) - 1
    predicted_return = _predict(model, _features(latest, index))
    last_bar = latest[index]
    meta = data["meta"]
    live_price = meta.get("regularMarketPrice")
    last_price = (
        float(live_price)
        if isinstance(live_price, (int, float)) and live_price > 0
        else float(last_bar["c"])
    )
    predicted_price = last_price * (1.0 + predicted_return)
    change = predicted_price - last_price
    change_pct = predicted_return * 100.0
    mae = metrics.get("mae")
    band = mae if isinstance(mae, (int, float)) and mae > 0 else None

    if change_pct > 0.005:
        direction = "up"
    elif change_pct < -0.005:
        direction = "down"
    else:
        direction = "flat"

    company = next((item for item in price_log.COMPANIES if item["symbol"] == symbol), None)
    return {
        "symbol": symbol,
        "code": company["code"] if company else symbol.replace(".NS", ""),
        "name": company["name"] if company else symbol,
        "lastPrice": round(last_price, 2),
        "lastBarAt": price_log.iso_ist(price_log.ms_to_ist(last_bar["t"])),
        "predictedFor": price_log.iso_ist(
            price_log.ms_to_ist(last_bar["t"] + 60_000)
        ),
        "predictedPrice": round(predicted_price, 2),
        "predictedChange": round(change, 2),
        "predictedChangePct": round(change_pct, 3),
        "direction": direction,
        "bandLow": round(predicted_price - band, 2) if band else None,
        "bandHigh": round(predicted_price + band, 2) if band else None,
        "sessions": len(segments),
        "metrics": {
            "mae": round(metrics["mae"], 2) if isinstance(metrics.get("mae"), (int, float)) else None,
            "rmse": round(metrics["rmse"], 2) if isinstance(metrics.get("rmse"), (int, float)) else None,
            "baselineMae": round(metrics["baselineMae"], 2)
            if isinstance(metrics.get("baselineMae"), (int, float))
            else None,
            "directionAccuracy": round(metrics["directionAccuracy"], 4)
            if isinstance(metrics.get("directionAccuracy"), (int, float))
            else None,
            "samples": metrics.get("samples", 0),
            "trainSamples": metrics.get("trainSamples", 0),
            "testSamples": metrics.get("testSamples", 0),
            "alpha": metrics.get("alpha"),
        },
    }


def _get_symbol(symbol: str, force: bool = False) -> dict:
    now = time.time()
    with _cache_lock:
        cached = _cache.get(symbol)
    if cached and not force and now - cached["at"] < CACHE_SECONDS:
        return cached["data"]

    data = _build_symbol(symbol)
    with _cache_lock:
        _cache[symbol] = {"at": time.time(), "data": data}
    return data


def build_payload(symbol: str | None = None, force: bool = False) -> dict:
    symbols = [symbol] if symbol else list(price_log.SYMBOLS)
    futures = {sym: _pool.submit(_get_symbol, sym, force) for sym in symbols}
    predictions: dict[str, dict] = {}
    errors: dict[str, str] = {}
    wait_seconds = HTTP_TIMEOUT * 2 * len(_window_ranges()) + 8

    for sym, future in futures.items():
        try:
            predictions[sym] = future.result(timeout=wait_seconds)
        except Exception as exc:  # noqa: BLE001 - partial results are useful
            errors[sym] = str(exc)

    if not predictions:
        raise PredictionError(
            "No forecasts available (" + "; ".join(f"{key}: {value}" for key, value in errors.items()) + ")"
        )

    return {
        "ok": True,
        "generatedAt": price_log.iso_ist(),
        "horizon": "1 minute",
        "horizonSeconds": 60,
        "source": f"Yahoo Finance · last {LOOKBACK_DAYS} days of 1-minute OHLCV bars",
        "lookbackDays": LOOKBACK_DAYS,
        "chunkDays": CHUNK_DAYS,
        "dataNote": (
            f"Yahoo Finance caps 1-minute history at the last {LOOKBACK_DAYS} days "
            f"(max {CHUNK_DAYS} days per request), so the model trains and tests on "
            "every available 1-minute session in that window."
        ),
        "model": {
            "name": "Ridge regression",
            "version": MODEL_VERSION,
            "target": "Next-minute return",
            "features": FEATURE_NAMES,
            "featureCount": len(FEATURE_NAMES),
            "cacheSeconds": CACHE_SECONDS,
            "method": "Chronological holdout, ridge penalty selected on a validation slice",
        },
        "market": price_log.market_info(),
        "predictions": predictions,
        "errors": errors,
        "disclaimer": (
            "Experimental next-minute estimate from recent intraday data. "
            "Markets are noisy; do not use this as investment advice."
        ),
    }


def shutdown() -> None:
    _pool.shutdown(wait=False, cancel_futures=True)
    _fetch_pool.shutdown(wait=False, cancel_futures=True)
