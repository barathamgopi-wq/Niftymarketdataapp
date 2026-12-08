
'use strict';

/*
  NIFTY V3 PRO PAPER SCANNER
  UPSTOX READ-ONLY MARKET DATA
  AUTOMATIC NIFTY FUTURES DISCOVERY
  FUTURES VOLUME BASED VWAP
  PAPER TRADING ONLY
  REAL ORDERS: DISABLED
*/

const express = require('express');
const fs = require('fs');
const path = require('path');

const app = express();
app.use(express.json());

app.use((req, res, next) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET,OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  if (req.method === 'OPTIONS') return res.sendStatus(204);
  next();
});

const PORT = Number(process.env.PORT || 8080);
const TOKEN = process.env.UPSTOX_ACCESS_TOKEN;

const SPOT_KEY = 'NSE_INDEX|Nifty 50';
const INSTRUMENT_SEARCH_URL =
  'https://api.upstox.com/v2/instruments/search';

const DATA_DIR =
  process.env.RAILWAY_VOLUME_MOUNT_PATH || '/data';

const SAVE_FILE = path.join(
  DATA_DIR,
  'nifty-v2-paper.json'
);

const CFG = {
  pollMs: 15000,
  targetPct: 20,
  initialSlPct: 10,
  estimatedCharges: 50,
  maxTradesDay: 2,
  maxLossesInRow: 2,
  cooldownMin: 15,
  trailStart: 8,
  trailPct: 0.96,
  spreadMaxPct: 2.5,
  maxCandidatesPerSide: 3,
  earlyExitMinProfitPct: 2,
  earlyExitConfirmCandles: 2,
  futuresCacheMs: 15 * 60 * 1000,
  optionsCacheMs: 60 * 1000
};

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
  const text = String(message);

  if (type === 'BLOCK' && text === lastBlockMessage) return;
  if (type === 'BLOCK') lastBlockMessage = text;

  state.logs.unshift({
    time: new Date().toISOString(),
    type,
    message: text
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
  const response = await fetch(url, {
    method: 'GET',
    headers: headers()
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
}

// ---------------- FUTURES AUTO DISCOVERY ----------------

function expiryDateFromInstrument(value) {
  if (value === null || value === undefined) {
    return null;
  }

  const n = Number(value);

  let d;

  if (Number.isFinite(n) && n > 1000000000) {
    d = new Date(n < 1e12 ? n * 1000 : n);
  } else {
    d = new Date(value);
  }

  if (!Number.isFinite(d.getTime())) {
    return null;
  }

  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Kolkata'
  }).format(d);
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
    `${INSTRUMENT_SEARCH_URL}?${params.toString()}`
  );

  const today = dayKey();

  const matches = (json.data || [])
    .filter(item => {
      const symbol = String(
        item.trading_symbol || ''
      ).toUpperCase();

      const underlying = String(
        item.underlying_symbol || item.name || ''
      ).toUpperCase();

      const expiry = expiryDateFromInstrument(
        item.expiry
      );

      return (
        item.instrument_key &&
        item.segment === 'NSE_FO' &&
        item.instrument_type === 'FUT' &&
        (
          underlying === 'NIFTY' ||
          symbol.startsWith('NIFTY')
        ) &&
        symbol.includes('FUT') &&
        expiry &&
        expiry >= today
      );
    })
    .sort((a, b) => {
      return expiryDateFromInstrument(a.expiry)
        .localeCompare(
          expiryDateFromInstrument(b.expiry)
        );
    });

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
    `NIFTY FUTURES FOUND: ${instrument.tradingSymbol} | ${instrument.instrumentKey} | Expiry ${instrument.expiry}`
  );

  return instrument;
}

// ---------------- CANDLES ----------------

async function getCandles(key, interval) {
  const url =
    `https://api.upstox.com/v3/historical-candle/intraday/` +
    `${enc(key)}/minutes/${interval}`;

  const json = await api(url);

  return (json.data?.candles || [])
    .map(c => ({
      ts: c[0],
      o: Number(c[1]),
      h: Number(c[2]),
      l: Number(c[3]),
      c: Number(c[4]),
      v: Number(c[5] || 0)
    }))
    .sort((a, b) =>
      new Date(a.ts).getTime() -
      new Date(b.ts).getTime()
    );
}

function completedCandles(candles, minutes) {
  const now = Date.now();

  return candles.filter(c => {
    const start = new Date(c.ts).getTime();

    return Number.isFinite(start) &&
      start + minutes * 60000 <= now;
  });
}

// ---------------- INDICATORS ----------------

function ema(values, period) {
  if (!Array.isArray(values) || values.length < period) {
    return null;
  }

  const k = 2 / (period + 1);

  let value = values
    .slice(0, period)
    .reduce((a, b) => a + b, 0) / period;

  for (let i = period; i < values.length; i++) {
    value =
      values[i] * k +
      value * (1 - k);
  }

  return value;
}

function rsi(values, period = 14) {
  if (!Array.isArray(values) || values.length <= period) {
    return null;
  }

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
      (avgGain * (period - 1) +
        Math.max(change, 0)) / period;

    avgLoss =
      (avgLoss * (period - 1) +
        Math.max(-change, 0)) / period;
  }

  if (avgLoss === 0) {
    return avgGain === 0 ? 50 : 100;
  }

  const rs = avgGain / avgLoss;

  return 100 - 100 / (1 + rs);
}

function vwap(candles) {
  let pv = 0;
  let volume = 0;

  for (const candle of candles) {
    const vol = num(candle.v) || 0;

    if (vol <= 0) continue;

    const typical =
      (candle.h + candle.l + candle.c) / 3;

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
  const vw = vwap(candles);

  return {
    ema9: ema(closes, 9),
    ema21: ema(closes, 21),
    rsi14: rsi(closes, 14),
    vwap: vw.value,
    vwapVolume: vw.volume,
    vwapStatus: vw.volume > 0
      ? 'AVAILABLE'
      : 'VOLUME_ZERO',
    last: closes.at(-1) ?? null,
    prev: closes.at(-2) ?? null,
    candle: candles.at(-1) ?? null,
    previousCandle: candles.at(-2) ?? null,
    count: candles.length
  };
}

// VWAP is calculated only from the current
// intraday Futures candles supplied by Upstox.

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

    fs.writeFileSync(
      temp,
      JSON.stringify({
        trades: state.trades,
        day: state.day,
        activeTrade: state.activeTrade
      }, null, 2)
    );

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

    const data = JSON.parse(
      fs.readFileSync(SAVE_FILE, 'utf8')
    );

    state.trades = Array.isArray(data.trades)
      ? data.trades
      : [];

    state.day = data.day || state.day;
    state.activeTrade = data.activeTrade || null;
    state.storageReady = true;

  } catch (error) {
    if (error.code === 'ENOENT') {
      state.storageReady = saveState();
    } else {
      state.storageReady = false;
      state.storageError = error.message;

      log(
        `Could not load history: ${error.message}`,
        'ERROR'
      );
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

function quotePrice(data, key) {
  const quote =
    data?.[key] ||
    Object.values(data || {})[0];

  return num(
    quote?.last_price ?? quote?.ltp
  );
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
  return {
    ltp: await getLtp(key)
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

  const dates = [
    ...new Set(valid.map(x => x.expiry))
  ].sort();

  const expiry = dates[0] || null;

  if (!expiry) {
    throw new Error('No valid option expiry found');
  }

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

  contractCache = {
    expiry,
    map,
    updatedAt: now
  };

  log(
    `Option contracts loaded: ${map.size}; expiry ${expiry}`
  );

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

  if (!option?.instrument_key || !option.market_data) {
    return null;
  }

  const market = option.market_data;

  const ltp = num(market.ltp);
  const bid = num(market.bid_price);
  const ask = num(market.ask_price);

  if (ltp == null || ltp <= 0) return null;

  const spreadPct =
    bid != null &&
    ask != null &&
    bid > 0 &&
    ask >= bid
      ? ((ask - bid) / ltp) * 100
      : null;

  const contract = contractMap.get(
    option.instrument_key
  );

  return {
    side,
    symbol:
      option.trading_symbol ||
      option.instrument_key,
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
    reason: 'Checking completed option candles'
  };
}

// ---------------- OPTION ANALYSIS ----------------

async function getOptionAnalysis(key, side) {
  const raw = await getCandles(key, 1);
  const candles = completedCandles(raw, 1);

  if (candles.length < 22) {
    return {
      ready: false,
      count: candles.length,
      reason:
        `Need 22 completed candles; currently ${candles.length}`
    };
  }

  const analysis = calcIndicators(candles);

  const last = candles.at(-1);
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
    ? analysis.ema9 > analysis.ema21 &&
      emaSlope === 'UP'
    : analysis.ema9 < analysis.ema21 &&
      emaSlope === 'DOWN';

  const rsiOK = analysis.rsi14 != null && (
    side === 'CE'
      ? analysis.rsi14 >= 50 &&
        analysis.rsi14 <= 75
      : analysis.rsi14 >= 25 &&
        analysis.rsi14 <= 50
  );

  const vwapOK = analysis.vwap != null && (
    side === 'CE'
      ? last.c > analysis.vwap
      : last.c < analysis.vwap
  );

  const volumeOK = (num(last.v) || 0) > 0;

  const qualified =
    breakout &&
    emaAligned &&
    rsiOK &&
    vwapOK &&
    volumeOK;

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
    qualified
  };
}

async function scanSide(chain, side, spot, contractMap) {
  const rows = chain
    .filter(row =>
      Number.isFinite(Number(row.strike_price))
    )
    .sort((a, b) =>
      Math.abs(Number(a.strike_price) - spot) -
      Math.abs(Number(b.strike_price) - spot)
    )
    .slice(0, 12);

  const output = [];

  for (const row of rows) {
    const candidate = makeCandidate(
      row,
      side,
      spot,
      contractMap
    );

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
      reasons.push(
        'Bid/ask unavailable or spread too wide'
      );
    }

    try {
      const analysis = await getOptionAnalysis(
        candidate.key,
        side
      );

      candidate.candleCount = analysis.count;
      candidate.ema9 = analysis.ema9 ?? null;
      candidate.ema21 = analysis.ema21 ?? null;
      candidate.rsi14 = analysis.rsi14 ?? null;
      candidate.vwap = analysis.vwap ?? null;
      candidate.vwapVolume = analysis.vwapVolume ?? 0;
      candidate.emaSlope = analysis.emaSlope ?? 'WAIT';
      candidate.candleVolume = analysis.candleVolume ?? 0;
      candidate.breakout = analysis.breakout ?? false;
      candidate.lastCandleTime =
        analysis.lastCandleTime ?? null;

      if (!analysis.ready) {
        reasons.push(analysis.reason);
      } else {
        if (!analysis.breakout) {
          reasons.push('1m breakout not confirmed');
        }

        if (!analysis.emaAligned) {
          reasons.push('EMA9/EMA21 not aligned');
        }

        if (!analysis.rsiOK) {
          reasons.push('RSI filter failed');
        }

        if (!analysis.vwapOK) {
          reasons.push('Option price not aligned with VWAP');
        }

        if (!analysis.volumeOK) {
          reasons.push('Option candle volume unavailable');
        }
      }

      if (
        analysis.ready &&
        analysis.qualified &&
        spreadOK &&
        candidate.lotSize
      ) {
        candidate.decision = 'QUALIFIED';
        candidate.qualified = true;
        candidate.reason =
          'EMA + RSI + VWAP + volume + breakout + spread passed';
      } else if (!candidate.lotSize) {
        reasons.push('Verified lot size unavailable');
      }

    } catch (error) {
      reasons.push(
        `Option API issue: ${error.message}`
      );
    }

    if (!candidate.qualified) {
      candidate.reason =
        reasons.join('; ') ||
        'Waiting for entry conditions';
    }

    output.push(candidate);

    if (output.length >= CFG.maxCandidatesPerSide) {
      break;
    }
  }

  return output;
}

// ---------------- ENTRY CONTROLS ----------------

function entryBlocked() {
  resetDay();

  if (!entryTimeAllowed()) {
    return 'ENTRY_TIME_BLOCKED';
  }

  if (state.activeTrade) {
    return 'ACTIVE_TRADE_EXISTS';
  }

  if (state.day.count >= CFG.maxTradesDay) {
    return 'Daily trade limit reached';
  }

  if (state.day.losses >= CFG.maxLossesInRow) {
    return 'MAX_CONSECUTIVE_LOSSES';
  }

  if (state.day.cooldownUntil) {
    const until =
      new Date(state.day.cooldownUntil).getTime();

    if (
      Number.isFinite(until) &&
      Date.now() < until
    ) {
      return 'COOLDOWN_ACTIVE';
    }
  }

  return null;
}

// ---------------- PAPER TRADES ----------------

function openPaperTrade(candidate, lotSize) {
  if (state.activeTrade) return null;

  const entry = Number(candidate.ltp);
  const quantity = Number(lotSize);

  if (
    !Number.isFinite(entry) ||
    entry <= 0 ||
    !Number.isInteger(quantity) ||
    quantity <= 0
  ) {
    log(
      'PAPER ENTRY REJECTED: Invalid price or lot size',
      'ERROR'
    );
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

    initialSL:
      entry * (1 - CFG.initialSlPct / 100),

    sl:
      entry * (1 - CFG.initialSlPct / 100),

    target:
      entry * (1 + CFG.targetPct / 100),

    peak: entry,
    gainPct: 0,
    lockStage: 0,
    trailEvents: [],
    reversalCount: 0,

    exit: null,
    exitTime: null,
    exitReason: null,
    exitTriggerPrice: null,

    gross: 0,
    charges: CFG.estimatedCharges,
    net: 0
  };

  state.activeTrade = trade;
  state.day.count += 1;

  saveState();

  log(
    `PAPER OPEN ${trade.side} ${trade.symbol} Entry ${entry} Qty ${quantity}`
  );

  return trade;
}

function closePaperTrade(
  price,
  reason,
  triggerPrice = null
) {
  const trade = state.activeTrade;
  if (!trade) return null;

  const exit = Number(price);

  if (!Number.isFinite(exit) || exit <= 0) {
    return null;
  }

  const gross =
    (exit - trade.entry) * trade.quantity;

  const charges = Number(
    trade.charges || CFG.estimatedCharges
  );

  const net = gross - charges;

  trade.status = 'CLOSED';
  trade.exit = exit;
  trade.exitTime = new Date().toISOString();
  trade.exitReason = reason;
  trade.exitTriggerPrice = triggerPrice;

  trade.gross = Number(gross.toFixed(2));
  trade.charges = charges;
  trade.net = Number(net.toFixed(2));

  state.day.net = Number(
    (state.day.net + trade.net).toFixed(2)
  );

  if (net < 0) {
    state.day.losses += 1;
  } else {
    state.day.losses = 0;
  }

  state.day.cooldownUntil = new Date(
    Date.now() + CFG.cooldownMin * 60000
  ).toISOString();

  state.trades.unshift(trade);
  state.trades = state.trades.slice(0, 500);

  state.activeTrade = null;

  saveState();

  log(
    `PAPER CLOSE ${trade.symbol} Exit ${exit} Reason ${reason} Net ₹${trade.net}`
  );

  return trade;
}

function updatePaperTrade(price) {
  const trade = state.activeTrade;
  if (!trade) return null;

  const ltp = Number(price);

  if (!Number.isFinite(ltp) || ltp <= 0) {
    return null;
  }

  if (ltp > trade.peak) {
    trade.peak = ltp;
  }

  const gainPct =
    ((ltp - trade.entry) / trade.entry) * 100;

  trade.gainPct = Number(gainPct.toFixed(2));

  const stages = [
    { gain: 5, lock: 0 },
    { gain: 8, lock: 3 },
    { gain: 10, lock: 5 },
    { gain: 12, lock: 7 },
    { gain: 15, lock: 10 },
    { gain: 18, lock: 13 }
  ];

  for (const stage of stages) {
    if (
      gainPct >= stage.gain &&
      stage.gain > trade.lockStage
    ) {
      const proposedSL =
        trade.entry * (1 + stage.lock / 100);

      if (proposedSL > trade.sl) {
        const oldSL = trade.sl;

        trade.sl = proposedSL;
        trade.lockStage = stage.gain;

        trade.trailEvents.push({
          time: new Date().toISOString(),
          oldSL: Number(oldSL.toFixed(2)),
          newSL: Number(trade.sl.toFixed(2)),
          gainPct: Number(gainPct.toFixed(2)),
          stage: stage.gain
        });

        log(
          `TRAILING SL UPDATED: ${trade.sl.toFixed(2)}`
        );
      }
    }
  }

  if (gainPct >= CFG.trailStart) {
    const trailingSL =
      trade.peak * CFG.trailPct;

    if (trailingSL > trade.sl) {
      const oldSL = trade.sl;
      trade.sl = trailingSL;

      trade.trailEvents.push({
        time: new Date().toISOString(),
        oldSL: Number(oldSL.toFixed(2)),
        newSL: Number(trade.sl.toFixed(2)),
        gainPct: Number(gainPct.toFixed(2)),
        stage: 'PEAK_TRAIL'
      });

      log(
        `PEAK TRAILING SL UPDATED: ${trade.sl.toFixed(2)}`
      );
    }
  }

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
    const raw = await getCandles(
      trade.instrumentKey,
      1
    );

    const candles = completedCandles(raw, 1);

    if (candles.length < 22) return null;

    const last = candles.at(-1);
    const previous = candles.at(-2);

    const analysis = calcIndicators(candles);

    const profitPct =
      ((Number(last.c) - trade.entry) /
        trade.entry) * 100;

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
    }

    if (trade.side === 'PE') {
      reversal =
        last.c > last.o &&
        last.c > previous.h &&
        analysis.ema9 > analysis.ema21;
    }

    if (reversal) {
      trade.reversalCount =
        (trade.reversalCount || 0) + 1;
    } else {
      trade.reversalCount = 0;
    }

    saveState();

    if (
      trade.reversalCount >=
      CFG.earlyExitConfirmCandles
    ) {
      const quote = await getQuote(
        trade.instrumentKey
      );

      return closePaperTrade(
        quote.ltp,
        'EARLY_MOMENTUM_REVERSAL',
        null
      );
    }

    return null;

  } catch (error) {
    log(
      `EARLY EXIT CHECK ERROR: ${error.message}`,
      'ERROR'
    );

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

    // NIFTY Spot LTP for option chain selection.

    const niftyLtp = await getLtp(SPOT_KEY);

    state.niftyLtp = niftyLtp;

    // Automatically discover the current
    // NIFTY Futures contract.

    const niftyFuture = await getNiftyFuture();

    state.futures = niftyFuture;

    // Futures candles supply EMA, RSI and VWAP.

    const futuresRaw = await getCandles(
      niftyFuture.instrumentKey,
      5
    );

    const futuresCandles = completedCandles(
      futuresRaw,
      5
    );

    state.indicators = calcIndicators(
      futuresCandles
    );

    state.indicators.source = 'NIFTY_FUTURES';
    state.indicators.instrumentKey =
      niftyFuture.instrumentKey;

    state.indicators.tradingSymbol =
      niftyFuture.tradingSymbol;

    state.indicators.expiry =
      niftyFuture.expiry;

    state.trend = trend5(state.indicators);

    state.feed = 'connected';
    state.error = null;

    // Manage an existing paper trade.

    if (state.activeTrade) {
      const trade = state.activeTrade;

      const quote = await getQuote(
        trade.instrumentKey
      );

      updatePaperTrade(quote.ltp);

      if (state.activeTrade) {
        await checkEarlyExit();
      }

      state.lastUpdate = new Date().toISOString();
      state.cycleStatus = 'MANAGING_PAPER_TRADE';

      return;
    }

    // Do not scan for entries if Futures indicators
    // are incomplete or VWAP is unavailable.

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
      state.lastUpdate = new Date().toISOString();

      return;
    }

    const blocked = entryBlocked();

    if (blocked) {
      state.cycleStatus = blocked;
      log(blocked, 'BLOCK');
      return;
    }

    const contractData = await getContractData();

    const chain = await getOptionChain(
      contractData.expiry
    );

    const ce = await scanSide(
      chain,
      'CE',
      niftyLtp,
      contractData.map
    );

    const pe = await scanSide(
      chain,
      'PE',
      niftyLtp,
      contractData.map
    );

    state.scanner = {
      expiry: contractData.expiry,
      ce,
      pe,
      updatedAt: new Date().toISOString()
    };

    // Futures trend must agree with option side.

    const qualified = [...ce, ...pe]
      .filter(x =>
        x.qualified &&
        (
          (state.trend === 'BULLISH' &&
            x.side === 'CE') ||
          (state.trend === 'BEARISH' &&
            x.side === 'PE')
        )
      )
      .sort((a, b) =>
        (b.candleVolume || 0) -
        (a.candleVolume || 0)
      );

    if (!qualified.length) {
      state.cycleStatus =
        'WAIT_NO_QUALIFIED_SIGNAL';

      state.lastUpdate = new Date().toISOString();

      return;
    }

    const selected = qualified[0];

    if (!selected.lotSize) {
      state.cycleStatus = 'LOT_SIZE_NOT_VERIFIED';
      return;
    }

    openPaperTrade(
      selected,
      selected.lotSize
    );

    state.cycleStatus = 'PAPER_TRADE_OPENED';
    state.lastUpdate = new Date().toISOString();

  } catch (error) {
    state.feed = TOKEN ? 'error' : 'token_missing';
    state.error = error.message;
    state.cycleStatus = 'ERROR';

    log(
      `CYCLE ERROR: ${error.message}`,
      'ERROR'
    );

  } finally {
    state.lastUpdate = new Date().toISOString();
    cycleRunning = false;
    saveState();
  }
}

// ---------------- DASHBOARD DATA ----------------

function dashboard() {
  const totalNet = state.trades.reduce(
    (sum, trade) =>
      sum + Number(trade.net || 0),
    0
  );

  return {
    app: 'NIFTY V3 PRO Paper Scanner',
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
    totalNet: Number(totalNet.toFixed(2)),

    storageReady: state.storageReady,
    storageError: state.storageError,

    logs: state.logs,

    config: {
      pollMs: CFG.pollMs,
      targetPct: CFG.targetPct,
      initialSlPct: CFG.initialSlPct,
      estimatedCharges: CFG.estimatedCharges,
      maxTradesDay: CFG.maxTradesDay,
      maxLossesInRow: CFG.maxLossesInRow,
      cooldownMin: CFG.cooldownMin,
      trailStart: CFG.trailStart,
      spreadMaxPct: CFG.spreadMaxPct,
      realOrders: false
    }
  };
}

// ---------------- EXPRESS ROUTES ----------------

app.get('/', (req, res) => {
  res.sendFile(
    path.join(
      __dirname,
      'NIFTY_Demo_Live_Price_Ready-2.html'
    )
  );
});

app.get('/health', (req, res) => {
  res.json({
    app: 'NIFTY V3 PRO Paper Scanner',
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
    app: 'NIFTY V3 PRO Paper Scanner',
    tokenConfigured: Boolean(TOKEN),
    demoTrading: true,
    paperTrading: true,
    realOrders: false,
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
    'NIFTY V3 PRO Paper Scanner running on port ' + PORT
  );

  console.log(
    'Mode: READ_ONLY_DATA / PAPER_TRADING'
  );

  console.log(
    'Futures: AUTOMATIC DISCOVERY'
  );

  console.log(
    'VWAP: FUTURES VOLUME BASED'
  );

  console.log(
    'Real order placement: DISABLED'
  );

  if (!TOKEN) {
    console.log(
      'WARNING: UPSTOX_ACCESS_TOKEN is not configured'
    );
  }

  runCycle();

  setInterval(() => {
    runCycle();
  }, CFG.pollMs);
});
