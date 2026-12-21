# Binance Early Signal Screener

A free, scheduled Binance USDⓈ-M perpetual-futures scanner using a hybrid of HMA 9 trend, acceleration, range-breakout momentum, compression release, volume confirmation, and multi-timeframe alignment.

## Strategy

- Universe: top 10 eligible USDT-margined perpetual contracts by 24-hour quote volume.
- Excludes common stablecoin base assets.
- Timeframes: 1m, 3m, 5m, 15m, 1h.
- Weighted score: 1m 5%, 3m 10%, 5m 25%, 15m 30%, 1h 30%.
- A BUY/SELL requires a directional 5m signal, weighted score of at least 45 in the same direction, and at least 3 of 5 timeframes aligned.
- Uses closed candles only. Signals are selective; WAIT is normal.

## ntfy setup

1. In this repository open **Settings → Secrets and variables → Actions**.
2. Add a **repository secret** named exactly `NTFY_TOPIC`.
3. Set its value to your private ntfy topic name (the exact topic you subscribed to in the ntfy app). Do not put the topic name in source code or share it publicly.
4. Save the secret.

## Run

GitHub Actions runs every 5 minutes. To test immediately, open **Actions → Binance Early Signal Scanner → Run workflow**.

## Important

- This is an experimental signal scanner, not a prediction guarantee or financial advice.
- GitHub scheduled jobs can start late and are not a guaranteed real-time service.
- Binance public market-data endpoints are used; no exchange API key or trading permission is needed.
- Do not add Binance trading keys to this repository. The scanner does not place orders.
