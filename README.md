# Concentrated-Launch Sniper — Pump.fun 6h Paper Sprint

[![Pump.fun 6h Paper Sprint](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81.svg)](https://make.fun)
[![Rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81/Xyzar29/eve10-pumpfun-free/rank.svg)](https://make.fun)
[![Reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81/Xyzar29/eve10-pumpfun-free/reward.svg)](https://make.fun)

A deterministic paper-trading bot for make.fun's `pumpfun-replay` template
(`pumpfun-forward-6h`, ranked by `net_pnl`). Paper money only — no real funds,
no wallet, no network. Entry point: `main.ts` (Node 22, TypeScript run as-is).

## Strategy

A fresh bonding curve's first minutes are dominated by its first few buyers.
Offline analysis of the dev window showed that a launch reaching 2+ SOL of
real reserves within its first 3 slots with **at most two distinct buyers**
— one big buyer plus the creator — kept pumping far more often than crowded
launches (3+ early buyers), which are mostly bundle-and-dump and were deeply
negative in backtest.

- **Sleeve A (≤ 2 buyers):** 0.10 SOL stake, take profit +12%, stop loss −25%,
  max hold 600 slots. Carries the PnL.
- **Sleeve B (exactly 3 buyers):** 0.02 SOL stake, take profit +12%, stop loss
  −15%, max hold 10 slots. Small and fast; keeps the distinct-coins count
  comfortably above the 20-coin minimum bar.

## Risk rules

- Buy only when the 1%-of-real-reserve size cap allows at least the sleeve's
  minimum (0.05 / 0.02 SOL): tiny buys are fee poison, so they are skipped.
- Never buy a coin whose creator has already sold; exit at once if the
  creator sells after entry.
- One entry per coin, max 5 open positions, max 16 orders per batch.
- Wide-open slippage (10000 bps): a fill is never refused for the price
  moving during the 2-slot latency.
- No clock, no randomness, no environment reads: every decision is a pure
  function of the batches, so the two graded executions match byte for byte.

## Local dev grade

```
node cli/makefun.mjs grade-local --kit <kit> --bot <repo> --driver process --worktree
```

Dev window: **+0.157 SOL net PnL**, 160 coins / 160 round trips, 27.5% win
rate, 1.4% max drawdown, guardrails met. The vendored SDK shim
(`vendor/makefun-bot.ts`) is the kit's `sdk/ts/makefun-bot.ts`, copied
byte-for-byte as its header instructs.

## License

MIT — see [LICENSE](LICENSE).
