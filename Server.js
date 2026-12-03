
'use strict';

/*
 NIFTY V2 PRO
 UPSTOX READ-ONLY DATA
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
  premiumMin: 25,
  premiumMax: 100,
  maxTradesDay: 2,
  maxLossesInRow: 2,
  cooldownMin: 15,
  trailStart: 8,
  trailPct: 0.96,
  spreadMaxPct: 2.5,
  maxCandidatesPerSide: 2,
  earlyExitMinProfitPct: 2,
  earlyExitConfirmCandles: 2
};

let state = {
  feed: 'starting',
  lastUpdate: null,
  niftyLtp: null,
  futuresLtp: null,
  futuresInstrumentKey: null,
  futuresBasis: null,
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

function log(message, type = 'INFO', detail = {}) {
  state.logs.unshift({
    time: new Date().toISOString(),
    type,
    message: String(message),
    detail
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

  const get = k => parts.find(x => x.type === k)?.value;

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

function num(v) {
  if (v === null || v === undefined || v === '') return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

function enc(v) {
  return encodeURIComponent(v);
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
    const d = values[i] - values[i - 1];
    if (d > 0) gains += d;
    else losses -= d;
  }

  let avgGain = gains / period;
  let avgLoss = losses / period;

  for (let i = period + 1; i < values.length; i++) {
    const d = values[i] - values[i - 1];
    avgGain = (avgGain * (period - 1) + Math.max(d, 0)) / period;
    avgLoss = (avgLoss * (period - 1) + Math.max(-d, 0)) / period;
  }

  if (avgLoss === 0) return avgGain === 0 ? 50 : 100;
  const rs = avgGain / avgLoss;
  return 100 - 100 / (1 + rs);
}

function vwap(candles) {
  let pv = 0;
  let volume = 0;

  for (const c of candles) {
    const v = num(c.v) || 0;
    if (v <= 0) continue;

    const typical = (c.h + c.l + c.c) / 3;
    pv += typical * v;
    volume += v;
  }

  return {
    value: volume > 0 ? pv / volume : null,
    volume
  };
}

function calcIndicators(candles) {
  const closes = candles.map(c => c.c);

  return {
    ema9: ema(closes, 9),
    ema21: ema(closes, 21),
    rsi14: rsi(closes, 14),
    vwap: null,
    vwapVolume: 0,
    last: closes.at(-1) ?? null,
    prev: closes.at(-2) ?? null,
    candle: candles.at(-1) ?? null,
    previousCandle: candles.at(-2) ?? null,
    count: candles.length
  };
}

function trend5(i) {
  if (i.ema9 == null || i.ema21 == null ||
      i.vwap == null || i.last == null) {
    return 'WAIT';
  }

  if (i.ema9 > i.ema21 && i.last > i.vwap) return 'BULLISH';
  if (i.ema9 < i.ema21 && i.last < i.vwap) return 'BEARISH';
  return 'SIDEWAYS';
}

/* ---------------- FUTURES VWAP ---------------- */

async function getFuturesData() {
  const key = process.env.NIFTY_FUTURES_KEY;

  if (!key) {
    state.futuresInstrumentKey = null;
    state.futuresLtp = null;
    state.futuresBasis = null;

    return {
      vwap: null,
      volume: 0,
      source: 'NIFTY FUTURES KEY NOT CONFIGURED',
      error: 'Set NIFTY_FUTURES_KEY in Railway Variables'
    };
  }

  const quote = await api(
    `https://api.upstox.com/v2/market-quote/ltp?instrument_key=${enc(key)}`
  );

  const q = quote.data?.[key] || Object.values(quote.data || {})[0];
  const futuresLtp = num(q?.last_price ?? q?.ltp);

  const candles = completedCandles(
    await getCandles(key, 5),
    5
  );

  const result = vwap(candles);
  const futuresVwap = result.value;

  state.futuresInstrumentKey = key;
  state.futuresLtp = futuresLtp;

  const basis =
    futuresLtp != null && state.niftyLtp != null
      ? futuresLtp - state.niftyLtp
      : null;

  state.futuresBasis = basis;

  const spotEquivalent =
    futuresVwap != null && basis != null
      ? futuresVwap - basis
      : null;

  return {
    vwap: spotEquivalent,
    futuresVwap,
    volume: result.volume,
    source: 'NIFTY FUTURES APPROXIMATION',
    futuresLtp,
    basis
  };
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
  } catch (e) {
    state.storageReady = false;
    state.storageError = e.message;
    log(`Storage error: ${e.message}`, 'ERROR');
    return false;
  }
}

function loadState() {
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    const d = JSON.parse(fs.readFileSync(SAVE_FILE, 'utf8'));

    state.trades = Array.isArray(d.trades) ? d.trades : [];
    state.day = d.day || state.day;
    state.activeTrade = d.activeTrade || null;
    state.storageReady = true;
  } catch (e) {
    if (e.code === 'ENOENT') {
      state.storageReady = saveState();
    } else {
      state.storageReady = false;
      state.storageError = e.message;
      log(`Could not load history: ${e.message}`, 'ERROR');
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
  const q = data?.[key] || Object.values(data || {})[0];
  return num(q?.last_price ?? q?.ltp);
}

async function getNearestExpiry() {
  const json = await api(
    `https://api.upstox.com/v2/option/contract?instrument_key=${enc(SPOT_KEY)}`
  );

  const today = dayKey();
  const dates = [...new Set((json.data || [])
    .map(x => x.expiry)
    .filter(x => x && x >= today))].sort();

  return dates[0] || null;
}

async function getOptionChain(expiry) {
  const json = await api(
    `https://api.upstox.com/v2/option/chain?instrument_key=${enc(SPOT_KEY)}&expiry_date=${enc(expiry)}`
  );
  return json.data || [];
}

function makeCandidate(row, side, spot) {
  const option = side === 'CE' ? row.call_options : row.put_options;
  if (!option?.instrument_key || !option.market_data) return null;

  const m = option.market_data;
  const ltp = num(m.ltp);
  const bid = num(m.bid_price);
  const ask = num(m.ask_price);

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
    volume: num(m.volume) || 0,
    oi: num(m.oi) || 0,
    spot,
    decision: 'WAIT',
    reason: 'Awaiting completed option candles'
  };
}

function trendAllowsSide(side) {
  return side === 'CE'
    ? state.trend === 'BULLISH'
    : state.trend === 'BEARISH';
}

async function getOptionAnalysis(key, side) {
  const candles = completedCandles(await getCandles(key, 1), 1);
  const closes = candles.map(x => x.c);

  if (candles.length < 22) {
    return {
      ready: false,
      count: candles.length,
      reason: 'Need at least 22 completed 1m candles'
    };
  }

  const last = candles.at(-1);
  const prev = candles.at(-2);

  const e9 = ema(closes, 9);
  const e21 = ema(closes, 21);
  const e9Prev = ema(closes.slice(0, -1), 9);
  const e21Prev = ema(closes.slice(0, -1), 21);
  const r = rsi(closes, 14);

  const slope =
    e9 > e9Prev ? 'UP' :
    e9 < e9Prev ? 'DOWN' : 'FLAT';

  const volume = num(last.v) || 0;
  const previousVolume = num(prev.v) || 0;

  const breakout = side === 'CE'
    ? last.c > last.o && last.c > prev.h
    : last.c < last.o && last.c < prev.l;

  const emaAligned = side === 'CE'
    ? e9 > e21 && slope === 'UP'
    : e9 < e21 && slope === 'DOWN';

  const rsiOK = r != null && (
    side === 'CE'
      ? r >= 50 && r <= 75
      : r >= 25 && r <= 50
  );

  const volumeOK = volume > 0;

  return {
    ready: true,
    count: candles.length,
    last,
    previous: prev,
    ema9: e9,
    ema21: e21,
    ema9Prev: e9Prev,
    ema21Prev: e21Prev,
    emaSlope: slope,
    rsi14: r,
    candleVolume: volume,
    previousVolume,
    breakout,
    emaAligned,
    rsiOK,
    volumeOK,
    lastCandleTime: last.ts,
    qualified: breakout && emaAligned && rsiOK && volumeOK
  };
}

async function scanSide(chain, side, spot) {
  const rows = chain
    .filter(r => Number.isFinite(Number(r.strike_price)))
    .sort((a, b) =>
      Math.abs(Number(a.strike_price) - spot) -
      Math.abs(Number(b.strike_price) - spot))
    .slice(0, 12);

  const output = [];

  for (const row of rows) {
    const c = makeCandidate(row, side, spot);
    if (!c) continue;

    const reasons = [];
    const premiumOK =
      c.ltp >= CFG.premiumMin && c.ltp <= CFG.premiumMax;

    const spreadOK =
      c.bid != null && c.ask != null &&
      c.bid > 0 && c.ask >= c.bid &&
      c.spreadPct != null &&
      c.spreadPct <= CFG.spreadMaxPct;

    if (!premiumOK) reasons.push('Premium outside configured range');
    if (!spreadOK) reasons.push('Bid/ask unavailable or spread too wide');

    try {
      const a = await getOptionAnalysis(c.key, side);

      c.candleCount = a.count;
      c.ema9 = a.ema9 ?? null;
      c.ema21 = a.ema21 ?? null;
      c.rsi14 = a.rsi14 ?? null;
      c.emaSlope = a.emaSlope ?? 'WAIT';
      c.candleVolume = a.candleVolume ?? 0;
      c.lastCandleTime = a.lastCandleTime ?? null;
      c.breakout = a.breakout ?? false;

      if (!a.ready) {
        reasons.push(a.reason);
      } else {
        if (!a.breakout) reasons.push('1m breakout not confirmed');
        if (!a.emaAligned) reasons.push('EMA9/EMA21 not aligned');
        if (!a.rsiOK) reasons.push('RSI filter failed');
        if (!a.volumeOK) reasons.push('Candle volume unavailable');
      }

      if (!trendAllowsSide(side)) {
        reasons.push(`NIFTY trend ${state.trend} not aligned`);
      }

      if (
        a.ready &&
        a.qualified &&
        premiumOK &&
        spreadOK &&
        trendAllowsSide(side)
      ) {
        c.decision = 'QUALIFIED';
        c.reason = 'NIFTY trend + completed 1m option filters passed';
      }
    } catch (e) {
      reasons.push(`Option candle/API issue: ${e.message}`);
    }

    if (c.decision !== 'QUALIFIED') {
      c.reason = reasons.join('; ') || 'Waiting for entry conditions';
    }

    output.push(c);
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

  if (state.day.cooldownUntil && Date.now() < state.day.cooldownUntil) {
    return 'Cooldown active';
  }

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
    status: 'OPEN',
    reason: '5m trend + completed 1m option trigger'
  };

  state.day.count++;
  log(
    `PAPER ENTRY ${candidate.side} ${candidate.strike} @ ${entry}`,
    'ENTRY'
  );
  saveState();
}

function closePaperTrade(price, reason) {
  const t = state.activeTrade;
  if (!t) return;

  const gross = (price - t.entry) * t.qty;
  const net = gross - t.charges;

  Object.assign(t, {
    exit: price,
    exitTime: new Date().toISOString(),
    gross,
    net,
    status: 'CLOSED',
    exitReason: reason
  });

  state.trades.unshift(t);
  state.day.net += net;

  if (net < 0) {
    state.day.losses++;
    state.day.cooldownUntil = Date.now() + CFG.cooldownMin * 60000;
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
  const t = state.activeTrade;
  if (!t || price == null || price <= 0) return;

  t.ltp = price;
  t.peak = Math.max(t.peak || t.entry, price);

  const gain = (price / t.entry - 1) * 100;
  let proposedSL = t.sl || t.initialSL;

  if (gain >= 5) proposedSL = Math.max(proposedSL, t.entry * 1.01);
  if (gain >= 8) proposedSL = Math.max(proposedSL, t.entry * 1.04);
  if (gain >= 10) proposedSL = Math.max(proposedSL, t.entry * 1.06);
  if (gain >= 12) proposedSL = Math.max(proposedSL, t.entry * 1.08);
  if (gain >= 15) proposedSL = Math.max(proposedSL, t.entry * 1.11);
  if (gain >= 18) proposedSL = Math.max(proposedSL, t.entry * 1.14);

  if (gain >= CFG.trailStart) {
    proposedSL = Math.max(
      proposedSL,
      t.peak * CFG.trailPct
    );
  }

  // SL can never move downward.
  t.sl = Math.max(t.sl || t.initialSL, proposedSL);

  saveState();

  if (price >= t.target) {
    closePaperTrade(price, 'TARGET_20_PERCENT');
    return;
  }

  if (price <= t.sl) {
    closePaperTrade(price, 'TRAILING_STOP_LOSS');
    return;
  }
}

/*
 Early Exit:
 Uses only new completed 1-minute option candles.
 Requires two consecutive adverse completed candles.
 This is a paper-trading protection, not a guaranteed exit price.
*/
async function checkEarlyExit() {
  const t = state.activeTrade;
  if (!t) return;

  const candles = completedCandles(
    await getCandles(t.key, 1),
    1
  );

  if (candles.length < 22) return;

  const last = candles.at(-1);

  if (t.lastExitCandleTime === last.ts) return;
  t.lastExitCandleTime = last.ts;

  const closes = candles.map(c => c.c);
  const e9 = ema(closes, 9);
  const e21 = ema(closes, 21);
  const r = rsi(closes, 14);
  const previous = candles.at(-2);

  const adverse = t.side === 'CE'
    ? last.c < last.o && last.c < e9 &&
      e9 < e21 && r != null && r < 45
    : last.c > last.o && last.c > e9 &&
      e9 > e21 && r != null && r > 55;

  const gain = (t.ltp / t.entry - 1) * 100;

  if (adverse && gain >= CFG.earlyExitMinProfitPct) {
    t.earlyExitCount = (t.earlyExitCount || 0) + 1;
  } else {
    t.earlyExitCount = 0;
  }

  saveState();

  if (t.earlyExitCount >= CFG.earlyExitConfirmCandles) {
    closePaperTrade(t.ltp, 'EARLY_EXIT_MOMENTUM_REVERSAL');
    return;
  }
}

/* ---------------- MAIN MARKET CYCLE ---------------- */

let cycleRunning = false;

async function runCycle() {
  if (cycleRunning) return;
  cycleRunning = true;

  resetDay();
  state.cycleStatus = 'RUNNING';

  try {
    const quote = await api(
      `https://api.upstox.com/v2/market-quote/ltp?instrument_key=${enc(SPOT_KEY)}`
    );

    state.niftyLtp = quotePrice(quote.data, SPOT_KEY);

    const candles5 = completedCandles(
      await getCandles(SPOT_KEY, 5),
      5
    );

    let indicator;

    if (candles5.length < 22) {
      indicator = {
        count: candles5.length,
        required: 22,
        ema9: null,
        ema21: null,
        rsi14: null,
        vwap: null,
        vwapSource: 'WAITING FOR CANDLES',
        status: 'insufficient candles',
        last: candles5.at(-1)?.c ?? null
      };

      state.trend = 'WAIT';
    } else {
      indicator = calcIndicators(candles5);

      const futures = await getFuturesData();

      indicator.vwap = futures.vwap;
      indicator.vwapVolume = futures.volume;
      indicator.vwapSource = futures.source;
      indicator.futuresVwap = futures.futuresVwap ?? null;
      indicator.futuresLtp = futures.futuresLtp ?? null;
      indicator.futuresBasis = futures.basis ?? null;
      indicator.vwapError = futures.error ?? null;
      indicator.trend = trend5(indicator);

      state.trend = indicator.trend;
    }

    state.indicators = indicator;
    state.feed = 'connected';
    state.error = null;
    state.lastUpdate = new Date().toISOString();

    // Existing trade: monitor it, but still update scanner below only
    // when no active trade is open.
    if (state.activeTrade) {
      const activeKey = state.activeTrade.key;

      const tq = await api(
        `https://api.upstox.com/v2/market-quote/ltp?instrument_key=${enc(activeKey)}`
      );

      const activePrice = quotePrice(tq.data, activeKey);
      updatePaperTrade(activePrice);

      if (state.activeTrade) {
        await checkEarlyExit();
      }

      state.cycleStatus = state.activeTrade
        ? 'MONITORING_OPEN_PAPER_TRADE'
        : 'TRADE_CLOSED';

      return;
    }

    // Always scan options, even when NIFTY trend is WAIT/SIDEWAYS.
    const expiry = await getNearestExpiry();

    if (!expiry) {
      state.scanner = [];
      state.cycleStatus = 'NO_OPTION_EXPIRY';
      return;
    }

    const chain = await getOptionChain(expiry);
    const spot = state.niftyLtp || indicator.last;

    const [ce, pe] = await Promise.all([
      scanSide(chain, 'CE', spot),
      scanSide(chain, 'PE', spot)
    ]);

    state.scanner = [...ce, ...pe];

    // Entry only when all trend, option, and risk filters pass.
    const qualified = state.scanner.find(
      x => x.decision === 'QUALIFIED'
    );

    if (qualified && !entryBlocked()) {
      const contracts = await api(
        `https://api.upstox.com/v2/option/contract?instrument_key=${enc(SPOT_KEY)}`
      );

      const matched = (contracts.data || []).find(
        x => x.instrument_key === qualified.key
      );

      const lotSize = num(matched?.lot_size);

      if (lotSize) {
        openPaperTrade(qualified, lotSize);
      } else {
        log('Lot size unavailable; entry blocked', 'BLOCK');
      }
    }

    state.cycleStatus = 'SCAN_COMPLETE';

  } catch (e) {
    state.feed = TOKEN ? 'error' : 'disconnected';
    state.error = e.message;
    state.cycleError = e.message;
    state.cycleStatus = 'ERROR';
    log(`Cycle error: ${e.message}`, 'ERROR');
  } finally {
    state.lastCycleTime = new Date().toISOString();
    cycleRunning = false;
  }
}

/* ---------------- DASHBOARD ---------------- */

function dashboard() {
  return {
    app: 'NIFTY V2 PRO Paper Scanner',
    mode: 'READ_ONLY_DATA / PAPER_TRADING',
    realOrders: false,
    feed: state.feed,
    lastUpdate: state.lastUpdate,
    niftyLtp: state.niftyLtp,
    futuresLtp: state.futuresLtp,
    futuresInstrumentKey: state.futuresInstrumentKey,
    futuresBasis: state.futuresBasis,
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

/* ---------------- ROUTES ---------------- */

app.get('/app', (req, res) => {
  res.sendFile(
    path.join(__dirname, 'NIFTY_Demo_Live_Price_Ready-2.html')
  );
});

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
  res.json(state.indicators || {
    status: 'waiting',
    trend: state.trend
  });
});

app.get('/api/indicators', (req, res) => {
  res.json(state.indicators || {
    status: 'waiting',
    trend: state.trend
  });
});

app.get('/api/dashboard', (req, res) => res.json(dashboard()));
app.get('/dashboard', (req, res) => res.json(dashboard()));
app.get('/api/logs', (req, res) => res.json(state.logs));
app.get('/api/activity', (req, res) => res.json(state.logs));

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
      openTradeCount: state.activeTrade ? 1 : 0,
      todayPnl: state.day.net,
      allTimePnl: state.trades.reduce(
        (s, t) => s + (num(t.net) || 0), 0
      ),
      floatingPnl: state.activeTrade
        ? (state.activeTrade.ltp - state.activeTrade.entry) *
          state.activeTrade.qty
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

/* ---------------- START ---------------- */

loadState();
resetDay();

app.listen(PORT, () => {
  log('NIFTY V2 PRO started — read-only data and paper trading only');
  console.log(`NIFTY V2 PRO listening on ${PORT}`);

  runCycle();
  setInterval(runCycle, CFG.pollMs);
});
