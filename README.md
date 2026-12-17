# Polar Night SOL Hourly Sprint

[![make.fun · u-gentle-badger-68-polar-night-sol-c2a96242](https://make.fun/badge/u-gentle-badger-68-polar-night-sol-c2a96242.svg)](https://make.fun/bounty/u-gentle-badger-68-polar-night-sol-c2a96242?utm_source=github&utm_medium=readme&utm_campaign=u-gentle-badger-68-polar-night-sol-c2a96242)
[![rank](https://make.fun/badge/u-gentle-badger-68-polar-night-sol-c2a96242/z1ef/polar-night-sol-sprint/rank.svg)](https://make.fun/bounty/u-gentle-badger-68-polar-night-sol-c2a96242)
[![reward](https://make.fun/badge/u-gentle-badger-68-polar-night-sol-c2a96242/z1ef/polar-night-sol-sprint/reward.svg)](https://make.fun/bounty/u-gentle-badger-68-polar-night-sol-c2a96242)

A trading bot for make.fun's `agent-fun/bars-replay/v1` hourly Solana bars
harness (FARTCOIN, JITOSOL, POPCAT, RAY, SOL, WETH, WIF). Entry point:
`main.ts`, speaking the line protocol through the vendored SDK in
`vendor/makefun-bars.ts`.

## Strategy

Buy hourly washouts, sell the bounce. Two books share one risk frame:

- **Washout book.** Symbols down hard over 24h/12h/6h with RSI under 40 are
  bought deepest-first (max 3 positions, 2 per bar). Clips are ~25% of
  equity, scaled down for volatile names (inverse ATR%) and up for deeper
  washouts, with one scale-in tranche ~2.6% below cost. Exits: 4.4% hard
  stop, ~3.5% take-profit stretched by entry depth, a tight trailing exit
  once the bounce is underway, an RSI blow-off exit, and a 43-bar time stop.
- **Dip book.** Shallower 6h/12h dips get ~7% clips with a dip-scaled
  take-profit, a 1.5% stop and a 20-bar time stop; a cold-open trigger buys
  symbols already down hard in a window's first 12 bars.

The median 24-bar return gates everything: no entries below -8.3%, and a
crash guard (median under -9% or 6+ symbols down 6%+) shrinks washout clips
to a quarter and pauses the dip book. No new entries open in the last 16
bars of a 72-bar cycle, profitable positions are banked in the final 2 bars,
and a pacing rule keeps projected fills above the harness minimum.

Sizes are floored to integer micro-USDC and capped by the harness weight
room and decision-time cash, so sell proceeds never fund same-reply buys.
Only `+ - * /` and `Math.sqrt` are used; nothing reads the clock, the
environment or a random source, so both harness executions produce
byte-identical action logs.

## Local grading

```
node <kit>/cli/makefun.mjs grade-local --kit <kit> --bot . --driver process
```
