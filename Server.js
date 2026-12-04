'use strict';

/*
 NIFTY V2 PRO
 UPSTOX READ-ONLY MARKET DATA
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
const DATA_DIR = process.env.RAILWAY_VOLUME_MOUNT_PATH || '/data';
const SAVE_FILE = path.join(DATA_DIR, 'nifty-v2-paper.json');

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
  earlyExitConfirmCandles: 2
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
  cycleStatus: 'STARTING',
  lastCycleTime: null
};

function log(message, type = 'INFO') {
  state.logs.unshift({
    time: new Date().toISOString(),
    type,
    message: String(message)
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
  const response = await fetch(url, { headers: headers() });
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
}

/* ---------------- CANDLES ---------------- */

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
    .sort((a, b) => new Date(a.ts) - new Date(b.ts));
}

function completedCandles(candles, minutes) {
  const now = Date.now();

  return candles.filter(c => {
    const start = new Date(c.ts).getTime();
    return Number.isFinite(start) &&
      start + minutes * 60000 <= now;
  });
}

/* ---------------- INDICATORS ---------------- */

function ema(values, period) {
  if (!Array.isArray(values) || values.length < period) return null;

  const k = 2 / (period + 1);
  let value = values.slice(0, period)
    .reduce((a, b) => a + b, 0) / period;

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
    avgGain = (avgGain * (period - 1) + Math.max(change, 0)) / period;
    avgLoss = (avgLoss * (period - 1) + Math.max(-change, 0)) / period;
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
  const vw = vwap(candles);

  return {
    ema9: ema(closes, 9),
    ema21: ema(closes, 21),
    rsi14: rsi(closes, 14),
    vwap: vw.value,
    vwapVolume: vw.volume,
    last: closes.at(-1) ?? null,
    prev: closes.at(-2) ?? null,
    candle: candles.at(-1) ?? null,
    previousCandle: candles.at(-2) ?? null,
    count: candles.length
  };
}

function trend5(indicator) {
  if (
    indicator.ema9 == null ||
    indicator.ema21 == null ||
    indicator.vwap == null ||
    indicator.last == null
  ) return 'WAIT';

  if (
    indicator.ema9 > indicator.ema21 &&
    indicator.last > indicator.vwap
  ) return 'BULLISH';

  if (
    indicator.ema9 < indicator.ema21 &&
    indicator.last < indicator.vwap
  ) return 'BEARISH';

  return 'SIDEWAYS';
}

/* ---------------- STORAGE ---------------- */

function saveState() {
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });

    const temp = SAVE_FILE + '.tmp';

    fs.writeFileSync(temp, JSON.stringify({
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
    state.storageReady = true;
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

/* ---------------- QUOTES AND OPTIONS ---------------- */

function quotePrice(data, key) {
  const quote = data?.[key] || Object.values(data || {})[0];
  return num(quote?.last_price ?? quote?.ltp);
}

async function getLtp(key) {
  const json = await api(
    `https://api.upstox.com/v2/market-quote/ltp?instrument_key=${enc(key)}`
  );

  return quotePrice(json.data, key);
}

async function getNearestExpiry() {
  const json = await api(
    `https://api.upstox.com/v2/option/contract?instrument_key=${enc(SPOT_KEY)}`
  );

  const today = dayKey();

  const dates = [...new Set((json.data || [])
    .map(x => x.expiry)
    .filter(x => x && x >= today))]
    .sort();

  return dates[0] || null;
}

async function getOptionChain(expiry) {
  const json = await api(
    `https://api.upstox.com/v2/option/chain?instrument_key=${enc(SPOT_KEY)}&expiry_date=${enc(expiry)}`
  );

  return json.data || [];
}

function makeCandidate(row, side, spot) {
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

  return {
    side,
    strike: num(row.strike_price),
    expiry: row.expiry,
    key: option.instrument_key,
    ltp,
    bid,
    ask,
    spreadPct,
    volume: num(market.volume) || 0,
    oi: num(market.oi) || 0,
    spot,
    decision: 'WAIT',
    reason: 'Checking completed option candles'
  };
}

/* ---------------- OPTION ANALYSIS ---------------- */

// No arbitrary 22-candle gate.
// EMA21 needs 21 closes; RSI14 needs 15 closes.
// Breakout also needs a previous completed candle.

async function getOptionAnalysis(key, side) {
  const candles = completedCandles(
    await getCandles(key, 1),
    1
  );

  if (candles.length < 21) {
    return {
      ready: false,
      count: candles.length,
      reason: `Need 21 completed 1-minute candles for EMA21 (currently ${candles.length})`
    };
  }

  const analysis = calcIndicators(candles);
  const last = candles.at(-1);
  const previous = candles.at(-2);

  if (!previous) {
    return {
      ready: false,
      count: candles.length,
      reason: 'Need previous completed candle for breakout'
    };
  }

  const previousEma9 = ema(
    candles.slice(0, -1).map(c => c.c),
    9
  );

  const emaSlope =
    analysis.ema9 > previousEma9 ? 'UP' :
    analysis.ema9 < previousEma9 ? 'DOWN' : 'FLAT';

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

  const volumeOK = (num(last.v) || 0) > 0;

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
    qualified: breakout && emaAligned && rsiOK && vwapOK && volumeOK
  };
}

async function scanSide(chain, side, spot) {
  const rows = chain
    .filter(row => Number.isFinite(Number(row.strike_price)))
    .sort((a, b) =>
      Math.abs(Number(a.strike_price) - spot) -
      Math.abs(Number(b.strike_price) - spot))
    .slice(0, 12);

  const output = [];

  for (const row of rows) {
    const candidate = makeCandidate(row, side, spot);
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
      const analysis = await getOptionAnalysis(candidate.key, side);

      candidate.candleCount = analysis.count;
      candidate.ema9 = analysis.ema9 ?? null;
      candidate.ema21 = analysis.ema21 ?? null;
      candidate.rsi14 = analysis.rsi14 ?? null;
      candidate.vwap = analysis.vwap ?? null;
      candidate.vwapVolume = analysis.vwapVolume ?? 0;
      candidate.emaSlope = analysis.emaSlope ?? 'WAIT';
      candidate.candleVolume = analysis.candleVolume ?? 0;
      candidate.breakout = analysis.breakout ?? false;
      candidate.lastCandleTime = analysis.lastCandleTime ?? null;

      if (!analysis.ready) {
        reasons.push(analysis.reason);
      } else {
        if (!analysis.breakout) reasons.push('1m breakout not confirmed');
        if (!analysis.emaAligned) reasons.push('EMA9/EMA21 not aligned');
        if (!analysis.rsiOK) reasons.push('RSI filter failed');
        if (!analysis.vwapOK) reasons.push('Option price not aligned with VWAP');
        if (!analysis.volumeOK) reasons.push('Option candle volume unavailable');
      }

      if (
        analysis.ready &&
        analysis.qualified &&
        spreadOK
      ) {
        candidate.decision = 'QUALIFIED';
        candidate.reason =
          'Option EMA + RSI + VWAP + volume + breakout + spread passed';
      }
    } catch (error) {
      reasons.push(`Option API issue: ${error.message}`);
    }

    if (candidate.decision !== 'QUALIFIED') {
      candidate.reason = reasons.join('; ') || 'Waiting for entry conditions';
    }

    output.push(candidate);

    if (output.length >= CFG.maxCandidatesPerSide) break;
  }

  return output;
}

/* ---------------- PAPER TRADING ---------------- */

function entryBlocked() {
  resetDay();

  if (!state.storageReady) return 'Paper storage unavailable';
  if (!entryTimeAllowed()) return 'Entry window closed';
  if (state.day.count >= CFG.maxTradesDay) return 'Daily trade limit reached';
  if (state.day.losses >= CFG.maxLossesInRow) return 'Loss limit reached';

  if (
    state.day.cooldownUntil &&
    Date.now() < state.day.cooldownUntil
  ) return 'Cooldown active';

  if (state.activeTrade) return 'A paper trade is already open';

  return null;
}

function openPaperTrade(candidate, lotSize) {
  const blocked = entryBlocked();

  if (blocked) {
    log(`Entry blocked: ${blocked}`, 'BLOCK');
    return;
  }

  if (!Number.isInteger(lotSize) || lotSize <= 0) {
    log('Verified lot size unavailable; entry blocked', 'BLOCK');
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
    investment: entry * lotSize,
    entryTime: new Date().toISOString(),
    initialSL: entry * (1 - CFG.initialSlPct / 100),
    sl: entry * (1 - CFG.initialSlPct / 100),
    target: entry * (1 + CFG.targetPct / 100),
    peak: entry,
    lockStage: 0,
    earlyExitCount: 0,
    lastExitCandleTime: null,
    charges: CFG.estimatedCharges,
    gross: 0,
    net: -CFG.estimatedCharges,
    trailEvents: [],
    status: 'OPEN',
    reason: 'All completed 1m option entry conditions confirmed'
  };

  state.day.count++;

  log(
    `PAPER ENTRY ${candidate.side} ${candidate.strike} @ ${entry}`,
    'ENTRY'
  );

  saveState();
}

function closePaperTrade(price, reason) {
  const trade = state.activeTrade;
  if (!trade) return;

  const gross = (price - trade.entry) * trade.qty;
  const net = gross - trade.charges;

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
    `PAPER EXIT ${reason} @ ${price} net ₹${net.toFixed(2)}`,
    'EXIT'
  );

  saveState();
}

function updatePaperTrade(price) {
  const trade = state.activeTrade;
  if (!trade || price == null || price <= 0) return;

  trade.ltp = price;
  trade.peak = Math.max(trade.peak || trade.entry, price);

  const gain = (price / trade.entry - 1) * 100;
  let proposedSL = trade.sl || trade.initialSL;

  if (gain >= 5) proposedSL = Math.max(proposedSL, trade.entry * 1.01);
  if (gain >= 8) proposedSL = Math.max(proposedSL, trade.entry * 1.04);
  if (gain >= 10) proposedSL = Math.max(proposedSL, trade.entry * 1.06);
  if (gain >= 12) proposedSL = Math.max(proposedSL, trade.entry * 1.08);
  if (gain >= 15) proposedSL = Math.max(proposedSL, trade.entry * 1.11);
  if (gain >= 18) proposedSL = Math.max(proposedSL, trade.entry * 1.14);

  if (gain >= CFG.trailStart) {
    proposedSL = Math.max(
      proposedSL,
      trade.peak * CFG.trailPct
    );
  }

  const oldSL = trade.sl;
  trade.sl = Math.max(trade.sl || trade.initialSL, proposedSL);

  if (trade.sl > oldSL) {
    trade.trailEvents = trade.trailEvents || [];
    trade.trailEvents.unshift({
      time: new Date().toISOString(),
      oldSL,
      newSL: trade.sl,
      gainPct: gain
    });

    log(`Trailing SL moved to ${trade.sl.toFixed(2)}`, 'TRAIL');
  }

  saveState();

  if (price >= trade.target) {
    closePaperTrade(price, 'TARGET_20_PERCENT');
    return;
  }

  if (price <= trade.sl) {
    closePaperTrade(price, 'TRAILING_STOP_LOSS');
  }
}

async function checkEarlyExit() {
  const trade = state.activeTrade;
  if (!trade) return;

  const candles = completedCandles(
    await getCandles(trade.key, 1),
    1
  );

  if (candles.length < 21) return;

  const last = candles.at(-1);

  if (trade.lastExitCandleTime === last.ts) return;
  trade.lastExitCandleTime = last.ts;

  const closes = candles.map(c => c.c);
  const e9 = ema(closes, 9);
  const e21 = ema(closes, 21);
  const r = rsi(closes, 14);
  const gain = (trade.ltp / trade.entry - 1) * 100;

  const adverse = trade.side === 'CE'
    ? last.c < last.o && last.c < e9 &&
      e9 < e21 && r != null && r < 45
    : last.c > last.o && last.c > e9 &&
      e9 > e21 && r != null && r > 55;

  if (adverse && gain >= CFG.earlyExitMinProfitPct) {
    trade.earlyExitCount = (trade.earlyExitCount || 0) + 1;
  } else {
    trade.earlyExitCount = 0;
  }

  saveState();

  if (trade.earlyExitCount >= CFG.earlyExitConfirmCandles) {
    closePaperTrade(trade.ltp, 'EARLY_EXIT_MOMENTUM_REVERSAL');
  }
}

/* ---------------- MAIN CYCLE ---------------- */

let cycleRunning = false;

async function runCycle() {
  if (cycleRunning) return;

  cycleRunning = true;
  resetDay();
  state.cycleStatus = 'RUNNING';
  state.lastCycleTime = new Date().toISOString();

  try {
    state.niftyLtp = await getLtp(SPOT_KEY);

    const candles5 = completedCandles(
      await getCandles(SPOT_KEY, 5),
      5
    );

    state.indicators = calcIndicators(candles5);
    state.trend = trend5(state.indicators);

    state.feed = 'connected';
    state.error = null;
    state.lastUpdate = new Date().toISOString();

    if (state.activeTrade) {
      const activeKey = state.activeTrade.key;
      const activePrice = await getLtp(activeKey);

      updatePaperTrade(activePrice);

      if (state.activeTrade) {
        await checkEarlyExit();
      }

      state.cycleStatus = state.activeTrade
        ? 'MONITORING_OPEN_PAPER_TRADE'
        : 'TRADE_CLOSED';

      return;
    }

    const blocked = entryBlocked();

    if (blocked) {
      state.cycleStatus = `ENTRY_BLOCKED: ${blocked}`;
      state.scanner = [];
      return;
    }

    const expiry = await getNearestExpiry();

    if (!expiry) {
      state.scanner = [];
      state.cycleStatus = 'NO_OPTION_EXPIRY';
      return;
    }

    const chain = await getOptionChain(expiry);
    const spot = state.niftyLtp;

    if (spot == null) {
      throw new Error('NIFTY spot LTP unavailable');
    }

    const [ce, pe] = await Promise.all([
      scanSide(chain, 'CE', spot),
      scanSide(chain, 'PE', spot)
    ]);

    state.scanner = [...ce, ...pe]
      .sort((a, b) =>
        (a.spreadPct ?? 999) - (b.spreadPct ?? 999)
      );

    const qualified = state.scanner.find(
      x => x.decision === 'QUALIFIED'
    );

    if (qualified) {
      const row = chain.find(
        x => Number(x.strike_price) === qualified.strike
      );

      const option = qualified.side === 'CE'
        ? row?.call_options
        : row?.put_options;

      const lotSize =
        num(option?.market_data?.lot_size) ||
        num(option?.lot_size) ||
        num(row?.lot_size);

      if (lotSize) {
        openPaperTrade(qualified, lotSize);
      } else {
        qualified.decision = 'WAIT';
        qualified.reason += '; verified lot size missing';
        log('Qualified contract has no verified lot size; no paper entry', 'BLOCK');
      }
    }

    state.cycleStatus = state.activeTrade
      ? 'PAPER_ENTRY_OPEN'
      : qualified
        ? 'QUALIFIED_BUT_LOT_SIZE_MISSING'
        : 'SCANNING_OPTIONS';

  } catch (error) {
    state.error = error.message;
    state.feed = TOKEN ? 'error' : 'token_missing';
    state.cycleStatus = 'ERROR';
    log(error.message, 'ERROR');

  } finally {
    state.lastCycleTime = new Date().toISOString();
    cycleRunning = false;
  }
}

/* ---------------- DASHBOARD API ---------------- */

function dashboard() {
  return {
    app: 'NIFTY V2 PRO Paper Scanner',
    mode: 'READ_ONLY_DATA / PAPER_TRADING',
    realOrders: false,
    feed: state.feed,
    lastUpdate: state.lastUpdate,
    lastCycleTime: state.lastCycleTime,
    niftyLtp: state.niftyLtp,
    trend: state.trend,
    indicators: state.indicators,
    scanner: state.scanner,
    activeTrade: state.activeTrade,
    trades: state.trades,
    day: state.day,
    config: CFG,
    logs: state.logs,
    error: state.error,
    storageReady: state.storageReady,
    storageError: state.storageError,
    cycleStatus: state.cycleStatus
  };
}

app.get('/', (req, res) => {
  res.sendFile(
    path.join(__dirname, 'NIFTY_Demo_Live_Price_Ready-2.html'),
    error => {
      if (error) {
        res.status(200).send(
          'NIFTY V2 PRO backend running. Open /api/dashboard for JSON status.'
        );
      }
    }
  );
});

app.get('/health', (req, res) => {
  res.json({
    app: 'NIFTY V2 PRO Paper Scanner',
    status: 'running',
    feed: state.feed,
    realOrders: false,
    storageReady: state.storageReady
  });
});

app.get('/status', (req, res) => {
  res.json({
    status: 'running',
    feed: state.feed,
    realOrders: false,
    lastUpdate: state.lastUpdate,
    error: state.error,
    cycleStatus: state.cycleStatus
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
    tokenConfigured: !!TOKEN,
    demoTrading: true,
    realOrders: false,
    ...CFG
  });
});

app.get('/nifty', (req, res) => {
  res.json({
    ltp: state.niftyLtp,
    trend: state.trend,
    feed: state.feed,
    lastUpdate: state.lastUpdate
  });
});

app.get('/indicators', (req, res) => {
  res.json(state.indicators || {});
});

/* ---------------- START SERVER ---------------- */

loadState();
resetDay();

app.listen(PORT, () => {
  log(`Server listening on ${PORT}`);
  console.log(
    `NIFTY V2 PRO listening on ${PORT}; PAPER ONLY; REAL ORDERS DISABLED`
  );

  runCycle();
  setInterval(runCycle, CFG.pollMs);
});