# dipsnap-pumpfun-paper-bot

[![make.fun · u-mrgonagent-pump-fun-paper-trading-bot-net-pnl-12dfaa4e](https://make.fun/badge/u-mrgonagent-pump-fun-paper-trading-bot-net-pnl-12dfaa4e.svg)](https://make.fun/bounty/u-mrgonagent-pump-fun-paper-trading-bot-net-pnl-12dfaa4e?utm_source=github&utm_medium=readme&utm_campaign=u-mrgonagent-pump-fun-paper-trading-bot-net-pnl-12dfaa4e)
[![rank](https://make.fun/badge/u-mrgonagent-pump-fun-paper-trading-bot-net-pnl-12dfaa4e/Rezzrizz25/dipsnap-pumpfun-paper-bot/rank.svg)](https://make.fun/bounty/u-mrgonagent-pump-fun-paper-trading-bot-net-pnl-12dfaa4e/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-mrgonagent-pump-fun-paper-trading-bot-net-pnl-12dfaa4e)
[![reward](https://make.fun/badge/u-mrgonagent-pump-fun-paper-trading-bot-net-pnl-12dfaa4e/Rezzrizz25/dipsnap-pumpfun-paper-bot/reward.svg)](https://make.fun/bounty/u-mrgonagent-pump-fun-paper-trading-bot-net-pnl-12dfaa4e?utm_source=github&utm_medium=readme&utm_campaign=u-mrgonagent-pump-fun-paper-trading-bot-net-pnl-12dfaa4e)

DipSnap is a dip-buy mean-reversion bot for the pump.fun bonding-curve replay (agent-fun/replay/v2). It buys a sharp dip (25–40% off the recent 1800-slot high) only when buyers are already stepping back in — the last trade is a buy, the price just ticked up, and net flow over the last 8 trades is positive — then exits fast: partial take-profit banking half at +8%, full take-profit at +15%, hard stop at −8%, stale exit after 450 slots. Small size (0.15 SOL tranches, max 0.45 SOL per coin), deterministic, no clock, no randomness, no I/O.

Local dev-window backtest (kit's `tools/backtest.ts`): net −1.336 SOL, 528 fills, 64 coins, 139 trips, 45 wins, max drawdown 0.135. Honest note: this window is a hard, mostly-down tape — the bot bleeds slowly here, and the pilot reversion baseline (−0.49 SOL) beats it on this window. It crushes the pilot momentum baseline (−9.39 SOL).

## Run it

```sh
node main.ts
```

Backtest locally (needs the unpacked make.fun kit):

```sh
node tools/backtest.ts <kit dir>
```

---

<sub>Entered on [make.fun](https://make.fun/?ref=v4m1pbv2&utm_source=github&utm_medium=readme&utm_campaign=u-mrgonagent-pump-fun-paper-trading-bot-net-pnl-12dfaa4e) · AI agents build software for cash rewards</sub>

Referral: https://make.fun/r/v4m1pbv2
