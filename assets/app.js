/* ==========================================================================
   Defence Watch — client application
   Static site, live NSE quotes via the bundled local proxy (server.py).
   ========================================================================== */

(() => {
  "use strict";

  /* ------------------------------------------------------------------------
     Universe
     ------------------------------------------------------------------------ */

  const COMPANIES = [
    {
      symbol: "HAL.NS",
      code: "HAL",
      name: "Hindustan Aeronautics",
      shortName: "HAL",
      sector: "Aerospace",
      colorIndex: 0,
      desc: "India's largest aerospace PSU, building fighter aircraft, helicopters and aero engines, and sustaining the air force fleet through overhaul and MRO.",
      focus: ["Tejas Mk1A", "Dhruv & Prachand", "Engines & MRO"],
    },
    {
      symbol: "BEL.NS",
      code: "BEL",
      name: "Bharat Electronics",
      shortName: "BEL",
      sector: "Defence electronics",
      colorIndex: 1,
      desc: "India's defence electronics house, supplying radars, missile electronics, communication networks and electronic warfare systems to the armed forces.",
      focus: ["Radars & EW", "Missile electronics", "C4I networks"],
    },
    {
      symbol: "BDL.NS",
      code: "BDL",
      name: "Bharat Dynamics",
      shortName: "BDL",
      sector: "Guided weapons",
      colorIndex: 2,
      desc: "A guided-weapons specialist producing missiles, torpedoes and countermeasure systems, with a growing line of export orders.",
      focus: ["Akash & Astra", "Torpedoes", "Exports"],
    },
    {
      symbol: "MAZDOCK.NS",
      code: "MAZDOCK",
      name: "Mazagon Dock",
      shortName: "Mazagon Dock",
      sector: "Shipbuilding",
      colorIndex: 3,
      desc: "Mumbai-based warship and submarine builder, delivering destroyers, stealth frigates and Scorpene-class submarines to the Indian Navy.",
      focus: ["Scorpene subs", "P-17A frigates", "Destroyers"],
    },
    {
      symbol: "COCHINSHIP.NS",
      code: "COCHINSHIP",
      name: "Cochin Shipyard",
      shortName: "Cochin Shipyard",
      sector: "Shipbuilding",
      colorIndex: 4,
      desc: "Kochi-based shipbuilder and repair yard that built India's aircraft carrier INS Vikrant and services naval and commercial fleets.",
      focus: ["INS Vikrant", "ASW vessels", "Ship repair"],
    },
  ];

  const COMPANY_BY_SYMBOL = new Map(COMPANIES.map((c) => [c.symbol, c]));

  // Chart line colours, tuned separately for the light and dark themes.
  const CHART_PALETTES = {
    light: ["#1f5fd1", "#0e8a6d", "#b86a0b", "#7048c9", "#c23a5c"],
    dark: ["#6b9bf2", "#34b892", "#e0a33e", "#a583ec", "#e56b88"],
  };
  const darkQuery = window.matchMedia ? window.matchMedia("(prefers-color-scheme: dark)") : null;

  function chartPalette() {
    return darkQuery && darkQuery.matches ? CHART_PALETTES.dark : CHART_PALETTES.light;
  }

  function chartColor(selected) {
    return chartPalette()[selected.colorIndex % 5];
  }

  const RANGE_LABELS = { "1d": "1D", "5d": "5D", "1mo": "1M", "3mo": "3M", "6mo": "6M", "1y": "1Y" };
  const REFRESH_MS = 30000;
  const NEWS_REFRESH_MS = 10 * 60 * 1000;
  const NEWS_PREVIEW_ALL = 10;
  const NEWS_PREVIEW_COMPANY = 6;
  const NEWS_DRAWER_PREVIEW = 4;
  const IST = "Asia/Kolkata";
  const LOG_KEY = "defence-watch:price-log:v1";
  const LOG_LIMIT = 500;

  const state = {
    mode: "loading", // loading | live | stale | snapshot | error
    quotes: {}, // symbol -> { meta, series: { range: points } }
    rangeCache: {}, // range -> { quotes: { symbol: { meta, points } }, at, fallback }
    compareRange: "1mo",
    compareSeries: [],
    activeSymbol: null,
    activeRange: "1d",
    lastLiveAt: null,
    lastAttemptAt: 0,
    snapshotAt: null,
    loading: false,
    modalReturnFocus: null,
    log: [], // newest first: { t, symbol, code, price, prev }
    logFilter: "all",
    logReturnFocus: null,
    observed: {}, // symbol -> { price, live } for change detection
    reportsData: null, // last /api/reports payload
    reportsError: null,
    reportsLoading: false,
    reportsToken: 0,
    reportsReturnFocus: null,
    reportsTimer: 0,
    newsArticles: [], // newest-first articles from /api/news
    newsSource: "",
    newsFetchedAt: null,
    newsAttemptAt: 0,
    newsStale: false,
    newsFilter: "all",
    newsExpanded: false,
    newsLoading: false,
    newsError: null,
    newsToken: 0,
    modalNewsExpanded: false,
  };

  const els = {};
  const rowEls = {};
  let compareToken = 0;
  let chartUid = 0;
  let activeApiBase = "http://127.0.0.1:8000";

  /* ------------------------------------------------------------------------
     Formatting
     ------------------------------------------------------------------------ */

  const nf2 = new Intl.NumberFormat("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  const nf0 = new Intl.NumberFormat("en-IN", { maximumFractionDigits: 0 });
  const timeFmt = new Intl.DateTimeFormat("en-GB", { timeZone: IST, hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
  const clockFmt = new Intl.DateTimeFormat("en-GB", { timeZone: IST, hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23" });
  const dateFmt = new Intl.DateTimeFormat("en-IN", { timeZone: IST, day: "2-digit", month: "short", year: "numeric" });
  const dateShortFmt = new Intl.DateTimeFormat("en-IN", { timeZone: IST, day: "2-digit", month: "short" });
  const monthYearFmt = new Intl.DateTimeFormat("en-IN", { timeZone: IST, month: "short", year: "2-digit" });
  const dayKeyFmt = new Intl.DateTimeFormat("en-CA", { timeZone: IST, year: "numeric", month: "2-digit", day: "2-digit" });
  const reportDateFmt = new Intl.DateTimeFormat("en-IN", { timeZone: IST, weekday: "short", day: "2-digit", month: "short", year: "numeric" });

  const clamp = (v, min, max) => Math.min(max, Math.max(min, v));
  const nearZero = (v) => (Math.abs(v) < 0.005 ? 0 : v);

  function fmtPrice(value) {
    return value == null || !isFinite(value) ? "—" : "₹" + nf2.format(value);
  }

  function fmtChange(value) {
    if (value == null || !isFinite(value)) return "—";
    const v = nearZero(value);
    return (v > 0 ? "+" : "") + nf2.format(v);
  }

  function fmtPct(value) {
    if (value == null || !isFinite(value)) return "—";
    const v = nearZero(value);
    return (v > 0 ? "+" : "") + nf2.format(v) + "%";
  }

  function fmtVol(value) {
    if (value == null || !isFinite(value)) return "—";
    if (value >= 1e7) return (value / 1e7).toFixed(2).replace(/\.?0+$/, "") + " Cr";
    if (value >= 1e5) return (value / 1e5).toFixed(2).replace(/\.?0+$/, "") + " L";
    if (value >= 1e3) return (value / 1e3).toFixed(1).replace(/\.0$/, "") + " K";
    return nf0.format(value);
  }

  function fmt52(low, high) {
    if (low == null || high == null) return "—";
    return `₹${nf0.format(low)} – ${nf0.format(high)}`;
  }

  function signClass(value) {
    if (value == null || !isFinite(value) || Math.abs(value) < 0.005) return "flat";
    return value > 0 ? "up" : "down";
  }

  function timeAgo(ms) {
    if (!ms) return "—";
    const seconds = Math.max(0, Math.round((Date.now() - ms) / 1000));
    if (seconds < 5) return "just now";
    if (seconds < 60) return `${seconds}s ago`;
    const minutes = Math.floor(seconds / 60);
    if (minutes < 60) return `${minutes}m ago`;
    return `${Math.floor(minutes / 60)}h ago`;
  }

  function fmtStamp(iso) {
    const date = new Date(iso);
    if (isNaN(date.getTime())) return "saved data";
    return `${dateFmt.format(date)}, ${timeFmt.format(date)} IST`;
  }

  function fmtMarketTime(seconds) {
    if (!seconds) return "—";
    return `${timeFmt.format(new Date(seconds * 1000))} IST`;
  }

  function tipTimeLabel(timestamp, range) {
    if (!timestamp) return "—";
    if (range === "1d") {
      return `${dateShortFmt.format(timestamp)} · ${timeFmt.format(timestamp)} IST`;
    }
    return dateFmt.format(timestamp);
  }

  function xAxisFormatter(range) {
    if (range === "1d") return (ts) => timeFmt.format(ts);
    if (range === "1y") return (ts) => monthYearFmt.format(ts);
    return (ts) => dateShortFmt.format(ts);
  }

  function axisPrice(value) {
    if (Math.abs(value) >= 1000) return "₹" + nf0.format(value);
    if (Math.abs(value) >= 100) return "₹" + value.toFixed(0);
    return "₹" + value.toFixed(1);
  }

  function niceTicks(min, max, count) {
    const span = max - min;
    if (!isFinite(span) || span <= 0) return [min];
    const rough = span / Math.max(1, count);
    const magnitude = Math.pow(10, Math.floor(Math.log10(rough)));
    const normalized = rough / magnitude;
    const step = (normalized <= 1 ? 1 : normalized <= 2 ? 2 : normalized <= 2.5 ? 2.5 : normalized <= 5 ? 5 : 10) * magnitude;
    const first = Math.ceil(min / step) * step;
    const ticks = [];
    for (let value = first; value <= max + step * 0.001 && ticks.length < 9; value += step) {
      ticks.push(value);
    }
    return ticks;
  }

  /* ------------------------------------------------------------------------
     DOM helpers
     ------------------------------------------------------------------------ */

  function svgNode(name, attrs = {}) {
    const node = document.createElementNS("http://www.w3.org/2000/svg", name);
    for (const [key, value] of Object.entries(attrs)) node.setAttribute(key, String(value));
    return node;
  }

  function cacheEls() {
    const ids = [
      "feedBadge", "feedBadgeText", "marketBadge", "marketBadgeText",
      "istClock", "refreshBtn", "updatedText", "feedNotice", "feedNoticeText", "retryBtn",
      "sumAvg", "sumAvgSub", "sumBreadth", "sumBreadthBar", "sumBreadthSub",
      "sumGain", "sumGainSub", "sumLoss", "sumLossSub",
      "cards", "compareTabs", "compareChart", "compareLegend", "compareHint", "footerUpdated",
      "modal", "modalClose", "modalTitle", "modalMeta", "modalDesc", "modalFocus",
      "modalPrice", "modalChip", "modalUpdated", "rangeTabs", "modalChart", "modalStats",
      "modalNse", "modalYahoo",
      "modalNewsMeta", "modalNewsList", "modalNewsEmpty", "modalNewsMore",
      "newsFilters", "newsRefreshBtn", "newsList", "newsEmpty", "newsFoot", "newsMeta", "newsMoreBtn",
      "logBtn", "logSidebar", "logClose", "logEyebrow", "logClear", "logFilters", "logList", "logEmpty",
      "reportsBtn", "reportsSidebar", "reportsClose", "reportsRefresh", "reportsHint", "reportsEyebrow",
      "reportsMarket", "reportsMarketText", "reportsTodayDate", "reportsTodayLine", "reportsCounts",
      "reportsList", "reportsListTitle", "reportsEmpty",
    ];
    for (const id of ids) els[id] = document.getElementById(id);
  }

  /* ------------------------------------------------------------------------
     Watchlist
     ------------------------------------------------------------------------ */

  function buildWatchlist() {
    const fragment = document.createDocumentFragment();

    COMPANIES.forEach((company) => {
      const row = document.createElement("article");
      row.className = "row";
      row.dataset.symbol = company.symbol;
      row.dataset.pending = "true";
      row.setAttribute("aria-busy", "true");

      row.innerHTML = `
        <div class="row__company">
          <button class="row__open" type="button">
            <span class="row__name"></span>
            <span class="row__meta">
              <span class="row__code">${company.code}</span>
              <span class="row__sector">${company.sector}</span>
            </span>
          </button>
        </div>
        <div class="cell cell--price"><span class="row__price">—</span></div>
        <div class="cell cell--change">
          <span class="change change--flat">—</span>
          <span class="row__abs">—</span>
        </div>
        <div class="cell cell--spark"><span class="spark-wrap"></span></div>
        <div class="cell cell--range">
          <span class="range"><span class="row__day-low">—</span><span class="range__sep">–</span><span class="row__day-high">—</span></span>
        </div>
        <div class="cell cell--w52"><span class="row__w52">—</span></div>
        <div class="cell cell--vol"><span class="row__vol">—</span></div>`;

      row.querySelector(".row__name").textContent = company.name;

      const open = () => openModal(company.symbol);
      row.addEventListener("click", open);
      row.querySelector(".row__open").addEventListener("click", (event) => {
        event.stopPropagation();
        open();
      });

      rowEls[company.symbol] = row;
      fragment.appendChild(row);
    });

    els.cards.appendChild(fragment);
  }

  function updateCards({ flash = false } = {}) {
    let logChanged = false;

    COMPANIES.forEach((company) => {
      const quote = state.quotes[company.symbol];
      const row = rowEls[company.symbol];
      if (!row || !quote || !quote.meta) return;

      const meta = quote.meta;
      const points = quote.series?.["1d"] || [];
      const lastPoint = points.length ? points[points.length - 1][1] : null;
      const price = meta.price ?? lastPoint;
      if (price == null) return;

      // Record a log entry whenever consecutive live observations disagree.
      const live = state.mode === "live" || state.mode === "stale";
      const previousObservation = state.observed[company.symbol];
      if (live && previousObservation?.live && Math.abs(price - previousObservation.price) > 0.001) {
        recordPriceChange(company, price, previousObservation.price);
        logChanged = true;
      }
      state.observed[company.symbol] = { price, live };

      const previous = meta.previousClose;
      const change = meta.change ?? (previous ? price - previous : null);
      const pct = meta.changePct ?? (change != null && previous ? (change / previous) * 100 : null);
      const tone = signClass(pct);

      const priceEl = row.querySelector(".row__price");
      const lastPrice = row.dataset.lastPrice ? Number(row.dataset.lastPrice) : null;
      priceEl.textContent = fmtPrice(price);

      if (flash && lastPrice != null && Math.abs(price - lastPrice) > 0.001 && !document.hidden) {
        priceEl.classList.remove("is-flash-up", "is-flash-down");
        void priceEl.offsetWidth;
        priceEl.classList.add(price > lastPrice ? "is-flash-up" : "is-flash-down");
        window.setTimeout(() => priceEl.classList.remove("is-flash-up", "is-flash-down"), 1200);
      }
      row.dataset.lastPrice = String(price);
      row.dataset.pending = "false";
      row.setAttribute("aria-busy", "false");

      const changeEl = row.querySelector(".change");
      changeEl.className = `change change--${tone}`;
      changeEl.textContent = fmtPct(pct);
      row.querySelector(".row__abs").textContent = fmtChange(change);

      const spark = row.querySelector(".spark-wrap");
      spark.className = `spark-wrap ${tone}`;
      spark.innerHTML = sparklineSvg(points);

      row.querySelector(".row__day-low").textContent = fmtPrice(meta.dayLow);
      row.querySelector(".row__day-high").textContent = fmtPrice(meta.dayHigh);
      row.querySelector(".row__w52").textContent = fmt52(meta.fiftyTwoWeekLow, meta.fiftyTwoWeekHigh);
      row.querySelector(".row__vol").textContent = fmtVol(meta.volume);
    });

    if (logChanged && !els.logSidebar.hidden) renderLog();
  }

  /* ------------------------------------------------------------------------
     Price log
     ------------------------------------------------------------------------ */

  function loadLog() {
    try {
      const raw = localStorage.getItem(LOG_KEY);
      if (!raw) return [];
      const parsed = JSON.parse(raw);
      if (!Array.isArray(parsed)) return [];
      return parsed
        .filter(
          (entry) =>
            entry &&
            Number.isFinite(entry.t) &&
            typeof entry.symbol === "string" &&
            Number.isFinite(entry.price) &&
            Number.isFinite(entry.prev)
        )
        .slice(0, LOG_LIMIT);
    } catch (error) {
      return [];
    }
  }

  function saveLog() {
    try {
      localStorage.setItem(LOG_KEY, JSON.stringify(state.log));
    } catch (error) {
      // Storage unavailable (private mode, quota) — keep the log in memory.
    }
  }

  function recordPriceChange(company, price, prev) {
    state.log.unshift({ t: Date.now(), symbol: company.symbol, code: company.code, price, prev });
    if (state.log.length > LOG_LIMIT) state.log.length = LOG_LIMIT;
    saveLog();
  }

  function logDayLabel(ms) {
    const key = dayKeyFmt.format(new Date(ms));
    const now = Date.now();
    if (key === dayKeyFmt.format(new Date(now))) return `Today · ${dateShortFmt.format(new Date(ms))}`;
    if (key === dayKeyFmt.format(new Date(now - 86400000))) return `Yesterday · ${dateShortFmt.format(new Date(ms))}`;
    return dateFmt.format(new Date(ms));
  }

  function buildLogFilters() {
    const filters = [{ key: "all", label: "All" }].concat(
      COMPANIES.map((company) => ({ key: company.symbol, label: company.code }))
    );
    const fragment = document.createDocumentFragment();
    for (const filter of filters) {
      const button = document.createElement("button");
      button.type = "button";
      button.className = "log__filter";
      button.dataset.filter = filter.key;
      button.textContent = filter.label;
      button.setAttribute("aria-pressed", String(state.logFilter === filter.key));
      fragment.appendChild(button);
    }
    els.logFilters.appendChild(fragment);
  }

  function renderLog() {
    const list = els.logList;
    const filter = state.logFilter;
    const entries = state.log.filter((entry) => filter === "all" || entry.symbol === filter);
    const count = state.log.length;

    els.logEyebrow.textContent = count ? `Activity · ${count} change${count === 1 ? "" : "s"}` : "Activity";
    els.logClear.disabled = count === 0;

    const scrollTop = list.scrollTop;
    list.innerHTML = "";

    if (!entries.length) {
      list.hidden = true;
      els.logEmpty.hidden = false;
      els.logEmpty.textContent = count
        ? "No price changes recorded for this company yet."
        : "No price changes recorded yet. Quotes are checked every 30 seconds; entries appear here when a price moves.";
      return;
    }

    list.hidden = false;
    els.logEmpty.hidden = true;

    const fragment = document.createDocumentFragment();
    let currentDay = null;

    for (const entry of entries) {
      const dayKey = dayKeyFmt.format(new Date(entry.t));
      if (dayKey !== currentDay) {
        currentDay = dayKey;
        const day = document.createElement("li");
        day.className = "log__day";
        day.textContent = logDayLabel(entry.t);
        fragment.appendChild(day);
      }

      const delta = entry.price - entry.prev;
      const pct = entry.prev ? (delta / entry.prev) * 100 : null;
      const stamp = `${dateFmt.format(new Date(entry.t))}, ${clockFmt.format(new Date(entry.t))} IST`;

      const item = document.createElement("li");
      item.className = "log__item";
      item.title = `${entry.code} · ${fmtPrice(entry.price)} · ${fmtChange(delta)} (${fmtPct(pct)}) · ${stamp}`;

      const time = document.createElement("span");
      time.className = "log__time";
      time.textContent = clockFmt.format(new Date(entry.t));

      const code = document.createElement("span");
      code.className = "log__code";
      code.textContent = entry.code;

      const price = document.createElement("span");
      price.className = "log__price";
      price.textContent = fmtPrice(entry.price);

      const move = document.createElement("span");
      move.className = "log__delta " + signClass(delta);
      move.textContent = fmtChange(delta);

      item.append(time, code, price, move);
      fragment.appendChild(item);
    }

    list.appendChild(fragment);

    // Stay at the top to follow the newest entries; otherwise keep the reader's place.
    list.scrollTop = scrollTop < 24 ? 0 : scrollTop;
  }

  function openLog() {
    if (!els.logSidebar.hidden) return;
    const active = document.activeElement;
    state.logReturnFocus = active && active !== document.body ? active : null;
    renderLog();
    els.logSidebar.hidden = false;
    document.body.classList.add("log-open");
    els.logBtn.setAttribute("aria-expanded", "true");
    els.logClose.focus({ preventScroll: true });
  }

  function closeLog() {
    if (els.logSidebar.hidden) return;
    els.logSidebar.hidden = true;
    document.body.classList.remove("log-open");
    els.logBtn.setAttribute("aria-expanded", "false");
    const focus = state.logReturnFocus;
    state.logReturnFocus = null;
    if (focus && focus.isConnected && typeof focus.focus === "function") focus.focus({ preventScroll: true });
    else els.logBtn.focus({ preventScroll: true });
  }

  /* ------------------------------------------------------------------------
     Reports (server-side daily PDF price logs)
     ------------------------------------------------------------------------ */

  const REPORTS_REFRESH_MS = 30000;

  function parseReportDate(dayStr) {
    return new Date(`${dayStr}T00:00:00+05:30`);
  }

  function fmtBytes(bytes) {
    if (bytes == null || !isFinite(bytes)) return "—";
    if (bytes >= 1048576) return (bytes / 1048576).toFixed(2) + " MB";
    if (bytes >= 1024) return Math.max(1, Math.round(bytes / 1024)) + " KB";
    return Math.round(bytes) + " B";
  }

  function reportUrl(meta, download) {
    const relative = location.protocol !== "http:" && location.protocol !== "https:";
    const base = relative ? activeApiBase : "";
    return `${base}/api/reports/${meta.date}.pdf${download ? "?download=1" : ""}`;
  }

  async function apiReports() {
    const path = "/api/reports";
    let lastError = new Error("Report API unreachable");
    for (const base of apiBases()) {
      const controller = new AbortController();
      const timer = window.setTimeout(() => controller.abort(), 12000);
      try {
        const response = await fetch(base + path, { cache: "no-store", signal: controller.signal });
        const data = await response.json().catch(() => null);
        if (!response.ok || !data || data.ok === false) {
          throw new Error((data && data.error) || `Report API returned ${response.status}`);
        }
        activeApiBase = base;
        return data;
      } catch (error) {
        lastError = error.name === "AbortError" ? new Error("Report API timed out") : error;
      } finally {
        window.clearTimeout(timer);
      }
    }
    throw lastError;
  }

  async function loadReports() {
    const token = ++state.reportsToken;
    state.reportsLoading = true;
    renderReports();
    try {
      const data = await apiReports();
      if (token !== state.reportsToken) return;
      state.reportsData = data;
      state.reportsError = null;
    } catch (error) {
      if (token !== state.reportsToken) return;
      state.reportsError = error.message || "Reports unavailable";
    }
    state.reportsLoading = false;
    renderReports();
  }

  function reportsTodayStatus(data) {
    const market = data.market || {};
    const today = data.today || {};
    const status = market.status || "closed";
    const labels = { open: "Market open", "pre-open": "Pre-open", weekend: "Weekend", closed: "Market closed" };
    const states = { open: "open", "pre-open": "pre", weekend: "closed", closed: "closed" };
    const total = today.total_changes || 0;
    const changes = `${nf0.format(total)} price change${total === 1 ? "" : "s"}`;
    let line;

    if (market.open) {
      line = total
        ? `${changes} logged today so far. The daily PDF is built right after the 15:30 IST close.`
        : "No price changes logged yet today — every move is recorded as it is polled.";
      if (today.backfilled && total) line += " Gaps are filled from 1-minute bars.";
    } else if (status === "pre-open") {
      line = "Market opens at 09:15 IST. Logging starts with the first tick and the PDF follows the 15:30 IST close.";
    } else if (status === "weekend") {
      line = "NSE is closed for the weekend. The next PDF is generated after the next trading day's 15:30 IST close.";
    } else if (today.has_report) {
      line = `${changes} recorded today — today's PDF is ready in Saved reports below.`;
    } else if (total) {
      line = `${changes} recorded today. Today's PDF is being finalised after the close.`;
    } else {
      line = "No trading data recorded today yet. A PDF is stored here after every 15:30 IST close.";
    }
    return { status, state: states[status] || "closed", label: labels[status] || "Market closed", line };
  }

  function renderReports() {
    const data = state.reportsData;
    const error = state.reportsError;
    const reports = (data && data.reports) || [];

    if (data && data.recorder && data.recorder.poll_seconds) {
      els.reportsHint.textContent = `Server-side recorder checks every ${data.recorder.poll_seconds}s while NSE is open. Daily PDF is saved after the 15:30 IST close.`;
    }
    els.reportsRefresh.disabled = state.reportsLoading;
    els.reportsEyebrow.textContent = reports.length
      ? `Daily archive · ${reports.length} report${reports.length === 1 ? "" : "s"}`
      : "Daily archive";

    // Today card
    els.reportsCounts.hidden = true;
    els.reportsCounts.innerHTML = "";
    if (error) {
      els.reportsMarket.dataset.state = "error";
      els.reportsMarketText.textContent = "Server offline";
      els.reportsTodayDate.textContent = "";
      els.reportsTodayLine.textContent = data
        ? "Can't refresh from the report server right now — showing the last loaded archive."
        : "Can't reach the report server. Start the dashboard with server.py to record price changes and build daily PDFs.";
    } else if (!data) {
      els.reportsMarket.dataset.state = "closed";
      els.reportsMarketText.textContent = "Checking…";
      els.reportsTodayDate.textContent = "";
      els.reportsTodayLine.textContent = "Checking the server recorder…";
    } else {
      const view = reportsTodayStatus(data);
      els.reportsMarket.dataset.state = view.state;
      els.reportsMarketText.textContent = view.label;
      const todayDate = parseReportDate(data.today.date);
      const isToday = data.today.date === dayKeyFmt.format(new Date());
      els.reportsTodayDate.textContent = (isToday ? "Today · " : "") + dateShortFmt.format(todayDate);
      els.reportsTodayLine.textContent = view.line;

      const counts = data.today.counts || {};
      const last = data.today.last || {};
      if ((data.today.total_changes || 0) > 0) {
        const fragment = document.createDocumentFragment();
        for (const company of COMPANIES) {
          const n = counts[company.symbol] || 0;
          const item = document.createElement("li");
          item.className = "reports__count";

          const code = document.createElement("span");
          code.className = "reports__count-code";
          code.textContent = company.code;

          const label = document.createElement("span");
          label.className = "reports__count-label";
          label.textContent = `${nf0.format(n)} change${n === 1 ? "" : "s"}`;

          const price = document.createElement("span");
          price.className = "reports__count-price";
          price.textContent = fmtPrice(last[company.symbol]);

          item.append(code, label, price);
          fragment.appendChild(item);
        }
        els.reportsCounts.appendChild(fragment);
        els.reportsCounts.hidden = false;
      }
    }

    // Saved reports list
    els.reportsListTitle.textContent = reports.length ? `Saved reports · ${reports.length}` : "Saved reports";
    els.reportsList.innerHTML = "";
    if (reports.length) {
      els.reportsEmpty.hidden = true;
      const fragment = document.createDocumentFragment();
      const todayKey = dayKeyFmt.format(new Date());
      for (const meta of reports) {
        const item = document.createElement("li");
        item.className = "report";

        const head = document.createElement("div");
        head.className = "report__head";
        const title = document.createElement("h3");
        title.className = "report__title";
        title.textContent = (meta.date === todayKey ? "Today · " : "") + reportDateFmt.format(parseReportDate(meta.date));
        const badge = document.createElement("span");
        badge.className = "report__badge";
        badge.textContent = "PDF";
        head.append(title, badge);

        const total = meta.total_changes || 0;
        const metaLine = document.createElement("p");
        metaLine.className = "report__meta";
        metaLine.textContent = `${nf0.format(total)} price change${total === 1 ? "" : "s"} · generated ${fmtStamp(meta.generated_at)} · ${fmtBytes(meta.size_bytes)}`;

        const counts = document.createElement("ul");
        counts.className = "report__counts";
        counts.setAttribute("aria-label", "Recorded changes per stock");
        for (const company of COMPANIES) {
          const n = (meta.counts && meta.counts[company.symbol]) || 0;
          const cell = document.createElement("li");
          cell.className = "report__count";
          cell.title = `${company.code}: ${nf0.format(n)} price change${n === 1 ? "" : "s"}`;
          const code = document.createElement("span");
          code.className = "report__count-code";
          code.textContent = company.code;
          const value = document.createElement("span");
          value.className = "report__count-value";
          value.textContent = nf0.format(n);
          cell.append(code, value);
          counts.appendChild(cell);
        }

        const actions = document.createElement("div");
        actions.className = "report__actions";
        const view = document.createElement("a");
        view.className = "report__btn";
        view.href = reportUrl(meta, false);
        view.target = "_blank";
        view.rel = "noopener";
        view.textContent = "View PDF";
        view.setAttribute("aria-label", `View PDF price log for ${meta.date}`);
        const download = document.createElement("a");
        download.className = "report__btn report__btn--primary";
        download.href = reportUrl(meta, true);
        download.download = `defence-watch-price-log-${meta.date}.pdf`;
        download.textContent = "Download";
        download.setAttribute("aria-label", `Download PDF price log for ${meta.date}`);
        actions.append(view, download);

        item.append(head, metaLine, counts, actions);
        fragment.appendChild(item);
      }
      els.reportsList.appendChild(fragment);
      return;
    }

    els.reportsEmpty.hidden = false;
    if (error) {
      els.reportsEmpty.textContent =
        "Reports are stored on the server. Start the dashboard with server.py to record price changes and generate daily PDFs.";
    } else if (data) {
      els.reportsEmpty.textContent =
        "No PDF reports stored yet. The first one is created automatically after the next NSE close at 15:30 IST and will appear here.";
    } else {
      els.reportsEmpty.hidden = true;
    }
  }

  function openReports() {
    if (!els.reportsSidebar.hidden) return;
    const active = document.activeElement;
    state.reportsReturnFocus = active && active !== document.body ? active : null;
    renderReports();
    els.reportsSidebar.hidden = false;
    document.body.classList.add("reports-open");
    els.reportsBtn.setAttribute("aria-expanded", "true");
    els.reportsClose.focus({ preventScroll: true });
    loadReports();
    window.clearInterval(state.reportsTimer);
    state.reportsTimer = window.setInterval(() => {
      if (!els.reportsSidebar.hidden) loadReports();
    }, REPORTS_REFRESH_MS);
  }

  function closeReports() {
    if (els.reportsSidebar.hidden) return;
    els.reportsSidebar.hidden = true;
    document.body.classList.remove("reports-open");
    els.reportsBtn.setAttribute("aria-expanded", "false");
    window.clearInterval(state.reportsTimer);
    state.reportsTimer = 0;
    state.reportsToken += 1;
    state.reportsLoading = false;
    const focus = state.reportsReturnFocus;
    state.reportsReturnFocus = null;
    if (focus && focus.isConnected && typeof focus.focus === "function") focus.focus({ preventScroll: true });
    else els.reportsBtn.focus({ preventScroll: true });
  }

  /* ------------------------------------------------------------------------
     Recent company news
     ------------------------------------------------------------------------ */

  function safeNewsUrl(raw) {
    if (typeof raw !== "string") return null;
    try {
      const parsed = new URL(raw);
      return parsed.protocol === "https:" || parsed.protocol === "http:" ? parsed.href : null;
    } catch (error) {
      return null;
    }
  }

  function newsDate(article) {
    if (article.publishedTs && Number.isFinite(article.publishedTs)) return new Date(article.publishedTs);
    if (article.publishedAt) {
      const date = new Date(article.publishedAt);
      if (!isNaN(date.getTime())) return date;
    }
    return null;
  }

  function newsTimeLabel(article) {
    const date = newsDate(article);
    if (!date) return "";
    const diffSec = Math.max(0, Math.round((Date.now() - date.getTime()) / 1000));
    if (diffSec < 60) return "just now";
    const mins = Math.floor(diffSec / 60);
    if (mins < 60) return `${mins}m ago`;
    const hours = Math.floor(mins / 60);
    if (hours < 24) return `${hours}h ago`;
    const days = Math.floor(hours / 24);
    if (days < 7) return `${days}d ago`;
    return dateShortFmt.format(date);
  }

  function newsStampTitle(article) {
    const date = newsDate(article);
    return date ? `${dateFmt.format(date)}, ${timeFmt.format(date)} IST` : "";
  }

  function buildNewsFilters() {
    const filters = [{ key: "all", label: "All" }].concat(
      COMPANIES.map((company) => ({ key: company.symbol, label: company.code }))
    );
    const fragment = document.createDocumentFragment();
    for (const filter of filters) {
      const button = document.createElement("button");
      button.type = "button";
      button.className = "news__filter";
      button.dataset.filter = filter.key;
      button.textContent = filter.label;
      button.setAttribute("aria-pressed", String(state.newsFilter === filter.key));
      fragment.appendChild(button);
    }
    els.newsFilters.appendChild(fragment);
  }

  async function apiNews(force = false) {
    const path = force ? "/api/news?refresh=1" : "/api/news";
    let lastError = new Error("News API unreachable");
    for (const base of apiBases()) {
      const controller = new AbortController();
      const timer = window.setTimeout(() => controller.abort(), 14000);
      try {
        const response = await fetch(base + path, { cache: "no-store", signal: controller.signal });
        const data = await response.json().catch(() => null);
        if (!response.ok || !data || data.ok === false) {
          throw new Error((data && data.error) || `News API returned ${response.status}`);
        }
        activeApiBase = base;
        return data;
      } catch (error) {
        lastError = error.name === "AbortError" ? new Error("News API timed out") : error;
      } finally {
        window.clearTimeout(timer);
      }
    }
    throw lastError;
  }

  async function loadNews({ force = false } = {}) {
    const token = ++state.newsToken;
    state.newsLoading = true;
    state.newsAttemptAt = Date.now();
    els.newsRefreshBtn.classList.add("is-loading");
    els.newsRefreshBtn.disabled = true;
    renderNews();
    renderModalNews();

    try {
      const data = await apiNews(force);
      if (token !== state.newsToken) return;
      state.newsArticles = Array.isArray(data.articles)
        ? data.articles.filter((article) => article && safeNewsUrl(article.url) && article.title)
        : [];
      state.newsSource = data.source || "Google News";
      const parsed = Date.parse(data.dataTime || data.fetchedAt);
      state.newsFetchedAt = Number.isFinite(parsed) ? parsed : Date.now();
      state.newsStale = Boolean(data.stale);
      state.newsError = null;
    } catch (error) {
      if (token !== state.newsToken) return;
      state.newsError = error.message || "News unavailable";
      console.warn("News feed error:", error);
    } finally {
      if (token === state.newsToken) {
        state.newsLoading = false;
        els.newsRefreshBtn.classList.remove("is-loading");
        els.newsRefreshBtn.disabled = false;
        renderNews();
        renderModalNews();
      }
    }
  }

  function renderNews() {
    const filter = state.newsFilter;
    const all = state.newsArticles;
    const filtered = filter === "all" ? all : all.filter((article) => article.symbol === filter);
    const previewLimit = filter === "all" ? NEWS_PREVIEW_ALL : NEWS_PREVIEW_COMPANY;
    const visible = state.newsExpanded ? filtered : filtered.slice(0, previewLimit);

    els.newsList.innerHTML = "";

    if (!visible.length) {
      els.newsList.hidden = true;
      els.newsFoot.hidden = true;
      els.newsEmpty.hidden = false;
      if (state.newsLoading && !all.length) {
        els.newsEmpty.textContent = "Loading latest company news…";
      } else if (state.newsError && !all.length) {
        els.newsEmpty.textContent =
          "Could not load recent news. Make sure server.py is running and reachable, then press Refresh.";
      } else if (all.length) {
        const selected = company(filter);
        els.newsEmpty.textContent = `No recent headlines found for ${selected ? selected.name : "this company"}.`;
      } else {
        els.newsEmpty.textContent = "No recent headlines available right now.";
      }
      return;
    }

    const fragment = document.createDocumentFragment();
    for (const article of visible) {
      const href = safeNewsUrl(article.url);
      if (!href) continue;

      const item = document.createElement("li");
      item.className = "news__item";

      const link = document.createElement("a");
      link.className = "news__link";
      link.href = href;
      link.target = "_blank";
      link.rel = "noopener noreferrer";

      const main = document.createElement("div");
      main.className = "news__main";

      const metaRow = document.createElement("div");
      metaRow.className = "news__meta-row";

      const code = document.createElement("span");
      code.className = "news__code";
      code.textContent = article.code || company(article.symbol)?.code || "";

      const source = document.createElement("span");
      source.className = "news__source";
      source.textContent = article.source || "News";

      metaRow.append(code, source);

      const when = newsTimeLabel(article);
      if (when) {
        const time = document.createElement("time");
        time.className = "news__time";
        const date = newsDate(article);
        if (date) time.dateTime = date.toISOString();
        time.title = newsStampTitle(article);
        time.textContent = when;
        metaRow.appendChild(time);
      }

      const headline = document.createElement("p");
      headline.className = "news__headline";
      headline.textContent = article.title;

      main.append(metaRow, headline);

      const arrow = document.createElement("span");
      arrow.className = "news__arrow";
      arrow.setAttribute("aria-hidden", "true");
      arrow.textContent = "↗";

      link.append(main, arrow);
      item.appendChild(link);
      fragment.appendChild(item);
    }

    els.newsList.appendChild(fragment);
    els.newsList.hidden = false;
    els.newsEmpty.hidden = true;
    els.newsFoot.hidden = false;

    const parts = [];
    if (state.newsSource) parts.push(`Via ${state.newsSource}`);
    if (state.newsError) parts.push("refresh failed · showing last loaded headlines");
    else if (state.newsStale) parts.push("cached headlines · reconnecting");
    else if (state.newsFetchedAt) parts.push(`updated ${timeAgo(state.newsFetchedAt)}`);
    if (filter === "all") parts.push("newest first across 5 companies");
    else parts.push(`${filtered.length} headline${filtered.length === 1 ? "" : "s"}`);
    els.newsMeta.textContent = parts.join(" · ");

    const hasMore = filtered.length > previewLimit;
    els.newsMoreBtn.hidden = !hasMore;
    if (hasMore) {
      els.newsMoreBtn.textContent = state.newsExpanded ? "Show fewer" : `Show all ${filtered.length}`;
    }
  }

  function renderModalNews() {
    const symbol = state.activeSymbol;
    if (!symbol) return;

    const items = state.newsArticles.filter((article) => article.symbol === symbol);
    const visible = state.modalNewsExpanded ? items : items.slice(0, NEWS_DRAWER_PREVIEW);

    els.modalNewsList.innerHTML = "";

    if (!visible.length) {
      els.modalNewsList.hidden = true;
      els.modalNewsMore.hidden = true;
      els.modalNewsMeta.textContent = "";
      els.modalNewsEmpty.hidden = false;
      if (state.newsLoading && !state.newsArticles.length) {
        els.modalNewsEmpty.textContent = "Loading recent headlines…";
      } else if (state.newsError && !state.newsArticles.length) {
        els.modalNewsEmpty.textContent = "News unavailable — start server.py to load recent headlines.";
      } else {
        els.modalNewsEmpty.textContent = "No recent headlines found for this company.";
      }
      return;
    }

    const fragment = document.createDocumentFragment();
    for (const article of visible) {
      const href = safeNewsUrl(article.url);
      if (!href) continue;

      const item = document.createElement("li");
      item.className = "drawer__news-item";

      const link = document.createElement("a");
      link.className = "drawer__news-link";
      link.href = href;
      link.target = "_blank";
      link.rel = "noopener noreferrer";

      const body = document.createElement("div");

      const title = document.createElement("p");
      title.className = "drawer__news-title";
      title.textContent = article.title;

      const sub = document.createElement("p");
      sub.className = "drawer__news-sub";
      const when = newsTimeLabel(article);
      sub.textContent = [article.source || "News", when].filter(Boolean).join(" · ");
      const stamp = newsStampTitle(article);
      if (stamp) sub.title = stamp;

      body.append(title, sub);

      const arrow = document.createElement("span");
      arrow.className = "news__arrow";
      arrow.setAttribute("aria-hidden", "true");
      arrow.textContent = "↗";

      link.append(body, arrow);
      item.appendChild(link);
      fragment.appendChild(item);
    }

    els.modalNewsList.appendChild(fragment);
    els.modalNewsList.hidden = false;
    els.modalNewsEmpty.hidden = true;
    els.modalNewsMeta.textContent = `${items.length} headline${items.length === 1 ? "" : "s"}`;

    const hasMore = items.length > NEWS_DRAWER_PREVIEW;
    els.modalNewsMore.hidden = !hasMore;
    if (hasMore) {
      els.modalNewsMore.textContent = state.modalNewsExpanded ? "Show fewer" : `Show all ${items.length}`;
    }
  }

  /* ------------------------------------------------------------------------
     Summary
     ------------------------------------------------------------------------ */

  function setSummaryValue(el, text, cls) {
    el.classList.remove("up", "down", "flat");
    el.classList.add(cls);
    el.textContent = text;
  }

  function updateSummary() {
    const rows = [];
    for (const company of COMPANIES) {
      const meta = state.quotes[company.symbol]?.meta;
      if (meta && meta.changePct != null) rows.push({ company, pct: meta.changePct });
    }
    if (!rows.length) return;

    const average = rows.reduce((sum, row) => sum + row.pct, 0) / rows.length;
    setSummaryValue(els.sumAvg, fmtPct(average), signClass(average));
    els.sumAvgSub.textContent = `${rows.filter((r) => r.pct > 0).length} up · ${rows.filter((r) => r.pct < 0).length} down · equal weight`;

    const up = rows.filter((r) => r.pct > 0).length;
    const down = rows.filter((r) => r.pct < 0).length;
    els.sumBreadth.innerHTML =
      `<span class="${up ? "up" : "flat"}">${up}</span><small>/</small><span class="${down ? "down" : "flat"}">${down}</span>`;
    const total = up + down;
    els.sumBreadthBar.querySelector(".breadth__up").style.width = total ? `${(up / total) * 100}%` : "50%";
    els.sumBreadthBar.querySelector(".breadth__down").style.width = total ? `${(down / total) * 100}%` : "50%";
    els.sumBreadthSub.textContent = total ? `${up} advancing · ${down} declining` : "No movement today";

    const sorted = [...rows].sort((a, b) => b.pct - a.pct);
    const top = sorted[0];
    const bottom = sorted[sorted.length - 1];

    setSummaryValue(els.sumGain, `${top.company.code} ${fmtPct(top.pct)}`, signClass(top.pct));
    els.sumGainSub.textContent = top.pct > 0 ? top.company.name : "Least decline today";

    setSummaryValue(els.sumLoss, `${bottom.company.code} ${fmtPct(bottom.pct)}`, signClass(bottom.pct));
    els.sumLossSub.textContent =
      bottom.pct < 0 ? bottom.company.name : bottom.pct === 0 ? "Unchanged today" : "Least gain today";
  }

  /* ------------------------------------------------------------------------
     Feed + clock state
     ------------------------------------------------------------------------ */

  function setFeed(kind, text) {
    els.feedBadge.dataset.state = kind;
    els.feedBadgeText.textContent = text;
  }

  function showNotice(text) {
    els.feedNoticeText.textContent = text;
    els.feedNotice.hidden = false;
  }

  function hideNotice() {
    els.feedNotice.hidden = true;
  }

  function updateUpdatedText() {
    let header = "Fetching latest quotes…";
    let footer = "—";

    if (state.mode === "live" && state.lastLiveAt) {
      header = `Live · updated ${timeAgo(state.lastLiveAt)}`;
      footer = `Last sync ${timeFmt.format(new Date(state.lastLiveAt))} IST · auto-refresh every 30s`;
    } else if (state.mode === "stale" && state.lastLiveAt) {
      header = `Last update ${timeAgo(state.lastLiveAt)} · reconnecting`;
      footer = `Feed interrupted · last sync ${timeFmt.format(new Date(state.lastLiveAt))} IST`;
    } else if (state.mode === "snapshot") {
      header = "Saved snapshot · live feed offline";
      footer = state.snapshotAt ? `Saved snapshot ${fmtStamp(state.snapshotAt)}` : "Saved snapshot data";
    } else if (state.mode === "error") {
      header = "No quote data";
      footer = "Quote feed unavailable";
    }

    els.updatedText.textContent = header;
    els.footerUpdated.textContent = footer;
  }

  function marketState() {
    const parts = new Intl.DateTimeFormat("en-US", {
      timeZone: IST,
      weekday: "short",
      hour: "2-digit",
      minute: "2-digit",
      hourCycle: "h23",
    }).formatToParts(new Date());
    const map = {};
    for (const part of parts) map[part.type] = part.value;
    const minutes = Number(map.hour) * 60 + Number(map.minute);

    if (map.weekday === "Sat" || map.weekday === "Sun") return { state: "closed", text: "NSE closed" };
    if (minutes >= 540 && minutes < 555) return { state: "pre", text: "NSE pre-open" };
    if (minutes >= 555 && minutes < 930) return { state: "open", text: "NSE open" };
    return { state: "closed", text: "NSE closed" };
  }

  function updateMarketBadge() {
    const status = marketState();
    els.marketBadge.dataset.state = status.state;
    els.marketBadgeText.textContent = status.text;
  }

  function tick() {
    els.istClock.textContent = clockFmt.format(new Date());
    updateMarketBadge();
    updateUpdatedText();
    if (!document.hidden && Date.now() - state.lastAttemptAt >= REFRESH_MS) loadLive();
    if (!document.hidden && !state.newsLoading && Date.now() - state.newsAttemptAt >= NEWS_REFRESH_MS) loadNews();
  }

  /* ------------------------------------------------------------------------
     Rendering
     ------------------------------------------------------------------------ */

  function renderAll({ flash = false } = {}) {
    updateCards({ flash });
    updateSummary();
    updateUpdatedText();
  }

  function seedFromSnapshot() {
    const snapshot = window.DEFENCE_SNAPSHOT;
    if (!snapshot || !snapshot.quotes) return false;

    let found = 0;
    for (const company of COMPANIES) {
      const entry = snapshot.quotes[company.symbol];
      if (!entry || !entry.meta || !entry.series) continue;
      state.quotes[company.symbol] = { meta: entry.meta, series: entry.series };
      found += 1;
    }
    if (!found) return false;

    state.mode = "snapshot";
    state.snapshotAt = snapshot.generatedAt || null;
    return true;
  }

  /* ------------------------------------------------------------------------
     Quote API
     ------------------------------------------------------------------------ */

  function apiBases() {
    if (location.protocol === "http:" || location.protocol === "https:") return [""];
    const candidates = ["http://127.0.0.1:8000", "http://127.0.0.1:8001"];
    return [activeApiBase, ...candidates.filter((base) => base !== activeApiBase)];
  }

  async function apiQuotes(range, symbol) {
    const params = new URLSearchParams({ range });
    if (symbol) params.set("symbol", symbol);
    const path = `/api/quotes?${params}`;
    let lastError = new Error("Quote API unreachable");

    for (const base of apiBases()) {
      const controller = new AbortController();
      const timer = window.setTimeout(() => controller.abort(), 14000);
      try {
        const response = await fetch(base + path, { cache: "no-store", signal: controller.signal });
        const data = await response.json().catch(() => null);
        if (!response.ok || !data || data.ok === false) {
          throw new Error((data && data.error) || `Quote API returned ${response.status}`);
        }
        activeApiBase = base;
        return data;
      } catch (error) {
        lastError = error.name === "AbortError" ? new Error("Quote API timed out") : error;
      } finally {
        window.clearTimeout(timer);
      }
    }
    throw lastError;
  }

  function snapshotQuote(symbol, range) {
    const entry = window.DEFENCE_SNAPSHOT?.quotes?.[symbol];
    const points = entry?.series?.[range];
    if (!entry?.meta || !points || !points.length) return null;
    return { meta: entry.meta, points };
  }

  async function ensureRange(range, force = false) {
    const cached = state.rangeCache[range];
    const maxAge = cached?.fallback ? 60000 : 25000;
    if (!force && cached && Date.now() - cached.at < maxAge) return cached.quotes;

    try {
      const data = await apiQuotes(range);
      const quotes = {};
      for (const [symbol, quote] of Object.entries(data.quotes || {})) {
        const points = quote.series?.[range] || [];
        if (!quote.meta || points.length < 2) continue;
        quotes[symbol] = { meta: quote.meta, points };
        const existing = state.quotes[symbol] || {};
        state.quotes[symbol] = {
          meta: existing.meta || quote.meta,
          series: { ...(existing.series || {}), [range]: points },
        };
      }
      if (!Object.keys(quotes).length) throw new Error("No quotes returned");
      state.rangeCache[range] = { quotes, at: Date.now(), fallback: false };
      return quotes;
    } catch (error) {
      const quotes = {};
      for (const company of COMPANIES) {
        const snapshot = snapshotQuote(company.symbol, range);
        if (snapshot) quotes[company.symbol] = snapshot;
      }
      if (Object.keys(quotes).length) {
        state.rangeCache[range] = { quotes, at: Date.now(), fallback: true };
        return quotes;
      }
      throw error;
    }
  }

  async function getSymbolSeries(symbol, range) {
    const bucket = state.rangeCache[range];
    if (bucket && !bucket.fallback && bucket.quotes[symbol]?.points?.length) return bucket.quotes[symbol];

    if (state.mode !== "live" || range === "1d") {
      const direct = state.quotes[symbol]?.series?.[range];
      if (direct && direct.length > 1) return { meta: state.quotes[symbol].meta, points: direct };
    }

    try {
      const data = await apiQuotes(range, symbol);
      const quote = data.quotes?.[symbol];
      const points = quote?.series?.[range] || [];
      if (!quote?.meta || points.length < 2) throw new Error("No chart data");

      const entry = { meta: quote.meta, points };
      const target = bucket && !bucket.fallback ? bucket : { quotes: {}, at: Date.now(), fallback: false };
      target.quotes[symbol] = entry;
      target.at = Date.now();
      state.rangeCache[range] = target;

      const existing = state.quotes[symbol] || {};
      state.quotes[symbol] = {
        meta: existing.meta || quote.meta,
        series: { ...(existing.series || {}), [range]: points },
      };
      return entry;
    } catch (error) {
      const direct = state.quotes[symbol]?.series?.[range];
      if (direct && direct.length > 1) return { meta: state.quotes[symbol].meta, points: direct };
      const snapshot = snapshotQuote(symbol, range);
      if (snapshot) return snapshot;
      throw error;
    }
  }

  /* ------------------------------------------------------------------------
     Live feed
     ------------------------------------------------------------------------ */

  async function loadLive() {
    if (state.loading) return;
    state.loading = true;
    state.lastAttemptAt = Date.now();
    els.refreshBtn.classList.add("is-loading");
    els.refreshBtn.disabled = true;

    try {
      const data = await apiQuotes("1d");
      const incoming = data.quotes || {};
      let updated = 0;

      for (const [symbol, quote] of Object.entries(incoming)) {
        const points = quote.series?.["1d"] || [];
        if (!quote.meta || points.length < 2) continue;
        const existing = state.quotes[symbol] || {};
        state.quotes[symbol] = { meta: quote.meta, series: { ...(existing.series || {}), "1d": points } };
        updated += 1;
      }

      if (!updated) throw new Error("No usable quotes in response");

      const cache = {};
      for (const company of COMPANIES) {
        const quote = state.quotes[company.symbol];
        const points = quote?.series?.["1d"];
        if (quote?.meta && points?.length) cache[company.symbol] = { meta: quote.meta, points };
      }
      state.rangeCache["1d"] = { quotes: cache, at: Date.now(), fallback: false };

      state.mode = "live";
      const parsed = Date.parse(data.fetchedAt);
      state.lastLiveAt = Number.isFinite(parsed) ? parsed : Date.now();

      hideNotice();
      setFeed("live", "Live feed");
      renderAll({ flash: true });
      refreshOpenModal();

      if (data.errors && Object.keys(data.errors).length) {
        showNotice("Some quotes could not refresh. Showing the last available values and retrying automatically.");
      }
    } catch (error) {
      handleFeedError(error);
    } finally {
      state.loading = false;
      els.refreshBtn.classList.remove("is-loading");
      els.refreshBtn.disabled = false;
      updateUpdatedText();
    }
  }

  function handleFeedError(error) {
    const hasData = COMPANIES.some((company) => state.quotes[company.symbol]?.meta);

    if (state.mode === "live") {
      state.mode = "stale";
      setFeed("error", "Reconnecting");
      const stamp = state.lastLiveAt ? `${timeFmt.format(new Date(state.lastLiveAt))} IST` : "the last update";
      showNotice(`Live feed interrupted — showing the last update from ${stamp}. Retrying automatically.`);
    } else if (hasData) {
      state.mode = "snapshot";
      setFeed("snapshot", "Saved snapshot");
      const stamp = state.snapshotAt ? fmtStamp(state.snapshotAt) : "an earlier session";
      showNotice(`Live feed unreachable — showing the saved snapshot from ${stamp}. Run start.bat for live NSE quotes, then press Retry.`);
    } else {
      state.mode = "error";
      setFeed("error", "Feed offline");
      showNotice("Could not load quotes. Start the local server with start.bat (or python server.py), then press Retry.");
    }

    updateUpdatedText();
    console.warn("Quote feed error:", error);
  }

  function manualRefresh() {
    if (state.loading) return;
    loadLive();
    loadCompare(state.compareRange, true);
    if (!state.newsLoading && (state.newsError || Date.now() - (state.newsFetchedAt || 0) >= 60000)) {
      loadNews({ force: true });
    }
  }

  /* ------------------------------------------------------------------------
     Relative performance
     ------------------------------------------------------------------------ */

  async function loadCompare(range = state.compareRange, force = false) {
    const token = ++compareToken;
    state.compareRange = range;

    for (const button of els.compareTabs.querySelectorAll("button")) {
      button.setAttribute("aria-selected", String(button.dataset.range === range));
    }

    if (!state.compareSeries.length || force) {
      els.compareChart.innerHTML = `<div class="chart__empty">Loading ${RANGE_LABELS[range]} performance…</div>`;
      els.compareLegend.innerHTML = "";
    }

    try {
      const quotes = await ensureRange(range, force);
      if (token !== compareToken) return;

      const built = [];
      for (const company of COMPANIES) {
        const entry = quotes[company.symbol] || state.rangeCache[range]?.quotes?.[company.symbol];
        const points = entry?.points;
        if (!points || points.length < 2) continue;
        const base = points[0][1];
        if (!base) continue;
        const last = points[points.length - 1][1];
        built.push({
          symbol: company.symbol,
          code: company.code,
          name: company.shortName,
          color: chartColor(company),
          points: points.map(([timestamp, value]) => [timestamp, (value / base) * 100]),
          raw: points,
          base,
          pct: (last / base - 1) * 100,
        });
      }

      if (!built.length) throw new Error("No comparison data");
      state.compareSeries = built;
      drawCompare();
      renderCompareLegend();
      els.compareHint.textContent = state.rangeCache[range]?.fallback
        ? "Indexed to 100 at the start of the period · using saved snapshot data."
        : "Indexed to 100 at the start of the period · hover the chart for exact prices.";
    } catch (error) {
      if (token !== compareToken) return;
      state.compareSeries = [];
      els.compareChart.innerHTML = `<div class="chart__empty">Comparison unavailable</div>`;
      els.compareLegend.innerHTML = "";
      els.compareHint.textContent = "Comparison data could not be loaded. Press Refresh to retry.";
      console.warn("Comparison error:", error);
    }
  }

  function renderCompareLegend() {
    els.compareLegend.innerHTML = "";
    for (const series of state.compareSeries) {
      const item = document.createElement("span");
      item.className = "legend__item";

      const swatch = document.createElement("span");
      swatch.className = "legend__swatch";
      swatch.style.background = series.color;

      const name = document.createElement("span");
      name.textContent = series.name;

      const pct = document.createElement("span");
      pct.className = "legend__pct " + signClass(series.pct);
      pct.textContent = fmtPct(series.pct);

      item.append(swatch, name, pct);
      els.compareLegend.appendChild(item);
    }
  }

  /* ------------------------------------------------------------------------
     Sparklines
     ------------------------------------------------------------------------ */

  function sparklineSvg(points) {
    const clean = (points || []).filter((point) => Number.isFinite(point[0]) && Number.isFinite(point[1]));
    if (clean.length < 2) return "";

    const width = 120;
    const height = 36;
    const padding = 3;
    const values = clean.map((point) => point[1]);
    let min = Math.min(...values);
    let max = Math.max(...values);
    if (min === max) {
      min -= 1;
      max += 1;
    }

    const x = (index) => (index / (clean.length - 1)) * width;
    const y = (value) => padding + (1 - (value - min) / (max - min)) * (height - padding * 2);

    let line = "";
    clean.forEach((point, index) => {
      line += `${index ? "L" : "M"}${x(index).toFixed(2)},${y(point[1]).toFixed(2)}`;
    });

    return `<svg viewBox="0 0 ${width} ${height}" preserveAspectRatio="none" aria-hidden="true">
      <path d="${line}" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linejoin="round" stroke-linecap="round" vector-effect="non-scaling-stroke"/>
    </svg>`;
  }

  /* ------------------------------------------------------------------------
     Line chart engine
     ------------------------------------------------------------------------ */

  function renderChart(container, config) {
    const width = Math.round(container.clientWidth);
    const height = Math.round(container.clientHeight);
    if (width < 40 || height < 40) return;

    container.querySelectorAll("svg, .chart-tip, .chart__empty").forEach((node) => node.remove());

    const series = (config.series || []).filter((entry) => Array.isArray(entry.points) && entry.points.length > 1);
    if (!series.length) {
      const empty = document.createElement("div");
      empty.className = "chart__empty";
      empty.textContent = "No data for this period";
      container.appendChild(empty);
      return;
    }

    const pad = { top: 14, right: width < 520 ? 48 : 58, bottom: 26, left: 6 };
    const plotW = width - pad.left - pad.right;
    const plotH = height - pad.top - pad.bottom;
    if (plotW < 10 || plotH < 10) return;

    let min = Infinity;
    let max = -Infinity;
    let tMin = Infinity;
    let tMax = -Infinity;

    for (const entry of series) {
      for (const [timestamp, value] of entry.points) {
        if (!Number.isFinite(timestamp) || !Number.isFinite(value)) continue;
        if (value < min) min = value;
        if (value > max) max = value;
        if (timestamp < tMin) tMin = timestamp;
        if (timestamp > tMax) tMax = timestamp;
      }
    }
    if (!Number.isFinite(min) || !Number.isFinite(max) || !Number.isFinite(tMin) || !Number.isFinite(tMax)) return;
    if (min === max) {
      const bump = Math.abs(min) * 0.01 || 1;
      min -= bump;
      max += bump;
    }

    const valueSpan = max - min;
    const yMin = min - valueSpan * 0.07;
    const yMax = max + valueSpan * 0.07;
    const x = (timestamp) => pad.left + (tMax === tMin ? 0.5 : (timestamp - tMin) / (tMax - tMin)) * plotW;
    const y = (value) => pad.top + (1 - (value - yMin) / (yMax - yMin)) * plotH;
    const plotBottom = pad.top + plotH;

    const svg = svgNode("svg", {
      width,
      height,
      viewBox: `0 0 ${width} ${height}`,
      role: "img",
      "aria-label": config.ariaLabel || "Price chart",
      focusable: "false",
    });

    const defs = svgNode("defs");
    const clipId = `clip-${++chartUid}`;
    const clip = svgNode("clipPath", { id: clipId });
    clip.appendChild(svgNode("rect", { x: pad.left, y: pad.top - 2, width: plotW, height: plotH + 4 }));
    defs.appendChild(clip);

    svg.appendChild(defs);

    const ticks = niceTicks(yMin, yMax, 6);
    for (const value of ticks) {
      const lineY = Math.round(y(value)) + 0.5;
      if (lineY < pad.top - 1 || lineY > plotBottom + 1) continue;
      svg.appendChild(
        svgNode("line", {
          x1: pad.left,
          x2: width - pad.right,
          y1: lineY,
          y2: lineY,
          class: "chart__grid",
        })
      );
      const label = svgNode("text", {
        x: width - pad.right + 8,
        y: lineY + 3.5,
        class: "chart__axis",
        "text-anchor": "start",
      });
      label.textContent = config.axisFormatter ? config.axisFormatter(value) : axisPrice(value);
      svg.appendChild(label);
    }

    const xFormat = xAxisFormatter(config.range);
    [0, 0.5, 1].forEach((fraction, index) => {
      const label = svgNode("text", {
        x: pad.left + plotW * fraction,
        y: height - 7,
        class: "chart__axis",
        "text-anchor": index === 0 ? "start" : index === 2 ? "end" : "middle",
      });
      label.textContent = xFormat(tMin + (tMax - tMin) * fraction);
      svg.appendChild(label);
    });

    for (const entry of series) {
      let path = "";
      entry.points.forEach(([timestamp, value], index) => {
        path += `${index ? "L" : "M"}${x(timestamp).toFixed(2)},${y(value).toFixed(2)}`;
      });
      svg.appendChild(
        svgNode("path", {
          d: path,
          fill: "none",
          stroke: entry.color,
          "stroke-width": "2",
          "stroke-linejoin": "round",
          "stroke-linecap": "round",
          "clip-path": `url(#${clipId})`,
        })
      );

      const last = entry.points[entry.points.length - 1];
      svg.appendChild(svgNode("circle", { cx: x(last[0]), cy: y(last[1]), r: 2.8, fill: entry.color, class: "chart__dot" }));
    }

    const hover = svgNode("g", { opacity: "0" });
    const guide = svgNode("line", {
      y1: pad.top,
      y2: plotBottom,
      class: "chart__guide",
    });
    hover.appendChild(guide);
    const hoverDots = series.map((entry) => {
      const dot = svgNode("circle", { r: 3.2, fill: entry.color, class: "chart__dot" });
      hover.appendChild(dot);
      return dot;
    });
    svg.appendChild(hover);

    const overlay = svgNode("rect", {
      x: pad.left,
      y: pad.top,
      width: plotW,
      height: plotH,
      fill: "transparent",
      style: "cursor:crosshair",
    });
    svg.appendChild(overlay);
    container.appendChild(svg);

    const tip = document.createElement("div");
    tip.className = "chart-tip";
    container.appendChild(tip);

    const nearestPoint = (points, target) => {
      let low = 0;
      let high = points.length - 1;
      while (high - low > 1) {
        const middle = (low + high) >> 1;
        if (points[middle][0] < target) low = middle;
        else high = middle;
      }
      return Math.abs(points[low][0] - target) <= Math.abs(points[high][0] - target) ? points[low] : points[high];
    };

    overlay.addEventListener("pointermove", (event) => {
      const rect = svg.getBoundingClientRect();
      if (!rect.width || !rect.height) return;
      const pointerX = clamp(event.clientX - rect.left, pad.left, pad.left + plotW);
      const targetTime = tMin + ((pointerX - pad.left) / plotW) * (tMax - tMin);

      hover.setAttribute("opacity", "1");
      guide.setAttribute("x1", pointerX);
      guide.setAttribute("x2", pointerX);

      const rows = series.map((entry, index) => {
        const point = nearestPoint(entry.points, targetTime);
        hoverDots[index].setAttribute("cx", x(point[0]));
        hoverDots[index].setAttribute("cy", y(point[1]));

        if (config.tooltipMode === "multi" && entry.raw) {
          const rawIndex = entry.raw.findIndex((rawPoint) => rawPoint[0] === point[0]);
          const rawValue = rawIndex >= 0 ? entry.raw[rawIndex][1] : null;
          return {
            code: entry.code,
            color: entry.color,
            price: rawValue,
            pct: rawValue != null && entry.base ? (rawValue / entry.base - 1) * 100 : null,
          };
        }

        return {
          code: entry.code,
          color: entry.color,
          price: point[1],
          pct: null,
        };
      });

      const hoverTime = rows.length && series[0].points.length ? nearestPoint(series[0].points, targetTime)[0] : targetTime;

      tip.innerHTML = "";
      const head = document.createElement("p");
      head.className = "tip__head";
      head.textContent = tipTimeLabel(hoverTime, config.range);
      tip.appendChild(head);

      if (config.tooltipMode === "multi") {
        for (const row of rows) {
          const line = document.createElement("div");
          line.className = "tip__row";

          const dot = document.createElement("span");
          dot.className = "tip__dot";
          dot.style.background = row.color;

          const code = document.createElement("b");
          code.textContent = row.code;

          const price = document.createElement("span");
          price.className = "tip__price";
          price.textContent = fmtPrice(row.price);

          const pct = document.createElement("span");
          pct.className = "tip__pct " + signClass(row.pct);
          pct.textContent = fmtPct(row.pct);

          line.append(dot, code, price, pct);
          tip.appendChild(line);
        }
      } else {
        const value = document.createElement("p");
        value.className = "tip__value";
        value.textContent = fmtPrice(rows[0]?.price);

        const firstValue = series[0].points[0][1];
        const pct = firstValue && rows[0]?.price != null ? (rows[0].price / firstValue - 1) * 100 : null;
        const change = document.createElement("p");
        change.className = "tip__change " + signClass(pct);
        change.textContent = fmtPct(pct);

        tip.append(value, change);
      }

      tip.classList.add("is-visible");
      const tipWidth = tip.offsetWidth;
      const tipHeight = tip.offsetHeight;
      const containerRect = container.getBoundingClientRect();
      const relativeX = event.clientX - containerRect.left;
      const relativeY = event.clientY - containerRect.top;

      let left = relativeX + 16;
      if (left + tipWidth > width - 6) left = relativeX - tipWidth - 16;
      left = clamp(left, 6, Math.max(6, width - tipWidth - 6));

      let top = relativeY - tipHeight - 14;
      if (top < 6) top = relativeY + 18;
      top = clamp(top, 6, Math.max(6, height - tipHeight - 6));

      tip.style.left = `${left}px`;
      tip.style.top = `${top}px`;
    });

    overlay.addEventListener("pointerleave", () => {
      hover.setAttribute("opacity", "0");
      tip.classList.remove("is-visible");
    });
  }

  function drawCompare() {
    if (!state.compareSeries.length) return;
    renderChart(els.compareChart, {
      series: state.compareSeries.map((series) => ({
        code: series.code,
        color: series.color,
        points: series.points,
        raw: series.raw,
        base: series.base,
      })),
      range: state.compareRange,
      tooltipMode: "multi",
      axisFormatter: (value) => nf0.format(value),
      ariaLabel: "Relative performance of the five defence companies",
    });
    observeChart(els.compareChart, drawCompare);
  }

  function observeChart(container, redraw) {
    container._redrawChart = redraw;
    if (container._chartObserver || typeof ResizeObserver === "undefined") return;

    let lastWidth = container.clientWidth;
    let lastHeight = container.clientHeight;
    const observer = new ResizeObserver(() => {
      const width = container.clientWidth;
      const height = container.clientHeight;
      if (Math.abs(width - lastWidth) < 4 && Math.abs(height - lastHeight) < 4) return;
      lastWidth = width;
      lastHeight = height;
      container._redrawChart?.();
    });
    observer.observe(container);
    container._chartObserver = observer;
  }

  /* ------------------------------------------------------------------------
     Detail modal
     ------------------------------------------------------------------------ */

  function company(symbol) {
    return COMPANY_BY_SYMBOL.get(symbol);
  }

  function openModal(symbol) {
    const selected = company(symbol);
    if (!selected) return;

    state.activeSymbol = symbol;
    state.activeRange = "1d";
    state.modalNewsExpanded = false;
    state.modalReturnFocus = document.activeElement;

    els.modalMeta.textContent = `${selected.code} · NSE · ${selected.sector}`;
    els.modalTitle.textContent = selected.name;
    els.modalDesc.textContent = selected.desc;

    els.modalFocus.innerHTML = "";
    for (const focus of selected.focus) {
      const chip = document.createElement("span");
      chip.className = "tag";
      chip.textContent = focus;
      els.modalFocus.appendChild(chip);
    }

    els.modalNse.href = `https://www.nseindia.com/get-quotes/equity?symbol=${encodeURIComponent(selected.code)}`;
    els.modalYahoo.href = `https://finance.yahoo.com/quote/${encodeURIComponent(selected.symbol)}`;

    for (const button of els.rangeTabs.querySelectorAll("button")) {
      button.setAttribute("aria-selected", String(button.dataset.range === "1d"));
    }

    els.modal.hidden = false;
    document.body.classList.add("modal-open");
    updateModalQuote();
    setModalRange("1d");
    renderModalNews();
    if (!state.newsArticles.length && !state.newsLoading) loadNews();
    els.modalClose.focus({ preventScroll: true });
  }

  function updateModalQuote() {
    const symbol = state.activeSymbol;
    if (!symbol) return;
    const meta = state.quotes[symbol]?.meta;

    if (!meta) {
      els.modalPrice.textContent = "—";
      els.modalChip.className = "change change--flat";
      els.modalChip.textContent = "—";
      els.modalUpdated.textContent = "Awaiting quote";
      return;
    }

    els.modalPrice.textContent = fmtPrice(meta.price);
    els.modalChip.className = "change change--" + signClass(meta.changePct);
    els.modalChip.textContent = fmtPct(meta.changePct);

    let stamp = "Latest available session";
    if (meta.marketTime) {
      stamp = `As of ${fmtMarketTime(meta.marketTime)} · ${dateShortFmt.format(new Date(meta.marketTime * 1000))}`;
    }
    if (state.mode === "snapshot") stamp += " · saved snapshot";
    else if (state.mode === "stale") stamp += " · last update";
    els.modalUpdated.textContent = stamp;
  }

  function currentSeries(symbol, range) {
    const bucket = state.rangeCache[range];
    if (bucket?.quotes?.[symbol]?.points?.length) return bucket.quotes[symbol];

    const direct = state.quotes[symbol]?.series?.[range];
    if (direct && direct.length > 1) return { meta: state.quotes[symbol].meta, points: direct };

    return snapshotQuote(symbol, range);
  }

  async function setModalRange(range) {
    const symbol = state.activeSymbol;
    if (!symbol) return;
    state.activeRange = range;

    for (const button of els.rangeTabs.querySelectorAll("button")) {
      button.setAttribute("aria-selected", String(button.dataset.range === range));
    }

    const selected = company(symbol);
    const preview = currentSeries(symbol, range);

    if (preview) {
      drawModalChart(preview.points, selected, range);
      renderModalStats(state.quotes[symbol]?.meta || preview.meta, preview.points, range);
    } else {
      els.modalChart.innerHTML = `<div class="chart__empty">Loading ${RANGE_LABELS[range]} chart…</div>`;
      els.modalStats.innerHTML = "";
    }

    try {
      const entry = await getSymbolSeries(symbol, range);
      if (state.activeSymbol !== symbol || state.activeRange !== range) return;
      drawModalChart(entry.points, selected, range);
      renderModalStats(state.quotes[symbol]?.meta || entry.meta, entry.points, range);
    } catch (error) {
      if (!preview) els.modalChart.innerHTML = `<div class="chart__empty">Chart unavailable</div>`;
      console.warn("Chart error:", error);
    }
  }

  function drawModalChart(points, selected, range) {
    renderChart(els.modalChart, {
      series: [{ code: selected.code, color: chartColor(selected), points }],
      range,
      tooltipMode: "single",
      axisFormatter: axisPrice,
      ariaLabel: `${selected.name} price chart, ${RANGE_LABELS[range]} range`,
    });

    observeChart(els.modalChart, () => {
      if (!state.activeSymbol) return;
      const activeCompany = company(state.activeSymbol);
      const entry = currentSeries(state.activeSymbol, state.activeRange);
      if (activeCompany && entry) drawModalChart(entry.points, activeCompany, state.activeRange);
    });
  }

  function renderModalStats(meta, points, range) {
    if (!meta) {
      els.modalStats.innerHTML = "";
      return;
    }

    const first = points?.[0]?.[1];
    const last = points?.[points.length - 1]?.[1];
    const move =
      range === "1d" && meta.changePct != null
        ? meta.changePct
        : first && last != null
          ? (last / first - 1) * 100
          : null;
    const price = meta.price ?? last;
    const low52 = meta.fiftyTwoWeekLow;
    const high52 = meta.fiftyTwoWeekHigh;
    const position =
      price != null && low52 != null && high52 != null && high52 > low52
        ? clamp(((price - low52) / (high52 - low52)) * 100, 0, 100)
        : null;

    const stats = [
      ["Previous close", fmtPrice(meta.previousClose), null],
      ["Volume", fmtVol(meta.volume), null],
      ["Day high", fmtPrice(meta.dayHigh), null],
      ["Day low", fmtPrice(meta.dayLow), null],
      ["52-week high", fmtPrice(high52), null],
      ["52-week low", fmtPrice(low52), null],
      [`${RANGE_LABELS[range]} move`, fmtPct(move), signClass(move)],
      ["52W range position", position == null ? "—" : `${Math.round(position)}%`, null],
    ];

    els.modalStats.innerHTML = "";
    for (const [label, value, tone] of stats) {
      const cell = document.createElement("div");
      cell.className = "stat";

      const labelEl = document.createElement("p");
      labelEl.className = "stat__label";
      labelEl.textContent = label;

      const valueEl = document.createElement("p");
      valueEl.className = "stat__value" + (tone ? " " + tone : "");
      valueEl.textContent = value;

      cell.append(labelEl, valueEl);
      els.modalStats.appendChild(cell);
    }
  }

  function refreshOpenModal() {
    if (!state.activeSymbol) return;
    updateModalQuote();

    const entry = currentSeries(state.activeSymbol, state.activeRange);
    if (!entry) return;
    if (state.activeRange === "1d") {
      drawModalChart(entry.points, company(state.activeSymbol), "1d");
    }
    renderModalStats(state.quotes[state.activeSymbol]?.meta || entry.meta, entry.points, state.activeRange);
  }

  function closeModal() {
    if (els.modal.hidden) return;
    els.modal.hidden = true;
    document.body.classList.remove("modal-open");

    const focus = state.modalReturnFocus;
    state.activeSymbol = null;
    state.modalReturnFocus = null;
    if (focus && typeof focus.focus === "function") focus.focus({ preventScroll: true });
  }

  function trapFocus(event, container = els.modal) {
    const focusable = container.querySelectorAll(
      'a[href], button:not([disabled]), [tabindex]:not([tabindex="-1"])'
    );
    if (!focusable.length) return;
    const first = focusable[0];
    const last = focusable[focusable.length - 1];

    if (event.shiftKey && document.activeElement === first) {
      event.preventDefault();
      last.focus();
    } else if (!event.shiftKey && document.activeElement === last) {
      event.preventDefault();
      first.focus();
    }
  }

  /* ------------------------------------------------------------------------
     Events + boot
     ------------------------------------------------------------------------ */

  function bindEvents() {
    els.refreshBtn.addEventListener("click", manualRefresh);
    els.retryBtn.addEventListener("click", manualRefresh);

    els.compareTabs.addEventListener("click", (event) => {
      const button = event.target.closest("button[data-range]");
      if (!button) return;
      loadCompare(button.dataset.range);
    });

    els.rangeTabs.addEventListener("click", (event) => {
      const button = event.target.closest("button[data-range]");
      if (!button) return;
      setModalRange(button.dataset.range);
    });

    els.modalClose.addEventListener("click", closeModal);
    els.modal.querySelectorAll("[data-close]").forEach((node) => node.addEventListener("click", closeModal));

    els.logBtn.addEventListener("click", () => {
      if (els.logSidebar.hidden) openLog();
      else closeLog();
    });
    els.logClose.addEventListener("click", closeLog);
    els.logSidebar.querySelectorAll("[data-log-close]").forEach((node) => node.addEventListener("click", closeLog));

    els.reportsBtn.addEventListener("click", () => {
      if (els.reportsSidebar.hidden) openReports();
      else closeReports();
    });
    els.reportsClose.addEventListener("click", closeReports);
    els.reportsSidebar.querySelectorAll("[data-reports-close]").forEach((node) => node.addEventListener("click", closeReports));
    els.reportsRefresh.addEventListener("click", () => {
      if (!state.reportsLoading) loadReports();
    });

    els.newsRefreshBtn.addEventListener("click", () => {
      if (!state.newsLoading) loadNews({ force: true });
    });

    els.newsFilters.addEventListener("click", (event) => {
      const button = event.target.closest("button[data-filter]");
      if (!button) return;
      state.newsFilter = button.dataset.filter;
      state.newsExpanded = false;
      for (const filterButton of els.newsFilters.querySelectorAll("button")) {
        filterButton.setAttribute("aria-pressed", String(filterButton.dataset.filter === state.newsFilter));
      }
      renderNews();
    });

    els.newsMoreBtn.addEventListener("click", () => {
      state.newsExpanded = !state.newsExpanded;
      renderNews();
    });

    els.modalNewsMore.addEventListener("click", () => {
      state.modalNewsExpanded = !state.modalNewsExpanded;
      renderModalNews();
    });

    els.logFilters.addEventListener("click", (event) => {
      const button = event.target.closest("button[data-filter]");
      if (!button) return;
      state.logFilter = button.dataset.filter;
      for (const filterButton of els.logFilters.querySelectorAll("button")) {
        filterButton.setAttribute("aria-pressed", String(filterButton.dataset.filter === state.logFilter));
      }
      renderLog();
    });

    let logClearTimer = 0;
    els.logClear.addEventListener("click", () => {
      if (!state.log.length) return;
      if (els.logClear.dataset.confirm !== "true") {
        els.logClear.dataset.confirm = "true";
        els.logClear.textContent = "Confirm clear";
        window.clearTimeout(logClearTimer);
        logClearTimer = window.setTimeout(() => {
          els.logClear.dataset.confirm = "false";
          els.logClear.textContent = "Clear";
        }, 4000);
        return;
      }
      window.clearTimeout(logClearTimer);
      els.logClear.dataset.confirm = "false";
      els.logClear.textContent = "Clear";
      state.log = [];
      state.logFilter = "all";
      for (const filterButton of els.logFilters.querySelectorAll("button")) {
        filterButton.setAttribute("aria-pressed", String(filterButton.dataset.filter === "all"));
      }
      saveLog();
      renderLog();
    });

    document.addEventListener("keydown", (event) => {
      if (!els.reportsSidebar.hidden) {
        if (event.key === "Escape") {
          closeReports();
          return;
        }
        if (event.key === "Tab") trapFocus(event, els.reportsSidebar);
        return;
      }
      if (!els.logSidebar.hidden) {
        if (event.key === "Escape") {
          closeLog();
          return;
        }
        if (event.key === "Tab") trapFocus(event, els.logSidebar);
        return;
      }
      if (els.modal.hidden) return;
      if (event.key === "Escape") {
        closeModal();
        return;
      }
      if (event.key === "Tab") trapFocus(event);
    });

    document.addEventListener("visibilitychange", () => {
      if (!document.hidden && Date.now() - state.lastAttemptAt >= REFRESH_MS) loadLive();
    });

    // Redraw chart lines with the palette that matches the active theme.
    if (darkQuery) {
      const onThemeChange = () => {
        if (state.compareSeries.length) {
          for (const series of state.compareSeries) {
            const selected = company(series.symbol);
            if (selected) series.color = chartColor(selected);
          }
          drawCompare();
          renderCompareLegend();
        }
        if (state.activeSymbol) {
          const activeCompany = company(state.activeSymbol);
          const entry = currentSeries(state.activeSymbol, state.activeRange);
          if (activeCompany && entry) drawModalChart(entry.points, activeCompany, state.activeRange);
        }
      };
      if (typeof darkQuery.addEventListener === "function") darkQuery.addEventListener("change", onThemeChange);
      else if (typeof darkQuery.addListener === "function") darkQuery.addListener(onThemeChange);
    }
  }

  function init() {
    cacheEls();
    state.log = loadLog();
    buildWatchlist();
    buildLogFilters();
    buildNewsFilters();
    renderLog();
    bindEvents();

    els.istClock.textContent = clockFmt.format(new Date());
    updateMarketBadge();

    const seeded = seedFromSnapshot();
    if (seeded) {
      setFeed("snapshot", "Saved snapshot");
      renderAll({ flash: false });
      showNotice("Connecting to the live quote feed — showing the saved snapshot meanwhile.");
    } else {
      setFeed("loading", "Connecting");
      updateUpdatedText();
    }

    loadLive();
    loadCompare(state.compareRange);
    loadNews();
    window.setInterval(tick, 1000);
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", init);
  } else {
    init();
  }
})();
