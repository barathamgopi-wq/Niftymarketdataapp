
'use strict';

/**
 * NIFTY V2 PRO
 * UPSTOX READ-ONLY DATA + PAPER TRADING ONLY
 * NO REAL ORDER PLACEMENT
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

  if (req.method === 'OPTIONS') {
    return res.sendStatus(204);
  }

  next();
});

const PORT = Number(process.env.PORT || 8080);
const TOKEN = process.env.UPSTOX_ACCESS_TOKEN;

const UNDERLYING = 'NSE_INDEX|Nifty 50';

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

  premiumMin: 25,
  premiumMax: 100,

  maxTradesDay: 2,
  maxLossesInRow: 2,
  cooldownMin: 15,

  lock1At: 10,
  lock1Pct: 2,

  lock2At: 15,
  lock2Pct: 8,

  trailStart: 20,
  trailPct: 0.85,

  spreadMaxPct: 2.5,

  maxCandidatesPerSide: 2
};

let state = {
  feed: 'starting',
  lastUpdate: null,
  niftyLtp: null,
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

  lastCycleTime: null,
  cycleStatus: 'STARTING',
  cycleError: null
};

// ------------------------------------
// LOGS
// ------------------------------------

function log(message, type = 'INFO', detail = {}) {
  state.logs.unshift({
    time: new Date().toISOString(),
    type,
    message: String(message),
    detail
  });

  state.logs = state.logs.slice(0, 150);
}

// ------------------------------------
// INDIA DATE AND MARKET TIME
// ------------------------------------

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

  const get = key =>
    parts.find(x => x.type === key)?.value;

  return {
    day: get('weekday'),
    minutes:
      Number(get('hour')) * 60 +
      Number(get('minute'))
  };
}

function isMarketTime() {
  const { day, minutes } = istParts();

  return (
    !['Sat', 'Sun'].includes(day) &&
    minutes >= 555 &&
    minutes < 930
  );
}

function entryTimeAllowed() {
  const { day, minutes } = istParts();

  return (
    !['Sat', 'Sun'].includes(day) &&
    minutes >= 570 &&
    minutes < 915
  );
}

// ------------------------------------
// NUMBER AND API HELPERS
// ------------------------------------

function num(value) {
  if (
    value === null ||
    value === undefined ||
    value === ''
  ) {
    return null;
  }

  const n = Number(value);

  return Number.isFinite(n) ? n : null;
}

function headers() {
  if (!TOKEN) {
    throw new Error(
      'UPSTOX_ACCESS_TOKEN environment variable is missing'
    );
  }

  return {
    Authorization: `Bearer ${TOKEN}`,
    Accept: 'application/json'
  };
}

async function api(url) {
  const response = await fetch(url, {
    headers: headers()
  });

  const body = await response.text();

  let json;

  try {
    json = JSON.parse(body);
  } catch {
    throw new Error(
      `Upstox returned non-JSON response (HTTP ${response.status})`
    );
  }

  if (
    !response.ok ||
    json.status === 'error'
  ) {
    const message =
      json.errors?.[0]?.message ||
      json.message ||
      `Upstox HTTP ${response.status}`;

    throw new Error(message);
  }

  return json;
}

const enc = value =>
  encodeURIComponent(value);

// ------------------------------------
// CANDLE DATA
// ------------------------------------

async function getCandles(instrumentKey, interval) {
  const url =
    `https://api.upstox.com/v3/historical-candle/intraday/` +
    `${enc(instrumentKey)}/minutes/${interval}`;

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
    .sort(
      (a, b) =>
        new Date(a.ts) - new Date(b.ts)
    );
}

function completedCandles(candles, minutes) {
  const now = Date.now();

  return candles.filter(c => {
    const start = new Date(c.ts).getTime();

    return (
      Number.isFinite(start) &&
      start + minutes * 60000 <= now
    );
  });
}

// ------------------------------------
// EMA
// ------------------------------------

function ema(values, period) {
  if (values.length < period) {
    return null;
  }

  const k = 2 / (period + 1);

  let value =
    values
      .slice(0, period)
      .reduce((a, b) => a + b, 0) / period;

  for (let i = period; i < values.length; i++) {
    value =
      values[i] * k +
      value * (1 - k);
  }

  return value;
}

// ------------------------------------
// RSI 14
// ------------------------------------

function rsi(values, period = 14) {
  if (values.length <= period) {
    return null;
  }

  let gains = 0;
  let losses = 0;

  for (let i = 1; i <= period; i++) {
    const difference =
      values[i] - values[i - 1];

    if (difference > 0) {
      gains += difference;
    } else {
      losses -= difference;
    }
  }

  let avgGain = gains / period;
  let avgLoss = losses / period;

  for (
    let i = period + 1;
    i < values.length;
    i++
  ) {
    const difference =
      values[i] - values[i - 1];

    avgGain =
      (
        avgGain * (period - 1) +
        Math.max(difference, 0)
      ) / period;

    avgLoss =
      (
        avgLoss * (period - 1) +
        Math.max(-difference, 0)
      ) / period;
  }

  if (avgLoss === 0) {
    return avgGain === 0 ? 50 : 100;
  }

  const rs = avgGain / avgLoss;

  return 100 - 100 / (1 + rs);
}

// ------------------------------------
// VWAP
// ------------------------------------

function vwap(candles) {
  let priceVolume = 0;
  let totalVolume = 0;

  for (const candle of candles) {
    const volume = num(candle.v) || 0;

    if (volume <= 0) {
      continue;
    }

    const typicalPrice =
      (
        candle.h +
        candle.l +
        candle.c
      ) / 3;

    priceVolume +=
      typicalPrice * volume;

    totalVolume += volume;
  }

  if (totalVolume <= 0) {
    return null;
  }

  return priceVolume / totalVolume;
}

// ------------------------------------
// INDICATORS
// ------------------------------------

function calcIndicators(candles) {
  const closes = candles.map(c => c.c);

  return {
    ema9: ema(closes, 9),
    ema21: ema(closes, 21),

    rsi14: rsi(closes, 14),

    vwap: vwap(candles),

    vwapVolume: candles.reduce(
      (sum, c) =>
        sum + (num(c.v) || 0),
      0
    ),

    last: closes.at(-1) ?? null,
    prev: closes.at(-2) ?? null,

    candle: candles.at(-1) ?? null,
    previousCandle: candles.at(-2) ?? null,

    count: candles.length
  };
}

// ------------------------------------
// 5 MINUTE TREND
// ------------------------------------

function trend5(indicator) {
  if (
    indicator.ema9 == null ||
    indicator.ema21 == null ||
    indicator.vwap == null ||
    indicator.last == null
  ) {
    return 'WAIT';
  }

  if (
    indicator.ema9 > indicator.ema21 &&
    indicator.last > indicator.vwap
  ) {
    return 'BULLISH';
  }

  if (
    indicator.ema9 < indicator.ema21 &&
    indicator.last < indicator.vwap
  ) {
    return 'BEARISH';
  }

  return 'SIDEWAYS';
}

// ------------------------------------
// PAPER STORAGE
// ------------------------------------

function saveState() {
  try {
    fs.mkdirSync(DATA_DIR, {
      recursive: true
    });

    const tempFile = SAVE_FILE + '.tmp';

    fs.writeFileSync(
      tempFile,
      JSON.stringify({
        trades: state.trades,
        day: state.day,
        activeTrade: state.activeTrade
      }, null, 2)
    );

    fs.renameSync(tempFile, SAVE_FILE);

    state.storageReady = true;
    state.storageError = null;

    return true;

  } catch (error) {
    state.storageReady = false;
    state.storageError = error.message;

    log(
      `Paper storage unavailable: ${error.message}`,
      'ERROR'
    );

    return false;
  }
}

function loadState() {
  try {
    fs.mkdirSync(DATA_DIR, {
      recursive: true
    });

    const data = JSON.parse(
      fs.readFileSync(SAVE_FILE, 'utf8')
    );

    state.trades =
      Array.isArray(data.trades)
        ? data.trades
        : [];

    state.day = data.day || state.day;

    state.activeTrade =
      data.activeTrade || null;

    state.storageReady = true;
    state.storageError = null;

  } catch (error) {
    if (error.code === 'ENOENT') {
      state.storageReady = saveState();
    } else {
      state.storageReady = false;
      state.storageError = error.message;

      log(
        `Could not load paper history: ${error.message}`,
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

    log('New trading day counters reset');

    saveState();
  }
}

// ------------------------------------
// MARKET QUOTE
// ------------------------------------

function quotePrice(data, key) {
  const quote =
    data?.[key] ||
    Object.values(data || {})[0];

  return num(
    quote?.last_price ??
    quote?.ltp
  );
}

// ------------------------------------
// OPTION EXPIRY AND CHAIN
// ------------------------------------

async function getOptionChain(expiry) {
  const url =
    `https://api.upstox.com/v2/option/chain` +
    `?instrument_key=${enc(UNDERLYING)}` +
    `&expiry_date=${enc(expiry)}`;

  const json = await api(url);

  return json.data || [];
}

async function getNearestExpiry() {
  const url =
    `https://api.upstox.com/v2/option/contract` +
    `?instrument_key=${enc(UNDERLYING)}`;

  const json = await api(url);

  const contracts = json.data || [];

  const today = dayKey();

  const dates = [
    ...new Set(
      contracts
        .map(x => x.expiry)
        .filter(x => x && x >= today)
    )
  ].sort();

  return dates[0] || null;
}

// ------------------------------------
// OPTION CANDIDATE
// ------------------------------------

function makeCandidate(row, side, spot) {
  const option =
    side === 'CE'
      ? row.call_options
      : row.put_options;

  if (
    !option?.instrument_key ||
    !option.market_data
  ) {
    return null;
  }

  const marketData = option.market_data;

  const ltp = num(marketData.ltp);
  const bid = num(marketData.bid_price);
  const ask = num(marketData.ask_price);

  if (ltp == null || ltp <= 0) {
    return null;
  }

  const spreadPct =
    bid != null &&
    ask != null &&
    bid > 0 &&
    ask >= bid
      ? ((ask - bid) / ltp) * 100
      : null;

  return {
    side,

    strike: num(row.strike_price),
    expiry: row.expiry,

    key: option.instrument_key,

    ltp,
    bid,
    ask,
    spreadPct,

    volume: num(marketData.volume) || 0,
    oi: num(marketData.oi) || 0,

    spot,

    decision: 'WAIT',
    reason: 'Awaiting completed option candles'
  };
}

// ------------------------------------
// CE / PE SCANNER
// ------------------------------------

async function scanSide(chain, side, spot) {
  const rows = chain
    .filter(r =>
      Number.isFinite(Number(r.strike_price))
    )
    .sort(
      (a, b) =>
        Math.abs(Number(a.strike_price) - spot) -
        Math.abs(Number(b.strike_price) - spot)
    )
    .slice(0, 5);

  const output = [];

  for (const row of rows) {
    const candidate =
      makeCandidate(row, side, spot);

    if (!candidate) {
      continue;
    }

    const reasons = [];

    const premiumOK =
      candidate.ltp >= CFG.premiumMin &&
      candidate.ltp <= CFG.premiumMax;

    const spreadOK =
      candidate.bid != null &&
      candidate.ask != null &&
      candidate.bid > 0 &&
      candidate.ask >= candidate.bid &&
      candidate.spreadPct !== null &&
      candidate.spreadPct <= CFG.spreadMaxPct;

    if (!premiumOK) {
      reasons.push(
        'Premium outside configured range'
      );
    }

    if (!spreadOK) {
      reasons.push(
        'Bid/ask unavailable or spread too wide'
      );
    }

    try {
      const candles = completedCandles(
        await getCandles(candidate.key, 1),
        1
      );

      if (candles.length < 16) {
        reasons.push(
          'Need at least 16 completed 1m candles'
        );
      } else {
        const closes =
          candles.map(c => c.c);

        const last = candles.at(-1);
        const previous = candles.at(-2);

        candidate.rsi14 = rsi(closes);

        candidate.ema9 = ema(closes, 9);

        candidate.ema9Prev = ema(
          closes.slice(0, -1),
          9
        );

        candidate.emaSlope =
          candidate.ema9 == null ||
          candidate.ema9Prev == null
            ? 'UNKNOWN'
            : candidate.ema9 > candidate.ema9Prev
              ? 'UP'
              : candidate.ema9 < candidate.ema9Prev
                ? 'DOWN'
                : 'FLAT';

        const breakout =
          side === 'CE'
            ? (
                last.c > last.o &&
                last.c > previous.h
              )
            : (
                last.c < last.o &&
                last.c < previous.l
              );

        const slopeOK =
          side === 'CE'
            ? candidate.emaSlope === 'UP'
            : candidate.emaSlope === 'DOWN';

        const rsiOK =
          candidate.rsi14 != null &&
          (
            side === 'CE'
              ? (
                  candidate.rsi14 >= 50 &&
                  candidate.rsi14 <= 75
                )
              : (
                  candidate.rsi14 >= 25 &&
                  candidate.rsi14 <= 50
                )
          );

        if (!breakout) {
          reasons.push(
            '1m breakout not confirmed'
          );
        }

        if (!slopeOK) {
          reasons.push(
            'EMA9 slope not aligned'
          );
        }

        if (!rsiOK) {
          reasons.push(
            'RSI filter failed'
          );
        }

        if (
          reasons.length === 0 &&
          premiumOK &&
          spreadOK
        ) {
          candidate.decision = 'QUALIFIED';

          candidate.reason =
            'All paper-entry filters passed';
        }
      }

    } catch (error) {
      reasons.push(
        `Option candle/API issue: ${error.message}`
      );
    }

    if (candidate.decision !== 'QUALIFIED') {
      candidate.reason =
        reasons.join('; ') || 'No entry';
    }

    output.push(candidate);

    if (
      output.length >= CFG.maxCandidatesPerSide
    ) {
      break;
    }
  }

  return output;
}

// ------------------------------------
// ENTRY RISK CHECKS
// ------------------------------------

function entryBlocked() {
  resetDay();

  if (!state.storageReady) {
    return 'Paper storage unavailable';
  }

  if (!entryTimeAllowed()) {
    return 'Entry window closed';
  }

  if (state.day.count >= CFG.maxTradesDay) {
    return 'Daily trade limit reached';
  }

  if (state.day.losses >= CFG.maxLossesInRow) {
    return 'Loss limit reached';
  }

  if (
    state.day.cooldownUntil &&
    Date.now() < state.day.cooldownUntil
  ) {
    return 'Cooldown active';
  }

  if (state.activeTrade) {
    return 'A paper trade is already open';
  }

  return null;
}

// ------------------------------------
// OPEN PAPER TRADE
// ------------------------------------

function openPaperTrade(candidate, lotSize) {
  const blocked = entryBlocked();

  if (blocked) {
    log(
      `Qualified candidate blocked: ${blocked}`,
      'BLOCK',
      { side: candidate.side }
    );

    return;
  }

  if (
    !Number.isInteger(lotSize) ||
    lotSize <= 0
  ) {
    log(
      'Entry blocked: verified lot size unavailable',
      'BLOCK'
    );

    return;
  }

  const entry = candidate.ltp;

  state.activeTrade = {
    id: Date.now(),

    side: candidate.side,
    strike: candidate.strike,
    expiry: candidate.expiry,
    key: candidate.key,

    entry,
    ltp: entry,

    qty: lotSize,

    entryTime: new Date().toISOString(),

    initialSL:
      entry * (1 - CFG.initialSlPct / 100),

    sl:
      entry * (1 - CFG.initialSlPct / 100),

    target:
      entry * (1 + CFG.targetPct / 100),

    peak: entry,

    lockStage: 0,

    charges: CFG.estimatedCharges,

    gross: 0,
    net: -CFG.estimatedCharges,

    status: 'OPEN',

    reason:
      '5m trend + completed 1m option trigger'
  };

  state.day.count++;

  log(
    `PAPER ENTRY ${candidate.side} ${candidate.strike} @ ${entry}`,
    'ENTRY'
  );

  saveState();
}

// ------------------------------------
// CLOSE PAPER TRADE
// ------------------------------------

function closePaperTrade(price, reason) {
  const trade = state.activeTrade;

  if (!trade) return;

  const gross =
    (price - trade.entry) * trade.qty;

  const net =
    gross - trade.charges;

  Object.assign(trade, {
    exit: price,
    exitTime: new Date().toISOString(),

    gross,
    net,

    status: 'CLOSED',
    exitReason: reason
  });

  state.trades.unshift(trade);

  state.day.net += net;

  if (net < 0) {
    state.day.losses++;

    state.day.cooldownUntil =
      Date.now() + CFG.cooldownMin * 60000;
  } else {
    state.day.losses = 0;
  }

  state.activeTrade = null;

  log(
    `PAPER EXIT ${reason} @ ${price} · estimated net ₹${net.toFixed(2)}`,
    'EXIT'
  );

  saveState();
}

// ------------------------------------
// TRADE MONITORING
// ------------------------------------

function updatePaperTrade(price) {
  const trade = state.activeTrade;

  if (
    !trade ||
    price == null ||
    price <= 0
  ) {
    return;
  }

  trade.ltp = price;

  trade.peak = Math.max(
    trade.peak,
    price
  );

  const gain =
    (price / trade.entry - 1) * 100;

  if (
    gain >= CFG.lock2At &&
    trade.lockStage < 2
  ) {
    trade.sl = Math.max(
      trade.sl,
      trade.entry * (1 + CFG.lock2Pct / 100)
    );

    trade.lockStage = 2;

    log('Profit lock stage 2 activated');

  } else if (
    gain >= CFG.lock1At &&
    trade.lockStage < 1
  ) {
    trade.sl = Math.max(
      trade.sl,
      trade.entry * (1 + CFG.lock1Pct / 100)
    );

    trade.lockStage = 1;

    log('Profit lock stage 1 activated');
  }

  if (gain >= CFG.trailStart) {
    trade.sl = Math.max(
      trade.sl,
      trade.peak * CFG.trailPct
    );
  }

  if (price <= trade.sl) {
    closePaperTrade(price, 'STOP/LOCK');
  } else if (price >= trade.target) {
    closePaperTrade(price, 'TARGET');
  }
}

// ------------------------------------
// MAIN MARKET CYCLE
// ------------------------------------

async function runCycle() {
  resetDay();

  state.cycleStatus = 'RUNNING';

  state.lastCycleTime =
    new Date().toISOString();

  try {
    const quote = await api(
      `https://api.upstox.com/v2/market-quote/ltp` +
      `?instrument_key=${enc(UNDERLYING)}`
    );

    state.niftyLtp =
      quotePrice(quote.data, UNDERLYING);

    const candles5 = completedCandles(
      await getCandles(UNDERLYING, 5),
      5
    );

    if (candles5.length < 22) {
      state.feed = 'connected';
      state.trend = 'WAIT';

      state.indicators = {
        count: candles5.length,
        required: 22,
        vwap: null,
        status: 'insufficient candles'
      };

      state.scanner = [];
      state.error = null;

      state.lastUpdate =
        new Date().toISOString();

      state.cycleStatus =
        'WAITING_FOR_CANDLES';

      return;
    }

    const indicator =
      calcIndicators(candles5);

    state.indicators = {
      ...indicator,
      trend: trend5(indicator)
    };

    state.trend = trend5(indicator);

    state.feed = 'connected';
    state.error = null;

    state.lastUpdate =
      new Date().toISOString();

    // Monitor an existing paper trade
    if (state.activeTrade) {
      const tradeQuote = await api(
        `https://api.upstox.com/v2/market-quote/ltp` +
        `?instrument_key=${enc(state.activeTrade.key)}`
      );

      updatePaperTrade(
        quotePrice(
          tradeQuote.data,
          state.activeTrade.key
        )
      );

      state.cycleStatus =
        'MONITORING_OPEN_PAPER_TRADE';

      return;
    }

    // Do not scan entries without valid trend
    if (
      state.trend === 'WAIT' ||
      state.trend === 'SIDEWAYS'
    ) {
      state.scanner = [];

      state.cycleStatus =
        'WAITING_FOR_VALID_TREND';

      return;
    }

    // Get actual expiry date from Upstox
    const expiry = await getNearestExpiry();

    if (!expiry) {
      throw new Error(
        'No upcoming option expiry returned by Upstox'
      );
    }

    const chain =
      await getOptionChain(expiry);

    // Scan CE and PE
    const [ce, pe] = await Promise.all([
      scanSide(
        chain,
        'CE',
        state.niftyLtp || indicator.last
      ),

      scanSide(
        chain,
        'PE',
        state.niftyLtp || indicator.last
      )
    ]);

    state.scanner = [
      ...ce,
      ...pe
    ];

    const qualified =
      state.scanner.find(
        x => x.decision === 'QUALIFIED'
      );

    if (qualified) {
      // Read the actual lot size from the option contract.
      // Never guess the lot size.
      const contractResponse = await api(
        `https://api.upstox.com/v2/option/contract` +
        `?instrument_key=${enc(UNDERLYING)}`
      );

      const contracts =
        contractResponse.data || [];

      const matched = contracts.find(
        x =>
          x.instrument_key === qualified.key
      );

      const lotSize =
        num(matched?.lot_size);

      if (lotSize) {
        openPaperTrade(
          qualified,
          lotSize
        );
      } else {
        log(
          'Qualified signal found, but contract lot size is unavailable. Entry blocked.',
          'BLOCK'
        );
      }
    }

    state.cycleStatus = 'SCAN_COMPLETE';

  } catch (error) {
    state.feed = TOKEN
      ? 'error'
      : 'disconnected';

    state.error = error.message;
    state.cycleError = error.message;

    state.cycleStatus = 'ERROR';

    log(
      `Cycle error: ${error.message}`,
      'ERROR'
    );

  } finally {
    state.lastCycleTime =
      new Date().toISOString();
  }
}

// ------------------------------------
// DASHBOARD DATA
// ------------------------------------

function dashboard() {
  return {
    app: 'NIFTY V2 PRO Paper Scanner',

    mode: 'READ_ONLY_DATA / PAPER_TRADING',

    realOrders: false,

    feed: state.feed,
    lastUpdate: state.lastUpdate,

    niftyLtp: state.niftyLtp,
    trend: state.trend,

    indicators: state.indicators,

    scanner: state.scanner,

    activeTrade: state.activeTrade,
    trades: state.trades,

    day: state.day,
    config: CFG,

    error: state.error,
    logs: state.logs,

    storageReady: state.storageReady,
    storageError: state.storageError,

    cycleStatus: state.cycleStatus,
    lastCycleTime: state.lastCycleTime,
    cycleError: state.cycleError
  };
}

// ------------------------------------
// API ROUTES
// ------------------------------------

app.get('/', (req, res) => {
  res.json({
    app: 'NIFTY V2 PRO',
    status: state.feed,
    mode: 'paper only',
    realOrders: false,

    links: {
      status: '/api/status',
      dashboard: '/api/dashboard',
      logs: '/api/logs',
      health: '/health'
    }
  });
});

app.get('/health', (req, res) => {
  res.json({
    app: 'NIFTY V2 PRO',
    status: 'running',
    feed: state.feed,
    realOrders: false,
    tokenConfigured: Boolean(TOKEN)
  });
});

app.get('/status', (req, res) => {
  res.json({
    feed: state.feed,
    lastUpdate: state.lastUpdate,
    error: state.error,
    realOrders: false,
    trend: state.trend,
    cycleStatus: state.cycleStatus
  });
});

app.get('/api/status', (req, res) => {
  res.json({
    feed: state.feed,
    lastUpdate: state.lastUpdate,
    error: state.error,
    realOrders: false,
    trend: state.trend,
    cycleStatus: state.cycleStatus
  });
});

app.get('/indicators', (req, res) => {
  res.json(
    state.indicators || {
      status: 'waiting',
      trend: state.trend
    }
  );
});

app.get('/api/indicators', (req, res) => {
  res.json(
    state.indicators || {
      status: 'waiting',
      trend: state.trend
    }
  );
});

app.get('/api/dashboard', (req, res) => {
  res.json(dashboard());
});

app.get('/dashboard', (req, res) => {
  res.json(dashboard());
});

app.get('/api/logs', (req, res) => {
  res.json(state.logs);
});

app.get('/api/activity', (req, res) => {
  res.json(state.logs);
});

app.get('/api/option-scan', (req, res) => {
  res.json({
    scanner: state.scanner,
    trend: state.trend,
    message: 'Scanner candidates'
  });
});

app.get('/api/paper-trades', (req, res) => {
  res.json({
    activeTrade: state.activeTrade,
    trades: state.trades,

    summary: {
      openTradeCount:
        state.activeTrade ? 1 : 0,

      todayPnl: state.day.net,

      allTimePnl: state.trades.reduce(
        (sum, trade) =>
          sum + (num(trade.net) || 0),
        0
      ),

      floatingPnl:
        state.activeTrade
          ? (
              state.activeTrade.ltp -
              state.activeTrade.entry
            ) * state.activeTrade.qty
          : 0
    }
  });
});

app.get('/api/config', (req, res) => {
  res.json({
    ...CFG,
    realOrders: false,
    mode: 'paper only'
  });
});

// ------------------------------------
// START SERVER
// ------------------------------------

loadState();
resetDay();

app.listen(PORT, () => {
  log(
    'NIFTY V2 PRO server started — read-only data and paper simulation only'
  );

  console.log(
    `NIFTY V2 PRO listening on ${PORT}`
  );

  runCycle();

  setInterval(
    runCycle,
    CFG.pollMs
  );
});
