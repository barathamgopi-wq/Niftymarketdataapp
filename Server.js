'use strict';
// NIFTY V2 PRO - read-only Upstox market data + virtual/paper trades only
const express = require('express');
const fs = require('fs');
const path = require('path');
const app = express();
app.use(express.json({limit:'100kb'}));
const PORT = Number(process.env.PORT || 3000);
const TOKEN = process.env.UPSTOX_ACCESS_TOKEN || '';
const NIFTY_KEY = 'NSE_INDEX|Nifty 50';
const DATA_DIR = process.env.DATA_DIR || '/data';
const FILE = path.join(DATA_DIR, 'v2pro-data.json');
const RULES = {premiumMin:25,premiumMax:45,lateSpikePercent:12,initialSLPercent:10,trigger1:15,lock1:1,trigger2:25,lock2:15,cooldownMinutes:15,maxTrades:4,dailyProfitLimit:800,requiredWins:2,targetPercent:30,quantity:65};

try { fs.mkdirSync(DATA_DIR,{recursive:true}); } catch(e) { console.warn('Data directory unavailable, using ./data:',e.message); }

const fallbackFile=path.join('./data','v2pro-data.json');

function load(){
  for(const f of [FILE,fallbackFile]) {
    try{
      if(fs.existsSync(f)) return JSON.parse(fs.readFileSync(f,'utf8'));
    }catch(e){console.warn('Storage read:',e.message);}
  }
  return {trades:[],daily:{date:'',trades:0,wins:0,losses:0,pnl:0,locked:false,cooldownUntil:null}};
}

let data=load();

function save(){
  try{
    fs.mkdirSync(path.dirname(FILE),{recursive:true});
    fs.writeFileSync(FILE,JSON.stringify(data,null,2));
    return;
  }catch(e){console.error('Primary storage write:',e.message);}
  try{
    fs.mkdirSync('./data',{recursive:true});
    fs.writeFileSync(fallbackFile,JSON.stringify(data,null,2));
  }catch(e){console.error('Fallback storage write:',e.message);}
}

const live={
  nifty:null,
  indicators:{ema9:null,ema21:null,vwap:null,rsi:null},
  signal:'WAIT',
  reason:'Starting; waiting for market data',
  lastUpdate:null,
  error:null
};

function istDate(){
  return new Intl.DateTimeFormat('en-CA',{
    timeZone:'Asia/Kolkata',
    year:'numeric',month:'2-digit',day:'2-digit'
  }).format(new Date());
}

function istTime(){
  return new Intl.DateTimeFormat('en-GB',{
    timeZone:'Asia/Kolkata',
    hour:'2-digit',minute:'2-digit',second:'2-digit',
    hour12:false
  }).format(new Date());
}

function marketOpen(){
  const d=new Date(new Date().toLocaleString('en-US',{timeZone:'Asia/Kolkata'})).getDay();
  const t=istTime().slice(0,5);
  return d>0&&d<6&&t>='09:15'&&t<'15:30';
}

function resetDaily(){
  const today=istDate();
  if(data.daily.date!==today){
    data.daily={
      date:today,trades:0,wins:0,losses:0,
      pnl:0,locked:false,cooldownUntil:null
    };
    save();
  }
}

function openTrade(){
  return data.trades.find(t=>t.status==='OPEN')||null;
}

function cooldownActive(){
  return data.daily.cooldownUntil&&Date.now()<Date.parse(data.daily.cooldownUntil);
}

function entryAllowed(){
  resetDaily();
  if(!marketOpen())return 'Market closed';
  if(data.daily.locked)return 'Daily limit lock';
  if(cooldownActive())return '15-minute cooldown active';
  if(data.daily.trades>=RULES.maxTrades)return 'Maximum daily trades reached';
  if(data.daily.wins>=RULES.requiredWins&&data.daily.pnl>=RULES.dailyProfitLimit){
    data.daily.locked=true;
    save();
    return 'Daily profit lock';
  }
  if(openTrade())return 'A virtual trade is already open';
  return null;
}

async function upstox(url){
  if(!TOKEN)throw new Error('UPSTOX_ACCESS_TOKEN is not set');
  const r=await fetch(url,{
    headers:{
      Authorization:`Bearer ${TOKEN}`,
      Accept:'application/json'
    }
  });
  const j=await r.json().catch(()=>({}));
  if(!r.ok)throw new Error(`Upstox ${r.status}: ${j.message||j.errors?.[0]?.message||'request failed'}`);
  return j;
}

function ema(vals,p){
  if(vals.length<p)return null;
  let e=vals.slice(0,p).reduce((a,b)=>a+b,0)/p;
  const k=2/(p+1);
  for(let i=p;i<vals.length;i++)e=(vals[i]-e)*k+e;
  return e;
}

function rsi(vals,p=14){
  if(vals.length<=p)return null;
  let gain=0,loss=0;
  for(let i=1;i<=p;i++){
    const d=vals[i]-vals[i-1];
    if(d>0)gain+=d;
    else loss-=d;
  }
  let ag=gain/p,al=loss/p;
  for(let i=p+1;i<vals.length;i++){
    const d=vals[i]-vals[i-1];
    ag=(ag*(p-1)+Math.max(0,d))/p;
    al=(al*(p-1)+Math.max(0,-d))/p;
  }
  if(!al)return 100;
  return 100-100/(1+ag/al);
}

// VWAP with volume; if volume missing, approximate using typical price average
function indicators(c){
  const closes=c.map(x=>x.close);
  const e9=ema(closes,9);
  const e21=ema(closes,21);
  const r=rsi(closes,14);
  let pv=0,vol=0,typicalSum=0,count=0;

  for(const x of c){
    const typical=(x.high+x.low+x.close)/3;
    const v=Number(x.volume||0);
    if(v>0){
      pv+=typical*v;
      vol+=v;
    }
    typicalSum+=typical;
    count++;
  }

  const vwap=vol>0?pv/vol:(count?typicalSum/count:null);

  return {
    ema9:e9,
    ema21:e21,
    rsi:r,
    vwap,
    vwapApprox:vol===0
  };
}

function signal(i,price){
  if(!i||i.ema9==null||i.ema21==null||i.vwap==null||i.rsi==null)
    return {signal:'WAIT',reason:'Insufficient completed 5-minute candles'};

  if(price>i.ema9&&i.ema9>i.ema21&&price>i.vwap&&i.rsi>=55&&i.rsi<=70)
    return {signal:'BUY CE',reason:'Price above EMA9/EMA21 and VWAP; RSI 55–70'};

  if(price<i.ema9&&i.ema9<i.ema21&&price<i.vwap&&i.rsi>=30&&i.rsi<=45)
    return {signal:'BUY PE',reason:'Price below EMA9/EMA21 and VWAP; RSI 30–45'};

  return {signal:'WAIT',reason:'Indicator confluence not met'};
}
async function marketCycle(){
  resetDaily();
  if(!TOKEN){
    live.error='Upstox token missing';
    live.reason=live.error;
    return;
  }

  try{
    const q=await upstox(
      'https://api.upstox.com/v2/market-quote/ltp?instrument_key='+encodeURIComponent(NIFTY_KEY)
    );
    const qd=q.data||{};
    const quote=qd[NIFTY_KEY]||Object.values(qd)[0];
    live.nifty=quote?.last_price??null;

    const now=new Date();
    const from=new Date(now.getTime()-7*86400000);

    const url='https://api.upstox.com/v3/historical-candle/'+
      encodeURIComponent(NIFTY_KEY)+'/minutes/5/'+
      now.toISOString().slice(0,10)+'/'+from.toISOString().slice(0,10);

    const cdata=await upstox(url);
    let rows=cdata.data?.candles||[];

    let candles=rows.map(a=>({
      timestamp:a[0],
      open:+a[1],
      high:+a[2],
      low:+a[3],
      close:+a[4],
      volume:+a[5]||0
    })).filter(x=>[x.open,x.high,x.low,x.close].every(Number.isFinite));

    // Exclude latest 5-minute candle unless completed
    const cutoff=Date.now()-5*60*1000;
    candles=candles.filter(x=>Date.parse(x.timestamp)<cutoff);

    if(candles.length>=22){
      live.indicators=indicators(candles);
      const s=signal(live.indicators,live.nifty);
      live.signal=s.signal;
      live.reason=s.reason;
    }else{
      live.signal='WAIT';
      live.reason=`Waiting for 22 completed candles (received ${candles.length})`;
    }

    live.lastUpdate=istTime();
    live.error=null;

    const t=openTrade();
    if(t&&t.instrumentKey){
      const oq=await upstox(
        'https://api.upstox.com/v2/market-quote/ltp?instrument_key='+encodeURIComponent(t.instrumentKey)
      );
      const item=(oq.data||{})[t.instrumentKey]||Object.values(oq.data||{})[0];
      if(item?.last_price)updateTrade(+item.last_price);
    }

  }catch(e){
    live.error=e.message;
    live.reason=e.message;
    console.error('Cycle error:',e.message);
  }
}

function updateTrade(price){
  const t=openTrade();
  if(!t)return;

  t.livePremium=price;
  t.pnl=Number(((price-t.entry)*t.qty).toFixed(2));
  t.peak=Math.max(t.peak||t.entry,price);

  const prof=(t.peak-t.entry)/t.entry*100;

  if(prof>=15)t.sl=Math.max(t.sl,t.entry*1.01);
  if(prof>=25)t.sl=Math.max(t.sl,t.entry*1.15,t.peak-t.entry*0.10);

  t.sl=+t.sl.toFixed(2);

  if(price<=t.sl)closeTrade(t,price,'TRAILING STOP LOSS');
  else if(price>=t.target)closeTrade(t,price,'TARGET HIT');

  save();
}

function closeTrade(t,price,reason){
  if(!t||t.status!=='OPEN')return;

  const pnl=+((price-t.entry)*t.qty).toFixed(2);
  t.exit=price;
  t.exitTime=new Date().toISOString();
  t.pnl=pnl;
  t.result=pnl>0?'WIN':'LOSS';
  t.status='CLOSED';
  t.reason=reason;

  data.daily.pnl=+(data.daily.pnl+pnl).toFixed(2);
  if(pnl>0)data.daily.wins++;
  else data.daily.losses++;

  if(reason==='TRAILING STOP LOSS')
    data.daily.cooldownUntil=new Date(Date.now()+RULES.cooldownMinutes*60000).toISOString();

  if(data.daily.wins>=RULES.requiredWins&&data.daily.pnl>=RULES.dailyProfitLimit)
    data.daily.locked=true;

  if(data.daily.trades>=RULES.maxTrades)
    data.daily.locked=true;

  save();
}

function createTrade(body){
  const blocked=entryAllowed();
  if(blocked)throw new Error(blocked);

  const entry=Number(body.entry);
  const qty=Number(body.qty||RULES.quantity);
  const instrumentKey=String(body.instrumentKey||'').trim();
  const symbol=String(body.symbol||'').trim();
  const side=String(body.side||'').toUpperCase();

  if(!entry||entry<RULES.premiumMin||entry>RULES.premiumMax)
    throw new Error('Premium must be ₹25–₹45');

  if(!qty||qty<=0)throw new Error('Quantity must be positive');
  if(!instrumentKey)throw new Error('Option instrument key is required to monitor live premium');
  if(!['CE','PE'].includes(side))throw new Error('Side must be CE or PE');

  const t={
    id:'PAPER-'+Date.now(),
    strategy:body.strategy||'V2PRO',
    side,
    symbol:symbol||('NIFTY '+side),
    instrumentKey,
    entryTime:new Date().toISOString(),
    entry,
    livePremium:entry,
    qty,
    sl:+(entry*.9).toFixed(2),
    initialSL:+(entry*.9).toFixed(2),
    target:+(entry*(1+RULES.targetPercent/100)).toFixed(2),
    peak:entry,
    stage:0,
    pnl:0,
    status:'OPEN'
  };

  data.trades.push(t);
  data.daily.trades++;
  save();
  return t;
}

function dashboard(){
  const t=openTrade();

  return {
    nifty:live.nifty,
    ema9:live.indicators.ema9,
    ema21:live.indicators.ema21,
    vwap:live.indicators.vwap,
    vwapApprox:live.indicators.vwapApprox||false,
    rsi:live.indicators.rsi,
    marketOpen:marketOpen(),
    signal:live.signal,
    reason:live.reason,
    strategyA:live.signal,
    strategyB:'VIRTUAL ONLY / MANUAL OPTION',
    todayTrades:data.daily.trades,
    dailyPnL:data.daily.pnl,

    openTrade:t?{
      optionName:t.symbol,
      entry:t.entry,
      ltp:t.livePremium,
      quantity:t.qty,
      target:t.target,
      stopLoss:t.sl,
      pnl:t.pnl,
      stage:t.stage||0,
      strike:t.strike||null
    }:null,

    history:data.trades.slice().reverse().map(x=>({
      time:x.exitTime||x.entryTime,
      optionName:x.symbol,
      entry:x.entry,
      exit:x.exit,
      result:x.result||x.reason||'--',
      pnl:x.pnl||0,
      status:x.status
    })),

    daily:data.daily,
    lastUpdate:live.lastUpdate,
    error:live.error,
    virtualOnly:true,
    realOrders:false,
    rules:RULES
  };
}
app.get('/',(req,res)=>res.send(`<!doctype html>
<html>
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>NIFTY V2 PRO</title>
<style>
*{box-sizing:border-box}
body{margin:0;background:#080d16;color:#e5edf7;font-family:Arial;padding:12px}
main{max-width:1000px;margin:auto}
header,.card{background:#111a29;border:1px solid #243249;border-radius:12px;padding:15px;margin-bottom:12px}
h1,h2{margin:0 0 12px;color:#00d4ff}
small,.muted{color:#8ea2bd}
.grid{display:grid;grid-template-columns:repeat(4,1fr);gap:10px}
.tile{background:#0b1421;border-radius:9px;padding:12px}
.label{color:#91a1b8;font-size:12px}
.value{font-size:20px;font-weight:bold;margin-top:5px}
.signal{text-align:center;font-size:26px;font-weight:bold;padding:18px;background:#172235;border-radius:10px}
.green{color:#00df91}
.red{color:#ff5268}
table{width:100%;border-collapse:collapse;font-size:12px}
td,th{text-align:left;padding:8px;border-bottom:1px solid #253348}
input,button{padding:10px;border-radius:7px;border:1px solid #32445c;background:#0b1421;color:#e7edf5}
button{background:#00d4a0;color:#06140f;font-weight:bold;cursor:pointer}
.form{display:flex;flex-wrap:wrap;gap:8px}
@media(max-width:600px){.grid{grid-template-columns:repeat(2,1fr)}}
</style>
</head>
<body>
<main>

<header>
<h1>NIFTY V2 PRO</h1>
<small>Upstox read-only · Virtual trading only · Real orders disabled</small>
</header>

<div class="card">
<div class="grid">
<div class="tile"><div class="label">NIFTY LTP</div><div id="nifty" class="value">--</div></div>
<div class="tile"><div class="label">EMA 9</div><div id="ema9" class="value">--</div></div>
<div class="tile"><div class="label">EMA 21</div><div id="ema21" class="value">--</div></div>
<div class="tile"><div class="label">VWAP / TP AVG*</div><div id="vwap" class="value">--</div></div>
<div class="tile"><div class="label">RSI14</div><div id="rsi" class="value">--</div></div>
<div class="tile"><div class="label">Market</div><div id="market" class="value">--</div></div>
<div class="tile"><div class="label">Trades today</div><div id="tradeCount" class="value">0</div></div>
<div class="tile"><div class="label">Daily P&L</div><div id="dailyPnL" class="value">₹0</div></div>
</div>
</div>

<div class="card">
<h2>Signal</h2>
<div id="signal" class="signal">WAIT</div>
<p id="reason" class="muted">Loading…</p>
<small id="updated"></small>
</div>

<div class="card">
<h2>Open virtual trade</h2>
<div id="activeTrade" class="muted">No open paper trade</div>
<hr>
<h2>Manual virtual entry (option LTP)</h2>
<p class="muted">Only ₹25–₹45 option premium. Enter the Upstox option instrument key. No actual order is placed.</p>

<form id="entryForm" class="form">
<input name="side" placeholder="CE or PE" required>
<input name="symbol" placeholder="Option symbol">
<input name="instrumentKey" placeholder="Upstox instrument key" required>
<input name="entry" type="number" step="0.01" placeholder="Entry premium" required>
<input name="qty" type="number" placeholder="Qty (default 65)">
<button type="submit">Open paper trade</button>
</form>
<p id="formMsg" class="muted"></p>
</div>

<div class="card">
<h2>Trade history</h2>
<div style="overflow:auto">
<table>
<thead>
<tr>
<th>Time</th><th>Option</th><th>Entry</th><th>Exit</th>
<th>Result</th><th>P&L</th><th>Status</th>
</tr>
</thead>
<tbody id="history"></tbody>
</table>
</div>
</div>

<div class="card muted">
* NIFTY index candles may not include volume; in that case VWAP display is an average typical-price proxy, not true volume-weighted VWAP.
Premium ₹25–₹45 · Late spike filter 12% (scanner not currently wired) · Initial SL −10% · +15% locks +1% · +25% locks +15% · Cooldown 15m after SL · Max 4 trades/day · ₹800 daily lock after 2 wins.
<b>Paper only.</b>
</div>

</main>

<script>
const fmt=n=>n==null?'--':Number(n).toLocaleString('en-IN',{maximumFractionDigits:2});

async function refresh(){
  try{
    let r=await fetch('/api/dashboard',{cache:'no-store'});
    if(!r.ok)throw new Error('API HTTP '+r.status);
    let d=await r.json();
    if(!d||typeof d!=='object')throw new Error('Invalid dashboard JSON');

    for(let [id,v] of Object.entries({
      nifty:fmt(d.nifty),
      ema9:fmt(d.ema9),
      ema21:fmt(d.ema21),
      vwap:fmt(d.vwap)+(d.vwapApprox?' (approx)':''),
      rsi:fmt(d.rsi),
      market:d.marketOpen?'OPEN':'CLOSED',
      tradeCount:d.todayTrades,
      dailyPnL:'₹'+fmt(d.dailyPnL),
      signal:d.signal||'WAIT',
      reason:d.reason||'',
      updated:'Updated '+(d.lastUpdate||'--')
    })){
      document.getElementById(id).textContent=v;
    }

    let t=d.openTrade;
    document.getElementById('activeTrade').innerHTML=t?
      (t.optionName+'<br>Entry ₹'+fmt(t.entry)+' | Live ₹'+fmt(t.ltp)+' | Qty '+t.quantity+
      '<br>SL ₹'+fmt(t.stopLoss)+' | Target ₹'+fmt(t.target)+
      '<br>Open P&L ₹'+fmt(t.pnl)):
      'No open paper trade';

    document.getElementById('history').innerHTML=(d.history||[]).map(x=>
      '<tr><td>'+(x.time||'--')+'</td><td>'+(x.optionName||'--')+
      '</td><td>'+fmt(x.entry)+'</td><td>'+fmt(x.exit)+'</td>'+
      '<td>'+(x.result||'--')+'</td><td>'+fmt(x.pnl)+'</td>'+
      '<td>'+x.status+'</td></tr>'
    ).join('')||'<tr><td colspan="7">No trades yet</td></tr>';

  }catch(e){
    console.error('Dashboard refresh error:',e);
    document.getElementById('reason').textContent='Dashboard error: '+(e.message||String(e));
  }
}

document.getElementById('entryForm').onsubmit=async e=>{
  e.preventDefault();
  let b=Object.fromEntries(new FormData(e.target));
  b.entry=Number(b.entry);
  b.qty=b.qty?Number(b.qty):65;

  let m=document.getElementById('formMsg');
  try{
    let r=await fetch('/api/paper/open',{
      method:'POST',
      headers:{'Content-Type':'application/json'},
      body:JSON.stringify(b)
    });
    let j=await r.json();
    m.textContent=r.ok?'Paper trade opened and saved':(j.error||'Failed');
    if(r.ok)e.target.reset();
    refresh();
  }catch(err){
    m.textContent=err.message;
  }
};

refresh();
setInterval(refresh,5000);
</script>
</body>
</html>`));

app.get('/api/dashboard',(req,res)=>res.json(dashboard()));

app.get('/api/status',(req,res)=>res.json({
  app:'NIFTY V2 PRO',
  virtualOnly:true,
  realOrders:false,
  connected:!!TOKEN,
  marketOpen:marketOpen(),
  lastUpdate:live.lastUpdate,
  error:live.error,
  rules:RULES,
  daily:data.daily,
  openTrade:openTrade()
}));

app.get('/health',(req,res)=>res.json({
  status:'running',
  virtualTrading:true,
  realOrders:false,
  time:new Date().toISOString()
}));

app.post('/api/paper/open',(req,res)=>{
  try{
    res.json({success:true,trade:createTrade(req.body||{})});
  }catch(e){
    res.status(400).json({error:e.message});
  }
});

app.post('/api/paper/close',(req,res)=>{
  const t=openTrade();
  if(!t)return res.status(400).json({error:'No open paper trade'});
  const p=Number(req.body.price);
  if(!p||p<=0)return res.status(400).json({error:'Invalid exit price'});
  closeTrade(t,p,'MANUAL VIRTUAL EXIT');
  res.json({success:true,trade:t});
});

app.listen(PORT,()=>console.log(
  `NIFTY V2 PRO listening on ${PORT} | PAPER ONLY | real orders disabled`
));

marketCycle();
setInterval(marketCycle,10000);
