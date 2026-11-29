"use strict";

// ============================================
// NIFTY V2 PRO - PART 1
// SERVER SETUP / CONFIG / PERSISTENT STORAGE
// VIRTUAL TRADING ONLY
// ============================================

const express = require("express");
const fs = require("fs");
const path = require("path");

const app = express();

app.use(express.json());
app.use(express.urlencoded({ extended: true }));

// ============================================
// CONFIG
// ============================================

const PORT = Number(process.env.PORT || 3000);

const UPSTOX_ACCESS_TOKEN =
  process.env.UPSTOX_ACCESS_TOKEN || "";

const UNDERLYING_KEY =
  "NSE_INDEX|Nifty 50";

const POLL_INTERVAL_MS = 2000;

const MARKET_START = "09:15";
const MARKET_END = "15:30";

const V2PRO = {
  virtualOnly: true,

  optionPremiumMin: 25,
  optionPremiumMax: 45,

  lateSpikePercent: 12,

  initialStopLossPercent: 10,

  firstProfitTriggerPercent: 15,
  firstLockPercent: 1,

  secondProfitTriggerPercent: 25,
  secondLockPercent: 15,

  cooldownMinutes: 15,

  maxTradesPerDay: 4,

  dailyProfitLimit: 800,
  requiredWinsForProfitLock: 2,

  candleIntervalMinutes: 5,

  targetPercent: 30
};

// ============================================
// STORAGE
// Railway Volume: /data
// Local fallback: ./data
// ============================================

const DATA_DIR = process.env.DATA_DIR || "/data";

function ensureDirectory(dir) {
  try {
    fs.mkdirSync(dir, { recursive: true });
  } catch (err) {
    console.error("Storage directory error:", err.message);
  }
}

ensureDirectory(DATA_DIR);

const FILES = {
  trades: path.join(DATA_DIR, "v2pro-trades.json"),
  strategyA: path.join(DATA_DIR, "v2pro-strategy-a.json"),
  strategyB: path.join(DATA_DIR, "v2pro-strategy-b.json"),
  state: path.join(DATA_DIR, "v2pro-state.json")
};

// ============================================
// JSON STORAGE HELPERS
// ============================================

function readJSON(file, fallback) {
  try {
    if (!fs.existsSync(file)) {
      fs.writeFileSync(file, JSON.stringify(fallback, null, 2));
      return fallback;
    }

    const raw = fs.readFileSync(file, "utf8");

    if (!raw.trim()) {
      return fallback;
    }

    return JSON.parse(raw);

  } catch (err) {
    console.error("READ FILE ERROR:", file, err.message);
    return fallback;
  }
}

function writeJSON(file, data) {
  try {
    fs.writeFileSync(
      file,
      JSON.stringify(data, null, 2),
      "utf8"
    );

    return true;

  } catch (err) {
    console.error("WRITE FILE ERROR:", file, err.message);
    return false;
  }
}

// ============================================
// V2 PRO STATE
// ============================================

let v2proTrades = readJSON(FILES.trades, []);

let strategyATrades = readJSON(FILES.strategyA, []);

let strategyBTrades = readJSON(FILES.strategyB, []);

let v2proState = readJSON(FILES.state, {
  lastScanTime: null,
  lastSignal: "WAIT",
  lastSignalReason: "System starting",
  cooldownUntil: null,
  tradingDate: null,
  dailyTrades: 0,
  dailyWins: 0,
  dailyLosses: 0,
  dailyProfit: 0,
  dailyLocked: false,
  openTradeId: null,
  running: false,
  lastError: null
});

// ============================================
// SAVE HELPERS
// ============================================

function saveTrades() {
  return writeJSON(FILES.trades, v2proTrades);
}

function saveStrategyA() {
  return writeJSON(FILES.strategyA, strategyATrades);
}

function saveStrategyB() {
  return writeJSON(FILES.strategyB, strategyBTrades);
}

function saveV2ProState() {
  return writeJSON(FILES.state, v2proState);
}

// ============================================
// SYSTEM START INFO
// ============================================

console.log("-------------------------------------");
console.log("NIFTY V2 PRO SERVER");
console.log("Virtual Trading Only: ON");
console.log("Real Orders: DISABLED");
console.log("Underlying:", UNDERLYING_KEY);
console.log("Premium Range: ₹25 - ₹45");
console.log("Trailing SL: ENABLED");
console.log("Strategy A: ENABLED");
console.log("Strategy B: ENABLED");
console.log("-------------------------------------");
// ============================================
// PART 2 - TIME / MARKET / INDICATORS
// ============================================

function getISTDate() {
  return new Date().toLocaleDateString("en-CA", {
    timeZone: "Asia/Kolkata"
  });
}

function getISTTime() {
  return new Date().toLocaleTimeString("en-GB", {
    timeZone: "Asia/Kolkata",
    hour12: false
  });
}

function getISTDateTime() {
  return new Date().toLocaleString("en-IN", {
    timeZone: "Asia/Kolkata"
  });
}

function getISTHourMinute() {
  return getISTTime().substring(0, 5);
}

function isWeekday() {
  const day = new Date().toLocaleDateString("en-US", {
    timeZone: "Asia/Kolkata",
    weekday: "short"
  });

  return !["Sat", "Sun"].includes(day);
}

function isMarketOpen() {
  if (!isWeekday()) return false;

  const now = getISTHourMinute();

  return now >= MARKET_START && now < MARKET_END;
}

// ============================================
// CANDLE HELPERS
// Candle format:
// { timestamp, open, high, low, close, volume }
// ============================================

function normalizeCandles(candles) {
  if (!Array.isArray(candles)) return [];

  return candles
    .filter(c =>
      c &&
      Number.isFinite(Number(c.open)) &&
      Number.isFinite(Number(c.high)) &&
      Number.isFinite(Number(c.low)) &&
      Number.isFinite(Number(c.close))
    )
    .map(c => ({
      timestamp: c.timestamp || c.time || null,
      open: Number(c.open),
      high: Number(c.high),
      low: Number(c.low),
      close: Number(c.close),
      volume: Number(c.volume || 0)
    }));
}

// ============================================
// EMA
// ============================================

function calculateEMA(values, period) {
  if (!Array.isArray(values) || values.length < period) {
    return [];
  }

  const multiplier = 2 / (period + 1);

  let ema = values
    .slice(0, period)
    .reduce((sum, value) => sum + Number(value), 0) / period;

  const result = [];

  for (let i = period - 1; i < values.length; i++) {
    if (i === period - 1) {
      result.push(ema);
      continue;
    }

    ema =
      (Number(values[i]) - ema) * multiplier + ema;

    result.push(ema);
  }

  return result;
}

// ============================================
// RSI
// ============================================

function calculateRSI(values, period = 14) {
  if (!Array.isArray(values) || values.length <= period) {
    return null;
  }

  let gains = 0;
  let losses = 0;

  for (let i = 1; i <= period; i++) {
    const change = Number(values[i]) - Number(values[i - 1]);

    if (change >= 0) {
      gains += change;
    } else {
      losses += Math.abs(change);
    }
  }

  let avgGain = gains / period;
  let avgLoss = losses / period;

  for (let i = period + 1; i < values.length; i++) {
    const change = Number(values[i]) - Number(values[i - 1]);

    const gain = change > 0 ? change : 0;
    const loss = change < 0 ? Math.abs(change) : 0;

    avgGain = ((avgGain * (period - 1)) + gain) / period;
    avgLoss = ((avgLoss * (period - 1)) + loss) / period;
  }

  if (avgLoss === 0) return 100;

  const rs = avgGain / avgLoss;

  return 100 - (100 / (1 + rs));
}

// ============================================
// CANDLE DIRECTION
// ============================================

function isBullishCandle(candle) {
  return candle && candle.close > candle.open;
}

function isBearishCandle(candle) {
  return candle && candle.close < candle.open;
}

function candleBodyPercent(candle) {
  if (!candle || !candle.open) return 0;

  return (
    Math.abs(candle.close - candle.open) /
    candle.open
  ) * 100;
}

console.log("V2 PRO Part 2 helpers loaded");
// ============================================
// PART 3 - V2 PRO ENTRY FILTERS
// ============================================

function checkPremiumRange(premium) {
  const price = Number(premium);

  return price >= V2PRO.optionPremiumMin &&
         price <= V2PRO.optionPremiumMax;
}

// Late spike check
function checkLateSpike(optionPremium, optionEMA9) {
  const premium = Number(optionPremium);
  const ema = Number(optionEMA9);

  if (!premium || !ema || ema <= 0) {
    return {
      pass: false,
      status: "WAIT",
      reason: "Option EMA9 unavailable"
    };
  }

  const spikePercent = ((premium - ema) / ema) * 100;

  if (spikePercent > V2PRO.lateSpikePercent) {
    return {
      pass: false,
      status: "LATE SPIKE - SKIP",
      spikePercent
    };
  }

  return {
    pass: true,
    status: "PASS",
    spikePercent
  };
}

// EMA slope check
function checkEMASlope(currentEMA9, previousEMA9, direction) {
  const current = Number(currentEMA9);
  const previous = Number(previousEMA9);

  if (!current || !previous) return false;

  if (direction === "CE") {
    return current > previous;
  }

  if (direction === "PE") {
    return current < previous;
  }

  return false;
}

// Completed candle confirmation
function checkConfirmationCandle(candle, direction) {
  if (!candle) return false;

  if (direction === "CE") {
    return candle.close > candle.open;
  }

  if (direction === "PE") {
    return candle.close < candle.open;
  }

  return false;
}

// Entry filter summary
function evaluateV2ProEntry(input) {
  const {
    direction,
    premium,
    optionEMA9,
    currentEMA9,
    previousEMA9,
    completedCandle
  } = input;

  const premiumPass = checkPremiumRange(premium);

  const spike = checkLateSpike(
    premium,
    optionEMA9
  );

  const slopePass = checkEMASlope(
    currentEMA9,
    previousEMA9,
    direction
  );

  const candlePass = checkConfirmationCandle(
    completedCandle,
    direction
  );

  const pass =
    premiumPass &&
    spike.pass &&
    slopePass &&
    candlePass;

  return {
    pass,
    direction,
    premiumPass,
    spike,
    slopePass,
    candlePass,
    signal: pass ? `BUY ${direction}` : "WAIT"
  };
}

console.log("V2 PRO Part 3 filters loaded");
// ============================================
// PART 4 - PROFIT TRAILING STOP LOSS
// ============================================

function calculateV2ProTrailingSL(trade, currentPremium) {
  const entry = Number(trade.entryPrice);
  const current = Number(currentPremium);

  if (!entry || !current) {
    return Number(trade.stopLoss || 0);
  }

  const peak = Math.max(
    Number(trade.peakPremium || entry),
    current
  );

  trade.peakPremium = peak;

  const peakProfitPercent =
    ((peak - entry) / entry) * 100;

  let newSL = Number(trade.stopLoss || 0);

  // Stage 1: +15% profit -> Entry +1%
  if (
    peakProfitPercent >=
    V2PRO.firstProfitTriggerPercent
  ) {
    const stage1SL =
      entry * (1 + V2PRO.firstLockPercent / 100);

    newSL = Math.max(newSL, stage1SL);

    trade.trailingStage = 1;
  }

  // Stage 2: +25% profit -> Entry +15%
  if (
    peakProfitPercent >=
    V2PRO.secondProfitTriggerPercent
  ) {
    const stage2SL =
      entry * (1 + V2PRO.secondLockPercent / 100);

    newSL = Math.max(newSL, stage2SL);

    trade.trailingStage = 2;
  }

  // After Stage 2: continue trailing with new peak
  if (peakProfitPercent >= 25) {
    const extraProfit = peak - entry;

    // Lock 10 percentage points below peak profit,
    // while never dropping below Entry +15%.
    const dynamicSL =
      entry + extraProfit - (entry * 0.10);

    newSL = Math.max(
      newSL,
      entry * 1.15,
      dynamicSL
    );

    trade.trailingStage = 3;
  }

  // SL must never move downward
  newSL = Math.max(
    Number(trade.stopLoss || 0),
    newSL
  );

  trade.stopLoss = Number(newSL.toFixed(2));
  trade.peakPremium = Number(peak.toFixed(2));

  return trade.stopLoss;
}

// Check if exit condition triggered
function checkV2ProStopExit(trade, currentPremium) {
  const current = Number(currentPremium);

  const newSL = calculateV2ProTrailingSL(
    trade,
    current
  );

  if (current <= newSL) {
    return {
      exit: true,
      reason: "TRAILING STOP LOSS",
      exitPrice: current,
      stopLoss: newSL
    };
  }

  return {
    exit: false,
    stopLoss: newSL
  };
}

// Calculate target
function calculateV2ProTarget(entryPrice) {
  return Number(
    (
      Number(entryPrice) *
      (1 + V2PRO.targetPercent / 100)
    ).toFixed(2)
  );
}

console.log("V2 PRO Part 4 trailing SL loaded");
// ============================================
// PART 5 - DAILY RISK CONTROL
// ============================================

function resetDailyStateIfNeeded() {
  const today = getISTDate();

  if (v2proState.tradingDate !== today) {
    v2proState.tradingDate = today;
    v2proState.dailyTrades = 0;
    v2proState.dailyWins = 0;
    v2proState.dailyLosses = 0;
    v2proState.dailyProfit = 0;
    v2proState.dailyLocked = false;
    v2proState.cooldownUntil = null;

    saveV2ProState();
  }
}

// Cooldown check
function isCooldownActive() {
  if (!v2proState.cooldownUntil) {
    return false;
  }

  return Date.now() <
    new Date(v2proState.cooldownUntil).getTime();
}

// Start cooldown
function startCooldown() {
  v2proState.cooldownUntil =
    new Date(
      Date.now() +
      V2PRO.cooldownMinutes * 60 * 1000
    ).toISOString();

  saveV2ProState();
}

// Daily trading lock
function checkDailyTradeLimit() {
  resetDailyStateIfNeeded();

  if (v2proState.dailyLocked) {
    return {
      pass: false,
      reason: "DAILY LIMIT REACHED"
    };
  }

  if (
    v2proState.dailyTrades >=
    V2PRO.maxTradesPerDay
  ) {
    v2proState.dailyLocked = true;
    saveV2ProState();

    return {
      pass: false,
      reason: "MAX 4 TRADES REACHED"
    };
  }

  return {
    pass: true,
    reason: "DAILY TRADE LIMIT PASS"
  };
}

// Profit lock
function checkDailyProfitLock() {
  resetDailyStateIfNeeded();

  if (
    v2proState.dailyWins >=
      V2PRO.requiredWinsForProfitLock &&
    v2proState.dailyProfit >=
      V2PRO.dailyProfitLimit
  ) {
    v2proState.dailyLocked = true;
    saveV2ProState();

    return {
      pass: false,
      reason: "DAILY PROFIT LOCK"
    };
  }

  return {
    pass: true,
    reason: "DAILY PROFIT LOCK OFF"
  };
}

// Entry allowed?
function canOpenV2ProTrade() {
  resetDailyStateIfNeeded();

  if (!isMarketOpen()) {
    return {
      pass: false,
      reason: "MARKET CLOSED"
    };
  }

  if (isCooldownActive()) {
    return {
      pass: false,
      reason: "15 MINUTE COOLDOWN ACTIVE"
    };
  }

  const tradeLimit = checkDailyTradeLimit();

  if (!tradeLimit.pass) return tradeLimit;

  const profitLock = checkDailyProfitLock();

  if (!profitLock.pass) return profitLock;

  if (v2proState.openTradeId) {
    return {
      pass: false,
      reason: "TRADE ALREADY OPEN"
    };
  }

  return {
    pass: true,
    reason: "ENTRY ALLOWED"
  };
}

console.log("V2 PRO Part 5 daily controls loaded");
// ============================================
// PART 6 - VIRTUAL TRADE MANAGEMENT
// ============================================

function createV2ProTrade(data) {
  const entry = Number(data.entryPrice);
  const quantity = Number(data.quantity);

  if (!entry || !quantity || entry <= 0 || quantity <= 0) {
    throw new Error("Invalid entry price or quantity");
  }

  const trade = {
    id: `V2PRO-${Date.now()}`,

    strategy: data.strategy || "V2PRO",
    direction: data.direction,

    symbol: data.symbol || "",
    instrumentKey: data.instrumentKey || "",

    strikePrice: Number(data.strikePrice || 0),
    expiry: data.expiry || "",

    entryTime: new Date().toISOString(),
    entryPrice: entry,

    quantity,

    initialStopLoss: Number(
      (entry * (1 - V2PRO.initialStopLossPercent / 100))
        .toFixed(2)
    ),

    stopLoss: Number(
      (entry * (1 - V2PRO.initialStopLossPercent / 100))
        .toFixed(2)
    ),

    target: calculateV2ProTarget(entry),

    peakPremium: entry,
    trailingStage: 0,

    currentPremium: entry,
    runningPnL: 0,

    status: "OPEN",
    exitTime: null,
    exitPrice: null,
    exitReason: null,
    realizedPnL: 0
  };

  v2proTrades.push(trade);

  v2proState.openTradeId = trade.id;
  v2proState.dailyTrades += 1;

  saveTrades();
  saveV2ProState();

  return trade;
}

// Find open trade
function getOpenV2ProTrade() {
  return v2proTrades.find(
    t => t.status === "OPEN"
  ) || null;
}

// Update live P&L
function updateV2ProLivePnL(trade, currentPremium) {
  const current = Number(currentPremium);

  trade.currentPremium = current;

  trade.runningPnL =
    (current - Number(trade.entryPrice)) *
    Number(trade.quantity);

  return trade.runningPnL;
}

// Close virtual trade
function closeV2ProTrade(trade, exitPrice, reason) {
  if (!trade || trade.status !== "OPEN") {
    return null;
  }

  const exit = Number(exitPrice);

  const pnl =
    (exit - Number(trade.entryPrice)) *
    Number(trade.quantity);

  trade.exitPrice = exit;
  trade.exitTime = new Date().toISOString();
  trade.exitReason = reason;
  trade.realizedPnL = Number(pnl.toFixed(2));
  trade.runningPnL = 0;
  trade.status = "CLOSED";

  if (pnl > 0) {
    v2proState.dailyWins += 1;
  } else {
    v2proState.dailyLosses += 1;
  }

  v2proState.dailyProfit += pnl;
  v2proState.openTradeId = null;

  if (reason === "TRAILING STOP LOSS") {
    startCooldown();
  }

  checkDailyProfitLock();
  checkDailyTradeLimit();

  saveTrades();
  saveV2ProState();

  return trade;
}

console.log("V2 PRO Part 6 trade manager loaded");
"use strict";

/*
 NIFTY V2 PRO - PAPER TRADING ONLY
 Upstox read-only data connection
 NO REAL ORDER PLACEMENT
 Node.js 18+
*/

const express = require("express");
const fs = require("fs");
const path = require("path");

const app = express();
app.use(express.json());

const PORT = process.env.PORT || 3000;
const TOKEN = process.env.UPSTOX_ACCESS_TOKEN || "";
const DATA_DIR = process.env.DATA_DIR || "./data";

const NIFTY_KEY = "NSE_INDEX|Nifty 50";
const POLL_MS = 2000;

const RULES = {
  premiumMin: 25,
  premiumMax: 45,
  lateSpikePercent: 12,
  initialSLPercent: 10,
  trigger1: 15,
  lock1: 1,
  trigger2: 25,
  lock2: 15,
  cooldownMinutes: 15,
  maxTrades: 4,
  dailyProfitLimit: 800,
  requiredWins: 2,
  targetPercent: 30,
  quantity: 65
};

fs.mkdirSync(DATA_DIR, { recursive: true });

const FILE = path.join(DATA_DIR, "v2pro-data.json");

function loadData() {
  try {
    if (fs.existsSync(FILE)) {
      return JSON.parse(fs.readFileSync(FILE, "utf8"));
    }
  } catch (e) {
    console.log("Storage read error:", e.message);
  }

  return {
    trades: [],
    daily: {
      date: "",
      trades: 0,
      wins: 0,
      losses: 0,
      pnl: 0,
      locked: false,
      cooldownUntil: null
    }
  };
}

let data = loadData();

function save() {
  try {
    fs.writeFileSync(FILE, JSON.stringify(data, null, 2));
  } catch (e) {
    console.log("Storage write error:", e.message);
  }
}

function todayIST() {
  return new Date().toLocaleDateString("en-CA", {
    timeZone: "Asia/Kolkata"
  });
}

function timeIST() {
  return new Date().toLocaleTimeString("en-GB", {
    timeZone: "Asia/Kolkata",
    hour12: false
  });
}

function marketOpen() {
  const day = new Date().toLocaleDateString("en-US", {
    timeZone: "Asia/Kolkata",
    weekday: "short"
  });

  const t = timeIST().slice(0, 5);
  return !["Sat", "Sun"].includes(day) &&
    t >= "09:15" && t < "15:30";
}

function resetDaily() {
  const today = todayIST();

  if (data.daily.date !== today) {
    data.daily = {
      date: today,
      trades: 0,
      wins: 0,
      losses: 0,
      pnl: 0,
      locked: false,
      cooldownUntil: null
    };
    save();
  }
}

function apiHeaders() {
  return {
    Authorization: `Bearer ${TOKEN}`,
    Accept: "application/json"
  };
}

async function upstox(url) {
  if (!TOKEN) throw new Error("UPSTOX_ACCESS_TOKEN not configured");

  const response = await fetch(url, {
    headers: apiHeaders()
  });

  if (!response.ok) {
    throw new Error(`Upstox API ${response.status}`);
  }

  return response.json();
}

async function getNiftyQuote() {
  const url =
    "https://api.upstox.com/v2/market-quote/ltp" +
    "?instrument_key=" + encodeURIComponent(NIFTY_KEY);

  const json = await upstox(url);
  const item = json.data && json.data[NIFTY_KEY];

  return item ? Number(item.last_price) : null;
}

async function getNiftyCandles() {
  const url =
    "https://api.upstox.com/v3/historical-candle/intraday/" +
    encodeURIComponent(NIFTY_KEY) +
    "/minutes/5";

  const json = await upstox(url);
  const rows = json.data?.candles || [];

  return rows.map(c => ({
    time: c[0],
    open: Number(c[1]),
    high: Number(c[2]),
    low: Number(c[3]),
    close: Number(c[4]),
    volume: Number(c[5] || 0
    )
  })).reverse();
}

function ema(values, period) {
  if (values.length < period) return [];

  const k = 2 / (period + 1);
  let e = values.slice(0, period)
    .reduce((a, b) => a + b, 0) / period;

  const out = [e];

  for (let i = period; i < values.length; i++) {
    e = values[i] * k + e * (1 - k);
    out.push(e);
  }

  return out;
}

function rsi(values, period = 14) {
  if (values.length <= period) return null;

  let gain = 0, loss = 0;

  for (let i = 1; i <= period; i++) {
    const diff = values[i] - values[i - 1];
    if (diff > 0) gain += diff;
    else loss -= diff;
  }

  let avgGain = gain / period;
  let avgLoss = loss / period;

  for (let i = period + 1; i < values.length; i++) {
    const diff = values[i] - values[i - 1];

    avgGain = (avgGain * (period - 1) + Math.max(diff, 0)) / period;
    avgLoss = (avgLoss * (period - 1) + Math.max(-diff, 0)) / period;
  }

  if (avgLoss === 0) return 100;

  return 100 - 100 / (1 + avgGain / avgLoss);
}

function vwap(candles) {
  let pv = 0, vol = 0;

  for (const c of candles) {
    const typical = (c.high + c.low + c.close) / 3;
    const v = c.volume || 0;
    pv += typical * v;
    vol += v;
  }

  return vol ? pv / vol : null;
}

function indicators(candles) {
  const closes = candles.map(c => c.close);
  const e9 = ema(closes, 9);
  const e21 = ema(closes, 21);

  return {
    ema9: e9.at(-1) ?? null,
    ema9Prev: e9.at(-2) ?? null,
    ema21: e21.at(-1) ?? null,
    rsi: rsi(closes),
    vwap: vwap(candles),
    candles,
    lastCandle: candles.at(-1) || null,
    previousCandle: candles.at(-2) || null
  };
}

function signalFor(ind) {
  if (!ind.lastCandle || !ind.previousCandle) {
    return { signal: "WAIT", reason: "Candle data unavailable" };
  }

  const c = ind.lastCandle;

  if (
    ind.ema9 > ind.ema21 &&
    c.close > ind.vwap &&
    ind.rsi >= 55 && ind.rsi <= 70 &&
    c.close > c.open
  ) {
    return { signal: "BUY CE", reason: "Bullish filters pass" };
  }

  if (
    ind.ema9 < ind.ema21 &&
    c.close < ind.vwap &&
    ind.rsi >= 30 && ind.rsi <= 45 &&
    c.close < c.open
  ) {
    return { signal: "BUY PE", reason: "Bearish filters pass" };
  }

  return { signal: "WAIT", reason: "Filters not confirmed" };
}

let live = {
  nifty: null,
  indicators: null,
  signal: "WAIT",
  reason: "Starting",
  lastUpdate: null,
  error: null,
  option: null
};

function openTrade() {
  return data.trades.find(t => t.status === "OPEN") || null;
}

function cooldownActive() {
  const until = data.daily.cooldownUntil;
  return until && Date.now() < new Date(until).getTime();
}

function dailyLocked() {
  resetDaily();

  if (data.daily.trades >= RULES.maxTrades) {
    data.daily.locked = true;
  }

  if (
    data.daily.wins >= RULES.requiredWins &&
    data.daily.pnl >= RULES.dailyProfitLimit
  ) {
    data.daily.locked = true;
  }

  save();
  return data.daily.locked;
}

function entryAllowed() {
  resetDaily();

  if (!marketOpen()) return "MARKET CLOSED";
  if (dailyLocked()) return "DAILY LIMIT REACHED";
  if (cooldownActive()) return "COOLDOWN ACTIVE";
  if (openTrade()) return "TRADE ALREADY OPEN";

  return null;
}

function trailingSL(trade, premium) {
  const entry = trade.entry;
  trade.peak = Math.max(trade.peak || entry, premium);

  const peakPct = ((trade.peak - entry) / entry) * 100;
  let sl = trade.sl;

  if (peakPct >= RULES.trigger1) {
    sl = Math.max(sl, entry * 1.01);
    trade.stage = 1;
  }

  if (peakPct >= RULES.trigger2) {
    sl = Math.max(sl, entry * 1.15);
    trade.stage = 2;
  }

  if (peakPct >= RULES.trigger2) {
    const dynamicSL = entry + (trade.peak - entry) * 0.60;
    sl = Math.max(sl, entry * 1.15, dynamicSL);
    trade.stage = 3;
  }

  trade.sl = Number(sl.toFixed(2));
  return trade.sl;
}

function updateOpenTrade(premium) {
  const t = openTrade();
  if (!t || !Number.isFinite(premium)) return;

  t.livePremium = premium;
  t.pnl = Number(((premium - t.entry) * t.qty).toFixed(2));

  trailingSL(t, premium);

  if (premium <= t.sl) {
    closeTrade(t, premium, "TRAILING STOP LOSS");
    return;
  }

  if (premium >= t.target) {
    closeTrade(t, premium, "TARGET");
    return;
  }

  save();
}

function closeTrade(t, price, reason) {
  t.status = "CLOSED";
  t.exit = price;
  t.exitTime = new Date().toISOString();
  t.exitReason = reason;
  t.pnl = Number(((price - t.entry) * t.qty).toFixed(2));

  data.daily.pnl += t.pnl;

  if (t.pnl > 0) data.daily.wins++;
  else data.daily.losses++;

  if (reason === "TRAILING STOP LOSS") {
    data.daily.cooldownUntil =
      new Date(Date.now() + RULES.cooldownMinutes * 60000).toISOString();
  }

  if (
    data.daily.wins >= RULES.requiredWins &&
    data.daily.pnl >= RULES.dailyProfitLimit
  ) {
    data.daily.locked = true;
  }

  save();
}

function createTrade(option) {
  if (entryAllowed()) return null;

  const price = Number(option.ltp);
  if (price < RULES.premiumMin || price > RULES.premiumMax) {
    return null;
  }

  const t = {
    id: "V2-" + Date.now(),
    strategy: option.strategy || "V2PRO",
    side: option.side,
    symbol: option.symbol,
    instrumentKey: option.instrumentKey,
    strike: option.strike,
    expiry: option.expiry,
    entryTime: new Date().toISOString(),
    entry: price,
    livePremium: price,
    qty: option.qty || RULES.quantity,
    sl: Number((price * 0.90).toFixed(2)),
    initialSL: Number((price * 0.90).toFixed(2)),
    target: Number((price * 1.30).toFixed(2)),
    peak: price,
    stage: 0,
    pnl: 0,
    status: "OPEN"
  };

  data.trades.push(t);
  data.daily.trades++;
  save();

  return t;
}

// ============================================
// PART 7 - API ROUTES
// ============================================

app.get("/api/status", (req, res) => {
  res.json({
    app: "NIFTY V2 PRO",
    virtualOnly: true,
    realOrders: false,
    connected: !!TOKEN,
    marketOpen: marketOpen(),
    rules: RULES,
    daily: data.daily,
    openTrade: openTrade(),
    lastUpdate: live.lastUpdate,
    error: live.error
  });
});

app.get("/api/dashboard", (req, res) => {
  res.json({
    live,
    daily: data.daily,
    openTrade: openTrade(),
    trades: data.trades.slice().reverse(),
    rules: RULES,
    marketOpen: marketOpen(),
    cooldown: cooldownActive()
  });
});

// Virtual trade manually for testing
app.post("/api/paper/open", (req, res) => {
  try {
    const result = entryAllowed();

    if (result) {
      return res.status(400).json({ error: result });
    }

    const t = createTrade(req.body);

    if (!t) {
      return res.status(400).json({
        error: "Trade not created. Check Premium ₹25-₹45."
      });
    }

    res.json({ success: true, trade: t });

  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// Close virtual trade
app.post("/api/paper/close", (req, res) => {
  const t = openTrade();

  if (!t) {
    return res.status(400).json({ error: "No open trade" });
  }

  const price = Number(req.body.price);

  if (!price || price <= 0) {
    return res.status(400).json({ error: "Invalid exit price" });
  }

  closeTrade(t, price, "MANUAL VIRTUAL EXIT");

  res.json({ success: true, trade: t });
});

// Health
app.get("/health", (req, res) => {
  res.json({
    status: "running",
    virtualTrading: true,
    realOrders: false,
    time: new Date().toISOString()
  });
});

// ============================================
// PART 8 - SIMPLE PROFESSIONAL DASHBOARD
// ============================================

app.get("/", (req, res) => {
  res.send(`<!DOCTYPE html>
<html>
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>NIFTY V2 PRO</title>
<style>
*{box-sizing:border-box}
body{margin:0;background:#0b1018;color:#e7edf5;
font-family:Arial,sans-serif;padding:14px}
.container{max-width:900px;margin:auto}
.card{background:#121b27;border:1px solid #253347;
border-radius:12px;padding:15px;margin-bottom:12px}
.price{font-size:34px;font-weight:bold}
.green{color:#35d49a}
.red{color:#ff6477}
.gray{color:#9aa9bb}
.grid{display:grid;grid-template-columns:repeat(2,1fr);gap:10px}
.item{background:#0d1520;border-radius:8px;padding:12px}
.label{color:#9aa9bb;font-size:12px;margin-bottom:6px}
.value{font-size:19px;font-weight:bold}
table{width:100%;border-collapse:collapse;font-size:13px}
th,td{padding:9px;border-bottom:1px solid #273445;text-align:left}
button{padding:10px 14px;border:0;border-radius:7px;
background:#35d49a;color:#07130f;font-weight:bold}
h2{margin-top:0}
.signal{font-size:24px;font-weight:bold}
@media(max-width:500px){.grid{grid-template-columns:1fr 1fr}
.price{font-size:28px}}
</style>
</head>
<body>
<div class="container">
<div class="card">
<h2>NIFTY 50 <span class="gray">V2 PRO</span></h2>
<div id="nifty" class="price">Loading...</div>
<div id="market" class="gray">Market status...</div>
<div class="gray" id="updated"></div>
</div>

<div class="card">
<h2>Indicators</h2>
<div class="grid">
<div class="item"><div class="label">EMA 9</div><div id="ema9" class="value">--</div></div>
<div class="item"><div class="label">EMA 21</div><div id="ema21" class="value">--</div></div>
<div class="item"><div class="label">RSI 14</div><div id="rsi" class="value">--</div></div>
<div class="item"><div class="label">VWAP</div><div id="vwap" class="value">--</div></div>
</div>
</div>

<div class="card">
<h2>Signal</h2>
<div id="signal" class="signal">WAIT</div>
<div id="reason" class="gray"></div>
</div>

<div class="card">
<h2>Virtual Trade</h2>
<div id="trade">No open trade</div>
</div>

<div class="card">
<h2>Daily Summary</h2>
<div class="grid">
<div class="item"><div class="label">Trades</div><div id="trades" class="value">0</div></div>
<div class="item"><div class="label">Wins</div><div id="wins" class="value green">0</div></div>
<div class="item"><div class="label">Losses</div><div id="losses" class="value red">0</div></div>
<div class="item"><div class="label">Daily P&L</div><div id="pnl" class="value">₹0</div></div>
</div>
</div>

<div class="card">
<h2>Trade History</h2>
<div style="overflow:auto">
<table>
<thead><tr><th>Option</th><th>Entry</th><th>Exit</th><th>P&L</th><th>Status</th></tr></thead>
<tbody id="history"></tbody>
</table>
</div>
</div>

<div class="card">
<h2>V2 PRO Rules</h2>
<div class="gray">
Premium ₹25-₹45 · Late Spike 12% · Completed Candle · EMA9 Slope<br>
Initial SL -10% · +15% → SL +1% · +25% → SL +15%<br>
15-minute cooldown · Max 4 trades/day · Daily Profit Lock ₹800<br>
Virtual Trading Only — Real Orders Disabled
</div>
</div>
</div>

<script>
function fmt(x){
  return x==null?"--":Number(x).toLocaleString("en-IN",{maximumFractionDigits:2});
}

async function refresh(){
 try{
  const r=await fetch("/api/dashboard");
  const d=await r.json();
  const l=d.live||{};
  const i=l.indicators||{};

  document.getElementById("nifty").textContent=fmt(l.nifty);
  document.getElementById("market").textContent=d.marketOpen?"MARKET OPEN":"MARKET CLOSED";
  document.getElementById("updated").textContent="Updated: "+(l.lastUpdate||"--");
  document.getElementById("ema9").textContent=fmt(i.ema9);
  document.getElementById("ema21").textContent=fmt(i.ema21);
  document.getElementById("rsi").textContent=fmt(i.rsi);
  document.getElementById("vwap").textContent=fmt(i.vwap);
  document.getElementById("signal").textContent=l.signal||"WAIT";
  document.getElementById("reason").textContent=l.reason||"";
  document.getElementById("trades").textContent=d.daily.trades;
  document.getElementById("wins").textContent=d.daily.wins;
  document.getElementById("losses").textContent=d.daily.losses;
  document.getElementById("pnl").textContent="₹"+fmt(d.daily.pnl);

  const t=d.openTrade;
  document.getElementById("trade").innerHTML=t?
    "<b>"+t.symbol+"</b><br>Strike: "+fmt(t.strike)+
    "<br>Entry: ₹"+fmt(t.entry)+
    "<br>Live: ₹"+fmt(t.livePremium)+
    "<br>SL: ₹"+fmt(t.sl)+
    "<br>Target: ₹"+fmt(t.target)+
    "<br>P&L: ₹"+fmt(t.pnl)+
    "<br>Stage: "+t.stage:
    "No open trade";

  document.getElementById("history").innerHTML=
   (d.trades||[]).map(t=>
    "<tr><td>"+(t.symbol||t.side||"--")+"</td>"+
    "<td>₹"+fmt(t.entry)+"</td>"+
    "<td>"+(t.exit?"₹"+fmt(t.exit):"--")+"</td>"+
    "<td>"+(t.pnl>=0?"₹":"-₹")+fmt(Math.abs(t.pnl||0))+"</td>"+
    "<td>"+t.status+"</td></tr>"
   ).join("");

 }catch(e){
  document.getElementById("reason").textContent="Dashboard connection error";
 }
}

refresh();
setInterval(refresh,2000);
</script>
</body>
</html>`);
});
// ======================================================
// PART 8 — V2 PRO DASHBOARD HTML
// ======================================================

app.get("/", (req, res) => {
  res.send(`
<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>NIFTY V2 PRO</title>

<style>
* {
  box-sizing: border-box;
}

body {
  margin: 0;
  background: #080d16;
  color: #e5edf7;
  font-family: Arial, sans-serif;
}

header {
  padding: 18px;
  background: #111a29;
  border-bottom: 1px solid #263448;
}

h1 {
  margin: 0;
  color: #00d4ff;
  font-size: 22px;
}

.subtitle {
  color: #8494aa;
  margin-top: 6px;
  font-size: 12px;
}

.container {
  max-width: 1200px;
  margin: auto;
  padding: 15px;
}

.grid {
  display: grid;
  grid-template-columns: repeat(4, 1fr);
  gap: 12px;
}

.card {
  background: #111a29;
  border: 1px solid #243249;
  border-radius: 12px;
  padding: 16px;
  margin-bottom: 12px;
}

.label {
  color: #91a1b8;
  font-size: 12px;
  margin-bottom: 8px;
}

.value {
  font-size: 23px;
  font-weight: bold;
}

.green {
  color: #00df91;
}

.red {
  color: #ff5268;
}

.yellow {
  color: #ffd166;
}

.blue {
  color: #00d4ff;
}

.signal {
  text-align: center;
  padding: 22px;
  font-size: 28px;
  font-weight: bold;
  border-radius: 12px;
  background: #172235;
}

.section-title {
  font-size: 16px;
  margin: 0 0 14px;
  color: #00d4ff;
}

table {
  width: 100%;
  border-collapse: collapse;
  font-size: 13px;
}

th, td {
  text-align: left;
  padding: 11px 8px;
  border-bottom: 1px solid #253348;
}

th {
  color: #8ea2bd;
}

.status {
  padding: 6px 10px;
  border-radius: 6px;
  background: #172235;
  display: inline-block;
  font-size: 12px;
}

.footer {
  text-align: center;
  color: #66778e;
  font-size: 11px;
  padding: 20px;
}

@media(max-width:700px) {
  .grid {
    grid-template-columns: repeat(2, 1fr);
  }

  .value {
    font-size: 19px;
  }

  table {
    font-size: 11px;
  }
}
</style>
</head>

<body>

<header>
  <h1>NIFTY V2 PRO</h1>
  <div class="subtitle">
    AUTOMATED PAPER TRADING · UPSTOX READ-ONLY DATA
  </div>
</header>

<div class="container">

  <div class="grid">

    <div class="card">
      <div class="label">NIFTY LIVE PRICE</div>
      <div class="value blue" id="nifty">--</div>
    </div>

    <div class="card">
      <div class="label">EMA 9</div>
      <div class="value" id="ema9">--</div>
    </div>

    <div class="card">
      <div class="label">EMA 21</div>
      <div class="value" id="ema21">--</div>
    </div>

    <div class="card">
      <div class="label">VWAP</div>
      <div class="value" id="vwap">--</div>
    </div>

    <div class="card">
      <div class="label">RSI 14</div>
      <div class="value yellow" id="rsi">--</div>
    </div>

    <div class="card">
      <div class="label">MARKET STATUS</div>
      <div class="value" id="market">--</div>
    </div>

    <div class="card">
      <div class="label">TODAY TRADES</div>
      <div class="value" id="tradeCount">0</div>
    </div>

    <div class="card">
      <div class="label">TODAY P&L</div>
      <div class="value" id="dailyPnL">₹0</div>
    </div>

  </div>

  <div class="card">
    <h3 class="section-title">LIVE SIGNAL</h3>
    <div class="signal" id="signal">WAIT</div>
    <p id="signalReason" class="subtitle">Waiting for confirmation...</p>
  </div>

  <div class="card">
    <h3 class="section-title">STRATEGY STATUS</h3>
    <div class="grid">
      <div>
        <div class="label">STRATEGY A</div>
        <div class="status" id="strategyA">WAIT</div>
      </div>
      <div>
        <div class="label">STRATEGY B</div>
        <div class="status" id="strategyB">WAIT</div>
      </div>
    </div>
  </div>

  <div class="card">
    <h3 class="section-title">ACTIVE VIRTUAL TRADE</h3>

    <div class="grid">
      <div>
        <div class="label">OPTION</div>
        <div class="value" id="optionName">--</div>
      </div>

      <div>
        <div class="label">ENTRY</div>
        <div class="value" id="entry">--</div>
      </div>

      <div>
        <div class="label">LIVE PREMIUM</div>
        <div class="value" id="livePremium">--</div>
      </div>

      <div>
        <div class="label">QUANTITY</div>
        <div class="value" id="quantity">--</div>
      </div>

      <div>
        <div class="label">TARGET</div>
        <div class="value green" id="target">--</div>
      </div>

      <div>
        <div class="label">TRAILING SL</div>
        <div class="value red" id="stopLoss">--</div>
      </div>

      <div>
        <div class="label">OPEN P&L</div>
        <div class="value" id="openPnL">₹0</div>
      </div>
    </div>

    <p class="subtitle" id="tradeStatus">No active trade</p>
  </div>

  <div class="card">
    <h3 class="section-title">TRADE HISTORY</h3>

    <div style="overflow-x:auto">
      <table>
        <thead>
          <tr>
            <th>TIME</th>
            <th>OPTION</th>
            <th>ENTRY</th>
            <th>EXIT</th>
            <th>RESULT</th>
            <th>P&L</th>
            <th>STATUS</th>
          </tr>
        </thead>

        <tbody id="history">
          <tr>
            <td colspan="7">Loading trades...</td>
          </tr>
        </tbody>
      </table>
    </div>
  </div>

  <div class="footer">
    V2 PRO · PAPER TRADING ONLY · NO REAL ORDERS
  </div>

</div>

<script>

function money(value) {
  if (value === undefined || value === null || isNaN(value))
    return "--";

  return "₹" + Number(value).toFixed(2);
}

function number(value) {
  if (value === undefined || value === null || isNaN(value))
    return "--";

  return Number(value).toFixed(2);
}

function setText(id, value) {
  const el = document.getElementById(id);

  if (el) el.textContent = value;
}

function pnlColor(element, value) {
  element.classList.remove("green", "red");

  if (Number(value) > 0) element.classList.add("green");
  else if (Number(value) < 0) element.classList.add("red");
}

async function loadDashboard() {

  try {

    const response = await fetch("/api/dashboard");
    const data = await response.json();

    setText("nifty", number(data.nifty));
    setText("ema9", number(data.ema9));
    setText("ema21", number(data.ema21));
    setText("vwap", number(data.vwap));
    setText("rsi", number(data.rsi));

    setText("market", data.marketOpen ? "OPEN" : "CLOSED");

    setText("signal", data.signal || "WAIT");
    setText("signalReason", data.reason || "Waiting for signal");

    setText("strategyA", data.strategyA || "WAIT");
    setText("strategyB", data.strategyB || "WAIT");

    setText("tradeCount", data.todayTrades || 0);

    setText("dailyPnL", money(data.dailyPnL || 0));

    pnlColor(
      document.getElementById("dailyPnL"),
      data.dailyPnL || 0
    );

    const trade = data.openTrade;

    if (trade) {

      setText("optionName", trade.optionName || "--");
      setText("entry", money(trade.entry));
      setText("livePremium", money(trade.ltp));
      setText("quantity", trade.quantity || "--");
      setText("target", money(trade.target));
      setText("stopLoss", money(trade.stopLoss));
      setText("openPnL", money(trade.pnl || 0));
      setText("tradeStatus", "VIRTUAL TRADE ACTIVE");

      pnlColor(
        document.getElementById("openPnL"),
        trade.pnl || 0
      );

    } else {

      setText("optionName", "--");
      setText("entry", "--");
      setText("livePremium", "--");
      setText("quantity", "--");
      setText("target", "--");
      setText("stopLoss", "--");
      setText("openPnL", "₹0");
      setText("tradeStatus", "No active virtual trade");

    }

    const history = data.history || [];

    const tbody = document.getElementById("history");

    if (!history.length) {

      tbody.innerHTML =
        '<tr><td colspan="7">No trades yet</td></tr>';

    } else {

      tbody.innerHTML = history.map(t => {

        const pnl = Number(t.pnl || 0);

        const color = pnl >= 0 ? "green" : "red";

        return `
          <tr>
            <td>${t.time || "--"}</td>
            <td>${t.optionName || "--"}</td>
            <td>${money(t.entry)}</td>
            <td>${money(t.exit)}</td>
            <td>${t.result || "--"}</td>
            <td class="${color}">${money(pnl)}</td>
            <td>${t.status || "--"}</td>
          </tr>
        `;

      }).join("");

    }

  } catch (error) {

    setText("signal", "CONNECTION ERROR");
    setText("signalReason", "Dashboard API unavailable");

  }

}

loadDashboard();

setInterval(loadDashboard, 5000);

</script>

</body>
</html>
`);
});

// ======================================================
// END PART 8
// ======================================================
// ============================================
// PART 9 - AUTOMATIC MARKET DATA CYCLE
// ============================================

async function marketCycle() {
  resetDaily();

  try {
    const nifty = await getNiftyQuote();
    const candles = await getNiftyCandles();

    live.nifty = nifty;

    if (candles.length >= 22) {
      live.indicators = indicators(candles);

      const s = signalFor(live.indicators);

      live.signal = s.signal;
      live.reason = s.reason;
    } else {
      live.signal = "WAIT";
      live.reason = "Need at least 22 candles";
    }

    live.lastUpdate = timeIST();
    live.error = null;

    // Open virtual trade monitoring
    const t = openTrade();

    if (t && t.instrumentKey) {
      const quoteURL =
        "https://api.upstox.com/v2/market-quote/ltp" +
        "?instrument_key=" +
        encodeURIComponent(t.instrumentKey);

      const q = await upstox(quoteURL);

      const item = q.data?.[t.instrumentKey];

      if (item && item.last_price) {
        updateOpenTrade(Number(item.last_price));
      }
    }

  } catch (err) {
    live.error = err.message;
    console.error("Market cycle error:", err.message);
  }
}

// Start automatic cycle
setInterval(marketCycle, POLL_MS);

// Initial update
marketCycle();

// ============================================
// SERVER START
// ============================================

app.listen(PORT, () => {
  console.log("================================");
  console.log("NIFTY V2 PRO SERVER STARTED");
  console.log("Port:", PORT);
  console.log("Virtual Trading: ENABLED");
  console.log("Real Order Placement: DISABLED");
  console.log("================================");
});
