
'use strict';

/*
  NIFTY V4.2 PRO PAPER SCANNER - MEMORY OPTIMIZED
  UPSTOX READ-ONLY MARKET DATA
  AUTO NIFTY FUTURES DISCOVERY
  FUTURES 5-MINUTE EMA / RSI / VWAP
  OPTION 1-MINUTE CONFIRMATION
  PAPER TRADING ONLY - REAL ORDERS HARD DISABLED

  Node.js 18+ recommended.
*/

const express = require('express');
const fs = require('fs');
const path = require('path');

const app = express();
app.use(express.json({ limit: '32kb' }));

app.use((req, res, next) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET,OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  if (req.method === 'OPTIONS') return res.sendStatus(204);
  if (req.method !== 'GET') return res.sendStatus(405);
  next();
});

const PORT = Number(process.env.PORT || 8080);
const TOKEN = process.env.UPSTOX_ACCESS_TOKEN;
const SPOT_KEY = 'NSE_INDEX|Nifty 50';
const DATA_DIR = process.env.RAILWAY_VOLUME_MOUNT_PATH || '/data';
const SAVE_FILE = path.join(DATA_DIR, 'nifty-v2-paper.json');

const REAL_ORDERS = false;

const CFG = Object.freeze({
  pollMs: 30000,
  apiTimeoutMs: 12000,

  targetPct: 20,
  initialSlPct: 10,
  estimatedCharges: 50,

  maxTradesDay: 2,
  maxLossesInRow: 2,
  cooldownMin: 15,

  trailStages: [
    { gain: 5, lock: 1 },
    { gain: 8, lock: 3 },
    { gain: 10, lock: 5 },
    { gain: 12, lock: 7 },
    { gain: 15, lock: 10 },
    { gain: 18, lock: 13 }
  ],

  peakTrailStartPct: 8,
  peakTrailKeepPct: 0.96,

  spreadMaxPct: 2.5,
  strikesToAnalyzePerSide: 6,
  maxCandidatesPerSide: 3,

  earlyExitMinProfitPct: 2,
  earlyExitConfirmCandles: 2,

  minOptionVolume: 1,
  futuresCacheMs: 15 * 60 * 1000,
  optionsCacheMs: 60 * 1000,
  maxAuditQuotes: 300
});

let state = {
  feed: 'starting',
  lastUpdate: null,
  niftyLtp: null,
  futures: null,
  trend: 'WAIT',
  indicators: null,
  scanner: [],
  activeTrade: null,
  trades: [],
  logs: [],
  day: {
    date: null,
    count: 0,
    losses: 0,
    net: 0,
    cooldownUntil: null
  },
  error: null,
  storageReady: false,
  storageError: null,
  cycleStatus: 'STARTING',
  lastCycleTime: null
};

let cycleRunning = false;
let lastBlockMessage = '';

let futuresCache = { instrument: null, updatedAt: 0 };
let contractCache = { expiry: null, map: new Map(), updatedAt: 0 };

// ---------------- BASIC HELPERS ----------------

function log(message, type = 'INFO') {
  const msg = String(message);
  if (type === 'BLOCK' && msg === lastBlockMessage) return;
  if (type === 'BLOCK') lastBlockMessage = msg;

  state.logs.unshift({
    time: new Date().toISOString(),
    type,
    message: msg
  });

  state.logs = state.logs.slice(0, 150);
}

function dayKey() {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Kolkata'
  }).format(new Date());
}

function istDateKey(timestamp) {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Kolkata'
  }).format(new Date(timestamp));
}

function isRegularSessionCandle(candle) {
  const date = new Date(candle.ts);
  if (!Number.isFinite(date.getTime())) return false;

  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Asia/Kolkata',
    weekday: 'short',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23'
  }).formatToParts(date);

  const get = key => parts.find(x => x.type === key)?.value;
  const weekday = get('weekday');
  const minutes = Number(get('hour')) * 60 + Number(get('minute'));

  return !['Sat', 'Sun'].includes(weekday) &&
    minutes >= 555 && minutes < 930;
}

function isFreshCandle(candle, intervalMinutes, maxAgeMs) {
  if (!candle || !isRegularSessionCandle(candle)) return false;

  const start = new Date(candle.ts).getTime();
  if (!Number.isFinite(start)) return false;

  const closeTime = start + intervalMinutes * 60000;
  const age = Date.now() - closeTime;

  return age >= 0 && age <= maxAgeMs;
}

function istParts() {
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Asia/Kolkata',
    weekday: 'short',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23'
  }).formatToParts(new Date());

  const get = key => parts.find(x => x.type === key)?.value;

  return {
    day: get('weekday'),
    minutes: Number(get('hour')) * 60 + Number(get('minute'))
  };
}

function entryTimeAllowed() {
  const t = istParts();

  return !['Sat', 'Sun'].includes(t.day) &&
    t.minutes >= 570 && t.minutes < 915;
}

function num(value) {
  if (value === null || value === undefined || value === '') return null;

  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

function round(value, digits = 2) {
  return Number(Number(value).toFixed(digits));
}

function enc(value) {
  return encodeURIComponent(value);
}

function headers() {
  if (!TOKEN) throw new Error('UPSTOX_ACCESS_TOKEN is missing');

  return {
    Authorization: `Bearer ${TOKEN}`,
    Accept: 'application/json'
  };
}

async function api(url) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), CFG.apiTimeoutMs);

  try {
    const response = await fetch(url, {
      method: 'GET',
      headers: headers(),
      signal: controller.signal
    });

    const body = await response.text();
    let json;

    try {
      json = JSON.parse(body);
    } catch {
      throw new Error(`Upstox non-JSON response HTTP ${response.status}`);
    }

    if (!response.ok || json.status === 'error') {
      throw new Error(
        json.errors?.[0]?.message ||
        json.message ||
        `Upstox HTTP ${response.status}`
      );
    }

    return json;
  } catch (error) {
    if (error.name === 'AbortError') {
      throw new Error(`Upstox API timeout after ${CFG.apiTimeoutMs}ms`);
    }
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

// ---------------- FUTURES AUTO DISCOVERY ----------------

function expiryDateFromInstrument(value) {
  if (value === null || value === undefined) return null;

  let date;

  if (typeof value === 'number' || /^\d{10,13}$/.test(String(value))) {
    const n = Number(value);
    date = new Date(n < 1e12 ? n * 1000 : n);
  } else {
    date = new Date(value);
  }

  if (!Number.isFinite(date.getTime())) return null;

  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Kolkata'
  }).format(date);
}

async function getNiftyFuture() {
  const now = Date.now();

  if (
    futuresCache.instrument &&
    now - futuresCache.updatedAt < CFG.futuresCacheMs
  ) {
    return futuresCache.instrument;
  }

  const params = new URLSearchParams({
    query: 'NIFTY',
    exchanges: 'NSE',
    segments: 'FO',
    instrument_types: 'FUT',
    expiry: 'near_month',
    page_number: '1',
    records: '30'
  });

  const json = await api(
    `https://api.upstox.com/v2/instruments/search?${params}`
  );

  const today = dayKey();

  const matches = (json.data || []).filter(item => {
    const symbol = String(item.trading_symbol || '').toUpperCase();

    const underlying = String(
      item.underlying_symbol || item.name || ''
    ).toUpperCase();

    const expiry = expiryDateFromInstrument(item.expiry);

    return Boolean(
      item.instrument_key &&
      item.segment === 'NSE_FO' &&
      item.instrument_type === 'FUT' &&
      (underlying.includes('NIFTY') || symbol.startsWith('NIFTY')) &&
      expiry && expiry >= today
    );
  }).sort((a, b) =>
    expiryDateFromInstrument(a.expiry)
      .localeCompare(expiryDateFromInstrument(b.expiry))
  );

  if (!matches.length) {
    throw new Error('NIFTY Futures contract not found in Upstox search');
  }

  const item = matches[0];

  const instrument = {
    instrumentKey: item.instrument_key,
    tradingSymbol: item.trading_symbol,
    expiry: expiryDateFromInstrument(item.expiry),
    lotSize: num(item.lot_size),
    segment: item.segment,
    instrumentType: item.instrument_type
  };

  futuresCache = { instrument, updatedAt: now };

  log(
    `NIFTY FUTURES FOUND: ${instrument.tradingSymbol} | ${instrument.instrumentKey} | ${instrument.expiry}`
  );

  return instrument;
}

// ---------------- CANDLES AND INDICATORS ----------------

function dateDaysAgo(days) {
  const today = dayKey();
  const date = new Date(`${today}T12:00:00+05:30`);

  date.setDate(date.getDate() - days);

  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Kolkata'
  }).format(date);
}

function normalizeCandleRows(rows) {
  return (Array.isArray(rows) ? rows : [])
    .map(c => ({
      ts: c[0],
      o: Number(c[1]),
      h: Number(c[2]),
      l: Number(c[3]),
      c: Number(c[4]),
      v: Number(c[5] || 0)
    }))
    .filter(c =>
      c.ts && [c.o, c.h, c.l, c.c, c.v].every(Number.isFinite)
    );
}

async function getHistoricalCandles(key, interval) {
  const toDate = dayKey();
  const fromDate = dateDaysAgo(7);

  const url =
    `https://api.upstox.com/v3/historical-candle/` +
    `${enc(key)}/minutes/${interval}/${toDate}/${fromDate}`;

  const json = await api(url);

  return normalizeCandleRows(json.data?.candles || []);
}

async function getIntradayCandles(key, interval) {
  const url =
    `https://api.upstox.com/v3/historical-candle/intraday/` +
    `${enc(key)}/minutes/${interval}`;

  const json = await api(url);

  return normalizeCandleRows(json.data?.candles || []);
}

// Historical + intraday is retained for FUTURES indicators.
async function getCandles(key, interval) {
  const results = await Promise.allSettled([
    getHistoricalCandles(key, interval),
    getIntradayCandles(key, interval)
  ]);

  const historical =
    results[0].status === 'fulfilled' ? results[0].value : [];

  const intraday =
    results[1].status === 'fulfilled' ? results[1].value : [];

  if (results[0].status === 'rejected') {
    log(`Historical Candle API: ${results[0].reason.message}`, 'ERROR');
  }

  if (results[1].status === 'rejected') {
    log(`Intraday Candle API: ${results[1].reason.message}`, 'ERROR');
  }

  const unique = new Map();

  for (const candle of [...historical, ...intraday]) {
    unique.set(new Date(candle.ts).getTime(), candle);
  }

  const combined = [...unique.values()].sort((a, b) =>
    new Date(a.ts).getTime() - new Date(b.ts).getTime()
  );

  log(
    `Candle Debug: ${key} | Historical: ${historical.length} | Intraday: ${intraday.length} | Combined: ${combined.length}`,
    'INFO'
  );

  return combined;
}

function completedCandles(candles, minutes) {
  const now = Date.now();

  return candles.filter(c => {
    const start = new Date(c.ts).getTime();

    return Number.isFinite(start) &&
      start + minutes * 60000 <= now &&
      isRegularSessionCandle(c);
  });
}

function ema(values, period) {
  if (!Array.isArray(values) || values.length < period) return null;

  const k = 2 / (period + 1);

  let value = values.slice(0, period)
    .reduce((sum, item) => sum + item, 0) / period;

  for (let i = period; i < values.length; i++) {
    value = values[i] * k + value * (1 - k);
  }

  return value;
}

function rsi(values, period = 14) {
  if (!Array.isArray(values) || values.length <= period) return null;

  let gains = 0;
  let losses = 0;

  for (let i = 1; i <= period; i++) {
    const change = values[i] - values[i - 1];

    if (change > 0) gains += change;
    else losses -= change;
  }

  let avgGain = gains / period;
  let avgLoss = losses / period;

  for (let i = period + 1; i < values.length; i++) {
    const change = values[i] - values[i - 1];

    avgGain = (
      avgGain * (period - 1) + Math.max(change, 0)
    ) / period;

    avgLoss = (
      avgLoss * (period - 1) + Math.max(-change, 0)
    ) / period;
  }

  if (avgLoss === 0) return avgGain === 0 ? 50 : 100;

  const rs = avgGain / avgLoss;

  return 100 - 100 / (1 + rs);
}

function vwap(candles) {
  let pv = 0;
  let volume = 0;

  for (const candle of candles) {
    const vol = num(candle.v) || 0;
    if (vol <= 0) continue;

    const typical = (candle.h + candle.l + candle.c) / 3;

    pv += typical * vol;
    volume += vol;
  }

  return {
    value: volume > 0 ? pv / volume : null,
    volume
  };
}

function calcIndicators(candles) {
  const closes = candles.map(c => c.c);

  const todayCandles = candles.filter(
    c => istDateKey(c.ts) === dayKey()
  );

  const vw = vwap(todayCandles);

  return {
    ema9: ema(closes, 9),
    ema21: ema(closes, 21),
    rsi14: rsi(closes, 14),
    vwap: vw.value,
    vwapVolume: vw.volume,
    vwapStatus: vw.volume > 0 ? 'AVAILABLE' : 'VOLUME_ZERO',
    last: closes.at(-1) ?? null,
    prev: closes.at(-2) ?? null,
    candle: candles.at(-1) ?? null,
    previousCandle: candles.at(-2) ?? null,
    count: candles.length
  };
}

function trend5(i) {
  if (
    !i ||
    i.last == null ||
    i.ema9 == null ||
    i.ema21 == null ||
    i.rsi14 == null ||
    i.vwap == null ||
    i.count < 22
  ) {
    return 'WAIT';
  }

  const bullish =
    i.last > i.ema9 &&
    i.ema9 > i.ema21 &&
    i.last > i.vwap &&
    i.rsi14 >= 55 &&
    i.rsi14 <= 70;

  const bearish =
    i.last < i.ema9 &&
    i.ema9 < i.ema21 &&
    i.last < i.vwap &&
    i.rsi14 >= 30 &&
    i.rsi14 <= 45;

  if (bullish) return 'BULLISH';
  if (bearish) return 'BEARISH';

  return 'WAIT';
}

// ---------------- STORAGE ----------------

function saveState() {
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });

    const temp = SAVE_FILE + '.tmp';

    fs.writeFileSync(temp, JSON.stringify({
      version: 4.2,
      trades: state.trades,
      day: state.day,
      activeTrade: state.activeTrade
    }, null, 2));

    fs.renameSync(temp, SAVE_FILE);

    state.storageReady = true;
    state.storageError = null;

    return true;
  } catch (error) {
    state.storageReady = false;
    state.storageError = error.message;

    log(`Storage error: ${error.message}`, 'ERROR');

    return false;
  }
}

function loadState() {
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });

    const data = JSON.parse(fs.readFileSync(SAVE_FILE, 'utf8'));

    state.trades = Array.isArray(data.trades) ? data.trades : [];
    state.day = data.day || state.day;
    state.activeTrade = data.activeTrade || null;

    if (state.activeTrade) {
      const t = state.activeTrade;

      if (!Array.isArray(t.auditQuotes)) t.auditQuotes = [];

      if (!Object.prototype.hasOwnProperty.call(t, 'currentLtp')) {
        t.currentLtp = null;
      }

      if (!t.quoteStatus) t.quoteStatus = 'UNKNOWN';

      if (!Object.prototype.hasOwnProperty.call(t, 'quoteUpdatedAt')) {
        t.quoteUpdatedAt = null;
      }

      if (!Object.prototype.hasOwnProperty.call(t, 'quoteError')) {
        t.quoteError = null;
      }

      if (!Array.isArray(t.trailEvents)) t.trailEvents = [];

      if (!Number.isFinite(Number(t.peak))) {
        t.peak = Number(t.entry);
      }

      if (!Number.isFinite(Number(t.lockStage))) {
        t.lockStage = 0;
      }

      if (t.realOrders !== false) t.realOrders = false;
    }

    state.storageReady = true;
    state.storageError = null;

  } catch (error) {
    if (error.code === 'ENOENT') {
      state.storageReady = saveState();
    } else {
      state.storageReady = false;
      state.storageError = error.message;

      log(`Could not load history: ${error.message}`, 'ERROR');
    }
  }
}

function resetDay() {
  const today = dayKey();

  if (state.day.date !== today) {
    state.day = {
      date: today,
      count: 0,
      losses: 0,
      net: 0,
      cooldownUntil: null
    };

    saveState();
    log('New trading day counters reset');
  }
}

// ---------------- QUOTES ----------------

function quoteObject(data, key) {
  if (!data) return null;

  return data[key] || Object.values(data)[0] || null;
}

function quotePrice(data, key) {
  const quote = quoteObject(data, key);

  return num(quote?.last_price ?? quote?.ltp);
}

async function getLtp(key) {
  const json = await api(
    `https://api.upstox.com/v2/market-quote/ltp?instrument_key=${enc(key)}`
  );

  const price = quotePrice(json.data, key);

  if (price == null || price <= 0) {
    throw new Error(`LTP unavailable for ${key}`);
  }

  return price;
}

async function getQuote(key) {
  const json = await api(
    `https://api.upstox.com/v2/market-quote/quotes?instrument_key=${enc(key)}`
  );

  const quote = quoteObject(json.data, key);
  const ltp = num(quote?.last_price ?? quote?.ltp);

  if (ltp == null || ltp <= 0) {
    return {
      ltp: await getLtp(key),
      bid: null,
      ask: null,
      time: new Date().toISOString()
    };
  }

  const depth = quote?.depth || {};
  const buy = Array.isArray(depth.buy) ? depth.buy[0] : null;
  const sell = Array.isArray(depth.sell) ? depth.sell[0] : null;

  return {
    ltp,
    bid: num(buy?.price),
    ask: num(sell?.price),
    time: new Date().toISOString()
  };
}

// ---------------- OPTION CONTRACTS ----------------

async function getContracts() {
  const json = await api(
    `https://api.upstox.com/v2/option/contract?instrument_key=${enc(SPOT_KEY)}`
  );

  return Array.isArray(json.data) ? json.data : [];
}

async function getContractData() {
  const now = Date.now();

  if (
    contractCache.map.size > 0 &&
    now - contractCache.updatedAt < CFG.optionsCacheMs
  ) {
    return contractCache;
  }

  const contracts = await getContracts();
  const today = dayKey();

  const valid = contracts.filter(x =>
    x.instrument_key &&
    x.expiry &&
    x.expiry >= today
  );

  const dates = [...new Set(valid.map(x => x.expiry))].sort();
  const expiry = dates[0] || null;

  if (!expiry) throw new Error('No valid option expiry found');

  const map = new Map();

  for (const contract of valid) {
    if (contract.expiry !== expiry) continue;

    const lotSize = num(contract.lot_size);

    if (
      contract.instrument_key &&
      Number.isInteger(lotSize) &&
      lotSize > 0
    ) {
      map.set(contract.instrument_key, {
        lotSize,
        expiry: contract.expiry,
        instrumentType: contract.instrument_type,
        strike: num(contract.strike_price)
      });
    }
  }

  contractCache = { expiry, map, updatedAt: now };

  log(`Option contracts loaded: ${map.size}; expiry ${expiry}`);

  return contractCache;
}

async function getOptionChain(expiry) {
  const json = await api(
    `https://api.upstox.com/v2/option/chain?instrument_key=${enc(SPOT_KEY)}&expiry_date=${enc(expiry)}`
  );

  return json.data || [];
}

// ---------------- OPTION CANDIDATES ----------------

function makeCandidate(row, side, spot, contractMap) {
  const option = side === 'CE'
    ? row.call_options
    : row.put_options;

  if (!option?.instrument_key || !option.market_data) return null;

  const market = option.market_data;

  const ltp = num(market.ltp);
  const bid = num(market.bid_price);
  const ask = num(market.ask_price);

  if (ltp == null || ltp <= 0) return null;

  const spreadPct =
    bid != null && ask != null && bid > 0 && ask >= bid
      ? ((ask - bid) / ltp) * 100
      : null;

  const contract = contractMap.get(option.instrument_key);

  return {
    side,
    symbol: option.trading_symbol || option.instrument_key,
    strike: num(row.strike_price),
    expiry: row.expiry,
    key: option.instrument_key,
    instrumentKey: option.instrument_key,
    ltp,
    bid,
    ask,
    spreadPct,
    volume: num(market.volume) || 0,
    oi: num(market.oi) || 0,
    lotSize: contract?.lotSize ?? null,
    spot,
    decision: 'WAIT',
    qualified: false,
    score: 0,
    reason: 'Checking completed option candles'
  };
}

// ---------------- OPTION ANALYSIS ----------------

// MEMORY FIX: Options use intraday candles only.
// No 7-day historical candle download for every option.
async function getOptionAnalysis(key, side) {
  const raw = await getIntradayCandles(key, 1);
  const candles = completedCandles(raw, 1);

  if (candles.length < 22) {
    return {
      ready: false,
      count: candles.length,
      reason: `Need 22 completed candles; currently ${candles.length}`
    };
  }

  const last = candles.at(-1);

  if (!isFreshCandle(last, 1, 3 * 60 * 1000)) {
    return {
      ready: false,
      count: candles.length,
      reason: 'Latest completed 1-minute option candle is stale'
    };
  }

  const analysis = calcIndicators(candles);
  const previous = candles.at(-2);

  const previousEma9 = ema(
    candles.slice(0, -1).map(c => c.c),
    9
  );

  const emaSlope =
    analysis.ema9 > previousEma9 ? 'UP' :
    analysis.ema9 < previousEma9 ? 'DOWN' :
    'FLAT';

  const breakout = side === 'CE'
    ? last.c > last.o && last.c > previous.h
    : last.c < last.o && last.c < previous.l;

  const emaAligned = side === 'CE'
    ? analysis.ema9 > analysis.ema21 && emaSlope === 'UP'
    : analysis.ema9 < analysis.ema21 && emaSlope === 'DOWN';

  const rsiOK = analysis.rsi14 != null && (
    side === 'CE'
      ? analysis.rsi14 >= 50 && analysis.rsi14 <= 75
      : analysis.rsi14 >= 25 && analysis.rsi14 <= 50
  );

  const vwapOK = analysis.vwap != null && (
    side === 'CE'
      ? last.c > analysis.vwap
      : last.c < analysis.vwap
  );

  const volumeOK = (num(last.v) || 0) >= CFG.minOptionVolume;

  const qualified =
    breakout &&
    emaAligned &&
    rsiOK &&
    vwapOK &&
    volumeOK;

  const score =
    (breakout ? 25 : 0) +
    (emaAligned ? 25 : 0) +
    (rsiOK ? 20 : 0) +
    (vwapOK ? 20 : 0) +
    (volumeOK ? 10 : 0);

  return {
    ready: true,
    count: candles.length,
    last,
    previous,
    ema9: analysis.ema9,
    ema21: analysis.ema21,
    rsi14: analysis.rsi14,
    vwap: analysis.vwap,
    vwapVolume: analysis.vwapVolume,
    emaSlope,
    candleVolume: num(last.v) || 0,
    breakout,
    emaAligned,
    rsiOK,
    vwapOK,
    volumeOK,
    lastCandleTime: last.ts,
    qualified,
    score
  };
}

async function scanSide(chain, side, spot, contractMap) {
  const rows = chain
    .filter(row => Number.isFinite(Number(row.strike_price)))
    .sort((a, b) =>
      Math.abs(Number(a.strike_price) - spot) -
      Math.abs(Number(b.strike_price) - spot)
    )
    .slice(0, CFG.strikesToAnalyzePerSide);

  const analyzed = [];

  for (const row of rows) {
    const candidate = makeCandidate(row, side, spot, contractMap);
    if (!candidate) continue;

    const reasons = [];

    const spreadOK =
      candidate.bid != null &&
      candidate.ask != null &&
      candidate.bid > 0 &&
      candidate.ask >= candidate.bid &&
      candidate.spreadPct != null &&
      candidate.spreadPct <= CFG.spreadMaxPct;

    if (!spreadOK) {
      reasons.push('Bid/ask unavailable or spread too wide');
    }

    try {
      const a = await getOptionAnalysis(candidate.key, side);

      candidate.candleCount = a.count;
      candidate.ema9 = a.ema9 ?? null;
      candidate.ema21 = a.ema21 ?? null;
      candidate.rsi14 = a.rsi14 ?? null;
      candidate.vwap = a.vwap ?? null;
      candidate.vwapVolume = a.vwapVolume ?? 0;
      candidate.emaSlope = a.emaSlope ?? 'WAIT';
      candidate.candleVolume = a.candleVolume ?? 0;
      candidate.breakout = a.breakout ?? false;
      candidate.lastCandleTime = a.lastCandleTime ?? null;
      candidate.score = a.score ?? 0;

      if (!a.ready) {
        reasons.push(a.reason);
      } else {
        if (!a.breakout) reasons.push('1m breakout not confirmed');
        if (!a.emaAligned) reasons.push('EMA9/EMA21 not aligned');
        if (!a.rsiOK) reasons.push('RSI filter failed');
        if (!a.vwapOK) reasons.push('Option price not aligned with VWAP');
        if (!a.volumeOK) reasons.push('Option candle volume unavailable');
      }

      if (a.ready && a.qualified && spreadOK && candidate.lotSize) {
        candidate.decision = 'QUALIFIED';
        candidate.qualified = true;

        candidate.reason =
          'EMA + RSI + VWAP + volume + breakout + spread passed';
      } else if (!candidate.lotSize) {
        reasons.push('Verified lot size unavailable');
      }

    } catch (error) {
      reasons.push(`Option API issue: ${error.message}`);
    }

    if (!candidate.qualified) {
      candidate.reason =
        reasons.join('; ') ||
        'Waiting for entry conditions';
    }

    analyzed.push(candidate);
  }

  analyzed.sort((a, b) =>
    Number(b.qualified) - Number(a.qualified) ||
    (b.score || 0) - (a.score || 0) ||
    (b.candleVolume || 0) - (a.candleVolume || 0)
  );

  return analyzed.slice(0, CFG.maxCandidatesPerSide);
}

// ---------------- ENTRY CONTROLS ----------------

function entryBlocked() {
  resetDay();

  if (!state.storageReady) return 'PAPER_STORAGE_NOT_READY';
  if (!entryTimeAllowed()) return 'ENTRY_TIME_BLOCKED';
  if (state.activeTrade) return 'ACTIVE_TRADE_EXISTS';

  if (state.day.count >= CFG.maxTradesDay) {
    return 'DAILY_TRADE_LIMIT';
  }

  if (state.day.losses >= CFG.maxLossesInRow) {
    return 'MAX_CONSECUTIVE_LOSSES';
  }

  if (state.day.cooldownUntil) {
    const until = new Date(state.day.cooldownUntil).getTime();

    if (Number.isFinite(until) && Date.now() < until) {
      return 'COOLDOWN_ACTIVE';
    }
  }

  return null;
}

// ---------------- PAPER TRADE AUDIT ----------------

function openPaperTrade(candidate, lotSize, entryContext) {
  if (
    REAL_ORDERS !== false ||
    state.activeTrade ||
    !state.storageReady
  ) {
    return null;
  }

  const entry = Number(candidate.ltp);
  const quantity = Number(lotSize);

  if (
    !Number.isFinite(entry) ||
    entry <= 0 ||
    !Number.isInteger(quantity) ||
    quantity <= 0
  ) {
    log('PAPER ENTRY REJECTED: Invalid price or lot size', 'ERROR');
    return null;
  }

  const trade = {
    id: `PAPER-${Date.now()}`,
    status: 'OPEN',
    mode: 'PAPER_TRADING',
    realOrders: false,
    side: candidate.side,
    symbol: candidate.symbol,
    instrumentKey: candidate.instrumentKey,
    expiry: candidate.expiry,
    strike: candidate.strike,
    quantity,
    lotSize: quantity,
    entry,
    entryTime: new Date().toISOString(),
    entryContext: entryContext || null,

    initialSL: entry * (1 - CFG.initialSlPct / 100),
    sl: entry * (1 - CFG.initialSlPct / 100),
    target: entry * (1 + CFG.targetPct / 100),

    peak: entry,
    gainPct: 0,
    lockStage: 0,
    trailEvents: [],
    auditQuotes: [],
    reversalCount: 0,
    currentLtp: null,
    quoteUpdatedAt: null,
    quoteStatus: 'WAITING_FOR_FIRST_QUOTE',
    quoteError: null,

    exit: null,
    exitTime: null,
    exitReason: null,
    exitTriggerPrice: null,
    exitSlippage: null,
    gross: 0,
    charges: CFG.estimatedCharges,
    net: 0
  };

  state.activeTrade = trade;
  state.day.count += 1;

  if (!saveState()) {
    state.activeTrade = null;
    state.day.count = Math.max(0, state.day.count - 1);

    log('PAPER ENTRY CANCELLED: Could not save to storage', 'ERROR');

    return null;
  }

  log(
    `PAPER OPEN ${trade.side} ${trade.symbol} Entry ${entry} Qty ${quantity}`
  );

  return trade;
}

function closePaperTrade(observedPrice, reason, triggerPrice = null) {
  const trade = state.activeTrade;
  if (!trade) return null;

  const exit = Number(observedPrice);

  if (!Number.isFinite(exit) || exit <= 0) return null;

  const gross = (exit - trade.entry) * trade.quantity;
  const charges = Number(trade.charges || CFG.estimatedCharges);
  const net = gross - charges;

  trade.status = 'CLOSED';
  trade.exit = exit;
  trade.exitTime = new Date().toISOString();
  trade.exitReason = reason;
  trade.exitTriggerPrice = num(triggerPrice);

  trade.exitSlippage = triggerPrice == null
    ? null
    : round(exit - Number(triggerPrice), 2);

  trade.gross = round(gross, 2);
  trade.charges = charges;
  trade.net = round(net, 2);

  state.day.net = round(state.day.net + trade.net, 2);

  if (net < 0) state.day.losses += 1;
  else state.day.losses = 0;

  if (net < 0) {
    state.day.cooldownUntil = new Date(
      Date.now() + CFG.cooldownMin * 60000
    ).toISOString();
  } else {
    state.day.cooldownUntil = null;
  }

  state.trades.unshift(trade);
  state.trades = state.trades.slice(0, 500);

  state.activeTrade = null;

  saveState();

  log(
    `PAPER CLOSE ${trade.symbol} ObservedExit ${exit} Trigger ${triggerPrice ?? 'N/A'} Reason ${reason} Net ₹${trade.net}`
  );

  return trade;
}

function recordAuditQuote(trade, ltp) {
  if (!Array.isArray(trade.auditQuotes)) {
    trade.auditQuotes = [];
  }

  trade.auditQuotes.push({
    time: new Date().toISOString(),
    ltp: round(ltp, 2),
    sl: round(trade.sl, 2),
    peak: round(trade.peak, 2),
    gainPct: round(
      ((ltp - trade.entry) / trade.entry) * 100,
      2
    )
  });

  if (trade.auditQuotes.length > CFG.maxAuditQuotes) {
    trade.auditQuotes.splice(
      0,
      trade.auditQuotes.length - CFG.maxAuditQuotes
    );
  }
}

function updatePaperTrade(price) {
  const trade = state.activeTrade;
  if (!trade) return null;

  const ltp = Number(price);

  if (!Number.isFinite(ltp) || ltp <= 0) return null;

  if (ltp > trade.peak) trade.peak = ltp;

  const gainPct = ((ltp - trade.entry) / trade.entry) * 100;
  trade.gainPct = round(gainPct, 2);

  for (const stage of CFG.trailStages) {
    if (gainPct >= stage.gain && stage.gain > trade.lockStage) {
      const proposedSL = trade.entry * (1 + stage.lock / 100);

      if (proposedSL > trade.sl) {
        const oldSL = trade.sl;

        trade.sl = proposedSL;
        trade.lockStage = stage.gain;

        trade.trailEvents.push({
          time: new Date().toISOString(),
          oldSL: round(oldSL, 2),
          newSL: round(trade.sl, 2),
          gainPct: round(gainPct, 2),
          stage: stage.gain,
          lockPct: stage.lock
        });

        log(
          `TRAILING SL UPDATED: ${trade.sl.toFixed(2)} at +${gainPct.toFixed(2)}%`
        );
      }
    }
  }

  if (gainPct >= CFG.peakTrailStartPct) {
    const trailingSL = trade.peak * CFG.peakTrailKeepPct;

    if (trailingSL > trade.sl) {
      const oldSL = trade.sl;

      trade.sl = trailingSL;

      trade.trailEvents.push({
        time: new Date().toISOString(),
        oldSL: round(oldSL, 2),
        newSL: round(trade.sl, 2),
        gainPct: round(gainPct, 2),
        stage: 'PEAK_TRAIL',
        peak: round(trade.peak, 2),
        keepPct: CFG.peakTrailKeepPct
      });

      log(`PEAK TRAILING SL UPDATED: ${trade.sl.toFixed(2)}`);
    }
  }

  recordAuditQuote(trade, ltp);
  saveState();

  if (ltp >= trade.target) {
    return closePaperTrade(
      ltp,
      'TARGET_20_PERCENT',
      trade.target
    );
  }

  if (ltp <= trade.sl) {
    const trailingActive =
      trade.sl > trade.initialSL + 0.000001;

    return closePaperTrade(
      ltp,
      trailingActive
        ? 'TRAILING_STOP_LOSS'
        : 'INITIAL_STOP_LOSS',
      trade.sl
    );
  }

  return trade;
}

// ---------------- EARLY EXIT ----------------

async function checkEarlyExit() {
  const trade = state.activeTrade;
  if (!trade) return null;

  try {
    // MEMORY FIX: use intraday option candles only.
    const candles = completedCandles(
      await getIntradayCandles(trade.instrumentKey, 1),
      1
    );

    if (candles.length < 22) return null;

    const last = candles.at(-1);
    const previous = candles.at(-2);

    const analysis = calcIndicators(candles);

    const profitPct =
      ((Number(last.c) - trade.entry) / trade.entry) * 100;

    if (profitPct < CFG.earlyExitMinProfitPct) {
      trade.reversalCount = 0;
      return null;
    }

    let reversal = false;

    if (trade.side === 'CE') {
      reversal =
        last.c < last.o &&
        last.c < previous.l &&
        analysis.ema9 < analysis.ema21;

    } else if (trade.side === 'PE') {
      reversal =
        last.c > last.o &&
        last.c > previous.h &&
        analysis.ema9 > analysis.ema21;
    }

    trade.reversalCount = reversal
      ? (trade.reversalCount || 0) + 1
      : 0;

    trade.lastExitCandleTime = last.ts;

    saveState();

    if (trade.reversalCount >= CFG.earlyExitConfirmCandles) {
      const quote = await getQuote(trade.instrumentKey);

      return closePaperTrade(
        quote.ltp,
        'EARLY_MOMENTUM_REVERSAL'
      );
    }

    return null;

  } catch (error) {
    log(`EARLY EXIT CHECK ERROR: ${error.message}`, 'ERROR');
    return null;
  }
}

// ---------------- MAIN SCANNER CYCLE ----------------

async function runCycle() {
  if (cycleRunning) return;

  cycleRunning = true;
  state.cycleStatus = 'RUNNING';
  state.lastCycleTime = new Date().toISOString();

  try {
    resetDay();

    if (!TOKEN) {
      state.feed = 'token_missing';
      state.cycleStatus = 'WAITING_FOR_TOKEN';
      state.error = 'UPSTOX_ACCESS_TOKEN is missing';
      return;
    }

    state.niftyLtp = await getLtp(SPOT_KEY);

    const niftyFuture = await getNiftyFuture();
    state.futures = niftyFuture;

    // Futures retain historical + intraday data for 5-minute indicators.
    const futuresCandles = completedCandles(
      await getCandles(niftyFuture.instrumentKey, 5),
      5
    );

    const latestFutureCandle =
      futuresCandles.at(-1) || null;

    const futuresCandleFresh = isFreshCandle(
      latestFutureCandle,
      5,
      8 * 60 * 1000
    );

    state.indicators = calcIndicators(futuresCandles);

    state.indicators.source = 'NIFTY_FUTURES';
    state.indicators.instrumentKey = niftyFuture.instrumentKey;
    state.indicators.tradingSymbol = niftyFuture.tradingSymbol;
    state.indicators.expiry = niftyFuture.expiry;

    state.trend = trend5(state.indicators);
    state.feed = 'connected';
    state.error = null;

    // Manage open paper position first.
    if (state.activeTrade) {
      try {
        const quote = await getQuote(
          state.activeTrade.instrumentKey
        );

        if (Number.isFinite(quote.ltp) && quote.ltp > 0) {
          state.activeTrade.currentLtp = quote.ltp;

          state.activeTrade.quoteUpdatedAt =
            quote.time || new Date().toISOString();

          state.activeTrade.quoteStatus = 'LIVE';
          state.activeTrade.quoteError = null;

          updatePaperTrade(quote.ltp);

          if (state.activeTrade) {
            await checkEarlyExit();
          }

        } else {
          throw new Error('Broker returned an invalid option LTP');
        }

      } catch (quoteError) {
        if (state.activeTrade) {
          state.activeTrade.quoteStatus = 'UNAVAILABLE';
          state.activeTrade.quoteError = quoteError.message;

          log(
            `ACTIVE TRADE QUOTE UNAVAILABLE: ${quoteError.message}`,
            'WARN'
          );

          saveState();
        }
      }

      state.cycleStatus = state.activeTrade
        ? (
            state.activeTrade.quoteStatus === 'LIVE'
              ? 'MANAGING_PAPER_TRADE'
              : 'MANAGING_TRADE_QUOTE_UNAVAILABLE'
          )
        : 'PAPER_TRADE_CLOSED';

      return;
    }

    if (!entryTimeAllowed()) {
      state.cycleStatus = 'WAIT_MARKET_CLOSED';
      state.scanner = [];
      return;
    }

    if (!futuresCandleFresh) {
      state.cycleStatus = 'WAIT_STALE_FUTURES_CANDLE';
      state.scanner = [];

      log(
        'Entry blocked: latest completed 5-minute futures candle is stale',
        'BLOCK'
      );

      return;
    }

    if (
      state.trend === 'WAIT' ||
      state.indicators.count < 22 ||
      state.indicators.vwap == null
    ) {
      state.cycleStatus =
        state.indicators.vwap == null
          ? 'WAIT_FUTURES_VWAP_UNAVAILABLE'
          : 'WAIT_INDICATORS_NOT_CONFIRMED';

      state.scanner = [];

      return;
    }

    const blocked = entryBlocked();

    if (blocked) {
      state.cycleStatus = blocked;
      state.scanner = [];

      log(blocked, 'BLOCK');

      return;
    }

    const contractData = await getContractData();
    const chain = await getOptionChain(contractData.expiry);

    const [ce, pe] = await Promise.all([
      scanSide(
        chain,
        'CE',
        state.niftyLtp,
        contractData.map
      ),
      scanSide(
        chain,
        'PE',
        state.niftyLtp,
        contractData.map
      )
    ]);

    state.scanner = {
      expiry: contractData.expiry,
      ce,
      pe,
      analyzedPerSide: CFG.strikesToAnalyzePerSide,
      displayedPerSide: CFG.maxCandidatesPerSide,
      updatedAt: new Date().toISOString()
    };

    const qualified = [...ce, ...pe]
      .filter(x =>
        x.qualified &&
        (
          (state.trend === 'BULLISH' && x.side === 'CE') ||
          (state.trend === 'BEARISH' && x.side === 'PE')
        )
      )
      .sort((a, b) =>
        (b.score || 0) - (a.score || 0) ||
        (b.candleVolume || 0) - (a.candleVolume || 0)
      );

    if (!qualified.length) {
      state.cycleStatus = 'WAIT_NO_QUALIFIED_SIGNAL';
      return;
    }

    const selected = qualified[0];

    if (!selected.lotSize) {
      state.cycleStatus = 'LOT_SIZE_NOT_VERIFIED';
      return;
    }

    const entryContext = {
      capturedAt: new Date().toISOString(),
      spotLtp: state.niftyLtp,
      futures: state.futures,
      trend: state.trend,
      indicators: state.indicators,

      option: {
        side: selected.side,
        symbol: selected.symbol,
        strike: selected.strike,
        ltp: selected.ltp,
        bid: selected.bid,
        ask: selected.ask,
        spreadPct: selected.spreadPct,
        volume: selected.volume,
        oi: selected.oi,
        ema9: selected.ema9,
        ema21: selected.ema21,
        rsi14: selected.rsi14,
        vwap: selected.vwap,
        candleVolume: selected.candleVolume,
        score: selected.score,
        lastCandleTime: selected.lastCandleTime
      }
    };

    const opened = openPaperTrade(
      selected,
      selected.lotSize,
      entryContext
    );

    state.cycleStatus = opened
      ? 'PAPER_TRADE_OPENED'
      : 'PAPER_ENTRY_NOT_OPENED';

  } catch (error) {
    state.feed = TOKEN ? 'error' : 'token_missing';
    state.error = error.message;
    state.cycleStatus = 'ERROR';

    log(`CYCLE ERROR: ${error.message}`, 'ERROR');

  } finally {
    state.lastUpdate = new Date().toISOString();
    state.lastCycleTime = new Date().toISOString();

    cycleRunning = false;

    saveState();
  }
}

// ---------------- DASHBOARD DATA ----------------

function dashboard() {
  const totalNet = state.trades.reduce(
    (sum, trade) => sum + Number(trade.net || 0),
    0
  );

  return {
    app: 'NIFTY V4.2 PRO Paper Scanner',
    version: 4.2,
    mode: 'READ_ONLY_DATA / PAPER_TRADING',
    realOrders: false,

    feed: state.feed,
    lastUpdate: state.lastUpdate,
    lastCycleTime: state.lastCycleTime,
    cycleStatus: state.cycleStatus,
    error: state.error,

    niftyLtp: state.niftyLtp,
    futures: state.futures,
    trend: state.trend,
    indicators: state.indicators,
    scanner: state.scanner,

    activeTrade: state.activeTrade,
    day: state.day,
    trades: state.trades,

    totalTrades: state.trades.length,
    totalNet: round(totalNet, 2),

    storageReady: state.storageReady,
    storageError: state.storageError,

    logs: state.logs,

    config: {
      ...CFG,
      realOrders: false,
      orderPlacementAvailable: false
    }
  };
}

// ---------------- EXPRESS ROUTES ----------------

app.get('/', (req, res) => {
  res.sendFile(
    path.join(__dirname, 'NIFTY_Demo_Live_Price_Ready-2.html'),
    error => {
      if (error && !res.headersSent) {
        res.status(200).send(
          'NIFTY V4.2 PRO backend running. Open /api/dashboard for status.'
        );
      }
    }
  );
});

app.get('/health', (req, res) => {
  res.json({
    app: 'NIFTY V4.2 PRO Paper Scanner',
    version: 4.2,
    status: 'Running',
    feed: state.feed,
    mode: 'READ_ONLY_DATA / PAPER_TRADING',
    realOrders: false,
    storageReady: state.storageReady,
    futures: state.futures,
    time: new Date().toISOString()
  });
});

app.get('/status', (req, res) => {
  res.json({
    status: 'Running',
    feed: state.feed,
    realOrders: false,
    activeTrade: Boolean(state.activeTrade),
    lastUpdate: state.lastUpdate,
    cycleStatus: state.cycleStatus,
    error: state.error,
    futures: state.futures
  });
});

app.get('/api/dashboard', (req, res) => {
  res.json(dashboard());
});

app.get('/dashboard', (req, res) => {
  res.json(dashboard());
});

app.get('/config', (req, res) => {
  res.json({
    app: 'NIFTY V4.2 PRO Paper Scanner',
    version: 4.2,
    tokenConfigured: Boolean(TOKEN),
    demoTrading: true,
    paperTrading: true,
    realOrders: false,
    orderPlacementAvailable: false,
    ...CFG
  });
});

app.get('/nifty', (req, res) => {
  res.json({
    status: state.feed,
    instrumentKey: SPOT_KEY,
    ltp: state.niftyLtp,
    futures: state.futures,
    trend: state.trend,
    indicators: state.indicators,
    lastUpdate: state.lastUpdate,
    realOrders: false
  });
});

app.get('/indicators', (req, res) => {
  res.json({
    status: state.indicators ? 'Ready' : 'Waiting',
    niftyLtp: state.niftyLtp,
    futures: state.futures,
    indicators: state.indicators,
    trend: state.trend,
    scanner: state.scanner,
    realOrders: false
  });
});

// ---------------- START SERVER ----------------

loadState();
resetDay();

app.listen(PORT, () => {
  console.log(
    `NIFTY V4.2 PRO Paper Scanner running on port ${PORT}`
  );

  console.log('Mode: READ_ONLY_DATA / PAPER_TRADING');
  console.log('Futures: AUTOMATIC DISCOVERY');
  console.log('VWAP: FUTURES VOLUME BASED');

  console.log(
    'Scanner: analyzes nearest 6 strikes per side; displays top 3'
  );

  console.log('Option candles: INTRADAY ONLY');
  console.log('Polling interval: 30 seconds');

  console.log(
    'Trade audit: entry context, sampled LTP, SL trigger and observed exit'
  );

  console.log('Real order placement: HARD DISABLED');

  if (!TOKEN) {
    console.log(
      'WARNING: UPSTOX_ACCESS_TOKEN is not configured'
    );
  }

  runCycle();
  setInterval(runCycle, CFG.pollMs);
});
