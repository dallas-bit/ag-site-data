// Builds the data files behind the tools pages (/tools/...).
//
// Ported 2026-12-08 from AdvantageGold/video-page (.github/scripts/tools-data.mjs),
// the script that feeds the live site's tools. Same sources, same checks, same
// output format; only the output folder changed (data/tools/).
//
// Runs in .github/workflows/tools-data.yml (hourly and on demand). Each builder
// is independent: one that fails (a source is down, a number looks wrong) leaves
// ITS existing JSON untouched, the others still write, and the script exits
// non-zero so the run shows red in the Actions tab.
//
//   node scripts/tools-data.mjs              -> writes data/tools/
//   node scripts/tools-data.mjs --dry-run    -> prints, writes nothing
//   node scripts/tools-data.mjs --only=cape  -> one builder
//
// Sources (no API keys needed):
//   FRED (St. Louis Fed)           GDP, S&P 500 (10y), oil, T-bill rate, debt/GDP
//   U.S. Treasury Fiscal Data      Debt to the Penny (daily total public debt)
//   Yahoo Finance chart API        weekly index, ETF and fund history
//   gold-api.com                   gold and silver spot
//   multpl.com                     Shiller CAPE, S&P 500 price and dividend yield (Shiller data)
//
// Gold, silver and the pre-1992 Dow have no free historical source: their files
// are their own history. They were seeded from the live site's files
// (scripts/tools-seed.mjs) and every run adds the newest point.

import { readFile, writeFile, mkdir } from "node:fs/promises";

const OUT = new URL("../data/tools/", import.meta.url);
const DRY = process.argv.includes("--dry-run");
const ONLY = (process.argv.find((a) => a.startsWith("--only=")) || "").slice(7);
const UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Safari/537.36";
const OLD_TOOLS = "https://tools.advantagegold.com";

/* ═══════════ helpers ═══════════ */

// Government sources (FRED, Treasury) get an honest identifier: their bot
// protection blocks browser-looking requests from data-center servers. Yahoo
// and multpl get a browser identifier, which they expect. Every request has a
// time limit so a stalled server can't hold up the run.
const BOT_UA = "advantagegold-tools/1.0 (+https://www.advantagegold.com)";
const uaFor = (url) => (/stlouisfed\.org|treasury\.gov/.test(url) ? BOT_UA : UA);

async function get(url, { type = "text", tries = 4 } = {}) {
  let last;
  for (let attempt = 1; attempt <= tries; attempt++) {
    try {
      const res = await fetch(url, {
        headers: { "User-Agent": uaFor(url), Accept: type === "json" ? "application/json" : "*/*" },
        signal: AbortSignal.timeout(30000),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return type === "json" ? await res.json() : await res.text();
    } catch (err) {
      last = err;
      if (attempt < tries) await new Promise((r) => setTimeout(r, 4000 * attempt));
    }
  }
  throw new Error(`${url.split("?")[0]}: ${last.message}`);
}

// FRED requests go one at a time, a moment apart, and each series is fetched
// once per run (GDP is used by two tools).
const fredCache = new Map();
let fredQueue = Promise.resolve();
function fred(id) {
  if (!fredCache.has(id)) {
    const job = fredQueue.then(() => fredFetch(id));
    fredQueue = job.catch(() => {}).then(() => new Promise((r) => setTimeout(r, 750)));
    fredCache.set(id, job);
  }
  return fredCache.get(id);
}
// FRED occasionally answers a 200 with an HTML page instead of the CSV (rate
// limiting, maintenance). Every FRED series here is monthly or quarterly, so a
// copy saved on a recent successful run is the same data FRED would serve:
// retry a few times, then use the saved copy if it is under FRED_CACHE_DAYS old,
// and only fail the build when there is no recent copy either.
const FRED_CACHE = new URL("fred/", OUT);
const FRED_CACHE_DAYS = 14;
async function fredFetch(id) {
  const url = `https://fred.stlouisfed.org/graph/fredgraph.csv?id=${id}`;
  let last;
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      const text = await get(url);
      if (!text.startsWith("observation_date")) throw new Error("not a CSV");
      const rows = text
        .trim()
        .split("\n")
        .slice(1)
        .map((line) => line.split(","))
        .filter((r) => r[1] !== "" && r[1] !== ".")
        .map((r) => [r[0], Number(r[1])]);
      if (rows.length < 10) throw new Error(`only ${rows.length} rows`);
      if (!DRY) {
        await mkdir(FRED_CACHE, { recursive: true });
        await writeFile(new URL(`${id}.json`, FRED_CACHE), JSON.stringify({ saved: new Date().toISOString(), rows }) + "\n");
      }
      return rows;
    } catch (err) {
      last = err;
      if (attempt < 3) await new Promise((r) => setTimeout(r, 6000 * attempt));
    }
  }
  try {
    const cached = JSON.parse(await readFile(new URL(`${id}.json`, FRED_CACHE), "utf8"));
    const ageDays = (Date.now() - Date.parse(cached.saved)) / 86400000;
    if (cached.rows && cached.rows.length && ageDays <= FRED_CACHE_DAYS) {
      console.warn(`::warning title=FRED ${id}::${last.message}; used the copy saved ${cached.saved.slice(0, 10)} (${Math.round(ageDays)} days old)`);
      return cached.rows;
    }
  } catch (e) {
    /* no usable copy */
  }
  throw new Error(`FRED ${id}: ${last.message}`);
}

// Closes from Yahoo's chart API at the given interval (1wk, 1d, 1mo).
// `adjusted` uses the dividend and split adjusted close (funds); otherwise the
// plain close (indexes, futures). Returns the bars and the quote metadata.
async function yahooBars(symbol, fromISO, { adjusted = false, interval = "1wk" } = {}) {
  const p1 = Math.floor(Date.parse(fromISO + "T00:00:00Z") / 1000);
  const p2 = Math.floor(Date.now() / 1000);
  const url =
    `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(symbol)}` +
    `?period1=${p1}&period2=${p2}&interval=${interval}&includeAdjustedClose=true`;
  const j = await get(url, { type: "json" });
  const r = j.chart && j.chart.result && j.chart.result[0];
  if (!r || !r.timestamp) throw new Error(`Yahoo ${symbol}: no data`);
  const close = adjusted && r.indicators.adjclose ? r.indicators.adjclose[0].adjclose : r.indicators.quote[0].close;
  const out = [];
  r.timestamp.forEach((ts, i) => {
    const v = close[i];
    if (v != null && isFinite(v) && v > 0) out.push([isoDay(ts * 1000), round(v, 4)]);
  });
  // the last bar is the current period; date it by the latest trade, not its start
  if (out.length && r.meta && r.meta.regularMarketTime && !adjusted) {
    const lastDay = isoDay(r.meta.regularMarketTime * 1000);
    if (lastDay > out[out.length - 1][0]) out[out.length - 1][0] = lastDay;
  }
  return { points: out, meta: r.meta || {} };
}

// Weekly closes (the calculators' series).
async function yahoo(symbol, fromISO, opts = {}) {
  return (await yahooBars(symbol, fromISO, opts)).points;
}

const isoDay = (ms) => new Date(ms).toISOString().slice(0, 10);
const round = (v, n = 1) => +Number(v).toFixed(n);
const weekKey = (iso) => Math.floor((Date.parse(iso + "T00:00:00Z") / 86400000 + 3) / 7);
const decimalYear = (iso) => {
  const d = new Date(iso + "T00:00:00Z");
  const y = d.getUTCFullYear();
  return +(y + (d - Date.UTC(y, 0, 1)) / (Date.UTC(y + 1, 0, 1) - Date.UTC(y, 0, 1))).toFixed(3);
};

// keep the last observation of each calendar week
function weekly(points) {
  const out = [];
  let k = null;
  for (const p of points) {
    const pk = weekKey(p[0]);
    if (pk === k) out[out.length - 1] = p;
    else out.push(p);
    k = pk;
  }
  return out;
}

// merge b into a by date (b wins), sorted, then weekly
function merge(a, b) {
  const m = new Map(a.map((p) => [p[0], p[1]]));
  b.forEach((p) => m.set(p[0], p[1]));
  return weekly([...m.entries()].sort((x, y) => (x[0] < y[0] ? -1 : 1)));
}

async function readJSON(rel) {
  try {
    return JSON.parse(await readFile(new URL(rel, OUT), "utf8"));
  } catch {
    return null;
  }
}

// Sanity check before anything is written: enough history, a recent last
// point, and no wild jump against what the site is already showing.
function check(name, points, prev, { minPoints = 100, maxStaleDays = 21, maxJump = 0.35 } = {}) {
  if (!points || points.length < minPoints) throw new Error(`${name}: only ${points ? points.length : 0} points`);
  const last = points[points.length - 1];
  const age = (Date.now() - Date.parse(last[0] + "T00:00:00Z")) / 86400000;
  if (age > maxStaleDays) throw new Error(`${name}: last point ${last[0]} is ${Math.round(age)} days old`);
  if (prev && prev.points && prev.points.length) {
    const pl = prev.points[prev.points.length - 1][1];
    if (pl > 0 && Math.abs(last[1] / pl - 1) > maxJump) {
      throw new Error(`${name}: ${last[1]} vs previous ${pl} is a ${Math.round((last[1] / pl - 1) * 100)}% jump`);
    }
  }
}

/* ═══════════ old tools bootstrap (only if a history file is ever lost) ═══════════ */

async function oldPageSeries(path) {
  const html = await get(OLD_TOOLS + path);
  const m = html.match(/chart1\s*=\s*\{\s*title:'[^']*',\s*type:'[^']*',\s*x:\s*\[([^\]]*)\],\s*y:\s*\[([^\]]*)\]/);
  if (!m) throw new Error(`old tools ${path}: chart data not found`);
  const x = JSON.parse("[" + m[1] + "]");
  const y = m[2].split(",").map(Number);
  const pts = x.map((d, i) => [d, y[i]]).filter((p) => /^\d{4}-\d\d-\d\d$/.test(p[0]) && p[1] > 0);
  if (pts.length < 1000) throw new Error(`old tools ${path}: only ${pts.length} points`);
  return weekly(pts);
}

async function oldServiceSeries(id) {
  const j = await get(`${OLD_TOOLS}/services/calcu/${id}`, { type: "json" });
  const pts = j[0].map((d, i) => [d, Number(j[1][i])]).filter((p) => p[1] > 0);
  if (pts.length < 1000) throw new Error(`old tools ${id}: only ${pts.length} points`);
  return weekly(pts);
}

/* ═══════════ market series (calculators) ═══════════ */

const SERIES = {
  gold: { name: "Gold", unit: "usd_oz", kind: "price", source: "Spot gold (gold-api.com); history from Advantage Gold's records" },
  silver: { name: "Silver", unit: "usd_oz", kind: "price", source: "Spot silver (gold-api.com); history from Advantage Gold's records" },
  sp500: { name: "S&P 500", unit: "index", kind: "price", source: "S&P Dow Jones Indices via Yahoo Finance" },
  sp500tr: { name: "S&P 500 total return", unit: "index", kind: "price", source: "S&P 500 Total Return index via Yahoo Finance" },
  dow: { name: "Dow Jones", unit: "index", kind: "price", source: "S&P Dow Jones Indices via Yahoo Finance; before 1992 from Advantage Gold's records" },
  nasdaq: { name: "Nasdaq", unit: "index", kind: "price", source: "Nasdaq Composite via Yahoo Finance" },
  oil: { name: "Oil", unit: "usd_bbl", kind: "price", source: "WTI crude oil, EIA via FRED to 2000, then NYMEX WTI futures via Yahoo Finance" },
  cash: { name: "Cash", unit: "pct", kind: "yield", source: "3-month Treasury bill rate, Federal Reserve via FRED" },
  gdx: { name: "GDX", unit: "usd", kind: "price", source: "VanEck Gold Miners ETF via Yahoo Finance, distributions reinvested" },
  gdxj: { name: "GDXJ", unit: "usd", kind: "price", source: "VanEck Junior Gold Miners ETF via Yahoo Finance, distributions reinvested" },
  sgdlx: { name: "SGDLX", unit: "usd", kind: "price", source: "Sprott Gold Equity Fund via Yahoo Finance, distributions reinvested" },
};

async function spot(symbol) {
  const j = await get(`https://api.gold-api.com/price/${symbol}`, { type: "json" });
  if (!j || !(j.price > 0)) throw new Error(`gold-api ${symbol}: no price`);
  return [String(j.updatedAt || new Date().toISOString()).slice(0, 10), round(j.price, 2)];
}

// Gold and silver: the file is its own history. Every run adds today's spot price.
async function metal(id, spotSym, oldPath, yahooSym, prev) {
  let pts = prev && prev.points && prev.points.length > 1000 ? prev.points : null;
  const notes = [];
  if (!pts) {
    try {
      pts = await oldPageSeries(oldPath);
      notes.push("seeded from the old tools");
    } catch (err) {
      notes.push(`old tools unavailable (${err.message}), seeded from Yahoo ${yahooSym}`);
      pts = await yahoo(yahooSym, "2000-01-01");
    }
  }
  let latest;
  try {
    latest = await spot(spotSym);
  } catch (err) {
    const y = await yahoo(yahooSym, isoDay(Date.now() - 30 * 86400000));
    latest = y[y.length - 1];
    notes.push(`spot unavailable (${err.message}), used Yahoo ${yahooSym}`);
  }
  return { points: merge(pts, [latest]), notes };
}

async function buildSeries(id, prev) {
  switch (id) {
    case "gold":
      return metal("gold", "XAU", "/gold-vs-sp500", "GC=F", prev);
    case "silver":
      return metal("silver", "XAG", "/silver-vs-sp500", "SI=F", prev);
    case "sp500":
      return { points: await yahoo("^GSPC", "1970-01-01") };
    case "sp500tr":
      return { points: await yahoo("^SP500TR", "1988-01-01") };
    case "nasdaq":
      return { points: await yahoo("^IXIC", "1971-01-01") };
    case "gdx":
      return { points: await yahoo("GDX", "2006-01-01", { adjusted: true }) };
    case "gdxj":
      return { points: await yahoo("GDXJ", "2009-01-01", { adjusted: true }) };
    case "sgdlx":
      return { points: await yahoo("SGDLX", "1998-01-01", { adjusted: true }) };
    case "dow": {
      // Yahoo's Dow starts in 1992; earlier weeks are kept from this file.
      const CUT = "1992-01-06";
      let early = prev && prev.points ? prev.points.filter((p) => p[0] < CUT) : [];
      const notes = [];
      if (early.length < 500) {
        try {
          early = (await oldServiceSeries("optdow")).filter((p) => p[0] < CUT);
          notes.push("pre-1992 seeded from the old tools");
        } catch (err) {
          notes.push(`old tools unavailable (${err.message}), Dow starts in 1992`);
          early = [];
        }
      }
      const late = (await yahoo("^DJI", "1992-01-01")).filter((p) => p[0] >= CUT);
      return { points: weekly(early.concat(late)), notes };
    }
    case "oil": {
      // FRED's spot series runs about a week behind, so the front-month
      // futures contract carries the series from 2000 on, through today.
      const CUT = "2000-08-23";
      const monthly = (await fred("WTISPLC")).filter((p) => p[0] >= "1970-01-01" && p[0] < "1986-01-01");
      const daily = (await fred("DCOILWTICO")).filter((p) => p[1] > 0 && p[0] < CUT);
      const futures = (await yahoo("CL=F", CUT)).filter((p) => p[0] >= CUT);
      if (futures.length < 1000) throw new Error(`oil: only ${futures.length} weeks of futures`);
      return { points: weekly(monthly.concat(daily, futures)) };
    }
    case "cash":
      return { points: (await fred("TB3MS")).filter((p) => p[0] >= "1970-01-01") };
  }
  throw new Error(`unknown series ${id}`);
}

const STALE_DAYS = { cash: 75 }; // the monthly FRED series lags

async function series() {
  const done = [];
  const failed = [];
  for (const id of Object.keys(SERIES)) {
    const rel = `series/${id}.json`;
    try {
      const prev = await readJSON(rel);
      const { points, notes = [] } = await buildSeries(id, prev);
      const meta = SERIES[id];
      check(id, points, meta.kind === "price" ? prev : null, {
        maxStaleDays: STALE_DAYS[id] || 14,
        minPoints: meta.kind === "yield" ? 300 : 200,
      });
      const data = { id, ...meta, updated: new Date().toISOString(), start: points[0][0], points };
      await write(rel, data, `${id}: ${points.length} weekly points, ${points[0][0]} to ${points[points.length - 1].join(" = ")}${notes.length ? " (" + notes.join("; ") + ")" : ""}`);
      done.push(id);
    } catch (err) {
      failed.push(`${id}: ${err.message}`);
    }
  }
  if (failed.length) throw new Error(failed.join(" | ") + ` (wrote ${done.join(", ") || "nothing"})`);
}

/* ═══════════ Warren Buffett Indicator ═══════════
   Wilshire 5000 total market capitalization divided by nominal GDP (BEA,
   GDP, $ billions at an annual rate): Buffett's original definition and the
   one GuruFocus and most published figures use. One point of the Wilshire
   5000 full-cap index is one billion dollars of market value, so the index
   level (Yahoo ^W5000) is the market cap in $ billions. Monthly history since
   1989 (Yahoo's first month), and a reading for today from the latest bar,
   which is live during the trading day and the close afterwards. */

const quarterEndT = (d) => {
  const [y, m] = d.split("-").map(Number);
  return +(y + (m + 2) / 12).toFixed(3);
};
const quarterLabel = (d) => {
  const [y, m] = d.split("-").map(Number);
  return `Q${(m + 2) / 3} ${y}`;
};

function pickExtreme(rows, from, to, better, key = "ratio") {
  return rows
    .filter((q) => q.date >= from && q.date <= to)
    .reduce((m, q) => (m && !better(q[key], m[key]) ? m : q), null);
}
const MAX = (a, b) => a > b;
const MIN = (a, b) => a < b;

async function buffett() {
  const [gdp, monthly, daily] = await Promise.all([
    fred("GDP"),
    yahooBars("^W5000", "1985-01-01", { interval: "1mo" }),
    yahooBars("^W5000", isoDay(Date.now() - 120 * 86400000), { interval: "1d" }),
  ]);
  if (gdp.length < 100) throw new Error(`only ${gdp.length} quarters of GDP`);

  // GDP for a month: the quarter containing it, or the latest quarter
  // published before it (the newest quarter arrives a month after it ends)
  const gdpFor = (iso) => {
    let v = null;
    for (const [d, g] of gdp) {
      if (d <= iso) v = g;
      else break;
    }
    return v;
  };

  // monthly bars are dated the 1st; the close is that month's last trading day
  const months = monthly.points
    .filter((p) => p[0] >= "1989-01-01")
    .map(([d, v]) => {
      const g = gdpFor(d);
      return g ? { date: d, t: decimalYear(d), ratio: (v / g) * 100, capT: v / 1000, gdpT: g / 1000 } : null;
    })
    .filter(Boolean);
  if (months.length < 300) throw new Error(`only ${months.length} months of Wilshire 5000 history`);

  const last = daily.points[daily.points.length - 1];
  const gdpLast = gdp[gdp.length - 1];
  const latestGdpT = gdpLast[1] / 1000;
  const capNowT = last[1] / 1000;
  // Yahoo publishes the Wilshire 5000 once a day (the close), and its "last updated" stamp does not reliably
  // advance with the new bar, so the reading is always labelled as the close of the bar's date, never a clock time.
  const estimate = {
    date: last[0],
    time: null,
    t: decimalYear(last[0]),
    ratio: round((capNowT / latestGdpT) * 100),
    marketCapT: round(capNowT, 2),
    gdpT: round(latestGdpT, 2),
    gdpQuarter: quarterLabel(gdpLast[0]),
    wilshire: round(last[1], 2),
  };
  if (estimate.ratio < 20 || estimate.ratio > 500) throw new Error(`implausible ratio ${estimate.ratio}`);
  const age = (Date.now() - Date.parse(last[0] + "T00:00:00Z")) / 86400000;
  if (age > 7) throw new Error(`latest Wilshire 5000 bar ${last[0]} is ${Math.round(age)} days old`);

  // the current month on the chart is today's reading, not a stale month-start bar
  const hist = months.filter((m) => m.date.slice(0, 7) < last[0].slice(0, 7));
  const asStat = (m) => ({ month: m.date.slice(0, 7), t: m.t, ratio: round(m.ratio) });
  const average = hist.reduce((s, m) => s + m.ratio, 0) / hist.length;
  const record = hist.reduce((m, q) => (q.ratio > m.ratio ? q : m));

  const data = {
    generated: new Date().toISOString(),
    method: "wilshire",
    estimate,
    stats: {
      average: round(average),
      averageFrom: hist[0].date.slice(0, 4),
      record: asStat(record),
      peak2000: asStat(pickExtreme(hist, "1998-01-01", "2001-12-31", MAX)),
      peak2007: asStat(pickExtreme(hist, "2006-01-01", "2008-06-30", MAX)),
      peak2021: asStat(pickExtreme(hist, "2020-07-01", "2022-06-30", MAX)),
      low2009: asStat(pickExtreme(hist, "2008-07-01", "2010-06-30", MIN)),
      low2002: asStat(pickExtreme(hist, "2002-01-01", "2003-06-30", MIN)),
    },
    history: hist.map((m) => [m.t, round(m.ratio)]),
    sources: [
      { label: "Wilshire 5000 Total Market Index (^W5000) via Yahoo Finance", url: "https://finance.yahoo.com/quote/%5EW5000/" },
      { label: "U.S. Bureau of Economic Analysis, gross domestic product (GDP) via FRED", url: "https://fred.stlouisfed.org/series/GDP" },
    ],
  };
  await write("buffett.json", data, `buffett: ${estimate.ratio}% on ${estimate.date} (Wilshire ${estimate.wilshire} / GDP $${estimate.gdpT}T)`);
}

/* ═══════════ CAPE (Shiller P/E) ═══════════
   Robert Shiller's cyclically adjusted P/E, monthly since 1871, with the
   current month's value updated daily, as published by multpl.com from
   Shiller's data. The S&P 500 price and dividend yield from the same source
   give a total return index for the "what came next" table. */

const MONTHS = { Jan: 1, Feb: 2, Mar: 3, Apr: 4, May: 5, Jun: 6, Jul: 7, Aug: 8, Sep: 9, Oct: 10, Nov: 11, Dec: 12 };

async function multpl(path) {
  const html = (await get(`https://www.multpl.com/${path}/table/by-month`)).replace(/&#x2002;|&nbsp;/g, " ");
  const rows = [];
  const re = /<td>\s*([A-Z][a-z]{2}) (\d{1,2}), (\d{4})\s*<\/td>\s*<td>\s*(?:<abbr[^>]*>[^<]*<\/abbr>)?\s*(-?[\d,]+(?:\.\d+)?)%?\s*(?:<abbr[^>]*>[^<]*<\/abbr>)?\s*<\/td>/g;
  let m;
  while ((m = re.exec(html))) {
    const iso = `${m[3]}-${String(MONTHS[m[1]]).padStart(2, "0")}-${m[2].padStart(2, "0")}`;
    rows.push([iso, Number(m[4].replace(/,/g, ""))]);
  }
  if (rows.length < 1000) throw new Error(`multpl ${path}: only ${rows.length} rows`);
  return rows.sort((a, b) => (a[0] < b[0] ? -1 : 1));
}

/* ═══════════ CAPE fallback ═══════════
   multpl.com is the only free source of the daily CAPE. When it can't be
   reached, the CAPE is carried forward from multpl's last reading with the
   S&P 500 (Yahoo ^GSPC). CAPE is the S&P 500 price divided by the 10-year
   average of inflation-adjusted earnings, and that average barely moves over
   a few days, so the last reading times the index's move since then tracks
   multpl's own daily figure closely. History and stats stay as last
   published. The run logs a warning, not an error; once the last real
   reading is CAPE_CARRY_DAYS old the run fails so someone looks. */

const CAPE_CARRY_DAYS = 10; // (old limit, kept for reference; CAPE_MAX_DAYS below is what applies now)

// Carry-forward with drift. CAPE = price / E10, where E10 is the 10-year average of real earnings. E10 moves
// slowly and steadily, so its recent monthly growth (from the published history and the S&P 500 series this
// script already keeps) is applied for the days since multpl's last reading. That keeps the estimate close
// for months, not days. (Robert Shiller's own public file was checked as a base on 2026-12-08: it ends in
// September 2024, so it cannot be used.)
const CAPE_MAX_DAYS = 180;
async function e10Growth(prev) {
  try {
    const sp = JSON.parse(await readFile(new URL("series/sp500.json", OUT), "utf8")).points;
    const byMonth = new Map();
    for (const [d, v] of sp) { const k = d.slice(0, 7); const a = byMonth.get(k) || [0, 0]; a[0] += v; a[1]++; byMonth.set(k, a); }
    // monthly history points only (the last one is the latest daily reading)
    const hist = prev.history.slice(0, -1).slice(-14).map(([tt, v]) => {
      const y = Math.floor(tt), m = Math.min(12, Math.round(((tt - y) * 365.25) / 30.44) + 1);
      const a = byMonth.get(`${y}-${String(m).padStart(2, "0")}`);
      return a ? a[0] / a[1] / v : null;
    }).filter(Boolean);
    if (hist.length < 10) return 0;
    // slope of log(E10) against month number (least squares), which is steadier than first-to-last
    const n = hist.length, xs = hist.map((_, i) => i), ys = hist.map(Math.log);
    const mx = xs.reduce((s, x) => s + x, 0) / n, my = ys.reduce((s, y) => s + y, 0) / n;
    const g = Math.exp(xs.reduce((s, x, i) => s + (x - mx) * (ys[i] - my), 0) / xs.reduce((s, x) => s + (x - mx) ** 2, 0)) - 1;
    // ten-year average earnings cannot fall or jump month to month: keep the correction inside a plausible band
    return Math.max(0, Math.min(0.008, g));
  } catch (e) {
    return 0;
  }
}

async function capeFromSp500(reason) {
  let prev;
  try {
    prev = JSON.parse(await readFile(new URL("cape.json", OUT), "utf8"));
  } catch (e) {
    throw new Error(`${reason}; no previous cape.json to carry forward`);
  }
  // always scale from multpl's own last reading, never from a carried value
  const base = prev.latest.base || { date: prev.latest.date, value: prev.latest.value };
  const ageDays = (Date.now() - Date.parse(base.date + "T00:00:00Z")) / 86400000;
  if (!(ageDays <= CAPE_MAX_DAYS)) {
    throw new Error(`${reason}; multpl's last reading (${base.date}) is ${Math.round(ageDays)} days old, too old to carry forward`);
  }

  const from = isoDay(Date.parse(base.date + "T00:00:00Z") - 10 * 86400000);
  const { points } = await yahooBars("^GSPC", from, { interval: "1d" });
  const closeOn = (iso) => {
    let v = null;
    for (const [d, c] of points) {
      if (d <= iso) v = c;
      else break;
    }
    return v;
  };
  const p0 = closeOn(base.date);
  const last = points[points.length - 1];
  if (!p0 || !last) throw new Error(`${reason}; no S&P 500 close to carry CAPE forward from ${base.date}`);
  const g = await e10Growth(prev);
  const months = (Date.parse(last[0] + "T00:00:00Z") - Date.parse(base.date + "T00:00:00Z")) / 86400000 / 30.44;
  const value = (base.value * (last[1] / p0)) / Math.pow(1 + g, months);
  if (!(value > 3 && value < 80)) throw new Error(`${reason}; implausible carried-forward CAPE ${value}`);

  const latest = {
    date: last[0],
    t: decimalYear(last[0]),
    value: round(value, 2),
    method: "sp500",
    base: { date: base.date, value: base.value, sp500: round(p0, 2) },
    e10GrowthPerMonth: round(g * 100, 3),
    sp500: round(last[1], 2),
  };
  const data = {
    ...prev,
    generated: new Date().toISOString(),
    latest,
    // the last history point is always the latest reading, so replace it
    history: prev.history.slice(0, -1).concat([[latest.t, latest.value]]),
  };
  await write(
    "cape.json",
    data,
    `cape: ${latest.value} on ${latest.date}, carried forward from multpl's ${base.date} reading (${base.value}) with the S&P 500 (${latest.base.sp500} to ${latest.sp500}) and ${latest.e10GrowthPerMonth}% a month earnings drift`,
  );
  console.warn(`::warning title=cape::${reason}; carried CAPE forward from multpl's ${base.date} reading with the S&P 500 close`);
}

async function cape() {
  let pe, price, yld;
  try {
    [pe, price, yld] = await Promise.all([
      multpl("shiller-pe"),
      multpl("s-p-500-historical-prices"),
      multpl("s-p-500-dividend-yield"),
    ]);
  } catch (err) {
    return capeFromSp500(err.message);
  }

  const latest = pe[pe.length - 1];
  if (!(latest[1] > 3 && latest[1] < 80)) throw new Error(`implausible CAPE ${latest[1]}`);
  const age = (Date.now() - Date.parse(latest[0] + "T00:00:00Z")) / 86400000;
  if (age > 10) throw new Error(`latest CAPE ${latest[0]} is ${Math.round(age)} days old`);

  // Monthly rows. The newest row in each table is today's value for the
  // current month, so it is left out of the monthly history (and shown as
  // "latest" instead). Tables date months differently (the 1st, or the last
  // day), so everything is keyed by YYYY-MM.
  const byMonth = (tbl) => new Map(tbl.slice(0, -1).map((p) => [p[0].slice(0, 7), p[1]]));
  const peMonths = byMonth(pe);
  const rows = [...peMonths.entries()].map(([m, v]) => ({ date: m + "-01", t: decimalYear(m + "-01"), v }));
  const average = rows.reduce((s, r) => s + r.v, 0) / rows.length;
  const sorted = rows.map((r) => r.v).sort((a, b) => a - b);
  const median = sorted[Math.floor(sorted.length / 2)];
  const asStat = (r) => ({ month: r.date.slice(0, 7), t: r.t, value: round(r.v) });

  // what came next: average annual total return over the following 10 years,
  // grouped by the starting CAPE (Shiller's classic test of the measure)
  const priceByMonth = byMonth(price);
  const yldByMonth = byMonth(yld);
  const months = rows.map((r) => r.date.slice(0, 7)).filter((m) => priceByMonth.has(m) && yldByMonth.has(m));
  const tr = new Map();
  let level = 100;
  months.forEach((m, i) => {
    if (i > 0) {
      const pm = months[i - 1];
      const p0 = priceByMonth.get(pm), p1 = priceByMonth.get(m), y0 = yldByMonth.get(pm) / 100;
      level *= (p1 + (y0 * p0) / 12) / p0;
    }
    tr.set(m, level);
  });
  const peByMonth = new Map(rows.map((r) => [r.date.slice(0, 7), r.v]));
  const BUCKETS = [
    { label: "Below 10", lo: 0, hi: 10 },
    { label: "10 to 15", lo: 10, hi: 15 },
    { label: "15 to 20", lo: 15, hi: 20 },
    { label: "20 to 25", lo: 20, hi: 25 },
    { label: "25 to 30", lo: 25, hi: 30 },
    { label: "Above 30", lo: 30, hi: 1e9 },
  ];
  const forward = (years) => {
    const fwd = BUCKETS.map((b) => ({ ...b, vals: [] }));
    months.forEach((m) => {
      const [y, mo] = m.split("-").map(Number);
      const end = `${y + years}-${String(mo).padStart(2, "0")}`;
      if (!tr.has(end)) return;
      const ann = (Math.pow(tr.get(end) / tr.get(m), 1 / years) - 1) * 100;
      const v = peByMonth.get(m);
      const b = fwd.find((x) => v >= x.lo && v < x.hi);
      if (b) b.vals.push(ann);
    });
    return fwd.map((b) => {
      const s = b.vals.slice().sort((a, c) => a - c);
      return {
        label: b.label,
        months: s.length,
        median: s.length ? round(s[Math.floor(s.length / 2)]) : null,
        average: s.length ? round(s.reduce((a, c) => a + c, 0) / s.length) : null,
        worst: s.length ? round(s[0]) : null,
        best: s.length ? round(s[s.length - 1]) : null,
      };
    });
  };
  const nextTen = forward(10);
  const nextFive = forward(5);
  const firstFwd = months[0];

  const data = {
    generated: new Date().toISOString(),
    latest: { date: latest[0], t: decimalYear(latest[0]), value: round(latest[1], 2) },
    stats: {
      average: round(average),
      median: round(median),
      from: rows[0].date.slice(0, 4),
      peak1929: asStat(pickExtreme(rows, "1928-01-01", "1930-12-31", MAX, "v")),
      peak2000: asStat(pickExtreme(rows, "1998-01-01", "2001-12-31", MAX, "v")),
      peak2021: asStat(pickExtreme(rows, "2020-07-01", "2022-06-30", MAX, "v")),
      peak2007: asStat(pickExtreme(rows, "2006-01-01", "2008-06-30", MAX, "v")),
      low1982: asStat(pickExtreme(rows, "1980-01-01", "1983-12-31", MIN, "v")),
      low2009: asStat(pickExtreme(rows, "2008-07-01", "2010-06-30", MIN, "v")),
      low1920: asStat(pickExtreme(rows, "1917-01-01", "1922-12-31", MIN, "v")),
    },
    nextTen: { from: firstFwd ? firstFwd.slice(0, 4) : null, rows: nextTen },
    nextFive: { from: firstFwd ? firstFwd.slice(0, 4) : null, rows: nextFive },
    history: rows.map((r) => [r.t, round(r.v, 2)]).concat([[decimalYear(latest[0]), round(latest[1], 2)]]),
    sources: [
      { label: "Robert Shiller, online stock market data (CAPE, S&P 500 price and dividends)", url: "https://shillerdata.com/" },
      { label: "Multpl, Shiller P/E by month (current value updated daily)", url: "https://www.multpl.com/shiller-pe/table/by-month" },
    ],
  };
  await write("cape.json", data, `cape: ${latest[1]} on ${latest[0]}, average ${round(average)}`);
}

/* ═══════════ Debt to GDP ═══════════
   Total public debt outstanding (Treasury, Debt to the Penny, daily) divided
   by the latest nominal GDP (BEA, annual rate). History is FRED's quarterly
   total public debt as a percent of GDP (GFDEGDQ188S), the same definition. */

async function debt() {
  const penny = await get(
    "https://api.fiscaldata.treasury.gov/services/api/fiscal_service/v2/accounting/od/debt_to_penny" +
      "?fields=record_date,tot_pub_debt_out_amt&sort=-record_date&page%5Bsize%5D=420",
    { type: "json" },
  );
  const rows = (penny.data || [])
    .map((r) => [r.record_date, Number(r.tot_pub_debt_out_amt)])
    .filter((r) => r[1] > 0);
  if (rows.length < 200) throw new Error(`Debt to the Penny: only ${rows.length} rows`);
  const [today, yearAgo] = [rows[0], rows.find((r) => r[0] <= isoDay(Date.parse(rows[0][0]) - 365 * 86400000))];
  if (!yearAgo) throw new Error("Debt to the Penny: no row a year back");

  const [gdp, hist, pop] = await Promise.all([fred("GDP"), fred("GFDEGDQ188S"), fred("POPTHM")]);
  const gdpLast = gdp[gdp.length - 1];
  const popLast = pop[pop.length - 1];
  const debtT = today[1] / 1e12;
  const gdpT = gdpLast[1] / 1000;
  const ratio = (debtT / gdpT) * 100;
  if (!(ratio > 30 && ratio < 300)) throw new Error(`implausible debt to GDP ${ratio}`);
  const days = (Date.parse(today[0]) - Date.parse(yearAgo[0])) / 86400000;
  const perSecond = (today[1] - yearAgo[1]) / (days * 86400);

  const q = hist.map(([d, v]) => ({ date: d, t: quarterEndT(d), v }));
  const asStat = (r) => ({ quarter: quarterLabel(r.date), t: r.t, value: round(r.v) });
  const average = q.reduce((s, r) => s + r.v, 0) / q.length;
  const lastQ = q[q.length - 1];

  const data = {
    generated: new Date().toISOString(),
    latest: {
      date: today[0],
      t: decimalYear(today[0]),
      debt: Math.round(today[1]),
      debtT: round(debtT, 2),
      gdpT: round(gdpT, 2),
      gdpQuarter: quarterLabel(gdpLast[0]),
      ratio: round(ratio),
      perPerson: Math.round(today[1] / (popLast[1] * 1000)),
      population: Math.round(popLast[1] * 1000),
      perSecond: Math.round(perSecond),
      yearAgo: { date: yearAgo[0], debt: Math.round(yearAgo[1]) },
    },
    official: { quarter: quarterLabel(lastQ.date), t: lastQ.t, ratio: round(lastQ.v) },
    stats: {
      average: round(average),
      from: quarterLabel(q[0].date),
      first: asStat(q[0]),
      low: asStat(pickExtreme(q, "1970-01-01", "1985-12-31", MIN, "v")),
      pre2008: asStat(pickExtreme(q, "2007-01-01", "2007-12-31", MIN, "v")),
      peak2020: asStat(pickExtreme(q, "2020-01-01", "2021-12-31", MAX, "v")),
      crossed100: (() => {
        const r = q.find((x) => x.v >= 100);
        return r ? asStat(r) : null;
      })(),
    },
    history: q.map((r) => [r.t, round(r.v)]),
    sources: [
      { label: "U.S. Treasury, Debt to the Penny (total public debt outstanding)", url: "https://fiscaldata.treasury.gov/datasets/debt-to-the-penny/" },
      { label: "U.S. Bureau of Economic Analysis, gross domestic product (GDP)", url: "https://fred.stlouisfed.org/series/GDP" },
      { label: "Total public debt as a percent of GDP (GFDEGDQ188S)", url: "https://fred.stlouisfed.org/series/GFDEGDQ188S" },
      { label: "U.S. Census Bureau, population (POPTHM)", url: "https://fred.stlouisfed.org/series/POPTHM" },
    ],
  };
  await write("debt.json", data, `debt: ${round(ratio)}% on ${today[0]} ($${round(debtT, 2)}T / $${round(gdpT, 2)}T)`);
}

/* ═══════════ run ═══════════ */

async function write(rel, data, summary) {
  if (DRY) {
    console.log("[dry run]", summary);
    return;
  }
  const url = new URL(rel, OUT);
  await mkdir(new URL(".", url), { recursive: true });
  await writeFile(url, JSON.stringify(data) + "\n");
  console.log("wrote", rel, "|", summary);
}

const builders = { buffett, cape, debt, series };

// A FRED outage is tolerated for a while: every FRED series here is monthly or
// quarterly, so a previous output file under TOLERATE_DAYS old is still the
// current data. Such a failure is logged as a warning and the previous file
// stays; anything else (or an older file) fails the run so someone looks.
const TOLERATE_DAYS = 14;
async function outputAgeDays(rel) {
  try {
    const j = JSON.parse(await readFile(new URL(rel, OUT), "utf8"));
    const t = Date.parse(j.generated || j.updated);
    return isFinite(t) ? (Date.now() - t) / 86400000 : Infinity;
  } catch (e) {
    return Infinity;
  }
}
async function tolerable(name, message) {
  const parts = message.replace(/ \(wrote [^)]*\)$/, "").split(" | ");
  if (!parts.every((p) => /\bFRED\b/.test(p))) return false;
  const rels = name === "series" ? parts.map((p) => `series/${p.split(":")[0].trim()}.json`) : [`${name}.json`];
  const ages = await Promise.all(rels.map(outputAgeDays));
  return ages.every((a) => a <= TOLERATE_DAYS);
}

let failed = 0;
for (const [name, build] of Object.entries(builders)) {
  if (ONLY && ONLY !== name) continue;
  try {
    await build();
  } catch (err) {
    if (await tolerable(name, err.message)) {
      console.warn(`::warning title=${name}::${err.message} (FRED is unavailable; kept the previous file, which is under ${TOLERATE_DAYS} days old)`);
      continue;
    }
    failed++;
    console.error(`::error title=${name}::${err.message} (kept the previous file)`);
  }
}
if (failed) process.exit(1);
