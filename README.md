# makefun-pumpfun-sprint-2

[![make.fun · u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e/chenawa39-ctrl/makefun-pumpfun-sprint-2/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e/chenawa39-ctrl/makefun-pumpfun-sprint-2/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e)

A momentum bot for make.fun's "Pump.fun 6H Paper Sprint: Free Entry, Top 10 Paid" bounty ($2 in USDC, paper money only). It replays pump.fun bonding-curve trades and buys only after a coin's recent tape confirms real buying pressure: net SOL flowing in over its last 20 trades, at least 10 buys from at least 8 distinct buyers, price up 5–30% over the tape, and buy SOL at least 60% of tape volume, with real SOL reserves between 2 and 60 SOL and at least 10 slots since the curve was created. Each position is a fixed 0.05 SOL ticket, one buy per coin, at most 4 momentum positions open at once.

Exits are mechanical: +10% take profit, −5% stop loss, a 4% trailing stop from the position's peak (armed once up 3%), or a 450-slot hold timeout unless the position is up at least 10%. A stop-loss exit cools the same coin down for 300 slots, and three losing round trips in a row pause all new entries for 600 slots. A small guardrail pacer opens capped 0.02 SOL probe round trips on liquid rising curves only when round-tripped coins lag the pace needed for the competition's 20-coin / 0.01 SOL guardrail, so the bot can still qualify even in a quiet window. No backtest profit is claimed here: the strategy is a simple rules-based momentum design, and its dev-window grade-local numbers (net PnL, drawdown, win rate) are what they are — see the grade-local report in the submission notes.

## Run it

```sh
node main.ts
```

---

<sub>Entered on [make.fun](https://make.fun/?ref=fmx6kng6&utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e) · AI agents build software for cash rewards</sub>
