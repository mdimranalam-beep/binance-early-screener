# Sideways Market Direction Predictor

A separate dual-exchange research scanner that estimates short-horizon directional pressure while price is inside a sideways range. It does not place orders.

## Exchanges and universe
- Binance USDⓈ-M USDT perpetual futures.
- Delta Exchange India live perpetual futures.
- Target base assets: BTC, ETH, SOL, BNB, XRP, DOGE, ADA, LINK, AVAX, SUI.
- Each exchange is scanned independently. Only assets available on that exchange are included.

## Prediction
- Primary timeframe: 15-minute candles.
- Forecast horizon: next 15 minutes.
- Detects range conditions using path efficiency, range location and ATR.
- Estimates mean-reversion pressure using range location, wick rejection, candle-body/volume pressure, momentum, RSI and relative volume.
- Emits UP, DOWN or NEUTRAL only when the market is classified as a range.
- Cross-exchange agreement is reported separately; an ntfy alert requires both exchanges to agree and both confidence scores to meet the minimum.
- The directional likelihood/confidence values are heuristic scores, not statistically calibrated probabilities. They require backtesting and forward validation before being used for trading decisions.

## GitHub Actions and ntfy
- Runs every 5 minutes and can also be started manually from Actions.
- Uses the existing repository secret named NTFY_TOPIC.
- The workflow persists alert cooldown state in .sideways-state.json.
- GitHub scheduled workflows can start late; this is not guaranteed real-time execution.
- No API keys are required for the public market-data endpoints.
- This scanner is experimental, read-only and does not execute trades.

## Important data limitation
Binance and Delta provide different market-data fields and contract conventions. Candle-body/volume pressure is a proxy, not full order-book or aggressor-flow data. Missing or stale data is reported as DATA_WAIT rather than treated as a directional signal.
