const BASE = "https://fapi.binance.com";
const INTERVALS = ["1m", "3m", "5m", "15m", "1h"];
const WEIGHTS = { "1m": 5, "3m": 10, "5m": 25, "15m": 30, "1h": 30 };
const STABLES = new Set(["USDC", "BUSD", "FDUSD", "TUSD", "USDP", "DAI", "UST", "USDE", "USDS"]);
const LIMIT = 120;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function getJson(path, attempt = 0) {
  const response = await fetch(`${BASE}${path}`, {
    headers: { "User-Agent": "binance-early-screener/1.0" },
    signal: AbortSignal.timeout(15000)
  });
  if (!response.ok) {
    if ((response.status === 429 || response.status >= 500) && attempt < 3) {
      await sleep(1000 * (attempt + 1));
      return getJson(path, attempt + 1);
    }
    throw new Error(`Binance API ${response.status}: ${await response.text()}`);
  }
  return response.json();
}

function wma(values, period) {
  if (values.length < period) return null;
  const slice = values.slice(-period);
  let weighted = 0;
  let denominator = 0;
  for (let i = 0; i < period; i++) {
    const weight = i + 1;
    weighted += slice[i] * weight;
    denominator += weight;
  }
  return weighted / denominator;
}

function hma(values, period = 9) {
  const half = Math.floor(period / 2);
  const root = Math.max(1, Math.floor(Math.sqrt(period)));
  const diff = [];
  for (let i = 0; i < values.length; i++) {
    const a = wma(values.slice(0, i + 1), half);
    const b = wma(values.slice(0, i + 1), period);
    if (a === null || b === null) diff.push(null);
    else diff.push(2 * a - b);
  }
  const valid = diff.map((v, i) => v === null ? null : { v, i }).filter(Boolean);
  const output = [];
  for (const item of valid) {
    const prior = valid.filter(x => x.i <= item.i).map(x => x.v);
    output.push({ index: item.i, value: wma(prior, root) });
  }
  return output.filter(x => x.value !== null);
}

function mean(values) {
  return values.reduce((sum, value) => sum + value, 0) / Math.max(1, values.length);
}

function atr(candles, period = 14) {
  const ranges = [];
  for (let i = 1; i < candles.length; i++) {
    const c = candles[i], prev = candles[i - 1];
    ranges.push(Math.max(c.high - c.low, Math.abs(c.high - prev.close), Math.abs(c.low - prev.close)));
  }
  return mean(ranges.slice(-period));
}

function evaluate(candles) {
  // Binance's last kline is still forming. Use closed candles only.
  const closed = candles.slice(0, -1);
  if (closed.length < 35) return { direction: 0, score: 0, reason: "Insufficient closed candles" };

  const closes = closed.map(c => c.close);
  const last = closed.at(-1);
  const previous = closed.at(-2);
  const h = hma(closes, 9);
  if (h.length < 4) return { direction: 0, score: 0, reason: "HMA history unavailable" };

  const hNow = h.at(-1).value;
  const hPrev = h.at(-2).value;
  const hPrev2 = h.at(-3).value;
  const slope = hNow - hPrev;
  const acceleration = slope - (hPrev - hPrev2);
  const up = last.close > hNow && slope > 0;
  const down = last.close < hNow && slope < 0;

  const recent = closed.slice(-21, -1);
  const rangeHigh = Math.max(...recent.map(c => c.high));
  const rangeLow = Math.min(...recent.map(c => c.low));
  const currentAtr = atr(closed);
  const avgRange = mean(closed.slice(-20).map(c => c.high - c.low));
  const compressed = currentAtr > 0 && avgRange < currentAtr * 0.9;
  const breakoutUp = last.close > rangeHigh && last.close > previous.close;
  const breakoutDown = last.close < rangeLow && last.close < previous.close;

  const momentum = closes.length >= 6 ? (last.close - closes.at(-6)) / closes.at(-6) * 100 : 0;
  const volumeBase = mean(closed.slice(-21, -1).map(c => c.volume));
  const volumeRatio = volumeBase > 0 ? last.volume / volumeBase : 1;
  const bullishCandle = last.close > last.open;
  const bearishCandle = last.close < last.open;

  let score = 0;
  const reasons = [];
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
  if (volumeRatio >= 1.25 && bullishCandle) score += 7;
  if (volumeRatio >= 1.25 && bearishCandle) score -= 7;

  const direction = score >= 45 ? 1 : score <= -45 ? -1 : 0;
  return {
    direction,
    score: Math.max(-100, Math.min(100, Math.round(score))),
    hma: hNow,
    close: last.close,
    atr: currentAtr,
    momentum: Number(momentum.toFixed(3)),
    volumeRatio: Number(volumeRatio.toFixed(2)),
    breakout: breakoutUp ? "UP" : breakoutDown ? "DOWN" : "NONE",
    compressed,
    reason: reasons.join(", ") || "No clear setup"
  };
}

async function getUniverse() {
  const [exchangeInfo, tickers] = await Promise.all([
    getJson("/fapi/v1/exchangeInfo"),
    getJson("/fapi/v1/ticker/24hr")
  ]);
  const eligible = new Set(exchangeInfo.symbols
    .filter(s => s.status === "TRADING" && s.contractType === "PERPETUAL" && s.quoteAsset === "USDT" && !STABLES.has(s.baseAsset))
    .map(s => s.symbol));
  return tickers
    .filter(t => eligible.has(t.symbol))
    .sort((a, b) => Number(b.quoteVolume) - Number(a.quoteVolume))
    .slice(0, 10)
    .map(t => ({ symbol: t.symbol, quoteVolume: Number(t.quoteVolume), change: Number(t.priceChangePercent) }));
}

async function scanSymbol(symbol) {
  const results = {};
  for (const interval of INTERVALS) {
    const rows = await getJson(`/fapi/v1/klines?symbol=${symbol}&interval=${interval}&limit=${LIMIT}`);
    const candles = rows.map(r => ({
      openTime: Number(r[0]), open: Number(r[1]), high: Number(r[2]),
      low: Number(r[3]), close: Number(r[4]), volume: Number(r[5]), closeTime: Number(r[6])
    }));
    results[interval] = evaluate(candles);
    await sleep(80);
  }
  const weighted = INTERVALS.reduce((sum, tf) => sum + results[tf].score * WEIGHTS[tf] / 100, 0);
  const aligned = INTERVALS.filter(tf => results[tf].direction !== 0 &&
    Math.sign(results[tf].direction) === Math.sign(weighted)).length;
  const side = results["5m"].direction !== 0 && Math.sign(results["5m"].direction) === Math.sign(weighted) &&
    Math.abs(weighted) >= 45 && aligned >= 3 ? (weighted > 0 ? "BUY" : "SELL") : "WAIT";
  return { symbol, side, score: Math.round(weighted), aligned, timeframes: results };
}

function formatSignal(item) {
  const tf = INTERVALS.map(t => `${t}: ${item.timeframes[t].score}`).join(" | ");
  const reasons = item.timeframes["5m"].reason;
  return `${item.side}  ${item.symbol}  Score ${item.score}/100\nMTF alignment: ${item.aligned}/5\n5m setup: ${reasons}\n${tf}\nPrice: ${item.timeframes["5m"].close}`;
}

async function notify(message) {
  const topic = process.env.NTFY_TOPIC;
  if (!topic) {
    console.log("NTFY_TOPIC secret is not configured; skipping push notification.");
    return;
  }
  const response = await fetch(`https://ntfy.sh/${encodeURIComponent(topic)}`, {
    method: "POST",
    headers: {
      "Title": "Binance Early Signal",
      "Priority": "high",
      "Tags": "chart_with_upwards_trend,signal",
      "Content-Type": "text/plain; charset=utf-8"
    },
    body: message
  });
  if (!response.ok) throw new Error(`ntfy notification failed: ${response.status} ${await response.text()}`);
}

async function main() {
  console.log("Starting Binance hybrid early-signal scan...");
  const universe = await getUniverse();
  console.log("Universe:", universe.map(x => x.symbol).join(", "));
  const results = [];
  for (const item of universe) {
    try {
      const result = await scanSymbol(item.symbol);
      results.push(result);
      console.log(`${result.side.padEnd(4)} ${result.symbol} score=${result.score} alignment=${result.aligned}/5`);
    } catch (error) {
      console.error(`Failed ${item.symbol}:`, error.message);
    }
  }

  const signals = results.filter(x => x.side !== "WAIT").sort((a, b) => Math.abs(b.score) - Math.abs(a.score));
  if (signals.length) {
    const body = signals.map(formatSignal).join("\n\n----------------\n\n");
    await notify(body);
    console.log(`Sent ${signals.length} signal(s) to ntfy.`);
  } else {
    console.log("No qualified BUY/SELL signals this scan.");
  }
  console.log("Scan complete.");
}

main().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
