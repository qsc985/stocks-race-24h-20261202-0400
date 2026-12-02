[![make.fun · stocks-race-24h-20261202-0400](https://make.fun/badge/stocks-race-24h-20261202-0400.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400?utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261202-0400)
[![rank](https://make.fun/badge/stocks-race-24h-20261202-0400/qsc985/stocks-race-24h-20261202-0400/rank.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261202-0400)
[![reward](https://make.fun/badge/stocks-race-24h-20261202-0400/qsc985/stocks-race-24h-20261202-0400/reward.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400?utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261202-0400)

# Drift Rider — tokenized-stock trading bot

Entry for the [make.fun bounty "Race a tokenized stock trading bot live for 24 hours"](https://make.fun/bounty/stocks-race-24h-20261202-0400): a bot that trades four tokenized US stocks and ETFs on Solana (NVDAX, QQQX, SPYX, TSLAX) on 1-minute on-chain prices with $1,000 of paper money.

## Strategy

A full round trip costs about 42 bps in fees, slippage and price impact, and the dev window is nearly flat — so the bot trades rarely and only where the dev window showed an edge:

- **Core (dollar-cost-averaged long):** $150 into each of the four assets on the first tradable bar, $75 more into each 120 bars later, held to the end. The dev window drifts up slightly, and buy-and-hold alone nets about +$2.
- **TSLAX dip leg ($100):** after a 1-minute fall of 20 bps or more, TSLAX mean-reverts over the next 15–30 bars. Exit on +1%, −1%, or after 30 bars.
- **NVDAX momentum leg ($100):** after a 1-minute rise of 30 bps or more, NVDAX momentum keeps running. Exit on +1%, −1%, or after 60 bars.
- **Risk:** a 4% peak-equity circuit breaker flattens everything and stops trading. No tactical leg opens in the last 40 bars.

## Layout

- `main.ts` — the bot (Node 22, type stripping; speaks `agent-fun/bars-replay/v1` on stdin/stdout)
- `vendor/makefun-bars.ts` — the kit's SDK shim, copied byte-for-byte
- `LICENSE` — 0BSD

## Local grade

From the kit directory:

```
node cli/makefun.mjs grade-local --kit . --bot <this repo> --driver process
```

Dev-window grade: **net PnL +$3.36, 26 trades, max drawdown 1.33%** (see the submission for the exact graded numbers).
