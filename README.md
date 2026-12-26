# Defence Watch

A stock dashboard for five of India's largest listed defence companies, with live NSE prices, intraday sparklines, session stats, relative-performance charts, a server-side price recorder and automatic daily PDF price logs.

![Data](https://img.shields.io/badge/data-Yahoo%20Finance-1f5fd1) ![Python](https://img.shields.io/badge/python-3.9%2B-0e8a6d) ![No build step](https://img.shields.io/badge/build-none-5f6775)

## Tracked companies

| # | Company | NSE code | Focus |
|---|---------|----------|-------|
| 01 | Hindustan Aeronautics | `HAL` | Fighter aircraft, helicopters, engines, MRO |
| 02 | Bharat Electronics | `BEL` | Radars, missile electronics, C4I, electronic warfare |
| 03 | Bharat Dynamics | `BDL` | Missiles, torpedoes, countermeasures |
| 04 | Mazagon Dock Shipbuilders | `MAZDOCK` | Submarines, destroyers, stealth frigates |
| 05 | Cochin Shipyard | `COCHINSHIP` | Aircraft carrier, ASW vessels, ship repair |

The universe is deliberately limited to **pure-play listed defence PSUs**. Diversified conglomerates such as L&T are excluded even though they have large defence divisions.

## Quick start

Double-click **`start.bat`**, or run:

```bash
python server.py
```

The dashboard opens at <http://127.0.0.1:8000>. Stop it with `Ctrl+C`.

Requirements: **Python 3.9+** (already on most systems), and an internet connection for live quotes. No `npm`, build step or API key is needed. PostgreSQL is optional: without `DATABASE_URL` the price recorder stores JSON files under `data/`; to store stock changes in PostgreSQL, run `pip install -r requirements.txt` (installs the `psycopg` driver) and set `DATABASE_URL` — see [PostgreSQL storage](#postgresql-storage).

### Why a local server?

Yahoo Finance does not send CORS headers, so a browser cannot call it directly from a static page. `server.py` is a small, read-only proxy (Python standard library only) that serves the site and fetches quotes server-side. It binds to `127.0.0.1` only and never exposes credentials.

You can also open `index.html` directly. The page then tries a server on ports 8000/8001 and otherwise falls back to the bundled snapshot in `assets/snapshot.js`.

## Deploy on Render (via GitHub)

The repo ships a `render.yaml` Blueprint, so Render can create the service with no manual configuration.

1. **Push the project to GitHub** (from this folder):

   ```bash
   git init
   git add .
   git commit -m "Defence Watch dashboard"
   git branch -M main
   git remote add origin https://github.com/<you>/<repo>.git
   git push -u origin main
   ```

2. **Create the service on Render**: sign in at <https://dashboard.render.com>, click **New → Blueprint**, connect GitHub, and pick the repo. Render detects `render.yaml` and shows the `defensestock` web service plus the `defensestock-db` PostgreSQL database. Click **Apply**.

   Prefer manual setup? Choose **New → Web Service** and use:
   - Runtime: **Python**
   - Build command: `pip install -r requirements.txt`
   - Start command: `python server.py`
   - Health check path: `/api/health`

   Then create a PostgreSQL instance (**New → Postgres**) and add its **Internal Database URL** as a `DATABASE_URL` environment variable on the web service (see [PostgreSQL storage](#postgresql-storage)).

3. Wait for the build to finish and open the URL shown in the Render dashboard. This project's live deployment is at **<https://defensestock-1.onrender.com>**. Render derives the `onrender.com` subdomain from the service name and appends a suffix such as `-1` when the plain name is already taken, so always use the exact URL from the dashboard.

`server.py` reads Render's `PORT` environment variable, binds to `0.0.0.0` automatically, skips the browser auto-open, and answers health checks at `/api/health`. Every push to `main` triggers a redeploy.

**Free plan notes:** the instance sleeps after 15 minutes without traffic, so the first visit can take ~30–60 seconds to wake. The workflow in `.github/workflows/keepalive.yml` pings `/api/health` every 10 minutes to keep the free service awake (disable it in GitHub Actions if you move to a paid instance). The region is set to Singapore for the lowest latency from India. While a free instance is asleep the background recorder does not run; when it starts again it rebuilds any missing sessions and their PDFs from 1-minute intraday bars (see below).

### PostgreSQL storage

The daily price logs, every observed stock price change and the generated PDF reports can be stored in PostgreSQL instead of the local `data/` folder:

- Set `DATABASE_URL` (or `DEFENCE_WATCH_DATABASE_URL`) to a PostgreSQL connection string. Render Blueprints wire this automatically from the `defensestock-db` database in `render.yaml`; for manual or external databases (Neon, Supabase, a local PostgreSQL server, etc.) paste your own URL. Both `postgres://` and `postgresql://` URLs work.
- On first start the server creates the schema automatically (`CREATE TABLE IF NOT EXISTS`):
  - `stock_changes` — one row per observed price change: `trade_date`, `ts_ms`, `changed_at`, `symbol`, `code`, `price`, `prev_price`, generated `change_amount` and `change_pct`, and `source` (`live` or `backfill`). Unique on `(trade_date, symbol, ts_ms)`.
  - `price_log_days` — one row per trading day with the poll interval, previous close, per-symbol baseline/last price and recorded coverage intervals.
  - `price_log_reports` — generated daily PDF bytes and report metadata.
- No `DATABASE_URL`? The app keeps working exactly as before with local JSON files under `data/`. If a configured database is unreachable at startup, the error is logged (with any password redacted) and the server falls back to local files so the dashboard stays up.
- Check which backend is active: `GET /api/health` and `GET /api/reports` include `"storage": "postgres"` or `"storage": "files"`.

Example query for today's stored changes:

```sql
SELECT changed_at, symbol, price, prev_price, change_amount, change_pct, source
FROM stock_changes
WHERE trade_date = CURRENT_DATE
ORDER BY ts_ms, symbol;
```

**Render free PostgreSQL caveat:** free Render Postgres databases expire 30 days after creation (and a workspace can have only one free database). For durable history, use a paid Render database or an external PostgreSQL URL. If Render's free database is not available in your workspace, remove the `databases:` block and `DATABASE_URL` from `render.yaml` and set the variable manually from your own database.

## Features

- **Live quotes** for all five stocks, refreshed every 30 seconds (pauses when the tab is hidden).
- **Session overview** shows the equal-weight daily change and an intraday trend using timestamps shared by all included stocks. Select the top gainer or loser to open its details. Missing quotes are excluded from the summary on partial refreshes.
- **Watchlist** shows daily and 52-week price positions, volume and intraday trends. Sort by company, price, daily percentage change or volume. On small screens use the sort menu and open a stock for the full statistics.
- **Detail drawer**: interactive 1D / 5D / 1M / 3M / 6M / 1Y charts with crosshair tooltips, previous close, day and 52-week ranges, volume and range position, a short company profile, recent news for that company, and links to NSE and Yahoo Finance.
- **Favourites and CSV** let you star companies in this browser and export the visible rows in their current order, with UTC market timestamps and feed status. The comparison chart and session overview stay independent of the watchlist filter.
- **Relative performance** measures the percentage return from the first available price for each company over 1D, 5D, 1M, 3M, 6M or 1Y. The watchlist uses the previous close for the daily change. Select a symbol below the chart to toggle it, or select the last visible symbol to show all again.
- **Recent company news**: latest headlines for all five tracked companies via Google News RSS (with Bing News RSS and Yahoo Finance RSS fallbacks), shown in a filterable **Recent news** section on the main page (`All`, `HAL`, `BEL`, `BDL`, `MAZDOCK`, `COCHINSHIP`) and inside each company's detail drawer, with publisher names, IST relative timestamps, expandable lists and direct external article links. Cached server-side for 10 minutes with a 6-hour stale fallback.
- **Price log sidebar**: every observed price change is timestamped `HH:MM:SS` (IST) with the stock, new price and move, recorded on each refresh while the page is open. Open it from the **Price log** button in the top bar; filter by company, clear with two-step confirmation, and keep the last 500 entries in browser storage.
- **Server-side price recorder**: `server.py` polls live quotes for all five stocks every 5 seconds while NSE is open (09:15–15:30 IST, weekdays), independently of any browser tab. Each observed price change is stored in PostgreSQL (when `DATABASE_URL` is set) or under `data/logs/YYYY-MM-DD.json` otherwise. Every 5 minutes, and at the close, uncovered minutes are reconciled against Yahoo Finance 1-minute bars so no part of the session is left unrecorded; a missing start-up day fills the earlier minutes the same way.
- **Daily PDF price log + Reports sidebar**: once the market closes (15:30 IST, plus a short settle delay) the server builds a PDF containing every recorded price change for all five stocks — summary table, per-stock log tables (time, price, change, change %) and method notes — and stores it in PostgreSQL (or under `data/reports/` without a database). Open the **Reports** button in the top bar to see today's recorder status, per-stock change counts and every saved report, with **View PDF** and **Download** actions. Previous weekdays without a stored report (up to 5) are backfilled on start-up; exchange holidays with no data are skipped.
- **Next-minute price forecast + Forecast sidebar**: a dependency-free ridge-regression model trains server-side on the last 30 days of 1-minute Yahoo Finance OHLCV bars for each stock — the provider's limit for 1-minute history, fetched in 8-day chunks so every available session is used (about 29–30 sessions and ~7,000 bars per stock). It predicts the next 1-minute return from 18 intraday features (short-horizon returns, moving-average gaps, realised volatility, range position, bar shape, relative volume, session return and time of day). Open **Forecast** in the top bar for each stock's latest price, predicted next-minute price, expected direction and change, an approximate ±MAE error band, plus honest chronological holdout metrics (MAE, naive-baseline MAE, directional accuracy and test sample count). Forecasts refresh every 30 seconds while open; this is an experimental signal, not investment advice.
- **Market clock**: IST time and NSE session status (pre-open, open, closed).
- **Graceful offline mode**: if the feed is unavailable, the last generated snapshot is shown with a clear warning instead of stale data masquerading as live. The Reports sidebar shows a clear "Server offline" state when the report API cannot be reached.
- **Light and dark themes** follow the operating system until you select a theme in the top bar. Your preference is stored in this browser.
- **Typography**: self-hosted Inter variable font (SIL Open Font License) with tabular figures; no external requests, no third-party JavaScript.
- Responsive layout, keyboard-accessible watchlist, drawer, log sidebar, reports sidebar and forecast sidebar with focus trapping, reduced-motion support and no tracking.

## How it works

```
Browser ──> http://127.0.0.1:8000
              ├── /                    static site (index.html, assets/)
              ├── /api/quotes          server-side proxy ──> Yahoo Finance (NSE)
              ├── /api/news            server-side proxy ──> Google News / Bing / Yahoo RSS
              ├── /api/predict         next-minute ridge-regression forecasts
              ├── /api/reports         daily PDF archive + recorder status
              └── /api/reports/<date>.pdf   view or download a saved PDF

Recorder thread ──> Yahoo Finance (5s snapshot poll, 1m bars for gap fill)
                └──> PostgreSQL (DATABASE_URL): stock_changes + price_log_reports
                     else data/logs/YYYY-MM-DD.json + data/reports/price-log-YYYY-MM-DD.pdf
```

Quotes are cached server-side for 25 seconds and per chart range. If Yahoo fails, the server may serve cached values for up to 15 minutes and flags the response as `stale`.

### Price recorder and daily PDFs

- **When it records:** the background thread wakes every 5 seconds. It polls one Yahoo snapshot request for all five symbols between 09:15 and 15:30 IST on weekdays. The first price seen seeds the baseline silently; a change is logged only when the price differs from the last observed price by more than ₹0.001. Quotes whose market timestamp is outside today's session (holidays, stale prints) are ignored.
- **How gaps are covered:** live polling can miss minutes if the machine sleeps, the network drops or the process restarts. Every 5 minutes during the session, at the close and on start-up, each stock's session is reconciled against Yahoo 1-minute intraday bars: minutes not covered by live samples are inserted from the official 1-minute closes, and each entry's previous price is normalised to the prior row. This keeps the PDF complete even when live polling was interrupted; a full 5-second session is ~23,700 rows (roughly 580 PDF pages).
- **Close trigger:** 20 seconds after 15:30 IST the day's log is reconciled, the PDF and its metadata are written atomically, and the day is settled. On failure the server retries every 30 seconds. A weekday with no intraday data (exchange holiday) is skipped without creating an empty report.
- **Backfill:** on start-up, any of the previous 5 weekdays without a stored report is rebuilt from 1-minute bars; the current day is filled up to "now" if the server starts mid-session, and closed after 15:30 if it starts later.
- **Storage:** with `DATABASE_URL` set, every observed change is a row in `stock_changes`, day state lives in `price_log_days` and PDF bytes + metadata live in `price_log_reports` (see [PostgreSQL storage](#postgresql-storage)). Without it, `data/logs/YYYY-MM-DD.json` (raw recorded entries) and `data/reports/price-log-YYYY-MM-DD.pdf` plus `.json` metadata are used. `data/` is gitignored and never served as static files; reports are only exposed through `/api/reports/<date>.pdf` with strict date validation. Set `DEFENCE_WATCH_DATA` to store fallback files elsewhere.
- **PDF generation:** pure Python standard library (`report_pdf.py`) — no new pip dependencies for PDFs. Streams are compressed with zlib; pages carry running headers, summary table, per-stock tables with continued headers, method notes and page-number footers.
- **Cloud hosting caveat:** Render's free filesystem is ephemeral, so without a database history survives only for the life of the instance. With `DATABASE_URL` pointing at PostgreSQL, changes and reports survive restarts and redeploys. Note that Render's own free PostgreSQL databases expire after 30 days; without a database, after a restart the server rebuilds recent weekdays from 1-minute bars, and days older than the backfill window that were never downloaded are not kept.
- **Tuning:** `DW_POLL_SECONDS` (default 5), `DW_RECONCILE_SECONDS` (default 300), `DW_NO_RECORDER=1` or `--no-recorder` to disable recording.

### Reports API

`GET /api/reports` — recorder status, today's progress and the saved report list.

```json
{
  "ok": true,
  "now": "2026-12-17T20:47:38+05:30",
  "market": { "open": false, "status": "closed", "date": "2026-12-17" },
  "storage": "postgres",
  "today": { "date": "2026-12-17", "has_report": true, "total_changes": 1675, "counts": { "HAL.NS": 339, "...": 0 }, "last": { "HAL.NS": 5426.0 }, "backfilled": false },
  "recorder": { "running": true, "poll_seconds": 5, "reconcile_seconds": 300 },
  "reports": [
    { "date": "2026-12-17", "filename": "price-log-2026-12-17.pdf", "generated_at": "2026-12-17T20:46:15+05:30", "total_changes": 1675, "counts": { "...": 0 }, "closing_prices": { "...": 0 }, "poll_seconds": 5, "size_bytes": 87448, "backfilled": false }
  ]
}
```

`GET /api/reports/<YYYY-MM-DD>.pdf` — the PDF, inline by default; add `?download=1` for an attachment named `defence-watch-price-log-<date>.pdf`.

### API

`GET /api/health` — liveness check; includes `"storage": "postgres"` or `"files"`, e.g. `{"ok": true, "service": "defence-watch", "symbols": [...], "storage": "postgres"}`.

`GET /api/quotes?range=1d` — all five companies.

`GET /api/quotes?range=1mo&symbol=HAL.NS` — one company.

Supported ranges: `1d`, `5d`, `1mo`, `3mo`, `6mo`, `1y` (intervals are fixed server-side).

`GET /api/news` — latest headlines for all five companies (up to 12 per company, sorted newest-first).

`GET /api/news?symbol=HAL.NS&limit=6` — headlines for one company (`limit` clamped to `1–50`; add `refresh=1` to bypass the 10-minute cache after a 30-second cooldown).

`GET /api/predict` — next-minute forecasts for all five companies (cached server-side for 30 seconds).

`GET /api/predict?symbol=HAL.NS` — forecast for one company; add `refresh=1` to bypass the 30-second cache.

```json
{
  "ok": true,
  "horizon": "1 minute",
  "horizonSeconds": 60,
  "source": "Yahoo Finance · last 30 days of 1-minute OHLCV bars",
  "lookbackDays": 30,
  "chunkDays": 8,
  "dataNote": "Yahoo Finance caps 1-minute history at the last 30 days (max 8 days per request), so the model trains and tests on every available 1-minute session in that window.",
  "model": { "name": "Ridge regression", "version": "ridge-v2", "target": "Next-minute return", "featureCount": 18, "cacheSeconds": 30 },
  "predictions": {
    "HAL.NS": {
      "code": "HAL",
      "lastPrice": 5561.5,
      "lastBarAt": "2026-12-18T15:29:00+05:30",
      "predictedFor": "2026-12-18T15:30:00+05:30",
      "predictedPrice": 5561.31,
      "predictedChange": -0.19,
      "predictedChangePct": -0.003,
      "direction": "flat",
      "bandLow": 5558.97,
      "bandHigh": 5563.65,
      "sessions": 30,
      "metrics": { "mae": 2.34, "rmse": 3.59, "baselineMae": 2.35, "directionAccuracy": 0.5804, "samples": 6939, "trainSamples": 5898, "testSamples": 1041, "alpha": 30.0 }
    }
  }
}
```

### Next-minute forecast model

- **Target:** each stock's next 1-minute close, modelled as a return so one model adapts to every price level; the predicted return is applied to the latest live/last-traded price.
- **Data window:** the last 30 calendar days — Yahoo Finance does not serve 1-minute bars older than 30 days and caps each request at 8 days, so the server requests the window in 8-day chunks (with a small safety buffer inside the 30-day boundary) and merges them, using every available session (typically 29–30 sessions, ~6,900 samples per stock). Bars are split into contiguous intraday sessions so overnight gaps never leak into a sample. If one older chunk fails, the remaining chunks are still used; the sidebar shows the exact session count.
- **Features (18):** 1/2/3/5/10-minute returns, 5- and 10-minute moving-average gaps, 5- and 10-minute realised volatility, 10-minute range position and width, close position within the bar, bar range, volume versus 5- and 20-minute averages, session return and time-of-day sine/cosine.
- **Training:** ridge regression in pure Python (Gaussian elimination) with the Gram matrix computed once per fit and reused across the penalty grid. The penalty is chosen from a small grid on a validation slice (70–85% of samples), and metrics come from a strictly chronological holdout (last 15% of bars, ~1,040 samples per stock, never used when selecting the penalty). The deployed model is then refit on all samples.
- **Honesty:** the sidebar shows holdout MAE, naive-baseline MAE (always predicting zero return), directional accuracy and the test sample count, so it is easy to see how little edge a 1-minute model has. Predictions are cached for 30 seconds and are not investment advice.

```json
{
  "ok": true,
  "source": "Yahoo Finance",
  "range": "1d",
  "fetchedAt": "2026-12-15T18:09:00+00:00",
  "quotes": {
    "HAL.NS": {
      "meta": { "price": 5509.5, "previousClose": 5490.5, "changePct": 0.35, "...": "..." },
      "series": { "1d": [[1797306300000, 5457.0], "..."] }
    }
  }
}
```

## Offline snapshot

`assets/snapshot.js` is a generated fallback covering all chart ranges. Refresh it with:

```bash
python tools/build_snapshot.py
```

This writes the current data and timestamp into `assets/snapshot.js`. The UI labels the date whenever snapshot data is used.

## Project structure

```
.
├── index.html               # page shell
├── assets/
│   ├── styles.css           # light/dark design system
│   ├── app.js               # data loading, watchlist, charts, detail drawer, price log & reports
│   ├── snapshot.js          # generated offline fallback (do not edit)
│   └── fonts/               # Inter variable font + OFL licence
├── server.py                # static server + Yahoo/news proxy + reports API + recorder host
├── news_feed.py             # RSS news fetcher, parser, deduplicator and cache
├── price_log.py             # background recorder, 1-minute bar gap fill, file report store
├── postgres_store.py        # PostgreSQL-backed price log, stock_changes table + PDF reports
├── report_pdf.py            # dependency-free PDF generator for daily price logs
├── data/                    # fallback runtime logs & PDFs (gitignored, created automatically)
├── start.bat                # Windows launcher
├── render.yaml              # Render Blueprint (web service + PostgreSQL database)
├── requirements.txt         # psycopg driver (only used when DATABASE_URL is set)
├── tools/
│   └── build_snapshot.py    # regenerates the offline snapshot
├── README.md
└── .gitignore
```

## Notes and limitations

- NSE quotes via Yahoo Finance **may be delayed by up to 15 minutes**. This is not a real-time trading terminal.
- The server recorder logs the snapshot price it observes every 5 seconds (plus 1-minute bar closes for any uncovered minutes). It captures every polled price change, but a move that happens and reverses entirely between two polls is not observable from the feed; open, high, low and volume are not logged.
- The PDF can be very large on a full session (hundreds of pages) because every recorded change is included, as requested. Generation takes about 1–2 seconds on a typical budget machine.
- Browser price log entries (the **Price log** sidebar) and server recorder entries (the **Reports** sidebar) are separate: the browser log only knows about refreshes while that tab is open, while the server log and PDFs come from the always-on background thread.
- Market status follows NSE trading hours (09:15–15:30 IST, weekdays) and **does not account for exchange holidays**.
- The dashboard is for information only and is **not investment advice**.
- The five companies are chosen for pure-play defence exposure, not as a recommendation.
- Numbers are displayed with Indian digit grouping (lakh/crore).
- On cloud hosts (including Render's free plan), Yahoo Finance may rate-limit or briefly refuse requests from the data-center IP. The server then serves its cache, and the page falls back to the saved snapshot rather than showing invented prices.

## Adding or changing companies

1. Add the company to `COMPANIES` in `assets/app.js`.
2. Add its Yahoo symbol to `SYMBOLS` in `server.py` and `price_log.py` (the recorder drives its own symbol list), and add its news query entry to `COMPANIES` in `news_feed.py`.
3. Regenerate `assets/snapshot.js` with `python tools/build_snapshot.py`.
4. Update the summary copy and sector tags as needed.

## Troubleshooting

- **"Feed offline" / saved snapshot**: make sure `start.bat` (or `python server.py`) is running, then press **Refresh**.
- **Port already in use**: the server automatically tries the next 11 ports; check the URL printed in the console.
- **Python not found**: install it from <https://www.python.org/downloads/> and tick "Add python.exe to PATH".
- **Yahoo returns errors**: wait a minute and retry; the server falls back to its cache where possible.

Built as a self-contained local dashboard — no accounts, no build tooling, no third-party JavaScript.
