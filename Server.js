'use strict';

/*
  NIFTY V4 PRO PAPER SCANNER
  UPSTOX READ-ONLY MARKET DATA
  AUTO NIFTY FUTURES DISCOVERY
  FUTURES 5-MINUTE EMA / RSI / VWAP
  OPTION 1-MINUTE CONFIRMATION
  PAPER TRADING ONLY - REAL ORDERS HARD DISABLED
  Node.js 18+ required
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

// Real orders are permanently disabled.
const REAL_ORDERS = false;

const CFG = Object.freeze({
  pollMs: 15000,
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
  strikesToAnalyzePerSide: 12,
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

let futuresCache = {
  instrument: null,
  updatedAt: 0
};

let contractCache = {
  expiry: null,
  map: new Map(),
  updatedAt: 0
};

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
    minutes:
      Number(get('hour')) * 60 +
      Number(get('minute'))
  };
}

function entryTimeAllowed() {
  const t = istParts();

  return !['Sat', 'Sun'].includes(t.day) &&
    t.minutes >= 570 &&
    t.minutes < 915;
}

function num(value) {
  if (value === null || value === undefined || value === '') {
    return null;
  }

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
  if (!TOKEN) {
    throw new Error('UPSTOX_ACCESS_TOKEN is missing');
  }

  return {
    Authorization: `Bearer ${TOKEN}`,
    Accept: 'application/json'
  };
}

async function api(url) {
  const controller = new AbortController();

  const timer = setTimeout(
    () => controller.abort(),
    CFG.apiTimeoutMs
  );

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
      throw new Error(
        `Upstox non-JSON response HTTP ${response.status}`
      );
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
      throw new Error(
        `Upstox API timeout after ${CFG.apiTimeoutMs}ms`
      );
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

  if (
    typeof value === 'number' ||
    /^\d{10,13}$/.test(String(value))
  ) {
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
    const symbol = String(
      item.trading_symbol || ''
    ).toUpperCase();

    const underlying = String(
      item.underlying_symbol || item.name || ''
    ).toUpperCase();

    const expiry = expiryDateFromInstrument(item.expiry);

    return Boolean(
      item.instrument_key &&
      item.segment === 'NSE_FO' &&
      item.instrument_type === 'FUT' &&
      (
        underlying.includes('NIFTY') ||
        symbol.startsWith('NIFTY')
      ) &&
      expiry &&
      expiry >= today
    );

  }).sort((a, b) =>
    expiryDateFromInstrument(a.expiry)
      .localeCompare(expiryDateFromInstrument(b.expiry))
  );

  if (!matches.length) {
    throw new Error(
      'NIFTY Futures contract not found in Upstox search'
    );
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

  futuresCache = {
    instrument,
    updatedAt: now
  };

  log(
    `NIFTY FUTURES FOUND: ${instrument.tradingSymbol} | ${instrument.instrumentKey} | ${instrument.expiry}`
  );

  return instrument;
}// ---------------- UPSTOX MARKET DATA ----------------

async function getQuotes(instrumentKeys) {
  const unique = [...new Set(instrumentKeys.filter(Boolean))];

  if (!unique.length) return {};

  const params = new URLSearchParams({
    instrument_key: unique.join(',')
  });

  const json = await api(
    `https://api.upstox.com/v2/market-quote/ltp?${params}`
  );

  return json.data || {};
}

function quoteFor(quotes, key) {
  if (!quotes || !key) return null;

  if (quotes[key]) return quotes[key];

  const encoded = enc(key);
  if (quotes[encoded]) return quotes[encoded];

  const found = Object.values(quotes).find(
    q => q.instrument_token === key ||
         q.instrument_key === key
  );

  return found || null;
}

function quoteLtp(quotes, key) {
  const q = quoteFor(quotes, key);
  return num(q?.last_price);
}

async function getCandles(
  instrumentKey,
  interval = '1'
) {
  const url =
    `https://api.upstox.com/v3/historical-candle/` +
    `${enc(instrumentKey)}/${interval}_minute/` +
    `${encodeURIComponent(dayKey())}`;

  const json = await api(url);

  return json.data?.candles || [];
}

async function getIntradayCandles(
  instrumentKey,
  interval = '1'
) {
  const url =
    `https://api.upstox.com/v3/historical-candle/intraday/` +
    `${enc(instrumentKey)}/${interval}_minute`;

  const json = await api(url);

  return json.data?.candles || [];
}

function normalizeCandles(raw) {
  const now = Date.now();

  return (raw || [])
    .map(c => ({
      time: new Date(c[0]).getTime(),
      open: num(c[1]),
      high: num(c[2]),
      low: num(c[3]),
      close: num(c[4]),
      volume: num(c[5]) || 0,
      oi: num(c[6]) || 0
    }))
    .filter(c =>
      Number.isFinite(c.time) &&
      c.open !== null &&
      c.high !== null &&
      c.low !== null &&
      c.close !== null &&
      c.time + 60000 <= now
    )
    .sort((a, b) => a.time - b.time)
    .filter((c, i, arr) =>
      i === 0 || c.time !== arr[i - 1].time
    );
}

async function combinedCandles(key, interval = '1') {
  const results = await Promise.allSettled([
    getCandles(key, interval),
    getIntradayCandles(key, interval)
  ]);

  const historical =
    results[0].status === 'fulfilled'
      ? results[0].value
      : [];

  const intraday =
    results[1].status === 'fulfilled'
      ? results[1].value
      : [];

  if (results[0].status === 'rejected') {
    log(
      `Historical Candle API: ${results[0].reason.message}`,
      'ERROR'
    );
  }

  if (results[1].status === 'rejected') {
    log(
      `Intraday Candle API: ${results[1].reason.message}`,
      'ERROR'
    );
  }

  log(
    `Candle Debug: ${key} | Historical: ${historical.length} | Intraday: ${intraday.length}`,
    'INFO'
  );

  return normalizeCandles([
    ...historical,
    ...intraday
  ]);
}

// ---------------- INDICATORS ----------------

function ema(values, period) {
  if (!values || values.length < period) return null;

  const multiplier = 2 / (period + 1);

  let result = values
    .slice(0, period)
    .reduce((a, b) => a + b, 0) / period;

  for (let i = period; i < values.length; i++) {
    result =
      (values[i] - result) * multiplier + result;
  }

  return result;
}

function rsi(values, period = 14) {
  if (!values || values.length <= period) return null;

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

    avgGain =
      (avgGain * (period - 1) + Math.max(change, 0)) /
      period;

    avgLoss =
      (avgLoss * (period - 1) + Math.max(-change, 0)) /
      period;
  }

  if (avgLoss === 0) return 100;

  const rs = avgGain / avgLoss;
  return 100 - 100 / (1 + rs);
}

function calculateVwap(candles) {
  const today = dayKey();

  const todayCandles = candles.filter(c => {
    const date = new Date(c.time);

    const dateKey = new Intl.DateTimeFormat('en-CA', {
      timeZone: 'Asia/Kolkata'
    }).format(date);

    return dateKey === today;
  });

  let totalPV = 0;
  let totalVolume = 0;

  for (const c of todayCandles) {
    const typical = (c.high + c.low + c.close) / 3;
    const volume = Number(c.volume || 0);

    if (volume > 0) {
      totalPV += typical * volume;
      totalVolume += volume;
    }
  }

  if (!totalVolume) {
    return {
      vwap: null,
      volume: 0,
      status: 'VOLUME_ZERO'
    };
  }

  return {
    vwap: totalPV / totalVolume,
    volume: totalVolume,
    status: 'OK'
  };
}

function calculateIndicators(candles) {
  const closes = candles.map(c => c.close);

  if (closes.length < 22) {
    return {
      ready: false,
      candleCount: closes.length,
      requiredCandles: 22,
      reason: 'NEED_MORE_COMPLETED_CANDLES'
    };
  }

  const ema9 = ema(closes, 9);
  const ema21 = ema(closes, 21);
  const rsi14 = rsi(closes, 14);
  const vwapData = calculateVwap(candles);

  const last = candles[candles.length - 1];
  const previous = candles[candles.length - 2];

  let trend = 'WAIT';

  if (
    last.close > ema9 &&
    ema9 > ema21 &&
    vwapData.vwap !== null &&
    last.close > vwapData.vwap &&
    rsi14 >= 55 &&
    rsi14 <= 70
  ) {
    trend = 'BULLISH';

  } else if (
    last.close < ema9 &&
    ema9 < ema21 &&
    vwapData.vwap !== null &&
    last.close < vwapData.vwap &&
    rsi14 >= 30 &&
    rsi14 <= 45
  ) {
    trend = 'BEARISH';
  }

  return {
    ready: true,
    candleCount: candles.length,
    ema9,
    ema21,
    rsi14,
    vwap: vwapData.vwap,
    vwapVolume: vwapData.volume,
    vwapStatus: vwapData.status,
    last: last.close,
    previous: previous.close,
    lastCandleTime: new Date(last.time).toISOString(),
    trend
  };
}

// ---------------- OPTION CONTRACTS ----------------

async function getOptionContracts() {
  const now = Date.now();

  if (
    contractCache.map.size &&
    now - contractCache.updatedAt < CFG.optionsCacheMs
  ) {
    return contractCache;
  }

  const future = await getNiftyFuture();

  const params = new URLSearchParams({
    instrument_key: SPOT_KEY,
    expiry_date: future.expiry
  });

  const json = await api(
    `https://api.upstox.com/v2/option/contract?${params}`
  );

  const contracts = json.data || [];
  const map = new Map();

  for (const item of contracts) {
    const strike = num(item.strike_price);
    const type = String(item.instrument_type || '').toUpperCase();

    if (
      strike === null ||
      !item.instrument_key ||
      !['CE', 'PE'].includes(type)
    ) continue;

    const key = `${strike}_${type}`;

    map.set(key, {
      strike,
      type,
      instrumentKey: item.instrument_key,
      tradingSymbol: item.trading_symbol,
      lotSize: num(item.lot_size)
    });
  }

  contractCache = {
    expiry: future.expiry,
    map,
    updatedAt: now
  };

  return contractCache;
}

function findNearestContracts(map, spot, type) {
  return [...map.values()]
    .filter(c => c.type === type)
    .sort((a, b) =>
      Math.abs(a.strike - spot) -
      Math.abs(b.strike - spot)
    )
    .slice(0, CFG.strikesToAnalyzePerSide);
}

// ---------------- PAPER STORAGE ----------------

function ensureStorage() {
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });

    if (fs.existsSync(SAVE_FILE)) {
      const saved = JSON.parse(
        fs.readFileSync(SAVE_FILE, 'utf8')
      );

      if (Array.isArray(saved.trades)) {
        state.trades = saved.trades;
      }

      if (saved.day && saved.day.date === dayKey()) {
        state.day = saved.day;
      }
    }

    state.storageReady = true;
    state.storageError = null;

  } catch (error) {
    state.storageReady = false;
    state.storageError = error.message;
    log(`Storage error: ${error.message}`, 'ERROR');
  }
}

function saveStorage() {
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });

    const payload = {
      version: 4,
      savedAt: new Date().toISOString(),
      trades: state.trades,
      day: state.day
    };

    const tempFile = `${SAVE_FILE}.tmp`;

    fs.writeFileSync(
      tempFile,
      JSON.stringify(payload, null, 2)
    );

    fs.renameSync(tempFile, SAVE_FILE);

    state.storageReady = true;
    state.storageError = null;

  } catch (error) {
    state.storageReady = false;
    state.storageError = error.message;
    log(`Save failed: ${error.message}`, 'ERROR');
  }
}

function refreshDay() {
  const today = dayKey();

  if (state.day.date !== today) {
    state.day = {
      date: today,
      count: 0,
      losses: 0,
      net: 0,
      cooldownUntil: null
    };

    saveStorage();
  }
}

function getOpenTrade() {
  return state.trades.find(t => t.status === 'OPEN') || null;
}

function tradeQuantity(contract) {
  return Number(contract.lotSize || 65);
}// ---------------- OPTION CANDIDATE SCANNER ----------------

function optionSpreadPct(quote) {
  const bid = num(quote?.bid_price);
  const ask = num(quote?.ask_price);

  if (
    bid === null ||
    ask === null ||
    bid <= 0 ||
    ask <= 0 ||
    ask < bid
  ) {
    return null;
  }

  return ((ask - bid) / ((ask + bid) / 2)) * 100;
}

async function scanSide(type, spot, trend) {
  const contracts = await getOptionContracts();

  const nearest = findNearestContracts(
    contracts.map,
    spot,
    type
  );

  if (!nearest.length) return [];

  const quotes = await getQuotes(
    nearest.map(c => c.instrumentKey)
  );

  const results = [];

  // Analyze every selected strike; do not stop after 3.
  for (const contract of nearest) {
    try {
      const ltp = quoteLtp(
        quotes,
        contract.instrumentKey
      );

      const quote = quoteFor(
        quotes,
        contract.instrumentKey
      );

      if (!ltp || ltp <= 0) continue;

      const spread = optionSpreadPct(quote);

      if (
        spread !== null &&
        spread > CFG.spreadMaxPct
      ) continue;

      const candles = await combinedCandles(
        contract.instrumentKey,
        '1'
      );

      if (candles.length < 22) continue;

      const indicators = calculateIndicators(candles);

      if (!indicators.ready) continue;

      const last = candles[candles.length - 1];
      const previous = candles[candles.length - 2];

      const bullishOption =
        last.close > indicators.ema9 &&
        indicators.ema9 > indicators.ema21 &&
        indicators.rsi14 >= 50 &&
        indicators.rsi14 <= 75 &&
        last.close > previous.high &&
        last.volume >= CFG.minOptionVolume;

      const bearishOption =
        last.close < indicators.ema9 &&
        indicators.ema9 < indicators.ema21 &&
        indicators.rsi14 >= 25 &&
        indicators.rsi14 <= 50 &&
        last.close < previous.low &&
        last.volume >= CFG.minOptionVolume;

      const confirmed =
        type === 'CE'
          ? trend === 'BULLISH' && bullishOption
          : trend === 'BEARISH' && bearishOption;

      if (!confirmed) continue;

      const score =
        (type === 'CE'
          ? indicators.rsi14
          : 100 - indicators.rsi14) +
        (spread === null ? 0 : Math.max(0, 5 - spread)) +
        Math.min(last.volume / 1000, 5);

      results.push({
        type,
        strike: contract.strike,
        instrumentKey: contract.instrumentKey,
        tradingSymbol: contract.tradingSymbol,
        lotSize: contract.lotSize,
        ltp,
        spreadPct: spread,
        score: round(score, 2),
        optionIndicators: {
          ema9: indicators.ema9,
          ema21: indicators.ema21,
          rsi14: indicators.rsi14,
          candleTime: indicators.lastCandleTime
        },
        confirmed: true
      });

    } catch (error) {
      log(
        `${type} ${contract.strike} scan error: ${error.message}`,
        'WARN'
      );
    }
  }

  return results
    .sort((a, b) => b.score - a.score)
    .slice(0, CFG.maxCandidatesPerSide);
}

// ---------------- ENTRY AUDIT ----------------

function canOpenTrade() {
  refreshDay();

  if (getOpenTrade()) {
    return 'OPEN_TRADE_ALREADY_EXISTS';
  }

  if (!entryTimeAllowed()) {
    return 'OUTSIDE_ENTRY_TIME';
  }

  if (state.day.count >= CFG.maxTradesDay) {
    return 'DAILY_TRADE_LIMIT';
  }

  if (state.day.losses >= CFG.maxLossesInRow) {
    return 'MAX_CONSECUTIVE_LOSSES';
  }

  if (
    state.day.cooldownUntil &&
    Date.now() < new Date(state.day.cooldownUntil).getTime()
  ) {
    return 'COOLDOWN_ACTIVE';
  }

  if (!state.storageReady) {
    return 'PAPER_STORAGE_NOT_READY';
  }

  return null;
}

function openPaperTrade(candidate) {
  if (REAL_ORDERS !== false) {
    throw new Error('REAL ORDERS MUST REMAIN DISABLED');
  }

  const blocked = canOpenTrade();

  if (blocked) {
    log(`Entry blocked: ${blocked}`, 'BLOCK');
    return null;
  }

  const entry = num(candidate.ltp);
  const quantity = tradeQuantity(candidate);

  if (!entry || entry <= 0 || !quantity) {
    log('Invalid entry premium or quantity', 'BLOCK');
    return null;
  }

  const trade = {
    id: `PAPER-${Date.now()}`,
    status: 'OPEN',
    mode: 'PAPER_TRADING',
    realOrders: false,

    type: candidate.type,
    strike: candidate.strike,
    instrumentKey: candidate.instrumentKey,
    tradingSymbol: candidate.tradingSymbol,

    entryPrice: entry,
    exitPrice: null,
    quantity,

    initialSL: round(
      entry * (1 - CFG.initialSlPct / 100)
    ),

    currentSL: round(
      entry * (1 - CFG.initialSlPct / 100)
    ),

    target: round(
      entry * (1 + CFG.targetPct / 100)
    ),

    peakPrice: entry,
    trailStage: 0,

    entryTime: new Date().toISOString(),
    exitTime: null,

    triggerPrice: null,
    observedExitPrice: null,
    slippage: null,
    grossPnl: 0,
    charges: 0,
    netPnl: 0,

    entryScore: candidate.score,
    entrySpreadPct: candidate.spreadPct,

    audit: [{
      time: new Date().toISOString(),
      event: 'PAPER_ENTRY',
      price: entry,
      reason: 'CONFIRMED_SIGNAL'
    }]
  };

  state.trades.unshift(trade);
  state.day.count++;

  saveStorage();

  log(
    `PAPER ENTRY ${trade.type} ${trade.strike} @ ₹${entry}`,
    'TRADE'
  );

  return trade;
}

// ---------------- EXIT AUDIT ----------------

function closePaperTrade(trade, observedPrice, reason, triggerPrice) {
  if (!trade || trade.status !== 'OPEN') return;

  const exit = num(observedPrice);

  if (!exit || exit <= 0) return;

  const gross =
    (exit - trade.entryPrice) * trade.quantity;

  const charges = CFG.estimatedCharges;
  const net = gross - charges;

  trade.status = 'CLOSED';
  trade.exitPrice = exit;
  trade.observedExitPrice = exit;
  trade.triggerPrice = num(triggerPrice);

  trade.exitTime = new Date().toISOString();
  trade.exitReason = reason;

  trade.slippage =
    trade.triggerPrice === null
      ? null
      : round(exit - trade.triggerPrice);

  trade.grossPnl = round(gross);
  trade.charges = charges;
  trade.netPnl = round(net);

  trade.audit.push({
    time: trade.exitTime,
    event: 'PAPER_EXIT',
    reason,
    triggerPrice: trade.triggerPrice,
    observedExitPrice: exit,
    slippage: trade.slippage,
    grossPnl: trade.grossPnl,
    charges,
    netPnl: trade.netPnl
  });

  state.day.net = round(
    state.day.net + trade.netPnl
  );

  if (trade.netPnl < 0) {
    state.day.losses++;
    state.day.cooldownUntil = new Date(
      Date.now() + CFG.cooldownMin * 60000
    ).toISOString();
  } else {
    state.day.losses = 0;
  }

  saveStorage();

  log(
    `PAPER EXIT ${trade.type} ${trade.strike} @ ₹${exit} | ${reason} | Net ₹${trade.netPnl}`,
    'TRADE'
  );
}

function updateTrailingStop(trade, ltp) {
  if (ltp > trade.peakPrice) {
    trade.peakPrice = ltp;
  }

  const gainPct =
    ((ltp - trade.entryPrice) / trade.entryPrice) * 100;

  let stage = 0;

  for (let i = 0; i < CFG.trailStages.length; i++) {
    if (gainPct >= CFG.trailStages[i].gain) {
      stage = i + 1;
    }
  }

  if (stage > trade.trailStage) {
    trade.trailStage = stage;

    const lockPct =
      CFG.trailStages[stage - 1].lock;

    const lockedSL =
      trade.entryPrice * (1 + lockPct / 100);

    trade.currentSL = Math.max(
      trade.currentSL,
      round(lockedSL)
    );

    trade.audit.push({
      time: new Date().toISOString(),
      event: 'TRAIL_STAGE',
      stage,
      gainPct: round(gainPct),
      lockedSL: trade.currentSL
    });

    log(
      `Trailing stage ${stage}: SL ₹${trade.currentSL}`,
      'INFO'
    );
  }

  if (gainPct >= CFG.peakTrailStartPct) {
    const peakSL =
      trade.peakPrice * CFG.peakTrailKeepPct;

    trade.currentSL = Math.max(
      trade.currentSL,
      round(peakSL)
    );
  }
}

async function manageOpenTrade() {
  const trade = getOpenTrade();

  if (!trade) return;

  const quotes = await getQuotes([
    trade.instrumentKey
  ]);

  const ltp = quoteLtp(
    quotes,
    trade.instrumentKey
  );

  if (!ltp || ltp <= 0) {
    log('Open trade LTP unavailable', 'WARN');
    return;
  }

  trade.lastLtp = ltp;
  trade.lastCheckedAt = new Date().toISOString();

  updateTrailingStop(trade, ltp);

  if (ltp >= trade.target) {
    closePaperTrade(
      trade,
      ltp,
      'TARGET_HIT',
      trade.target
    );
    return;
  }

  if (ltp <= trade.currentSL) {
    const reason =
      trade.trailStage > 0
        ? 'TRAILING_STOP_LOSS'
        : 'INITIAL_STOP_LOSS';

    closePaperTrade(
      trade,
      ltp,
      reason,
      trade.currentSL
    );
    return;
  }

  saveStorage();
}

// ---------------- SCANNER CYCLE ----------------

async function scannerCycle() {
  if (cycleRunning) return;

  cycleRunning = true;
  state.cycleStatus = 'RUNNING';

  try {
    refreshDay();

    const future = await getNiftyFuture();
    state.futures = future;

    const futuresCandles = await combinedCandles(
      future.instrumentKey,
      '5'
    );

    const indicators =
      calculateIndicators(futuresCandles);

    state.indicators = indicators;
    state.trend = indicators.ready
      ? indicators.trend
      : 'WAIT';

    const quotes = await getQuotes([
      SPOT_KEY,
      future.instrumentKey
    ]);

    state.niftyLtp =
      quoteLtp(quotes, SPOT_KEY) ||
      quoteLtp(quotes, future.instrumentKey);

    if (getOpenTrade()) {
      await manageOpenTrade();
    }

    state.scanner = [];

    if (
      indicators.ready &&
      indicators.trend !== 'WAIT' &&
      !getOpenTrade()
    ) {
      const blocked = canOpenTrade();

      if (!blocked) {
        const type =
          indicators.trend === 'BULLISH'
            ? 'CE'
            : 'PE';

        const candidates = await scanSide(
          type,
          state.niftyLtp,
          indicators.trend
        );

        state.scanner = candidates;

        if (candidates.length) {
          openPaperTrade(candidates[0]);
        }
      } else {
        log(`Scanner blocked: ${blocked}`, 'BLOCK');
      }
    } else if (!indicators.ready) {
      log(
        `Waiting for completed candles: ${indicators.candleCount}/${indicators.requiredCandles}`,
        'INFO'
      );
    }

    state.feed = 'connected';
    state.error = null;
    state.lastUpdate = new Date().toISOString();
    state.lastCycleTime = state.lastUpdate;
    state.cycleStatus = 'READY';

  } catch (error) {
    state.feed = 'error';
    state.error = error.message;
    state.cycleStatus = 'ERROR';

    log(`Scanner error: ${error.message}`, 'ERROR');

  } finally {
    cycleRunning = false;
  }
}

// ---------------- API ROUTES ----------------

app.get('/', (req, res) => {
  res.json({
    app: 'NIFTY V4 PRO Paper Scanner',
    status: 'Running',
    mode: 'READ_ONLY_DATA / PAPER_TRADING',
    realOrders: false,
    message: 'Paper trading only. No real order placement.'
  });
});

app.get('/health', (req, res) => {
  res.json({
    status: 'Running',
    feed: state.feed,
    realOrders: false,
    storageReady: state.storageReady,
    cycleStatus: state.cycleStatus,
    lastUpdate: state.lastUpdate,
    error: state.error
  });
});

app.get('/status', (req, res) => {
  res.json({
    app: 'NIFTY V4 PRO Paper Scanner',
    mode: 'READ_ONLY_DATA / PAPER_TRADING',
    realOrders: false,
    feed: state.feed,
    lastUpdate: state.lastUpdate,
    niftyLtp: state.niftyLtp,
    trend: state.trend,
    cycleStatus: state.cycleStatus,
    error: state.error
  });
});

app.get('/config', (req, res) => {
  res.json({
    app: 'NIFTY V4 PRO Paper Scanner',
    tokenConfigured: Boolean(TOKEN),
    dataMode: 'READ_ONLY',
    demoTrading: true,
    realOrders: false,
    targetPercent: CFG.targetPct,
    stopPercent: CFG.initialSlPct,
    maxTradesPerDay: CFG.maxTradesDay,
    pollingMs: CFG.pollMs,
    storageFile: SAVE_FILE
  });
});

app.get('/indicators', (req, res) => {
  res.json({
    status: state.indicators?.ready
      ? 'Ready'
      : 'Waiting',
    niftyLtp: state.niftyLtp,
    trend: state.trend,
    indicators: state.indicators,
    lastUpdate: state.lastUpdate,
    error: state.error
  });
});

app.get('/api/dashboard', (req, res) => {
  res.json({
    app: 'NIFTY V4 PRO Paper Scanner',
    mode: 'READ_ONLY_DATA / PAPER_TRADING',
    realOrders: false,

    feed: state.feed,
    lastUpdate: state.lastUpdate,
    niftyLtp: state.niftyLtp,
    futures: state.futures,
    trend: state.trend,
    indicators: state.indicators,

    scanner: state.scanner,
    activeTrade: getOpenTrade(),

    trades: state.trades.slice(0, 100),
    day: state.day,

    storageReady: state.storageReady,
    storageError: state.storageError,

    cycleStatus: state.cycleStatus,
    lastCycleTime: state.lastCycleTime,

    error: state.error,
    logs: state.logs
  });
});

app.get('/api/trades', (req, res) => {
  res.json({
    realOrders: false,
    activeTrade: getOpenTrade(),
    trades: state.trades,
    day: state.day
  });
});

// ---------------- START SERVER ----------------

ensureStorage();
refreshDay();

app.listen(PORT, () => {
  console.log(
    `NIFTY V4 Paper Scanner running on port ${PORT}`
  );

  log('NIFTY V4 server started', 'INFO');

  scannerCycle();

  setInterval(
    scannerCycle,
    CFG.pollMs
  );
});