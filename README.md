# Ignition Ladder Floor 48 Final

[![make.fun](https://make.fun/badge/u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899.svg)](https://make.fun/c/u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899)
[![rank](https://make.fun/badge/u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899/shincanx/pumpdec25-divaa-e3-q8m2x7/rank.svg)](https://make.fun/c/u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899)
[![reward](https://make.fun/badge/u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899/shincanx/pumpdec25-divaa-e3-q8m2x7/reward.svg)](https://make.fun/c/u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899)

Entry for the [Pump.fun 6H Paper Sprint (Dec 25)](https://make.fun/c/u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899) bounty on make.fun.

## Strategy

A fresh pump.fun curve that has already pulled 46-80 SOL of real quote reserve
has shown real ignition demand, yet is still far from completing. The bot buys
a 0.10 SOL initial clip there (0.20 SOL per-mint total budget), then ladders a
0.15 SOL add (clamped to the remaining budget) each time the curve price steps
another +8% above the previous rung.

Exits and adds are decided before new entries in every batch, and candidates
are considered in TradeEvent order. Winners are harvested by selling 70% at
1.70x value over filled buy SOL; the remainder rides a raw-peak trail that
arms at 1.10x and exits at half the raw peak value. Losers are cut at 0.80x,
and nothing is held longer than 3000 slots. At most 5 committed positions and
6 SOL of exposure; one initial entry per mint, ever.

Position value is estimated as `tokens*vq/(vt+tokens)/1e9*0.9875 - tx`, and
every buy is clamped by pending orders, the per-batch order cap, free cash,
the harness max-buy cap, the exposure cap and the per-mint total, with a
0.01 SOL minimum. Slippage is left wide open (10000 bps).

## Layout

- `main.ts` — the bot, run by the grader as `node main.ts`
- `vendor/makefun-bot.ts` — the make.fun replay SDK, vendored byte-identical
  from the competition kit

Dev-window result (grade-local, process driver): net +0.644 SOL, max drawdown
4.79%, 97 fills across 34 mints.

Bounty: https://make.fun/bounty/u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899
