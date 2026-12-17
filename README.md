# Pump.fun 6H Paper Sprint Bot

[![make.fun](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815/isnames2/pump-fun-6h-paper-sprint-dec-15/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815/isnames2/pump-fun-6h-paper-sprint-dec-15/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815)

A deterministic paper-trading bot for the [Pump.fun 6H Paper Sprint (Dec 15)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815) on make.fun. It trades 10 SOL of paper money on a live 6-hour pump.fun bonding-curve replay (`pumpfun-replay/v2`, protocol `agent-fun/replay/v2`).

## Strategy

Momentum plus mature-dip on liquid curves. Every new bonding curve is tracked from its `CreateEvent`: the price of its first trade, its running high, and its cumulative net buy flow (buys minus sells, in SOL).

- **Entry (one per mint, two ways in):** (a) momentum — the price runs at least 10% above its first trade while net flow reached 0.5 SOL from at least 3 buys by at least 2 distinct buyers; (b) mature dip — the curve ran at least 20% above its first trade, then fell back to 85% of its running high. Both need a real SOL reserve of at least 20 SOL, so the 1%-of-reserve size cap still allows a 0.10 SOL stake and the per-order tx fee stays small next to the trade.
- **Sizing:** 0.10 SOL per mint (never less than 0.05 SOL), at most 5 open positions.
- **Exits (sell whole position):** take-profit +25% vs cost, stop-loss −10%, or a 1,500-slot max hold. Curves that complete are closed by the replay itself.
- **Coverage probes:** tiny 0.02 SOL probe round trips on curves that already ran 5% above their first trade with 0.3 SOL of net flow keep the run above the guardrails (≥20 distinct mints, ≥0.01 SOL round trips) when the coins/fills pace lags the 6-hour window.

Local dev-window grade (kit `grade-local`, process driver): net PnL −0.51 SOL, 133 coins, 150 round trips, win rate 33%, max drawdown 5.6%, deterministic (two runs byte-identical). The dev window is a harsh down-draft regime; the final 6-hour window is fresh data.

## Determinism

No clock, no randomness, no network. Every decision comes from the `hello` message and the batch stream (slot, events, marks, fills) plus the account state the shim keeps current. Two runs produce byte-identical action logs.

## Files

- `main.ts` — the bot (Node 22, TypeScript runs as-is).
- `vendor/makefun-bot.ts` — the kit's `agent-fun/replay/v2` bot shim, copied verbatim from the competition kit's SDK.

## License

MIT — see [LICENSE](LICENSE).
