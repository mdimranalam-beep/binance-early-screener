import { readFile, writeFile } from "node:fs/promises";

const BASE = "https://api.india.delta.exchange";
const INTERVALS = ["1m", "3m", "5m", "15m", "1h"];
const WEIGHTS = { "1m": 5, "3m": 10, "5m": 25, "15m": 30, "1h": 30 };
const STABLES = new Set(["USDC", "BUSD", "FDUSD", "TUSD", "USDP", "DAI", "USDT", "USDE", "USDS"]);
const LIMIT = 120;
const STATE_FILE = ".signal-state.json";
const DUPLICATE_COOLDOWN_MS = 30 * 60 * 1000;
const MIN_REALERT_INTERVAL_MS = 5 * 60 * 1000;
const SCORE_STRENGTHENING_POINTS = 15;
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

async function loadAlertState() {
  try {
    const parsed = JSON.parse(await readFile(STATE_FILE, "utf8"));
    if (parsed?.version === 1 && parsed.alerts && typeof parsed.alerts === "object") return parsed;
    console.warn("Alert state format is unknown; starting with an empty state.");
  } catch (error) {
    if (error.code !== "ENOENT") console.warn("Could not read alert state; starting fresh:", error.message);
  }
  return { version: 1, alerts: {} };
}

async function saveAlertState(state) {
  await writeFile(STATE_FILE, JSON.stringify(state, null, 2) + "\n", "utf8");
}

function shouldSendAlert(signal, previous, now = Date.now()) {
  if (!previous) return { send: true, reason: "first signal" };
  if (signal.side !== previous.side) return { send: true, reason: "signal direction changed" };
  const elapsed = now - Number(previous.sentAt || 0);
  if (elapsed >= DUPLICATE_COOLDOWN_MS) return { send: true, reason: "30-minute cooldown expired" };
  if (elapsed >= MIN_REALERT_INTERVAL_MS &&
      Math.abs(signal.score - Number(previous.score || 0)) >= SCORE_STRENGTHENING_POINTS) {
    return { send: true, reason: "signal score strengthened by at least 15 points" };
  }
  return { send: false, reason: "duplicate signal inside cooldown" };
}

async function getJson(path, attempt = 0) {
  const response = await fetch(`${BASE}${path}`, {
    headers: { Accept: "application/json", "User-Agent": "delta-india-early-screener/1.0" },
    signal: AbortSignal.timeout(20000)
  });
  if (!response.ok) {
    if ((response.status === 429 || response.status >= 500) && attempt < 3) {
      await sleep(1200 * (attempt + 1));
      return getJson(path, attempt + 1);
    }
    throw new Error(`Delta API ${response.status}: ${(await response.text()).slice(0, 500)}`);
  }
  const data = await response.json();
  if (data && data.success === false) throw new Error(`Delta API error: ${JSON.stringify(data.error || data)}`);
  return data;
}

function wma(values, period) {
  if (values.length < period) return null;
  const slice = values.slice(-period);
  let total = 0, divisor = 0;
  for (let i = 0; i < period; i++) { total += slice[i] * (i + 1); divisor += i + 1; }
  return total / divisor;
}
function hma(values, period = 9) {
  const half = Math.floor(period / 2), root = Math.max(1, Math.floor(Math.sqrt(period)));
  const diff = [];
  for (let i = 0; i < values.length; i++) {
    const a = wma(values.slice(0, i + 1), half), b = wma(values.slice(0, i + 1), period);
    diff.push(a === null || b === null ? null : 2 * a - b);
  }
  const valid = diff.filter(v => v !== null), out = [];
  for (let i = 0; i < valid.length; i++) {
    const value = wma(valid.slice(0, i + 1), root);
    if (value !== null) out.push(value);
  }
  return out;
}
const mean = values => values.reduce((a, b) => a + b, 0) / Math.max(1, values.length);
function atr(candles, period = 14) {
  const ranges = [];
  for (let i = 1; i < candles.length; i++) {
    const c = candles[i], p = candles[i - 1];
    ranges.push(Math.max(c.high - c.low, Math.abs(c.high - p.close), Math.abs(c.low - p.close)));
  }
  return mean(ranges.slice(-period));
}
function evaluate(candles, intervalMs) {
  const now = Date.now();
  const closed = candles.filter(c => c.time * 1000 + intervalMs <= now);
  if (closed.length < 35) return { ready: false, direction: 0, score: 0, reason: "Insufficient closed candles" };
  const latestClosedAt = closed.at(-1).time * 1000 + intervalMs;
  if (now - latestClosedAt > intervalMs * 2) {
    return { ready: false, direction: 0, score: 0, reason: "Stale candle data" };
  }
  const closes = closed.map(c => c.close), last = closed.at(-1), previous = closed.at(-2);
  const h = hma(closes, 9);
  if (h.length < 4) return { ready: false, direction: 0, score: 0, reason: "HMA history unavailable" };
  const hNow = h.at(-1), hPrev = h.at(-2), hPrev2 = h.at(-3);
  const slope = hNow - hPrev, acceleration = slope - (hPrev - hPrev2);
  const up = last.close > hNow && slope > 0, down = last.close < hNow && slope < 0;
  const recent = closed.slice(-21, -1);
  const rangeHigh = Math.max(...recent.map(c => c.high)), rangeLow = Math.min(...recent.map(c => c.low));
  const currentAtr = atr(closed), avgRange = mean(closed.slice(-20).map(c => c.high - c.low));
  const compressed = currentAtr > 0 && avgRange < currentAtr * 0.9;
  const breakoutUp = last.close > rangeHigh && last.close > previous.close;
  const breakoutDown = last.close < rangeLow && last.close < previous.close;
  const momentum = (last.close - closes.at(-6)) / closes.at(-6) * 100;
  const volumeBase = mean(closed.slice(-21, -1).map(c => c.volume));
  const volumeRatio = volumeBase > 0 ? last.volume / volumeBase : 1;
  let score = 0; const reasons = [];
  if (up) { score += 35; reasons.push("HMA9 rising / price above"); }
  if (down) { score -= 35; reasons.push("HMA9 falling / price below"); }
  if (acceleration > 0) { score += 10; reasons.push("positive acceleration"); }
  if (acceleration < 0) { score -= 10; reasons.push("negative acceleration"); }
  if (breakoutUp) { score += 25; reasons.push("range breakout up"); }
  if (breakoutDown) { score -= 25; reasons.push("range breakout down"); }
  if (compressed && breakoutUp) { score += 8; reasons.push("compression release up"); }
  if (compressed && breakoutDown) { score -= 8; reasons.push("compression release down"); }
  if (momentum > 0.08) score += 8;
  if (momentum < -0.08) score -= 8;
  if (volumeRatio >= 1.25 && last.close > last.open) score += 7;
  if (volumeRatio >= 1.25 && last.close < last.open) score -= 7;
  return {
    ready: true,
    direction: score >= 45 ? 1 : score <= -45 ? -1 : 0,
    score: Math.max(-100, Math.min(100, Math.round(score))),
    close: last.close, atr: currentAtr,
    momentum: Number(momentum.toFixed(3)), volumeRatio: Number(volumeRatio.toFixed(2)),
    breakout: breakoutUp ? "UP" : breakoutDown ? "DOWN" : "NONE",
    compressed, reason: reasons.join(", ") || "No clear setup"
  };
}

async function getUniverse() {
  const products = [];
  let after = null;
  for (let page = 0; page < 20; page++) {
    const query = new URLSearchParams({ contract_types: "perpetual_futures", states: "live", page_size: "50" });
    if (after) query.set("after", after);
    const pageData = await getJson(`/v2/products?${query}`);
    if (Array.isArray(pageData.result)) products.push(...pageData.result);
    const next = pageData.meta?.after;
    if (!next || next === after || !pageData.result?.length) break;
    after = next;
  }
  const tickersData = await getJson("/v2/tickers?contract_types=perpetual_futures");
  const tickers = Array.isArray(tickersData.result) ? tickersData.result : [];
  const eligible = new Set(products
    .filter(p => p.contract_type === "perpetual_futures" && p.state === "live" &&
      !STABLES.has(String(p.underlying_asset?.symbol || p.underlying_asset || "").toUpperCase()))
    .map(p => p.symbol));
  const universe = tickers
    .filter(t => eligible.has(t.symbol) && Number(t.close) > 0)
    .sort((a, b) => Number(b.turnover_usd ?? b.turnover ?? 0) - Number(a.turnover_usd ?? a.turnover ?? 0))
    .slice(0, 10)
    .map(t => ({ symbol: t.symbol, turnoverUsd: Number(t.turnover_usd ?? t.turnover ?? 0), change24h: Number(t.ltp_change_24h ?? 0) }));
  if (!universe.length) throw new Error("Delta returned no eligible live perpetual tickers. Check products/tickers response or product filters.");
  return universe;
}

async function getCandles(symbol, resolution) {
  const intervalMs = ({ "1m": 60000, "3m": 180000, "5m": 300000, "15m": 900000, "1h": 3600000 })[resolution];
  const end = Math.floor(Date.now() / 1000);
  const start = end - Math.ceil((LIMIT + 3) * intervalMs / 1000);
  const query = new URLSearchParams({ resolution, symbol, start: String(start), end: String(end) });
  const data = await getJson(`/v2/history/candles?${query}`);
  if (!Array.isArray(data.result)) throw new Error(`Unexpected candle response for ${symbol} ${resolution}`);
  const candles = data.result.map(c => ({
    time: Number(c.time), open: Number(c.open), high: Number(c.high),
    low: Number(c.low), close: Number(c.close), volume: Number(c.volume || 0)
  })).sort((a, b) => a.time - b.time);
  const valid = candles.filter(c =>
    Number.isFinite(c.time) && c.time > 0 &&
    [c.open, c.high, c.low, c.close, c.volume].every(Number.isFinite) &&
    c.open > 0 && c.high > 0 && c.low > 0 && c.close > 0 &&
    c.high >= Math.max(c.open, c.close, c.low) &&
    c.low <= Math.min(c.open, c.close, c.high) && c.volume >= 0
  );
  if (valid.length < 35) throw new Error(`Only ${valid.length} valid candles for ${symbol} ${resolution}`);
  return valid;
}

async function scanSymbol(symbol) {
  const results = {};
  for (const interval of INTERVALS) {
    const candles = await getCandles(symbol, interval);
    const intervalMs = ({ "1m": 60000, "3m": 180000, "5m": 300000, "15m": 900000, "1h": 3600000 })[interval];
    results[interval] = evaluate(candles, intervalMs);
    await sleep(60);
  }
  const weighted = INTERVALS.reduce((sum, tf) => sum + results[tf].score * WEIGHTS[tf] / 100, 0);
  const aligned = INTERVALS.filter(tf => results[tf].direction !== 0 &&
    Math.sign(results[tf].direction) === Math.sign(weighted)).length;
  const allTimeframesReady = INTERVALS.every(tf => results[tf].ready === true);
  const side = allTimeframesReady && results["5m"].direction !== 0 &&
    Math.sign(results["5m"].direction) === Math.sign(weighted) &&
    Math.abs(weighted) >= 45 && aligned >= 3 ? (weighted > 0 ? "BUY" : "SELL") : "WAIT";
  return { symbol, side, score: Math.round(weighted), aligned, allTimeframesReady, timeframes: results };
}
function formatSignal(item) {
  const tf = INTERVALS.map(t => `${t}: ${item.timeframes[t].score}`).join(" | ");
  return `${item.side}  ${item.symbol}  Score ${item.score}/100\nMTF alignment: ${item.aligned}/5\n5m setup: ${item.timeframes["5m"].reason}\n${tf}\nPrice: ${item.timeframes["5m"].close}`;
}
async function notify(message) {
  const topic = process.env.NTFY_TOPIC;
  if (!topic) { console.log("NTFY_TOPIC secret is not configured; skipping push notification."); return; }
  const response = await fetch(`https://ntfy.sh/${encodeURIComponent(topic)}`, {
    method: "POST",
    headers: { Title: "Delta India Early Signal", Priority: "high", Tags: "chart_with_upwards_trend,signal", "Content-Type": "text/plain; charset=utf-8" },
    body: message
  });
  if (!response.ok) throw new Error(`ntfy notification failed: ${response.status} ${(await response.text()).slice(0, 300)}`);
}
async function main() {
  console.log("Starting Delta Exchange India hybrid early-signal scan...");
  const universe = await getUniverse();
  console.log("Top 10 Delta India perpetuals by 24h USD turnover:", universe.map(x => x.symbol).join(", "));
  const results = [];
  for (const item of universe) {
    try {
      const result = await scanSymbol(item.symbol);
      results.push(result);
      console.log(`${result.side.padEnd(4)} ${result.symbol} score=${result.score} alignment=${result.aligned}/5`);
    } catch (error) { console.error(`Failed ${item.symbol}:`, error.message); }
  }
  if (!results.length) throw new Error("All symbol scans failed; see errors above.");
  const minimumSuccessful = Math.max(1, Math.ceil(universe.length * 0.8));
  if (results.length < minimumSuccessful) {
    throw new Error(`Only ${results.length}/${universe.length} symbols scanned successfully; minimum required is ${minimumSuccessful}. No alerts sent from an incomplete scan.`);
  }
  const state = await loadAlertState();
  const now = Date.now();
  const candidates = results.filter(x => x.side !== "WAIT")
    .sort((a, b) => Math.abs(b.score) - Math.abs(a.score));
  const signals = [];
  for (const signal of candidates) {
    const decision = shouldSendAlert(signal, state.alerts[signal.symbol], now);
    if (decision.send) {
      signals.push(signal);
      console.log(`ALERT ${signal.symbol} ${signal.side}: ${decision.reason}`);
    } else {
      console.log(`SUPPRESSED ${signal.symbol} ${signal.side}: ${decision.reason}`);
    }
  }
  if (signals.length) {
    await notify(signals.map(formatSignal).join("\n\n----------------\n\n"));
    for (const signal of signals) {
      state.alerts[signal.symbol] = { side: signal.side, score: signal.score, sentAt: now };
    }
    await saveAlertState(state);
    console.log(`Sent ${signals.length} new/updated signal(s) to ntfy.`);
  } else {
    await saveAlertState(state);
    console.log(candidates.length
      ? "All current signals were duplicates; no notification sent."
      : "No qualified BUY/SELL signals this scan.");
  }
  console.log("Scan complete.");
}
main().catch(error => { console.error(error); process.exitCode = 1; });
