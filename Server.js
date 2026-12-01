'use strict';

/**
 * NIFTY V2 PRO AUTO SCANNER
 * Upstox read-only market data
 * Virtual trades only — NO real order placement
 * Node.js 18+ recommended
 */

const express = require('express');
const fs = require('fs');
const path = require('path');
const dns = require('dns');

dns.setDefaultResultOrder('ipv4first');

const app = express();
app.use(express.json({ limit: '1mb' }));

app.use((req, res, next) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET,OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');

  if (req.method === 'OPTIONS') {
    return res.sendStatus(204);
  }

  next();
});

const PORT = process.env.PORT || 3000;
const TOKEN = process.env.UPSTOX_ACCESS_TOKEN;

const UNDERLYING = 'NSE_INDEX|Nifty 50';

const POLL_MS = 10000;
const SCAN_EVERY_MS = 15000;

const RULES = {
  premiumMin: 25,
  premiumMax: 45,
  lateSpikePercent: 12,

  initialSLPercent: 10,

  trigger1: 15,
  lock1: 1,

  trigger2: 25,
  lock2: 15,

  maxTrades: 4,
  dailyProfitLimit: 800,
  requiredWins: 2,

  cooldownMinutes: 15,
  targetPercent: 30,

  quantityFallback: 65,
  nearATMStrikes: 3
};

const DATA_DIR = process.env.DATA_DIR || '/data';

const DATA_FILE = path.join(
  DATA_DIR,
  'nifty-v2pro-paper.json'
);

let state = {
  nifty: null,
  indicators: null,

  market: 'UNKNOWN',
  feed: 'Disconnected',

  scanner: {
    status: 'Starting',
    reason: 'Waiting for market data',
    side: null,
    candidates: [],
    selected: null,
    updatedAt: null
  },

  openTrade: null,
  trades: [],
  activity: [],

  daily: {
    date: null,
    trades: 0,
    wins: 0,
    losses: 0,
    pnl: 0,
    locked: false,
    cooldownUntil: null
  },

  lastCycle: null,
  lastScan: null,
  error: null,
  storageError: null
};

// TERMINAL LOG
function log(type, msg, details = {}) {
  const entry = {
    time: new Date().toISOString(),
    type,
    message: msg,
    details
  };

  state.activity.unshift(entry);
  state.activity = state.activity.slice(0, 250);

  console.log(`[${type}] ${msg}`, details);
}

// LOAD SAVED PAPER TRADES
function load() {
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });

    if (fs.existsSync(DATA_FILE)) {
      const saved = JSON.parse(
        fs.readFileSync(DATA_FILE, 'utf8')
      );

      state.trades = Array.isArray(saved.trades)
        ? saved.trades
        : [];

      state.daily = saved.daily || state.daily;

      state.openTrade =
        state.trades.find(t => t.status === 'OPEN') || null;
    }
  } catch (e) {
    state.storageError = e.message;

    log('STORAGE_ERROR', 'Load failed', {
      error: e.message
    });
  }
}

// SAVE PAPER TRADES
function save() {
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });

    const tmp = DATA_FILE + '.tmp';

    fs.writeFileSync(
      tmp,
      JSON.stringify({
        trades: state.trades,
        daily: state.daily
      }, null, 2)
    );

    fs.renameSync(tmp, DATA_FILE);

    state.storageError = null;
  } catch (e) {
    state.storageError = e.message;

    log('STORAGE_ERROR', 'Save failed', {
      error: e.message
    });
  }
}

load();

const enc = encodeURIComponent;

// UPSTOX READ-ONLY API
async function apiGet(url) {
  if (!TOKEN) {
    throw Error(
      'UPSTOX_ACCESS_TOKEN not set in Railway Variables'
    );
  }

  const r = await fetch(url, {
    headers: {
      Authorization: `Bearer ${TOKEN}`,
      Accept: 'application/json'
    },
    signal: AbortSignal.timeout(15000)
  });

  let j;

  try {
    j = await r.json();
  } catch {
    throw Error(
      `Upstox returned invalid JSON (HTTP ${r.status})`
    );
  }

  if (!r.ok || j.status === 'error') {
    throw Error(
      `Upstox ${r.status}: ${j.message || 'API request failed'}`
    );
  }

  return j;
}

// INDIAN TIME HELPERS
function istParts(date = new Date()) {
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Asia/Kolkata',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    weekday: 'short',
    hourCycle: 'h23'
  }).formatToParts(date);

  return Object.fromEntries(
    parts.map(p => [p.type, p.value])
  );
}

function istDate() {
  const p = istParts();

  return `${p.year}-${p.month}-${p.day}`;
}

function istMinutes() {
  const p = istParts();

  return +p.hour * 60 + +p.minute;
}

function marketOpen() {
  const p = istParts();

  return (
    !['Sat', 'Sun'].includes(p.weekday) &&
    istMinutes() >= 555 &&
    istMinutes() < 930
  );
}

function entryAllowed() {
  const p = istParts();

  return (
    !['Sat', 'Sun'].includes(p.weekday) &&
    istMinutes() >= 555 &&
    istMinutes() <= 915
  );
}

// DAILY COUNTER RESET
function updateDay() {
  const d = istDate();

  if (state.daily.date !== d) {
    state.daily = {
      date: d,
      trades: 0,
      wins: 0,
      losses: 0,
      pnl: 0,
      locked: false,
      cooldownUntil: null
    };

    save();

    log('DAY_RESET', 'Daily counters reset', {
      date: d
    });
  }
}

// EMA CALCULATION
function ema(vals, period) {
  if (!vals || vals.length < period) {
    return null;
  }

  const k = 2 / (period + 1);

  let e = vals
    .slice(0, period)
    .reduce((a, b) => a + b, 0) / period;

  for (let i = period; i < vals.length; i++) {
    e = vals[i] * k + e * (1 - k);
  }

  return e;
}

// RSI CALCULATION
function rsi(vals, p = 14) {
  if (!vals || vals.length <= p) {
    return null;
  }

  let up = 0;
  let dn = 0;

  for (let i = 1; i <= p; i++) {
    const d = vals[i] - vals[i - 1];

    if (d > 0) {
      up += d;
    } else {
      dn -= d;
    }
  }

  let ag = up / p;
  let al = dn / p;

  for (let i = p + 1; i < vals.length; i++) {
    const d = vals[i] - vals[i - 1];

    ag = (ag * (p - 1) + Math.max(0, d)) / p;
    al = (al * (p - 1) + Math.max(0, -d)) / p;
  }

  return al === 0
    ? 100
    : 100 - 100 / (1 + ag / al);
}

// ONLY COMPLETED 5-MINUTE CANDLES
function candlesFrom(rows) {
  const now = Date.now();
  const m = new Map();

  for (const c of rows || []) {
    const t = Date.parse(c[0]);

    if (!Number.isFinite(t) || t + 300000 > now) {
      continue;
    }

    const o = {
      time: t,
      open: +c[1],
      high: +c[2],
      low: +c[3],
      close: +c[4],
      volume: +(c[5] || 0)
    };

    if (Object.values(o).slice(1).every(Number.isFinite)) {
      m.set(t, o);
    }
  }

  return [...m.values()].sort(
    (a, b) => a.time - b.time
  );
}

function dateOffset(days) {
  const d = istDate();
  const dt = new Date(d + 'T00:00:00Z');

  dt.setUTCDate(dt.getUTCDate() - days);

  return dt.toISOString().slice(0, 10);
}

// GET 5-MINUTE CANDLES
async function candles5(key) {
  const base =
    'https://api.upstox.com/v3/historical-candle/';

  const to = dateOffset(0);
  const from = dateOffset(7);

  const [h, i] = await Promise.all([
    apiGet(
      base + enc(key) + '/minutes/5/' + to + '/' + from
    ),

    apiGet(
      base + 'intraday/' + enc(key) + '/minutes/5'
    )
  ]);

  return candlesFrom([
    ...(h.data?.candles || []),
    ...(i.data?.candles || [])
  ]);
}

// GET LIVE LTP
async function quote(key) {
  const j = await apiGet(
    'https://api.upstox.com/v3/market-quote/ltp?instrument_key=' +
    enc(key)
  );

  const q = Object.values(j.data || {})[0];

  const p = Number(q?.last_price);

  if (!(p > 0)) {
    throw Error('LTP unavailable for ' + key);
  }

  return p;
}

// NIFTY INDICATOR ANALYSIS
async function indexAnalysis() {
  const [spot, cs] = await Promise.all([
    quote(UNDERLYING),
    candles5(UNDERLYING)
  ]);

  const close = cs.map(c => c.close);
  const last = cs.at(-1);

  const e9 = ema(close, 9);
  const e21 = ema(close, 21);
  const rv = rsi(close, 14);

  let vw = null;

  const todays = cs.filter(c => {
    const local = new Intl.DateTimeFormat('en-CA', {
      timeZone: 'Asia/Kolkata',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit'
    }).format(new Date(c.time));

    return local === istDate() && c.volume > 0;
  });

  if (todays.length) {
    const v = todays.reduce(
      (s, c) => s + c.volume,
      0
    );

    if (v) {
      vw = todays.reduce(
        (s, c) =>
          s + ((c.high + c.low + c.close) / 3) * c.volume,
        0
      ) / v;
    }
  }

  if (vw === null) {
    const t = cs.filter(c =>
      new Intl.DateTimeFormat('en-CA', {
        timeZone: 'Asia/Kolkata',
        year: 'numeric',
        month: '2-digit',
        day: '2-digit'
      }).format(new Date(c.time)) === istDate()
    );

    if (t.length) {
      vw = t.reduce(
        (s, c) =>
          s + (c.high + c.low + c.close) / 3,
        0
      ) / t.length;
    }
  }

  let signal = 'WAIT';
  let reason = 'Indicator confluence not met';

  if (
    last &&
    e9 !== null &&
    e21 !== null &&
    rv !== null &&
    vw !== null
  ) {
    if (
      last.close > e9 &&
      e9 > e21 &&
      last.close > vw &&
      rv >= 55 &&
      rv <= 70
    ) {
      signal = 'BUY CE';

      reason =
        'NIFTY completed candle above EMA9>EMA21 and VWAP; RSI 55–70';

    } else if (
      last.close < e9 &&
      e9 < e21 &&
      last.close < vw &&
      rv >= 30 &&
      rv <= 45
    ) {
      signal = 'BUY PE';

      reason =
        'NIFTY completed candle below EMA9<EMA21 and VWAP; RSI 30–45';
    }
  }

  return {
    spot,
    signal,
    reason,

    ema9: e9,
    ema21: e21,
    vwap: vw,

    vwapSource: todays.some(c => c.volume > 0)
      ? 'NIFTY volume-weighted'
      : 'Typical-price average proxy',

    rsi: rv,

    candle: last
      ? {
          ...last,
          time: new Date(last.time).toISOString()
        }
      : null,

    completedCandles: cs.length,
    updatedAt: new Date().toISOString()
  };
}// ===============================
// PART 2: LIVE MARKET + SCANNER
// ===============================

const API = 'https://api.upstox.com';

function apiDate() {
  return istDate();
}

async function getNiftyQuote() {
  const url =
    `${API}/v2/market-quote/ltp?instrument_key=${enc(UNDERLYING)}`;

  const j = await apiGet(url);

  const data = j.data || {};
  const key = Object.keys(data)[0];

  if (!key || !data[key]) {
    throw Error('NIFTY LTP unavailable');
  }

  return Number(data[key].last_price);
}

async function getCandles(instrumentKey) {
  const url =
    `${API}/v3/historical-candle/intraday/` +
    `${enc(instrumentKey)}/minutes/5`;

  const j = await apiGet(url);

  const rows = j.data?.candles || [];

  const now = Date.now();

  // Candle timestamp is the candle START.
  // Include only fully completed 5-minute candles.
  const completed = rows
    .map(c => ({
      timestamp: c[0],
      time: Date.parse(c[0]),
      open: Number(c[1]),
      high: Number(c[2]),
      low: Number(c[3]),
      close: Number(c[4]),
      volume: Number(c[5] || 0),
      oi: Number(c[6] || 0)
    }))
    .filter(c =>
      Number.isFinite(c.time) &&
      c.time + 5 * 60 * 1000 <= now
    )
    .sort((a, b) => a.time - b.time);

  return completed;
}

function calculateIndicators(candles) {
  if (!candles || candles.length < 22) {
    return null;
  }

  const closes = candles.map(c => c.close);

  const e9 = ema(closes, 9);
  const e21 = ema(closes, 21);
  const r = rsi(closes, 14);

  // VWAP using candle typical price and volume.
  let totalPV = 0;
  let totalV = 0;

  for (const c of candles) {
    const typical =
      (c.high + c.low + c.close) / 3;

    if (c.volume > 0) {
      totalPV += typical * c.volume;
      totalV += c.volume;
    }
  }

  // If volume unavailable, use typical-price average.
  const vwap = totalV > 0
    ? totalPV / totalV
    : candles.reduce(
        (sum, c) =>
          sum + (c.high + c.low + c.close) / 3,
        0
      ) / candles.length;

  return {
    ema9: e9,
    ema21: e21,
    rsi14: r,
    vwap,
    close: closes.at(-1),
    previousClose: closes.at(-2),
    candle: candles.at(-1),
    candleCount: candles.length
  };
}

function getNiftySignal(price, ind) {
  if (!ind) {
    return {
      signal: 'WAIT',
      reason: 'Waiting for 22 completed candles'
    };
  }

  const ce =
    price > ind.ema9 &&
    ind.ema9 > ind.ema21 &&
    price > ind.vwap &&
    ind.rsi14 >= 55 &&
    ind.rsi14 <= 70;

  const pe =
    price < ind.ema9 &&
    ind.ema9 < ind.ema21 &&
    price < ind.vwap &&
    ind.rsi14 >= 30 &&
    ind.rsi14 <= 45;

  if (ce) {
    return {
      signal: 'BUY CE',
      reason: 'NIFTY bullish confluence'
    };
  }

  if (pe) {
    return {
      signal: 'BUY PE',
      reason: 'NIFTY bearish confluence'
    };
  }

  const reasons = [];

  if (ind.rsi14 > 70) reasons.push('RSI too high');
  if (ind.rsi14 < 30) reasons.push('RSI too low');

  if (price <= ind.ema9) reasons.push('Price below EMA9');
  if (price >= ind.ema9) reasons.push('Price above EMA9');

  if (price <= ind.vwap) reasons.push('Below VWAP');
  if (price >= ind.vwap) reasons.push('Above VWAP');

  return {
    signal: 'WAIT',
    reason: reasons.join(' | ') || 'Confluence not met'
  };
}

// Fetch option contracts for current week.
async function getContracts() {
  const url =
    `${API}/v2/option/contract` +
    `?instrument_key=${enc(UNDERLYING)}` +
    `&expiry_date=current_week`;

  const j = await apiGet(url);

  return j.data || [];
}

async function getOptionChain(expiry) {
  const url =
    `${API}/v2/option/chain` +
    `?instrument_key=${enc(UNDERLYING)}` +
    `&expiry_date=${enc(expiry)}`;

  const j = await apiGet(url);

  return j.data || [];
}

function getOptionLTP(option) {
  return Number(option?.market_data?.ltp || 0);
}

function selectNearATM(chain, spot, side) {
  const rows = chain
    .filter(row => row && row.strike_price)
    .sort((a, b) =>
      Math.abs(a.strike_price - spot) -
      Math.abs(b.strike_price - spot)
    );

  const near = rows.slice(0, RULES.nearATMStrikes);

  return near.map(row => {
    const option = side === 'CE'
      ? row.call_options
      : row.put_options;

    if (!option) return null;

    return {
      strike: Number(row.strike_price),
      side,
      instrumentKey: option.instrument_key,
      premium: getOptionLTP(option),
      marketData: option.market_data || {},
      greeks: option.option_greeks || {},
      expiry: row.expiry
    };
  }).filter(Boolean);
}

function candleDirection(candle) {
  if (!candle) return 'UNKNOWN';

  if (candle.close > candle.open) return 'BULLISH';
  if (candle.close < candle.open) return 'BEARISH';

  return 'DOJI';
}

async function scanOptionCandidate(candidate) {
  try {
    const candles = await getCandles(
      candidate.instrumentKey
    );

    if (candles.length < 10) {
      return {
        ...candidate,
        eligible: false,
        reason: 'Not enough completed option candles'
      };
    }

    const closes = candles.map(c => c.close);

    const optionEMA9 = ema(closes, 9);

    const priorEMA9 = ema(closes.slice(0, -1), 9);

    const last = candles.at(-1);

    const direction = candleDirection(last);

    const slopeUp =
      optionEMA9 !== null &&
      priorEMA9 !== null &&
      optionEMA9 > priorEMA9;

    const slopeDown =
      optionEMA9 !== null &&
      priorEMA9 !== null &&
      optionEMA9 < priorEMA9;

    const spike = optionEMA9 > 0
      ? ((candidate.premium - optionEMA9) /
          optionEMA9) * 100
      : 999;

    const premiumOK =
      candidate.premium >= RULES.premiumMin &&
      candidate.premium <= RULES.premiumMax;

    const spikeOK =
      spike <= RULES.lateSpikePercent;

    const candleOK = candidate.side === 'CE'
      ? direction === 'BULLISH'
      : direction === 'BEARISH';

    const slopeOK = candidate.side === 'CE'
      ? slopeUp
      : slopeDown;

    const checks = {
      premiumOK,
      spikeOK,
      candleOK,
      slopeOK
    };

    const eligible =
      premiumOK &&
      spikeOK &&
      candleOK &&
      slopeOK;

    let reason = 'All filters passed';

    if (!premiumOK) {
      reason = `Premium ₹${candidate.premium} outside range`;
    } else if (!spikeOK) {
      reason = `Late spike ${spike.toFixed(1)}%`;
    } else if (!candleOK) {
      reason = `5m candle ${direction}`;
    } else if (!slopeOK) {
      reason = 'EMA9 slope not confirmed';
    }

    return {
      ...candidate,
      optionEMA9,
      emaSlope: slopeUp ? 'UP' :
        slopeDown ? 'DOWN' : 'FLAT',
      spikePercent: spike,
      candleDirection: direction,
      candleTime: last.timestamp,
      checks,
      eligible,
      reason
    };

  } catch (e) {
    return {
      ...candidate,
      eligible: false,
      reason: e.message
    };
  }
}// =================================
// PART 3: AUTO VIRTUAL TRADE ENGINE
// =================================

let cycleBusy = false;

let contractsCache = [];
let chainCache = [];
let chainCacheExpiry = 0;

let scannerBusy = false;

function entryAllowed() {
  updateDay();

  if (!entryAllowedMarketTime()) {
    return false;
  }

  if (state.daily.locked) {
    return false;
  }

  if (state.daily.trades >= RULES.maxTrades) {
    return false;
  }

  if (state.daily.wins >= RULES.requiredWins &&
      state.daily.pnl >= RULES.dailyProfitLimit) {
    state.daily.locked = true;
    save();
    return false;
  }

  if (state.openTrade) {
    return false;
  }

  if (state.daily.cooldownUntil &&
      Date.now() < state.daily.cooldownUntil) {
    return false;
  }

  return true;
}

function entryAllowedMarketTime() {
  return entryAllowed();
}

function getDailyLockReason() {
  if (state.daily.locked) {
    return 'DAILY PROFIT LOCK';
  }

  if (state.daily.trades >= RULES.maxTrades) {
    return 'MAX TRADES REACHED';
  }

  if (state.daily.wins >= RULES.requiredWins &&
      state.daily.pnl >= RULES.dailyProfitLimit) {
    return '₹800 DAILY PROFIT LOCK';
  }

  if (state.daily.cooldownUntil &&
      Date.now() < state.daily.cooldownUntil) {
    return '15-MINUTE COOLDOWN';
  }

  if (state.openTrade) {
    return 'TRADE ALREADY OPEN';
  }

  if (!entryAllowedMarketTime()) {
    return 'ENTRY TIME CLOSED';
  }

  return 'READY';
}

function createVirtualTrade(candidate) {
  if (!entryAllowed()) {
    log('ENTRY_BLOCKED', getDailyLockReason());
    return false;
  }

  const entry = Number(candidate.premium);

  if (!Number.isFinite(entry) ||
      entry < RULES.premiumMin ||
      entry > RULES.premiumMax) {
    return false;
  }

  const quantity =
    Number(candidate.lotSize) ||
    RULES.quantityFallback;

  const trade = {
    id: Date.now().toString(),

    status: 'OPEN',
    side: candidate.side,

    instrumentKey: candidate.instrumentKey,
    optionName: candidate.tradingSymbol || '',
    expiry: candidate.expiry,

    strike: candidate.strike,
    entry,
    ltp: entry,

    quantity,

    initialSL:
      entry * (1 - RULES.initialSLPercent / 100),

    sl:
      entry * (1 - RULES.initialSLPercent / 100),

    target:
      entry * (1 + RULES.targetPercent / 100),

    peak: entry,

    stage: 0,

    pnl: 0,

    openedAt: new Date().toISOString(),

    reason: candidate.reason || 'Auto scanner'
  };

  state.openTrade = trade;
  state.trades.unshift(trade);

  state.daily.trades++;

  save();

  log('AUTO_ENTRY',
    `AUTO BUY ${trade.side} ${trade.strike}`,
    {
      entry: trade.entry,
      quantity: trade.quantity,
      SL: trade.sl,
      target: trade.target
    }
  );

  return true;
}

async function getOptionQuote(instrumentKey) {
  const url =
    `${API}/v2/market-quote/ltp` +
    `?instrument_key=${enc(instrumentKey)}`;

  const j = await apiGet(url);

  const data = j.data || {};
  const key = Object.keys(data)[0];

  if (!key || !data[key]) {
    throw Error('Option LTP not available');
  }

  return Number(data[key].last_price);
}

function updateTrade(ltp) {
  const t = state.openTrade;

  if (!t) return;

  if (!Number.isFinite(ltp) || ltp <= 0) return;

  t.ltp = ltp;

  t.peak = Math.max(t.peak || t.entry, ltp);

  const profitPercent =
    ((ltp - t.entry) / t.entry) * 100;

  t.pnl = (ltp - t.entry) * t.quantity;

  // Stage 1: +15% profit -> SL locks +1%.
  if (profitPercent >= RULES.trigger1) {
    t.stage = Math.max(t.stage, 1);

    t.sl = Math.max(
      t.sl,
      t.entry * (1 + RULES.lock1 / 100)
    );
  }

  // Stage 2: +25% profit -> SL locks +15%.
  if (profitPercent >= RULES.trigger2) {
    t.stage = Math.max(t.stage, 2);

    t.sl = Math.max(
      t.sl,
      t.entry * (1 + RULES.lock2 / 100)
    );
  }

  // Beyond +25%, continuously ratchet trailing SL
  // to 85% of the peak premium.
  if (profitPercent >= RULES.trigger2) {
    const continuousSL = t.peak * 0.85;

    t.sl = Math.max(t.sl, continuousSL);
  }

  // Target exit.
  if (ltp >= t.target) {
    closeTrade('TARGET HIT', ltp);
    return;
  }

  // Trailing stop / initial SL exit.
  if (ltp <= t.sl) {
    const reason =
      t.stage >= 2
        ? 'TRAILING STOP LOSS'
        : t.stage >= 1
          ? 'LOCKED PROFIT STOP'
          : 'INITIAL STOP LOSS';

    closeTrade(reason, ltp);
    return;
  }

  save();
}

function closeTrade(reason, exitPrice) {
  const t = state.openTrade;

  if (!t) return;

  t.status = 'CLOSED';
  t.exit = Number(exitPrice);
  t.exitReason = reason;
  t.closedAt = new Date().toISOString();

  t.pnl = (t.exit - t.entry) * t.quantity;

  state.daily.pnl += t.pnl;

  if (t.pnl > 0) {
    state.daily.wins++;
  } else {
    state.daily.losses++;
  }

  if (reason.includes('STOP LOSS')) {
    state.daily.cooldownUntil =
      Date.now() + RULES.cooldownMinutes * 60 * 1000;
  }

  if (state.daily.wins >= RULES.requiredWins &&
      state.daily.pnl >= RULES.dailyProfitLimit) {
    state.daily.locked = true;
  }

  state.openTrade = null;

  save();

  log('AUTO_EXIT',
    `${reason}: ${t.side} P&L ₹${t.pnl.toFixed(2)}`,
    {
      exit: t.exit,
      pnl: t.pnl,
      dailyPnL: state.daily.pnl
    }
  );
}

function nearestExpiry(contracts) {
  const expiries = [...new Set(
    contracts
      .map(c => c.expiry)
      .filter(Boolean)
  )].sort();

  return expiries[0] || null;
}

async function loadContracts() {
  if (
    contractsCache.length &&
    Date.now() - contractsCacheExpiry < 60 * 60 * 1000
  ) {
    return contractsCache;
  }

  const url =
    `${API}/v2/option/contract` +
    `?instrument_key=${enc(UNDERLYING)}`;

  const j = await apiGet(url);

  contractsCache = j.data || [];
  contractsCacheExpiry = Date.now();

  return contractsCache;
}

let contractsCacheExpiry = 0;

async function loadChain(expiry) {
  if (
    chainCache.length &&
    Date.now() < chainCacheExpiry &&
    chainCacheExpiry > 0
  ) {
    return chainCache;
  }

  const chain = await getOptionChain(expiry);

  chainCache = chain;
  chainCacheExpiry = Date.now() + 30000;

  return chain;
}

async function scanForEntry(signal, spot) {
  if (scannerBusy) return;

  scannerBusy = true;

  try {
    state.scanner.status = 'SCANNING';
    state.scanner.side = signal;
    state.scanner.reason = 'Checking option candidates';

    if (signal !== 'BUY CE' && signal !== 'BUY PE') {
      state.scanner.status = 'WAIT';
      state.scanner.reason = 'NIFTY signal is WAIT';
      return;
    }

    if (!entryAllowed()) {
      state.scanner.status = 'BLOCKED';
      state.scanner.reason = getDailyLockReason();
      return;
    }

    const side = signal === 'BUY CE' ? 'CE' : 'PE';

    const contracts = await loadContracts();

    const expiry = nearestExpiry(contracts);

    if (!expiry) {
      throw Error('No option expiry found');
    }

    const chain = await loadChain(expiry);

    const candidates =
      selectNearATM(chain, spot, side);

    const detailed = [];

    for (const candidate of candidates) {
      const meta = contracts.find(c =>
        c.instrument_key === candidate.instrumentKey
      );

      candidate.lotSize =
        Number(meta?.lot_size) ||
        RULES.quantityFallback;

      candidate.tradingSymbol =
        meta?.trading_symbol || '';

      const result =
        await scanOptionCandidate(candidate);

      detailed.push(result);

      log('SCAN',
        `${side} ${result.strike} ₹${result.premium}`,
        {
          eligible: result.eligible,
          reason: result.reason,
          EMA9: result.optionEMA9,
          spike: result.spikePercent
        }
      );
    }

    state.scanner.candidates = detailed;

    const winner = detailed.find(c => c.eligible);

    if (winner) {
      state.scanner.status = 'QUALIFIED';
      state.scanner.reason = 'All filters passed';
      state.scanner.selected = winner;

      createVirtualTrade(winner);

    } else {
      state.scanner.status = 'NO ENTRY';
      state.scanner.reason =
        'No candidate passed all filters';

      state.scanner.selected = null;
    }

    state.scanner.updatedAt =
      new Date().toISOString();

    state.lastScan = state.scanner.updatedAt;

  } catch (e) {
    state.scanner.status = 'ERROR';
    state.scanner.reason = e.message;
    state.error = e.message;

    log('SCAN_ERROR', e.message);

  } finally {
    scannerBusy = false;
  }
}// ===================================
// PART 4: DASHBOARD + API + AUTO LOOP
// ===================================

async function getQuickOptionSnapshot(spot) {
  try {
    const contracts = await loadContracts();
    const expiry = nearestExpiry(contracts);

    if (!expiry) return null;

    const chain = await loadChain(expiry);

    const ce = selectNearATM(chain, spot, 'CE')[0];
    const pe = selectNearATM(chain, spot, 'PE')[0];

    return {
      expiry,
      ce,
      pe
    };

  } catch (e) {
    log('OPTION_QUOTE_ERROR', e.message);
    return null;
  }
}

async function marketCycle() {
  if (cycleBusy) return;

  cycleBusy = true;

  try {
    updateDay();

    state.market = marketOpen() ? 'OPEN' : 'CLOSED';

    // Always refresh NIFTY quote.
    const spot = await getNiftyQuote();

    state.nifty = {
      ltp: spot,
      updatedAt: new Date().toISOString()
    };

    state.feed = 'Connected';

    // Refresh completed 5-minute candles.
    const candles = await getCandles(UNDERLYING);

    const ind = calculateIndicators(candles);

    if (!ind) {
      state.indicators = null;

      state.scanner.status = 'WAIT';
      state.scanner.reason =
        'Waiting for at least 22 completed 5-minute candles';

      state.lastCycle = new Date().toISOString();

      log('WAIT', state.scanner.reason, {
        nifty: spot,
        candles: candles.length
      });

      return;
    }

    state.indicators = {
      ...ind,
      updatedAt: new Date().toISOString()
    };

    const result = getNiftySignal(spot, ind);

    state.signal = result.signal;
    state.signalReason = result.reason;

    // Monitor existing paper trade first.
    if (state.openTrade) {
      try {
        const optionLTP = await getOptionQuote(
          state.openTrade.instrumentKey
        );

        updateTrade(optionLTP);

      } catch (e) {
        log('TRADE_QUOTE_ERROR', e.message);
        state.error = e.message;
      }

    } else if (
      entryAllowed() &&
      (result.signal === 'BUY CE' ||
       result.signal === 'BUY PE')
    ) {
      await scanForEntry(result.signal, spot);

    } else {
      state.scanner.status = 'WAIT';
      state.scanner.reason =
        result.signal === 'WAIT'
          ? result.reason
          : getDailyLockReason();
    }

    // Option snapshot for terminal display.
    if (Date.now() - (state.lastOptionSnapshot || 0) >= 30000) {
      const snapshot = await getQuickOptionSnapshot(spot);

      state.optionSnapshot = snapshot;
      state.lastOptionSnapshot = Date.now();
    }

    state.lastCycle = new Date().toISOString();

    log(
      result.signal === 'WAIT' ? 'WAIT' : 'SIGNAL',
      result.reason,
      {
        nifty: spot,
        rsi: ind.rsi14,
        ema9: ind.ema9,
        ema21: ind.ema21,
        vwap: ind.vwap,
        signal: result.signal
      }
    );

    state.error = null;

  } catch (e) {
    state.error = e.message;
    state.feed = 'Error';

    log('MARKET_ERROR', e.message);

  } finally {
    cycleBusy = false;
  }
}

// ===================================
// API ROUTES
// ===================================

app.get('/health', (req, res) => {
  res.json({
    app: 'NIFTY V2 PRO AUTO SCANNER',
    status: 'Running',
    feed: state.feed,
    realOrders: false,
    mode: 'VIRTUAL ONLY',
    time: new Date().toISOString()
  });
});

app.get('/api/status', (req, res) => {
  res.json({
    market: state.market,
    feed: state.feed,
    lastCycle: state.lastCycle,
    lastScan: state.lastScan,
    error: state.error,
    storageError: state.storageError,
    realOrders: false
  });
});

app.get('/api/dashboard', (req, res) => {
  updateDay();

  res.json({
    app: 'NIFTY V2 PRO',
    mode: 'VIRTUAL ONLY',
    realOrders: false,

    nifty: state.nifty,
    indicators: state.indicators,

    market: state.market,
    feed: state.feed,

    signal: state.signal || 'WAIT',
    signalReason: state.signalReason || 'Waiting for data',

    scanner: state.scanner,
    optionSnapshot: state.optionSnapshot || null,

    openTrade: state.openTrade,

    trades: state.trades.slice(0, 100),

    daily: state.daily,

    activity: state.activity.slice(0, 100),

    rules: RULES,

    lastCycle: state.lastCycle,
    lastScan: state.lastScan,

    error: state.error,
    storageError: state.storageError
  });
});

app.get('/api/logs', (req, res) => {
  res.json({
    logs: state.activity.slice(0, 200)
  });
});

// ===================================
// DASHBOARD HTML — NO MANUAL ENTRY
// ===================================

app.get('/', (req, res) => {
  res.type('html').send(`<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>NIFTY V2 PRO AUTO</title>
<style>
*{box-sizing:border-box}
body{
 margin:0;background:#080d16;color:#e5edf8;
 font-family:Arial,sans-serif;padding:14px
}
.wrap{max-width:1100px;margin:auto}
h2{margin:4px 0;color:#fff}
.sub{color:#91a4bd;font-size:12px;margin-bottom:14px}
.grid{
 display:grid;grid-template-columns:repeat(2,minmax(0,1fr));
 gap:9px
}
.card{
 background:#111b2a;border:1px solid #26364b;
 border-radius:10px;padding:12px;min-width:0
}
.big{font-size:25px;font-weight:bold;color:#fff}
.val{font-size:19px;font-weight:bold;margin-top:6px}
.muted{font-size:12px;color:#91a4bd}
.green{color:#37d69a}
.red{color:#ff6878}
.yellow{color:#ffd166}
.section{margin-top:14px}
.row{
 display:flex;justify-content:space-between;
 gap:10px;padding:8px 0;
 border-bottom:1px solid #26364b;font-size:13px
}
table{width:100%;border-collapse:collapse;font-size:12px}
th,td{
 padding:9px 6px;text-align:left;
 border-bottom:1px solid #26364b
}
th{color:#91a4bd}
.scroll{overflow-x:auto}
.signal{
 font-size:23px;font-weight:bold;margin:8px 0
}
.log{
 font-family:monospace;font-size:12px;
 white-space:pre-wrap;line-height:1.6;
 max-height:390px;overflow:auto;
 color:#c7d6e8
}
.pill{
 display:inline-block;padding:5px 9px;
 border-radius:20px;background:#26364b;
 font-size:11px
}
@media(min-width:700px){
 .grid{grid-template-columns:repeat(4,minmax(0,1fr))}
}
</style>
</head>
<body>
<div class="wrap">
<h2>NIFTY V2 PRO</h2>
<div class="sub">
UPSTOX READ-ONLY · AUTO SCANNER · VIRTUAL TRADING ONLY
</div>

<div class="grid">
 <div class="card">
  <div class="muted">NIFTY LIVE</div>
  <div class="big" id="nifty">--</div>
 </div>
 <div class="card">
  <div class="muted">EMA 9 / EMA 21</div>
  <div class="val" id="emas">--</div>
 </div>
 <div class="card">
  <div class="muted">VWAP / TP AVG</div>
  <div class="val" id="vwap">--</div>
 </div>
 <div class="card">
  <div class="muted">RSI 14</div>
  <div class="big" id="rsi">--</div>
 </div>
 <div class="card">
  <div class="muted">MARKET</div>
  <div class="val" id="market">--</div>
 </div>
 <div class="card">
  <div class="muted">TRADES TODAY</div>
  <div class="val" id="tradesToday">0</div>
 </div>
 <div class="card">
  <div class="muted">WINS / LOSSES</div>
  <div class="val" id="wins">0 / 0</div>
 </div>
 <div class="card">
  <div class="muted">DAILY P&L</div>
  <div class="val" id="pnl">₹0</div>
 </div>
</div>

<div class="card section">
 <div class="muted">NIFTY SIGNAL</div>
 <div class="signal yellow" id="signal">WAIT</div>
 <div class="muted" id="signalReason">Waiting for data</div>
</div>

<div class="card section">
 <div class="muted">AUTO SCANNER STATUS</div>
 <div class="val" id="scanner">Starting</div>
 <div class="muted" id="scannerReason">Waiting for market data</div>
 <div class="row"><span>CE</span><b id="ce">--</b></div>
 <div class="row"><span>PE</span><b id="pe">--</b></div>
 <div class="row"><span>Selected Option</span><b id="selected">--</b></div>
</div>

<div class="card section">
 <div class="muted">OPEN VIRTUAL TRADE</div>
 <div id="openTrade" class="val">No open paper trade</div>
 <div id="tradeDetails" class="muted"></div>
</div>

<div class="card section">
 <div class="muted">TERMINAL LOG</div>
 <div id="terminal" class="log">Waiting for updates...</div>
</div>

<div class="card section">
 <div class="muted">TRADE HISTORY</div>
 <div class="scroll">
 <table>
 <thead><tr>
 <th>Time</th><th>Option</th><th>Entry</th>
 <th>Exit</th><th>Result</th><th>P&L</th><th>Status</th>
 </tr></thead>
 <tbody id="history">
 <tr><td colspan="7">No trades yet</td></tr>
 </tbody>
 </table>
 </div>
</div>

<div class="sub section">
 Premium ₹25–₹45 · Late spike 12% · Initial SL −10% ·
 +15% locks +1% · +25% locks +15% ·
 Cooldown 15m · Max 4 trades/day ·
 ₹800 lock after 2 wins · REAL ORDERS DISABLED
</div>
<div class="muted" id="updated"></div>
</div>

<script>
const fmt = n => Number.isFinite(Number(n))
 ? Number(n).toLocaleString('en-IN',{maximumFractionDigits:2})
 : '--';

const money = n => '₹' + fmt(n);

async function refresh(){
 try{
  const r = await fetch('/api/dashboard',{cache:'no-store'});
  const d = await r.json();

  document.getElementById('nifty').textContent =
   money(d.nifty?.ltp);

  document.getElementById('emas').textContent =
   fmt(d.indicators?.ema9)+' / '+fmt(d.indicators?.ema21);

  document.getElementById('vwap').textContent =
   fmt(d.indicators?.vwap);

  document.getElementById('rsi').textContent =
   fmt(d.indicators?.rsi14);

  document.getElementById('market').textContent =
   d.market+' · '+d.feed;

  document.getElementById('tradesToday').textContent =
   d.daily?.trades ?? 0;

  document.getElementById('wins').textContent =
   (d.daily?.wins ?? 0)+' / '+(d.daily?.losses ?? 0);

  const pnl = Number(d.daily?.pnl || 0);
  const pnlEl = document.getElementById('pnl');
  pnlEl.textContent = money(pnl);
  pnlEl.className = 'val '+(pnl>=0?'green':'red');

  const sig = document.getElementById('signal');
  sig.textContent = d.signal || 'WAIT';
  sig.className = 'signal '+
   (d.signal==='BUY CE'?'green':
    d.signal==='BUY PE'?'red':'yellow');

  document.getElementById('signalReason').textContent =
   d.signalReason || '';

  document.getElementById('scanner').textContent =
   d.scanner?.status || 'WAIT';

  document.getElementById('scannerReason').textContent =
   d.scanner?.reason || '';

  const snap = d.optionSnapshot || {};
  const ce = snap.ce;
  const pe = snap.pe;

  document.getElementById('ce').textContent =
   ce ? money(ce.premium)+' / '+ce.strike : '--';

  document.getElementById('pe').textContent =
   pe ? money(pe.premium)+' / '+pe.strike : '--';

  const sel = d.scanner?.selected;
  document.getElementById('selected').textContent =
   sel ? sel.side+' '+sel.strike+' '+money(sel.premium) : '--';

  const t = d.openTrade;

  if(t){
   document.getElementById('openTrade').textContent =
    'BUY '+t.side+' '+t.strike+' · '+t.status;

   document.getElementById('tradeDetails').textContent =
    'Entry '+money(t.entry)+
    ' | LTP '+money(t.ltp)+
    ' | SL '+money(t.sl)+
    ' | Target '+money(t.target)+
    ' | Qty '+t.quantity+
    ' | P&L '+money(t.pnl);
  }else{
   document.getElementById('openTrade').textContent =
    'No open paper trade';
   document.getElementById('tradeDetails').textContent = '';
  }

  const rows = d.trades || [];

  document.getElementById('history').innerHTML =
   rows.length ? rows.map(x=>{
    const time = x.openedAt
     ? new Date(x.openedAt).toLocaleTimeString('en-IN')
     : '--';

    return '<tr>'+
     '<td>'+time+'</td>'+
     '<td>'+x.side+' '+(x.strike||'')+'</td>'+
     '<td>'+money(x.entry)+'</td>'+
     '<td>'+money(x.exit)+'</td>'+
     '<td>'+(x.exitReason||'--')+'</td>'+
     '<td>'+money(x.pnl)+'</td>'+
     '<td>'+x.status+'</td>'+
     '</tr>';
   }).join('') :
   '<tr><td colspan="7">No trades yet</td></tr>';

  const logs = d.activity || [];

  document.getElementById('terminal').textContent =
   logs.slice(0,40).map(x=>{
    const tm = new Date(x.time).toLocaleTimeString('en-IN');
    return '['+tm+'] '+x.type+' · '+x.message;
   }).join('\\n') || 'Waiting for updates...';

  document.getElementById('updated').textContent =
   'Updated: '+new Date().toLocaleTimeString('en-IN')+
   ' · Last cycle: '+(d.lastCycle||'waiting');

 }catch(e){
  document.getElementById('updated').textContent =
   'Dashboard connection error: '+e.message;
 }
}

refresh();
setInterval(refresh,5000);
</script>
</body>
</html>`);
});

// ===================================
// START SERVER + AUTO CYCLE
// ===================================

app.listen(PORT, () => {
  console.log(
    `NIFTY V2 PRO AUTO running on port ${PORT}`
  );

  log('SYSTEM', 'Server started', {
    port: PORT,
    realOrders: false,
    mode: 'VIRTUAL ONLY'
  });

  marketCycle();

  setInterval(marketCycle, POLL_MS);
});