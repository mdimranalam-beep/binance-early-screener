import { readFile, writeFile } from "node:fs/promises";

const UNIVERSE = ["BTC","ETH","SOL","BNB","XRP","DOGE","ADA","LINK","AVAX","SUI"];
const INTERVAL_MS = 15 * 60 * 1000;
const HORIZON_MINUTES = 15;
const STATE_PATH = ".sideways-state.json";
const MIN_RANGE_CANDLES = 30;
const COOLDOWN_MS = 30 * 60 * 1000;
const sleep = ms => new Promise(r => setTimeout(r, ms));

async function json(url) {
  const res = await fetch(url, { headers: { Accept: "application/json", "User-Agent": "sideways-market-predictor/1.0" }, signal: AbortSignal.timeout(18000) });
  if (!res.ok) throw new Error("HTTP " + res.status + " for " + url);
  return res.json();
}
function mean(a) { return a.length ? a.reduce((s,x)=>s+x,0)/a.length : 0; }
function clamp(x,a,b) { return Math.max(a,Math.min(b,x)); }
function percentileRank(values, value) {
  if (!values.length) return 0.5;
  return values.filter(x=>x<=value).length/values.length;
}
function rsi(closes, n=14) {
  if (closes.length<n+1) return 50;
  let gains=0, losses=0;
  for(let i=closes.length-n;i<closes.length;i++){const d=closes[i]-closes[i-1]; if(d>0) gains+=d; else losses-=d;}
  if(losses===0) return 100;
  const rs=(gains/n)/(losses/n);
  return 100-100/(1+rs);
}
function atr(candles,n=14) {
  const tr=[];
  for(let i=1;i<candles.length;i++){const c=candles[i],p=candles[i-1];tr.push(Math.max(c.h-c.l,Math.abs(c.h-p.c),Math.abs(c.l-p.c)));}
  return mean(tr.slice(-n));
}
function normaliseCandle(c) {
  const vals=[c.t,c.o,c.h,c.l,c.c,c.v];
  if(!vals.every(Number.isFinite)||c.o<=0||c.h<=0||c.l<=0||c.c<=0||c.v<0||c.h<Math.max(c.o,c.c,c.l)||c.l>Math.min(c.o,c.c,c.h)) return null;
  return c;
}
function analyse(candles, extra={}) {
  const now=Date.now();
  const closed=candles.filter(c=>c.t+INTERVAL_MS<=now).map(normaliseCandle).filter(Boolean);
  if(closed.length<MIN_RANGE_CANDLES) return {status:"DATA_WAIT",reason:"Insufficient closed 15m candles"};
  if(now-(closed.at(-1).t+INTERVAL_MS)>INTERVAL_MS*2) return {status:"DATA_WAIT",reason:"Stale candle data"};
  const last=closed.at(-1), prev=closed.at(-2), recent=closed.slice(-20), prior=closed.slice(-40,-20);
  const highs=recent.map(x=>x.h), lows=recent.map(x=>x.l);
  const rangeHigh=Math.max(...highs), rangeLow=Math.min(...lows), range=rangeHigh-rangeLow;
  const a=atr(closed,14);
  if(!(range>0&&a>0)) return {status:"DATA_WAIT",reason:"Invalid range or ATR"};
  const location=clamp((last.c-rangeLow)/range,0,1);
  const path=recent.slice(1).reduce((s,c,i)=>s+Math.abs(c.c-recent[i].c),0);
  const efficiency=path>0?Math.abs(last.c-recent[0].c)/path:0;
  const rangePct=range/last.c*100;
  const priorRange=prior.length?Math.max(...prior.map(x=>x.h))-Math.min(...prior.map(x=>x.l)):range;
  const compression=priorRange>0?clamp(1-range/priorRange,-1,1):0;
  const isRange=efficiency<0.38 && location>0.03 && location<0.97 && rangePct<Math.max(3.5,(a/last.c)*100*9);
  if(!isRange) return {status:"NOT_RANGE",reason:"Market is trending, breaking out, or range is unclear",rangeHigh,rangeLow,location,efficiency};
  const body=last.c-last.o, candleRange=Math.max(last.h-last.l,1e-12);
  const lowerWick=Math.min(last.o,last.c)-last.l, upperWick=last.h-Math.max(last.o,last.c);
  const volBase=mean(closed.slice(-21,-1).map(x=>x.v));
  const volRatio=volBase>0?last.v/volBase:1;
  const signedPressure=mean(recent.map(x=>((x.c-x.o)/Math.max(x.h-x.l,1e-12))*x.v))/(mean(recent.map(x=>x.v))||1);
  const momentum=(last.c-closed.at(-4).c)/closed.at(-4).c*100;
  const rs=rsi(closed.map(x=>x.c));
  const lowerReject=lowerWick/candleRange, upperReject=upperWick/candleRange;
  const midpoint=(rangeHigh+rangeLow)/2;
  const atrRoomUp=(rangeHigh-last.c)/a, atrRoomDown=(last.c-rangeLow)/a;
  let score=0;
  const factors={};
  factors.rangeLocation=clamp((0.5-location)*70,-35,35);
  factors.wickRejection=clamp((lowerReject-upperReject)*35,-18,18);
  factors.volumePressure=clamp(signedPressure*22,-18,18);
  factors.momentum=clamp(momentum*95,-15,15);
  factors.rsi=clamp((50-rs)*0.55,-12,12);
  factors.volumeConfirmation=clamp((volRatio-1)*5,-3,5)*Math.sign(factors.rangeLocation+factors.wickRejection+factors.volumePressure+factors.momentum);
  factors.compression=clamp(compression*5,-4,4)*Math.sign(factors.rangeLocation+factors.wickRejection+factors.volumePressure);
  factors.positioning=0;
  score=Object.values(factors).reduce((s,x)=>s+x,0);
  // Penalise a direction when the available room to the relevant range edge is small.
  if(score>0 && atrRoomUp<0.45) score*=0.55;
  if(score<0 && atrRoomDown<0.45) score*=0.55;
  score=clamp(score,-100,100);
  const direction=Math.abs(score)<12?"NEUTRAL":score>0?"UP":"DOWN";
  const strength=Math.abs(score);
  const likelihood=clamp(50+strength*0.42,50,88);
  const confidence=clamp(35+strength*0.58+(isRange?8:0),35,90);
  const expectedMoveAtr=clamp((score/100)*0.65,-0.65,0.65);
  return {
    status:"RANGE",direction,score:Math.round(score),
    directionalLikelihood:Math.round(likelihood),confidence:Math.round(confidence),
    close:last.c,rangeHigh,rangeLow,midpoint,rangeLocationPct:Math.round(location*100),
    atr:a,expectedMoveAtr:Number(expectedMoveAtr.toFixed(2)),
    target:clamp(last.c+expectedMoveAtr*a,rangeLow,rangeHigh),
    roomUpAtr:Number(atrRoomUp.toFixed(2)),roomDownAtr:Number(atrRoomDown.toFixed(2)),
    rsi:Number(rs.toFixed(1)),volumeRatio:Number(volRatio.toFixed(2)),
    momentumPct:Number(momentum.toFixed(3)),efficiency:Number(efficiency.toFixed(2)),
    factors:Object.fromEntries(Object.entries(factors).map(([k,v])=>[k,Number(v.toFixed(1))])),
    reason:"Range mean-reversion + candle pressure + momentum; estimate is heuristic, not calibrated probability"
  };
}
async function binanceSymbols() {
  const [info,tickers]=await Promise.all([
    json("https://fapi.binance.com/fapi/v1/exchangeInfo"),
    json("https://fapi.binance.com/fapi/v1/ticker/24hr")
  ]);
  const live=new Set(info.symbols.filter(s=>s.status==="TRADING"&&s.contractType==="PERPETUAL"&&s.quoteAsset==="USDT").map(s=>s.symbol));
  const bySymbol=new Map(tickers.filter(t=>live.has(t.symbol)).map(t=>[t.symbol,t]));
  return UNIVERSE.filter(base=>bySymbol.has(base+"USDT")).map(base=>({base,symbol:base+"USDT",turnover:Number(bySymbol.get(base+"USDT").quoteVolume||0)}));
}
async function binanceCandles(symbol) {
  const rows=await json("https://fapi.binance.com/fapi/v1/klines?symbol="+symbol+"&interval=15m&limit=100");
  return rows.map(r=>({t:Number(r[0]),o:Number(r[1]),h:Number(r[2]),l:Number(r[3]),c:Number(r[4]),v:Number(r[7]),takerBuy:Number(r[10])}));
}
async function deltaUniverse() {
  const products=[];
  let after=null;
  for(let page=0;page<20;page++){
    const qs=new URLSearchParams({contract_types:"perpetual_futures",states:"live",page_size:"100"});
    if(after) qs.set("after",after);
    const data=await json("https://api.india.delta.exchange/v2/products?"+qs.toString());
    if(Array.isArray(data.result)) products.push(...data.result);
    const next=data.meta?.after;
    if(!next||next===after||!data.result?.length) break;
    after=next;
  }
  const tickersData=await json("https://api.india.delta.exchange/v2/tickers?contract_types=perpetual_futures");
  const tickers=Array.isArray(tickersData.result)?tickersData.result:[];
  const bySymbol=new Map(tickers.map(t=>[t.symbol,t]));
  const found=[];
  for(const p of products){
    if(p.state!=="live"||p.contract_type!=="perpetual_futures") continue;
    // Delta perpetual symbols commonly use BASEUSD.
    const symbol=String(p.symbol||"").toUpperCase();
    const base=UNIVERSE.find(x=>symbol===x+"USD"||symbol===x+"USDT"||symbol.startsWith(x+"-"));
    if(!base) continue;
    const t=bySymbol.get(p.symbol);
    if(!t) continue;
    found.push({base,symbol:p.symbol,turnover:Number(t.turnover_usd??t.turnover??0)});
  }
  const unique=new Map();
  for(const x of found) if(!unique.has(x.base)||x.turnover>unique.get(x.base).turnover) unique.set(x.base,x);
  return [...unique.values()].sort((a,b)=>UNIVERSE.indexOf(a.base)-UNIVERSE.indexOf(b.base));
}
async function deltaCandles(symbol) {
  const end=Math.floor(Date.now()/1000), start=end-100*15*60;
  const u="https://api.india.delta.exchange/v2/history/candles?resolution=15m&symbol="+encodeURIComponent(symbol)+"&start="+start+"&end="+end;
  const data=await json(u);
  if(!Array.isArray(data.result)) throw new Error("Unexpected Delta candle response");
  return data.result.map(c=>({t:Number(c.time)*1000,o:Number(c.open),h:Number(c.high),l:Number(c.low),c:Number(c.close),v:Number(c.volume||0)})).sort((a,b)=>a.t-b.t);
}
async function safeScan(exchange,items,candleFn) {
  const out=[];
  for(const item of items){
    try{const candles=await candleFn(item.symbol);out.push({exchange,base:item.base,symbol:item.symbol,...analyse(candles)});}
    catch(e){out.push({exchange,base:item.base,symbol:item.symbol,status:"DATA_WAIT",reason:e.message});}
    await sleep(100);
  }
  return out;
}
function compare(binance,delta) {
  const map=new Map();
  for(const x of [...binance,...delta]){if(!map.has(x.base))map.set(x.base,{});map.get(x.base)[x.exchange]=x;}
  return [...map.entries()].map(([base,x])=>{
    const a=x.BINANCE,b=x.DELTA;
    const valid=[a,b].filter(v=>v&&v.status==="RANGE"&&v.direction!=="NEUTRAL");
    let agreement="INSUFFICIENT DATA";
    if(a?.status==="RANGE"&&b?.status==="RANGE"){
      agreement=a.direction===b.direction&&a.direction!=="NEUTRAL"?"AGREE "+a.direction:
        a.direction==="NEUTRAL"||b.direction==="NEUTRAL"?"MIXED / NEUTRAL":"DISAGREE";
    }
    return {base,binance:a,delta:b,agreement,consensus:valid.length===2&&a.direction===b.direction?a.direction:"NO CONSENSUS"};
  });
}
async function loadState(){try{return JSON.parse(await readFile(STATE_PATH,"utf8"));}catch{return {alerts:{}};}}
async function saveState(s){await writeFile(STATE_PATH,JSON.stringify(s,null,2)+"\n");}
async function notify(body){
  const topic=process.env.NTFY_TOPIC;
  if(!topic){console.log("NTFY_TOPIC not configured; notifications skipped.");return;}
  const r=await fetch("https://ntfy.sh/"+encodeURIComponent(topic),{method:"POST",headers:{"Title":"Sideways Market Predictor","Priority":"default","Tags":"chart_with_upwards_trend","Content-Type":"text/plain; charset=utf-8"},body});
  if(!r.ok)throw new Error("ntfy failed: "+r.status);
}
function format(x){
  const a=x.binance,b=x.delta;
  const fmt=v=>!v?"missing":v.status!=="RANGE"?v.status:v.direction+" | score "+v.score+" | confidence "+v.confidence+"% | price "+v.close;
  return x.base+"\nBinance: "+fmt(a)+"\nDelta: "+fmt(b)+"\nCross-exchange: "+x.agreement+"\nConsensus: "+x.consensus;
}
async function main(){
  console.log("Starting dual-exchange sideways-market predictor; 15m horizon.");
  const [buResult,duResult]=await Promise.allSettled([binanceSymbols(),deltaUniverse()]);
  const bu=buResult.status==="fulfilled"?buResult.value:[];
  const du=duResult.status==="fulfilled"?duResult.value:[];
  if(buResult.status==="rejected") console.error("BINANCE universe unavailable:",buResult.reason?.message||buResult.reason);
  if(duResult.status==="rejected") console.error("DELTA universe unavailable:",duResult.reason?.message||duResult.reason);
  console.log("Universe coverage: Binance "+bu.length+"/10; Delta "+du.length+"/10.");
  const [br,dr]=await Promise.all([
    safeScan("BINANCE",bu,binanceCandles),
    safeScan("DELTA",du,deltaCandles)
  ]);
  console.log("Successful market-data scans: Binance "+br.filter(x=>x.status!=="DATA_WAIT").length+"/"+bu.length+"; Delta "+dr.filter(x=>x.status!=="DATA_WAIT").length+"/"+du.length+".");
  if(br.length<7||dr.length<5){
    console.log("DUAL-EXCHANGE CONSENSUS DISABLED: both venues need sufficient fresh data. No cross-exchange alerts will be sent.");
    console.log(JSON.stringify({binance:br.map(x=>({base:x.base,status:x.status,reason:x.reason})),delta:dr.map(x=>({base:x.base,status:x.status,reason:x.reason}))},null,2));
    return;
  }
  const combined=compare(br,dr);
  const actionable=combined.filter(x=>x.consensus!=="NO CONSENSUS"&&x.binance.confidence>=58&&x.delta.confidence>=58);
  console.log(JSON.stringify(combined,null,2));
  const state=await loadState(), now=Date.now(), alerts=[];
  for(const x of actionable){
    const key=x.base, prev=state.alerts[key];
    if(!prev||prev.direction!==x.consensus||now-Number(prev.sentAt||0)>=COOLDOWN_MS){
      alerts.push(x);
      state.alerts[key]={direction:x.consensus,sentAt:now};
    }
  }
  if(alerts.length)await notify(alerts.map(format).join("\n\n----------------\n\n"));
  await saveState(state);
  console.log("Completed. Matched symbols: "+combined.length+"; cross-exchange alerts: "+alerts.length+".");
}
main().catch(e=>{console.error(e);process.exitCode=1;});
