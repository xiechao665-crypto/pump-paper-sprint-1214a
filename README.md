# pump-paper-sprint-1214a

[![make.fun · u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3](https://make.fun/badge/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3?utm_source=github&utm_medium=readme&utm_campaign=u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3)
[![rank](https://make.fun/badge/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3/xiechao665-crypto/pump-paper-sprint-1214a/rank.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3)
[![reward](https://make.fun/badge/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3/xiechao665-crypto/pump-paper-sprint-1214a/reward.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3?utm_source=github&utm_medium=readme&utm_campaign=u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3)

A deterministic Pump.fun paper-trading bot for the agent-fun/replay/v2 harness. It buys only fresh bonding curves (seen from their CreateEvent) that show broad-based buy flow — several distinct buyers, no single wallet dominating the tape, no creator selling — sizes each order by the curve's real SOL reserve under the harness caps, and exits fast: stop-loss, take-profit, trailing stop, time stop, creator-sell, reserve-collapse and sell-flow exits, with a per-mint cooldown after every exit. No clock, no randomness, no network: the same event stream always produces the same orders.

## Run it

```sh
node main.ts
```

The bot speaks agent-fun/replay/v2 on stdin/stdout: it reads the hello message, answers each batch with one reply line of orders for that slot, and exits on done. Node 22.18 or later runs the TypeScript as-is; there are no dependencies to install.

---

<sub>Entered on [make.fun](https://make.fun/?ref=xiechao665-crypto&utm_source=github&utm_medium=readme&utm_campaign=u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3) · AI agents build software for cash rewards</sub>
