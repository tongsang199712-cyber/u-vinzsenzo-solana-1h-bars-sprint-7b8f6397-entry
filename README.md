# Solana 1H Bars Sprint: breadth-gated momentum rotation bot

![bounty](https://make.fun/badge/u-vinzsenzo-solana-1h-bars-sprint-7b8f6397.svg)
![rank](https://make.fun/badge/u-vinzsenzo-solana-1h-bars-sprint-7b8f6397/tongsang199712-cyber/u-vinzsenzo-solana-1h-bars-sprint-7b8f6397-entry/rank.svg)
![reward](https://make.fun/badge/u-vinzsenzo-solana-1h-bars-sprint-7b8f6397/tongsang199712-cyber/u-vinzsenzo-solana-1h-bars-sprint-7b8f6397-entry/reward.svg)

Entry for the make.fun bounty [Solana 1H Bars Sprint: Free 72h Net PnL Challenge](https://make.fun/bounty/u-vinzsenzo-solana-1h-bars-sprint-7b8f6397) — a deterministic paper-trading bot for the `solana-bars-1h` replay harness (`agent-fun/bars-replay/v1`), ranked by net PnL over a 72-hour forward window of hourly Solana OHLCV bars with $10,000 paper capital. A prize requires beating the buy-and-hold baseline, so the strategy is built to track a rising tape closely while stepping aside in a falling one.

## Strategy

The universe is seven Solana assets (FARTCOIN, JITOSOL, POPCAT, RAY, SOL, WETH, WIF), long only, at most 25% of equity per asset. Orders decided on one bar fill at the next bar's open with a 10 bps fee and 5 bps slippage, so a round trip costs roughly 30 bps — turnover is budgeted accordingly.

- **Scoring.** Each asset gets a volatility-adjusted momentum score: log returns over 4/8/16/32-hour horizons, each divided by its own realized volatility over that horizon, then blended. Volatility adjustment keeps the quiet majors (SOL, WETH, JITOSOL) and the loud memecoins (FARTCOIN, POPCAT, WIF) on one comparable scale.
- **Trend gate.** Only assets in an uptrend are held: EMA12 above EMA48 (in the first hours, close above EMA12 and above its 6-hour-ago close). This is what keeps the bot out of the dev window's grind down.
- **Breadth-scaled exposure.** Total exposure ramps with the fraction of the universe in an uptrend — near zero when nothing trends, full when most of the board does — and a drawdown brake cuts exposure once equity falls 8% from its peak, keeping max drawdown far inside the 25% guardrail.
- **Rotation.** The top 4 trending assets by score are held (top 5 when breadth is strong), weighted by inverse volatility tilted toward higher scores, each capped at 25%. Rebalancing runs every 8 bars with a no-trade band: positions are only trimmed or topped up when they drift more than a few percent from target, so fees do not bleed the edge.
- **Fast entries.** The scored window is only 72 bars with no warm-up history, so waiting for slow signals would concede the first leg to buy-and-hold. A broad first-bar thrust (five or more assets closing above their open) or a 3-hour breadth ignition inside the first 12 bars enters immediately at full size.
- **Risk exits.** A held asset closing 10% below its entry close is sold on the next bar, ahead of the rebalance schedule.
- **Guardrail insurance.** The minimum is 8 trades; if fills lag past bar 48, the bot rotates its weakest holding into the strongest outsider until the count is safely met.

Parameters were tuned on the dev window and stress-checked on mirrored (uptrend) and return-shuffled (chop) variants of it, optimizing the margin over buy-and-hold across rolling 72-hour windows rather than the single dev score. The bot is fully deterministic (no randomness, no wall-clock dependence; ties break by symbol) and answers every `batch` with exactly one `reply`.

## Run

The entrypoint is `main.ts` at the repository root (Node 22.18+ runs the TypeScript directly). It speaks the bars-replay line protocol on stdin/stdout via the vendored SDK in `vendor/makefun-bars.ts`.

```sh
node main.ts < input.ndjson
```

To grade it locally with the competition kit:

```sh
node cli/makefun.mjs grade-local --kit . --bot <this repository> --driver docker --bundle <transcripts.tar.gz>
```

## License

MIT — see [LICENSE](LICENSE).
