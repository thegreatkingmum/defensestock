#!/usr/bin/env python3
"""Recent company news fetcher for Defence Watch.

Fetches headlines for the five tracked NSE defence PSUs from Google News RSS
(with Bing News RSS and Yahoo Finance RSS fallbacks), normalises and
deduplicates items, sorts newest-first, and caches responses in memory.

No third-party packages are required (Python 3.9+).
"""

from __future__ import annotations

import email.utils
import html
import re
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
import xml.etree.ElementTree as ET
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timezone

# Keep in sync with server.py and assets/app.js.
COMPANIES: dict[str, dict[str, str]] = {
    "HAL.NS": {
        "code": "HAL",
        "name": "Hindustan Aeronautics",
        "google_query": '"Hindustan Aeronautics" when:30d',
        "bing_query": '"Hindustan Aeronautics" India',
    },
    "BEL.NS": {
        "code": "BEL",
        "name": "Bharat Electronics",
        "google_query": '"Bharat Electronics" when:30d',
        "bing_query": '"Bharat Electronics" India',
    },
    "BDL.NS": {
        "code": "BDL",
        "name": "Bharat Dynamics",
        "google_query": '"Bharat Dynamics" when:30d',
        "bing_query": '"Bharat Dynamics" India',
    },
    "MAZDOCK.NS": {
        "code": "MAZDOCK",
        "name": "Mazagon Dock Shipbuilders",
        "google_query": '"Mazagon Dock" when:30d',
        "bing_query": '"Mazagon Dock" India',
    },
    "COCHINSHIP.NS": {
        "code": "COCHINSHIP",
        "name": "Cochin Shipyard",
        "google_query": '"Cochin Shipyard" when:30d',
        "bing_query": '"Cochin Shipyard" India',
    },
}

CACHE_TTL = 10 * 60          # seconds fresh headlines stay cached
STALE_TTL = 6 * 60 * 60      # how long stale cached news may be served on failure
MIN_REFRESH_INTERVAL = 30    # cooldown when the client passes refresh=1
HTTP_TIMEOUT = 10
MAX_RESPONSE_BYTES = 2 * 1024 * 1024
DEFAULT_PER_SYMBOL = 12
MAX_LIMIT = 50
USER_AGENT = (
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) "
    "AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Safari/537.36"
)

_TAG_RE = re.compile(r"<[^>]+>")
_WS_RE = re.compile(r"\s+")
_NORM_RE = re.compile(r"[^a-z0-9]+")
_TRAILING_DASH_RE = re.compile(r"\s+[-–—|]\s+([^–—|-]+)$")

_cache: dict[str, dict] = {}
_cache_lock = threading.Lock()
_pool = ThreadPoolExecutor(max_workers=5, thread_name_prefix="news")


class NewsError(Exception):
    """Raised when no news feed can be reached or parsed."""


def _clean_text(value: str | None) -> str:
    if not value:
        return ""
    text = html.unescape(value)
    text = _TAG_RE.sub(" ", text)
    return _WS_RE.sub(" ", text).strip()


def _clean_source(raw: str | None) -> str:
    text = _clean_text(raw)
    if not text:
        return ""
    if text.startswith(("http://", "https://")):
        parsed = urllib.parse.urlparse(text)
        host = parsed.netloc.lower()
        if host.startswith("www."):
            host = host[4:]
        return host or text
    return text


def _safe_url(raw: str | None) -> str | None:
    if not raw:
        return None
    url = raw.strip()
    parsed = urllib.parse.urlparse(url)
    if parsed.scheme not in {"http", "https"} or not parsed.netloc:
        return None
    return url


def _parse_pubdate(raw: str | None) -> tuple[str | None, float]:
    if not raw:
        return None, 0.0
    try:
        dt = email.utils.parsedate_to_datetime(raw.strip())
    except (TypeError, ValueError, IndexError):
        return None, 0.0
    if dt.tzinfo is None:
        dt = dt.replace(tzinfo=timezone.utc)
    else:
        dt = dt.astimezone(timezone.utc)
    return dt.isoformat(timespec="seconds"), dt.timestamp()


def _strip_source_suffix(title: str, source: str) -> str:
    if not source:
        return title
    for sep in (" - ", " | ", " – ", " — "):
        suffix = sep + source
        if title.lower().endswith(suffix.lower()) and len(title) > len(suffix) + 12:
            return title[: -len(suffix)].strip()
    # Handle cases where the feed appended a shortened publisher suffix matching host.
    match = _TRAILING_DASH_RE.search(title)
    if match:
        tail = match.group(1).strip()
        if tail.lower() == source.lower() and match.start() > 12:
            return title[: match.start()].strip()
    return title


def _normalize_title(title: str) -> str:
    return _NORM_RE.sub(" ", title.lower()).strip()


def _fetch_xml(url: str) -> ET.Element:
    request = urllib.request.Request(
        url,
        headers={
            "User-Agent": USER_AGENT,
            "Accept": "application/rss+xml, application/xml, text/xml;q=0.9, */*;q=0.8",
            "Accept-Language": "en-IN,en;q=0.9",
        },
    )
    with urllib.request.urlopen(request, timeout=HTTP_TIMEOUT) as response:
        if response.status != 200:
            raise NewsError(f"HTTP {response.status}")
        raw = response.read(MAX_RESPONSE_BYTES + 1)
    if len(raw) > MAX_RESPONSE_BYTES:
        raise NewsError("RSS payload exceeded size limit")
    # Reject unexpected DOCTYPE declarations before parsing.
    head = raw[:512].lower()
    if b"<!doctype" in head or b"<!entity" in head:
        raise NewsError("Unexpected XML declaration in RSS feed")
    try:
        return ET.fromstring(raw)
    except ET.ParseError as exc:
        raise NewsError(f"Invalid XML: {exc}") from exc


def _extract_bing_source(item: ET.Element) -> str:
    for child in item:
        tag = child.tag.split("}")[-1].lower()
        if tag == "source" and child.text:
            return _clean_source(child.text)
    return ""


def _parse_rss(
    root: ET.Element,
    symbol: str,
    provider: str,
    default_source: str = "",
) -> list[dict]:
    meta = COMPANIES[symbol]
    articles: list[dict] = []
    seen_titles: set[str] = set()
    seen_urls: set[str] = set()

    for item in root.findall(".//item"):
        url = _safe_url(item.findtext("link"))
        if not url:
            continue

        source_el = item.find("source")
        raw_source = _clean_text(source_el.text if source_el is not None else None)
        source = _clean_source(raw_source)
        if not source and provider == "Bing News":
            raw_source = _extract_bing_source(item)
            source = _clean_source(raw_source)
        if not source:
            source = default_source or provider

        raw_title = _clean_text(item.findtext("title"))
        title = _strip_source_suffix(raw_title, raw_source)
        if title == raw_title:
            title = _strip_source_suffix(raw_title, source)
        if not title:
            continue

        norm = _normalize_title(title)
        if not norm or norm in seen_titles or url in seen_urls:
            continue
        seen_titles.add(norm)
        seen_urls.add(url)

        published_at, published_ts = _parse_pubdate(item.findtext("pubDate"))
        articles.append(
            {
                "symbol": symbol,
                "code": meta["code"],
                "company": meta["name"],
                "title": title,
                "url": url,
                "source": source,
                "publishedAt": published_at,
                "publishedTs": int(published_ts * 1000) if published_ts else None,
            }
        )

    articles.sort(key=lambda entry: entry["publishedTs"] or 0, reverse=True)
    return articles


def _fetch_google_news(symbol: str) -> tuple[list[dict], str]:
    query = COMPANIES[symbol]["google_query"]
    url = (
        "https://news.google.com/rss/search?"
        f"q={urllib.parse.quote(query)}&hl=en-IN&gl=IN&ceid=IN:en"
    )
    root = _fetch_xml(url)
    return _parse_rss(root, symbol, "Google News"), "Google News"


def _fetch_bing_news(symbol: str) -> tuple[list[dict], str]:
    query = COMPANIES[symbol]["bing_query"]
    url = (
        "https://www.bing.com/news/search?"
        f"q={urllib.parse.quote(query)}&format=rss&cc=IN"
    )
    root = _fetch_xml(url)
    return _parse_rss(root, symbol, "Bing News"), "Bing News"


def _fetch_yahoo_rss(symbol: str) -> tuple[list[dict], str]:
    url = (
        "https://feeds.finance.yahoo.com/rss/2.0/headline?"
        f"s={urllib.parse.quote(symbol)}&region=IN&lang=en-IN"
    )
    root = _fetch_xml(url)
    return _parse_rss(root, symbol, "Yahoo Finance", default_source="Yahoo Finance"), "Yahoo Finance"


def _fetch_symbol_live(symbol: str) -> tuple[list[dict], str]:
    errors: list[str] = []
    for label, fetcher in (
        ("Google News", _fetch_google_news),
        ("Bing News", _fetch_bing_news),
        ("Yahoo Finance", _fetch_yahoo_rss),
    ):
        try:
            items, provider = fetcher(symbol)
            if items:
                return items[:DEFAULT_PER_SYMBOL], provider
            errors.append(f"{label}: empty feed")
        except Exception as exc:  # noqa: BLE001 - try fallback source
            errors.append(f"{label}: {exc}")
    raise NewsError("; ".join(errors))


def _get_symbol_news(symbol: str, force: bool = False) -> tuple[list[dict], str, float, bool]:
    """Return (articles, provider, cached_at, is_stale) for one symbol."""
    now = time.time()
    with _cache_lock:
        cached = _cache.get(symbol)

    if cached:
        age = now - cached["at"]
        if age < CACHE_TTL and not (force and age >= MIN_REFRESH_INTERVAL):
            return cached["items"], cached["provider"], cached["at"], False

    try:
        items, provider = _fetch_symbol_live(symbol)
    except Exception as exc:  # noqa: BLE001 - serve stale cache if available
        if cached and now - cached["at"] < STALE_TTL:
            return cached["items"], cached["provider"], cached["at"], True
        raise NewsError(str(exc)) from exc

    fetched_at = time.time()
    with _cache_lock:
        _cache[symbol] = {"at": fetched_at, "items": items, "provider": provider}
    return items, provider, fetched_at, False


def build_payload(
    symbol: str | None = None,
    limit: int | None = None,
    force: bool = False,
) -> dict:
    """Build the JSON payload for GET /api/news."""
    symbols = [symbol] if symbol else list(COMPANIES)
    per_symbol = DEFAULT_PER_SYMBOL
    if limit is not None:
        clamped = max(1, min(MAX_LIMIT, limit))
        per_symbol = min(clamped, DEFAULT_PER_SYMBOL) if not symbol else clamped

    futures = {sym: _pool.submit(_get_symbol_news, sym, force) for sym in symbols}

    articles: list[dict] = []
    providers: dict[str, str] = {}
    errors: dict[str, str] = {}
    stale = False
    cached_at = 0.0

    for sym, future in futures.items():
        try:
            items, provider, at, was_stale = future.result(timeout=HTTP_TIMEOUT * 3 + 4)
        except Exception as exc:  # noqa: BLE001
            errors[sym] = str(exc)
            continue
        articles.extend(items[:per_symbol])
        providers[sym] = provider
        stale = stale or was_stale
        cached_at = max(cached_at, at)

    if not providers:
        raise NewsError("No news feed returned headlines for any company")

    articles.sort(key=lambda entry: entry["publishedTs"] or 0, reverse=True)
    if symbol and limit is not None:
        articles = articles[: max(1, min(MAX_LIMIT, limit))]

    unique_providers = sorted(set(providers.values()))
    source_label = ", ".join(unique_providers) if unique_providers else "Google News"

    return {
        "ok": True,
        "source": source_label,
        "symbol": symbol,
        "fetchedAt": datetime.now(timezone.utc).isoformat(timespec="seconds"),
        "dataTime": datetime.fromtimestamp(cached_at, timezone.utc).isoformat(timespec="seconds") if cached_at else None,
        "stale": stale,
        "articles": articles,
        "providers": providers,
        "errors": errors,
    }


def shutdown() -> None:
    _pool.shutdown(wait=False, cancel_futures=True)
