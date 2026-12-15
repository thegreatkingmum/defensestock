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
      accent: "#e2b25a",
      accentSoft: "rgba(226, 178, 90, 0.13)",
      desc: "India's largest aerospace PSU, building fighter aircraft, helicopters and aero engines, and sustaining the air force fleet through overhaul and MRO.",
      focus: ["Tejas Mk1A", "Dhruv & Prachand", "Engines & MRO"],
    },
    {
      symbol: "BEL.NS",
      code: "BEL",
      name: "Bharat Electronics",
      shortName: "BEL",
      sector: "Defence electronics",
      accent: "#5fd3a0",
      accentSoft: "rgba(95, 211, 160, 0.12)",
      desc: "India's defence electronics house, supplying radars, missile electronics, communication networks and electronic warfare systems to the armed forces.",
      focus: ["Radars & EW", "Missile electronics", "C4I networks"],
    },
    {
      symbol: "BDL.NS",
      code: "BDL",
      name: "Bharat Dynamics",
      shortName: "BDL",
      sector: "Guided weapons",
      accent: "#7fa8ff",
      accentSoft: "rgba(127, 168, 255, 0.12)",
      desc: "A guided-weapons specialist producing missiles, torpedoes and countermeasure systems, with a growing line of export orders.",
      focus: ["Akash & Astra", "Torpedoes", "Exports"],
    },
    {
      symbol: "MAZDOCK.NS",
      code: "MAZDOCK",
      name: "Mazagon Dock",
      shortName: "Mazagon Dock",
      sector: "Shipbuilding",
      accent: "#c99bf5",
      accentSoft: "rgba(201, 155, 245, 0.12)",
      desc: "Mumbai-based warship and submarine builder, delivering destroyers, stealth frigates and Scorpene-class submarines to the Indian Navy.",
      focus: ["Scorpene subs", "P-17A frigates", "Destroyers"],
    },
    {
      symbol: "COCHINSHIP.NS",
      code: "COCHINSHIP",
      name: "Cochin Shipyard",
      shortName: "Cochin Shipyard",
      sector: "Shipbuilding",
      accent: "#ff9466",
      accentSoft: "rgba(255, 148, 102, 0.12)",
      desc: "Kochi-based shipbuilder and repair yard that built India's aircraft carrier INS Vikrant and services naval and commercial fleets.",
      focus: ["INS Vikrant", "ASW vessels", "Ship repair"],
    },
  ];

  const COMPANY_BY_SYMBOL = new Map(COMPANIES.map((c) => [c.symbol, c]));
  const RANGE_LABELS = { "1d": "1D", "5d": "5D", "1mo": "1M", "3mo": "3M", "6mo": "6M", "1y": "1Y" };
  const REFRESH_MS = 30000;
  const IST = "Asia/Kolkata";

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
  };

  const els = {};
  const cardEls = {};
  let compareToken = 0;
  let chartUid = 0;
  let sparkUid = 0;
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

  function fmtPctAbs(value) {
    return value == null || !isFinite(value) ? "—" : Math.abs(value).toFixed(2) + "%";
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

  function chipClass(value) {
    return "chip--" + signClass(value);
  }

  function arrowFor(value) {
    if (value == null || !isFinite(value) || Math.abs(value) < 0.005) return "•";
    return value > 0 ? "▲" : "▼";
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
      "tickerTrack", "feedBadge", "feedBadgeText", "marketBadge", "marketBadgeText",
      "istClock", "refreshBtn", "updatedText", "feedNotice", "feedNoticeText", "retryBtn",
      "sumAvg", "sumAvgSub", "sumBreadth", "sumBreadthBar", "sumBreadthSub",
      "sumGain", "sumGainSub", "sumLoss", "sumLossSub",
      "cards", "compareTabs", "compareChart", "compareLegend", "compareHint", "footerUpdated",
      "modal", "modalClose", "modalTitle", "modalMeta", "modalDesc", "modalFocus",
      "modalPrice", "modalChip", "modalUpdated", "rangeTabs", "modalChart", "modalStats",
      "modalNse", "modalYahoo",
    ];
    for (const id of ids) els[id] = document.getElementById(id);
  }

  /* ------------------------------------------------------------------------
     Cards
     ------------------------------------------------------------------------ */

  function buildCards() {
    const fragment = document.createDocumentFragment();

    COMPANIES.forEach((company, index) => {
      const card = document.createElement("article");
      card.className = "card";
      card.dataset.symbol = company.symbol;
      card.dataset.pending = "true";
      card.style.setProperty("--accent", company.accent);
      card.style.setProperty("--accent-soft", company.accentSoft);
      card.style.animationDelay = `${index * 55}ms`;
      card.setAttribute("aria-busy", "true");

      card.innerHTML = `
        <div class="card__top">
          <span class="card__rank">0${index + 1}</span>
          <div class="card__id">
            <h3 class="card__name"></h3>
            <p class="card__code">${company.code} · NSE</p>
          </div>
          <span class="card__tag">${company.sector}</span>
        </div>
        <div class="card__price-row">
          <span class="card__price">—</span>
          <span class="chip chip--flat">• —</span>
        </div>
        <div class="card__sub"><span class="card__chg">Awaiting feed</span><span class="card__vol">Vol —</span></div>
        <div class="card__spark is-pending"></div>
        <div class="card__range">
          <div class="card__range-labels"><span class="card__low">—</span><span>Day range</span><span class="card__high">—</span></div>
          <div class="card__track"><span class="card__fill"></span><span class="card__marker"></span></div>
        </div>
        <div class="card__foot">
          <span class="card__w52">52W <b>—</b></span>
          <button class="card__cta" type="button">Full chart
            <svg viewBox="0 0 24 24" fill="none" aria-hidden="true"><path d="M5 12h14M13 6l6 6-6 6" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/></svg>
          </button>
        </div>`;

      card.querySelector(".card__name").textContent = company.name;

      const open = () => openModal(company.symbol);
      card.addEventListener("click", open);
      card.querySelector(".card__cta").addEventListener("click", (event) => {
        event.stopPropagation();
        open();
      });

      cardEls[company.symbol] = card;
      fragment.appendChild(card);
    });

    els.cards.appendChild(fragment);
  }

  function updateCards({ flash = false } = {}) {
    COMPANIES.forEach((company) => {
      const quote = state.quotes[company.symbol];
      const card = cardEls[company.symbol];
      if (!card || !quote || !quote.meta) return;

      const meta = quote.meta;
      const points = quote.series?.["1d"] || [];
      const lastPoint = points.length ? points[points.length - 1][1] : null;
      const price = meta.price ?? lastPoint;
      if (price == null) return;

      const previous = meta.previousClose;
      const change = meta.change ?? (previous ? price - previous : null);
      const pct = meta.changePct ?? (change != null && previous ? (change / previous) * 100 : null);

      const priceEl = card.querySelector(".card__price");
      const lastPrice = card.dataset.lastPrice ? Number(card.dataset.lastPrice) : null;
      priceEl.textContent = fmtPrice(price);

      if (flash && lastPrice != null && Math.abs(price - lastPrice) > 0.001 && !document.hidden) {
        priceEl.classList.remove("is-flash-up", "is-flash-down");
        void priceEl.offsetWidth;
        priceEl.classList.add(price > lastPrice ? "is-flash-up" : "is-flash-down");
        window.setTimeout(() => priceEl.classList.remove("is-flash-up", "is-flash-down"), 1200);
      }
      card.dataset.lastPrice = String(price);
      card.dataset.pending = "false";
      card.setAttribute("aria-busy", "false");

      const chip = card.querySelector(".chip");
      chip.className = "chip " + chipClass(pct);
      chip.textContent = `${arrowFor(pct)} ${fmtPctAbs(pct)}`;

      card.querySelector(".card__chg").textContent = `${fmtChange(change)} today`;
      card.querySelector(".card__vol").textContent = `Vol ${fmtVol(meta.volume)}`;

      const spark = card.querySelector(".card__spark");
      spark.classList.remove("is-pending");
      spark.innerHTML = sparklineSvg(points, pct);

      const low = meta.dayLow;
      const high = meta.dayHigh;
      const position = low != null && high != null && high > low ? clamp(((price - low) / (high - low)) * 100, 0, 100) : 50;
      card.querySelector(".card__low").textContent = fmtPrice(low);
      card.querySelector(".card__high").textContent = fmtPrice(high);
      card.querySelector(".card__fill").style.width = `${position}%`;
      card.querySelector(".card__marker").style.left = `${position}%`;

      card.querySelector(".card__w52 b").textContent = fmt52(meta.fiftyTwoWeekLow, meta.fiftyTwoWeekHigh);
    });
  }

  /* ------------------------------------------------------------------------
     Ticker
     ------------------------------------------------------------------------ */

  function buildTicker() {
    const items = COMPANIES.map(
      (company) => `
        <span class="tick" data-symbol="${company.symbol}">
          <span class="tick__sym">${company.code}</span>
          <span class="tick__price">—</span>
          <span class="tick__chg">—</span>
        </span>`
    ).join("");
    els.tickerTrack.innerHTML = items + items;
  }

  function updateTicker() {
    els.tickerTrack.querySelectorAll(".tick").forEach((tick) => {
      const quote = state.quotes[tick.dataset.symbol];
      if (!quote || !quote.meta) return;
      tick.querySelector(".tick__price").textContent = fmtPrice(quote.meta.price);
      const change = tick.querySelector(".tick__chg");
      change.textContent = fmtPct(quote.meta.changePct);
      change.className = "tick__chg " + signClass(quote.meta.changePct);
    });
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
  }

  /* ------------------------------------------------------------------------
     Rendering
     ------------------------------------------------------------------------ */

  function renderAll({ flash = false } = {}) {
    updateCards({ flash });
    updateTicker();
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
          code: company.code,
          name: company.shortName,
          color: company.accent,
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

  function sparklineSvg(points, changePct) {
    const clean = (points || []).filter((point) => Number.isFinite(point[0]) && Number.isFinite(point[1]));
    if (clean.length < 2) return "";

    const width = 300;
    const height = 62;
    const padding = 5;
    const values = clean.map((point) => point[1]);
    let min = Math.min(...values);
    let max = Math.max(...values);
    if (min === max) {
      min -= 1;
      max += 1;
    }

    const x = (index) => (index / (clean.length - 1)) * width;
    const y = (value) => padding + (1 - (value - min) / (max - min)) * (height - padding * 2);
    const color = signClass(changePct) === "down" ? "#ff6b6b" : signClass(changePct) === "up" ? "#4bd69a" : "#9aa894";

    let line = "";
    clean.forEach((point, index) => {
      line += `${index ? "L" : "M"}${x(index).toFixed(2)},${y(point[1]).toFixed(2)}`;
    });
    const area = `${line}L${width},${height}L0,${height}Z`;
    const gradientId = `spark-${++sparkUid}`;

    return `<svg viewBox="0 0 ${width} ${height}" preserveAspectRatio="none" aria-hidden="true">
      <defs>
        <linearGradient id="${gradientId}" x1="0" y1="0" x2="0" y2="1">
          <stop offset="0" stop-color="${color}" stop-opacity="0.2"/>
          <stop offset="1" stop-color="${color}" stop-opacity="0"/>
        </linearGradient>
      </defs>
      <path d="${area}" fill="url(#${gradientId})"/>
      <path d="${line}" fill="none" stroke="${color}" stroke-width="1.6" stroke-linejoin="round" stroke-linecap="round" vector-effect="non-scaling-stroke"/>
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

    const pad = { top: 16, right: width < 520 ? 48 : 58, bottom: 24, left: 10 };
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

    const gradientId = `area-${chartUid}`;
    if (config.showArea && series.length === 1) {
      const gradient = svgNode("linearGradient", { id: gradientId, x1: "0", y1: "0", x2: "0", y2: "1" });
      gradient.appendChild(svgNode("stop", { offset: "0%", "stop-color": series[0].color, "stop-opacity": "0.26" }));
      gradient.appendChild(svgNode("stop", { offset: "100%", "stop-color": series[0].color, "stop-opacity": "0" }));
      defs.appendChild(gradient);
    }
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
          stroke: "rgba(203,218,192,0.075)",
          "stroke-dasharray": "2 4",
        })
      );
      const label = svgNode("text", {
        x: width - pad.right + 8,
        y: lineY + 3,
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
        y: height - 6,
        class: "chart__axis",
        "text-anchor": index === 0 ? "start" : index === 2 ? "end" : "middle",
      });
      label.textContent = xFormat(tMin + (tMax - tMin) * fraction);
      svg.appendChild(label);
    });

    if (config.showArea && series.length === 1) {
      const points = series[0].points;
      let path = "";
      points.forEach(([timestamp, value], index) => {
        path += `${index ? "L" : "M"}${x(timestamp).toFixed(2)},${y(value).toFixed(2)}`;
      });
      path += `L${x(points[points.length - 1][0]).toFixed(2)},${plotBottom.toFixed(2)}`;
      path += `L${x(points[0][0]).toFixed(2)},${plotBottom.toFixed(2)}Z`;
      svg.appendChild(
        svgNode("path", { d: path, fill: `url(#${gradientId})`, "clip-path": `url(#${clipId})` })
      );
    }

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
          "stroke-width": "1.8",
          "stroke-linejoin": "round",
          "stroke-linecap": "round",
          "clip-path": `url(#${clipId})`,
        })
      );

      const last = entry.points[entry.points.length - 1];
      svg.appendChild(svgNode("circle", { cx: x(last[0]), cy: y(last[1]), r: 5.5, fill: entry.color, opacity: "0.15" }));
      svg.appendChild(svgNode("circle", { cx: x(last[0]), cy: y(last[1]), r: 2.4, fill: entry.color }));
    }

    const hover = svgNode("g", { opacity: "0" });
    const guide = svgNode("line", {
      y1: pad.top,
      y2: plotBottom,
      stroke: "rgba(203,218,192,0.4)",
      "stroke-width": "1",
      "stroke-dasharray": "3 3",
    });
    hover.appendChild(guide);
    const hoverDots = series.map((entry) => {
      const dot = svgNode("circle", { r: 3, fill: entry.color, stroke: "#0a100c", "stroke-width": "1.5" });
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
        change.className = "tip__row";
        const changeValue = document.createElement("span");
        changeValue.className = "tip__pct " + signClass(pct);
        changeValue.style.marginLeft = "auto";
        changeValue.textContent = fmtPct(pct);
        change.appendChild(changeValue);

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
      showArea: false,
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
    state.modalReturnFocus = document.activeElement;

    els.modalMeta.textContent = `${selected.code} · NSE · ${selected.sector}`;
    els.modalTitle.textContent = selected.name;
    els.modalDesc.textContent = selected.desc;

    els.modalFocus.innerHTML = "";
    for (const focus of selected.focus) {
      const chip = document.createElement("span");
      chip.className = "focus-chip";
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
    els.modalClose.focus({ preventScroll: true });
  }

  function updateModalQuote() {
    const symbol = state.activeSymbol;
    if (!symbol) return;
    const meta = state.quotes[symbol]?.meta;

    if (!meta) {
      els.modalPrice.textContent = "—";
      els.modalChip.className = "chip chip--flat";
      els.modalChip.textContent = "• —";
      els.modalUpdated.textContent = "Awaiting quote";
      return;
    }

    els.modalPrice.textContent = fmtPrice(meta.price);
    els.modalChip.className = "chip " + chipClass(meta.changePct);
    els.modalChip.textContent = `${arrowFor(meta.changePct)} ${fmtPctAbs(meta.changePct)}`;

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
      series: [{ code: selected.code, color: selected.accent, points }],
      range,
      tooltipMode: "single",
      showArea: true,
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

  function trapFocus(event) {
    const focusable = els.modal.querySelectorAll(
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

    document.addEventListener("keydown", (event) => {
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
  }

  function init() {
    cacheEls();
    buildCards();
    buildTicker();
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
    window.setInterval(tick, 1000);
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", init);
  } else {
    init();
  }
})();
