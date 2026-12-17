# Defence Watch

A stock dashboard for five of India's largest listed defence companies, with live NSE prices, intraday sparklines, session stats and relative-performance charts.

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

Requirements: **Python 3.9+** (already on most systems), and an internet connection for live quotes. No `npm`, build step or API key is needed.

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

2. **Create the service on Render**: sign in at <https://dashboard.render.com>, click **New → Blueprint**, connect GitHub, and pick the repo. Render detects `render.yaml` and shows the `defence-watch` web service. Click **Apply**.

   Prefer manual setup? Choose **New → Web Service** and use:
   - Runtime: **Python**
   - Build command: `pip install -r requirements.txt`
   - Start command: `python server.py`
   - Health check path: `/api/health`

3. Wait for the build to finish and open the `https://<service>.onrender.com` URL.

`server.py` reads Render's `PORT` environment variable, binds to `0.0.0.0` automatically, skips the browser auto-open, and answers health checks at `/api/health`. Every push to `main` triggers a redeploy.

**Free plan notes:** the instance sleeps after 15 minutes without traffic, so the first visit can take ~30–60 seconds to wake. The region is set to Singapore for the lowest latency from India.

## Features

- **Live quotes** for all five stocks, refreshed every 30 seconds (pauses when the tab is hidden).
- **Session summary**: equal-weight average move, advance/decline breadth, top gainer and loser.
- **Watchlist table**: company, price, 1-day change, intraday sparkline, day range, 52-week range and volume; collapses to a compact list on mobile.
- **Detail drawer**: interactive 1D / 5D / 1M / 3M / 6M / 1Y charts with crosshair tooltips, previous close, day and 52-week ranges, volume and range position, plus a short company profile and links to NSE and Yahoo Finance.
- **Relative performance**: all five companies indexed to 100 over 1M / 3M / 6M / 1Y, with a multi-stock hover tooltip.
- **Price log sidebar**: every observed price change is timestamped `HH:MM:SS` (IST) with the stock, new price and move, recorded on each refresh while the page is open. Open it from the **Price log** button in the top bar; filter by company, clear with two-step confirmation, and keep the last 500 entries in browser storage.
- **Market clock**: IST time and NSE session status (pre-open, open, closed).
- **Graceful offline mode**: if the feed is unavailable, the last generated snapshot is shown with a clear warning instead of stale data masquerading as live.
- **Light and dark themes**: light editorial default with a neutral charcoal dark mode that follows the operating system (`prefers-color-scheme`); charts use theme-tuned palettes.
- **Typography**: self-hosted Inter variable font (SIL Open Font License) with tabular figures; no external requests, no third-party JavaScript.
- Responsive layout, keyboard-accessible watchlist, drawer and log sidebar with focus trapping, reduced-motion support and no tracking.

## How it works

```
Browser ──> http://127.0.0.1:8000
              ├── /                static site (index.html, assets/)
              └── /api/quotes      server-side proxy ──> Yahoo Finance (NSE)
```

Quotes are cached server-side for 25 seconds and per chart range. If Yahoo fails, the server may serve cached values for up to 15 minutes and flags the response as `stale`.

### API

`GET /api/health` — liveness check.

`GET /api/quotes?range=1d` — all five companies.

`GET /api/quotes?range=1mo&symbol=HAL.NS` — one company.

Supported ranges: `1d`, `5d`, `1mo`, `3mo`, `6mo`, `1y` (intervals are fixed server-side).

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
│   ├── app.js               # data loading, watchlist, charts, detail drawer
│   ├── snapshot.js          # generated offline fallback (do not edit)
│   └── fonts/               # Inter variable font + OFL licence
├── server.py                # static server + Yahoo Finance proxy
├── start.bat                # Windows launcher
├── render.yaml              # Render Blueprint (one-click deploy)
├── requirements.txt         # no third-party packages (Render build step)
├── tools/
│   └── build_snapshot.py    # regenerates the offline snapshot
├── README.md
└── .gitignore
```

## Notes and limitations

- NSE quotes via Yahoo Finance **may be delayed by up to 15 minutes**. This is not a real-time trading terminal.
- Market status follows NSE trading hours (09:15–15:30 IST, weekdays) and **does not account for exchange holidays**.
- The dashboard is for information only and is **not investment advice**.
- The five companies are chosen for pure-play defence exposure, not as a recommendation.
- Numbers are displayed with Indian digit grouping (lakh/crore).
- On cloud hosts (including Render's free plan), Yahoo Finance may rate-limit or briefly refuse requests from the data-center IP. The server then serves its cache, and the page falls back to the saved snapshot rather than showing invented prices.

## Adding or changing companies

1. Add the company to `COMPANIES` in `assets/app.js`.
2. Add its Yahoo symbol to `SYMBOLS` in `server.py`.
3. Regenerate `assets/snapshot.js` with `python tools/build_snapshot.py`.
4. Update the summary copy and sector tags as needed.

## Troubleshooting

- **"Feed offline" / saved snapshot**: make sure `start.bat` (or `python server.py`) is running, then press **Retry**.
- **Port already in use**: the server automatically tries the next 11 ports; check the URL printed in the console.
- **Python not found**: install it from <https://www.python.org/downloads/> and tick "Add python.exe to PATH".
- **Yahoo returns errors**: wait a minute and retry; the server falls back to its cache where possible.

Built as a self-contained local dashboard — no accounts, no build tooling, no third-party JavaScript.
