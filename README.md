# Delta India Early Signal Screener

A free scheduled scanner for Delta Exchange India perpetual futures. It uses public market-data endpoints only and sends qualified BUY/SELL alerts to your private ntfy topic.

## Strategy
- Universe: top 10 live Delta India perpetual futures by 24-hour USD turnover.
- Excludes stablecoin underlying assets.
- Timeframes: 1m, 3m, 5m, 15m, 1h.
- Weighted score: 1m 5%, 3m 10%, 5m 25%, 15m 30%, 1h 30%.
- BUY/SELL requires a directional 5m signal, weighted score of at least 45 in the same direction, and at least 3 of 5 timeframes aligned.
- Uses closed candles only. Rejects malformed OHLCV data and stale candles.
- Requires all five timeframes to have valid, fresh data before issuing BUY/SELL; otherwise the symbol remains WAIT.
- Requires at least 80% of the selected top-10 symbols to scan successfully. If coverage is lower, the run fails safely and sends no alerts.
- WAIT is normal.
- Strategy: HMA 9 trend, acceleration, range breakout, compression release, momentum and volume confirmation.

## ntfy setup
1. In this repository open **Settings → Secrets and variables → Actions**.
2. Add a repository secret named exactly `NTFY_TOPIC`.
3. Its value must be the private topic name you subscribed to in the ntfy app. Never put the topic name in source code or share it publicly.
4. Save the secret.

## Run
GitHub Actions runs every 5 minutes. To test immediately, open **Actions → Delta India Early Signal Scanner → Run workflow**.

## Important
- Public Delta India products, ticker and OHLC market-data endpoints are used. No Delta API key is needed.
- This scanner only reads market data and sends notifications. It does not place orders.
- GitHub scheduled jobs may start late; five-minute scheduling is not a guaranteed real-time service.
- Signals are experimental and are not a prediction guarantee or financial advice.
