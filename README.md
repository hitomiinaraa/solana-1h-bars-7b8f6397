# Tidepool Momentum

[![make.fun · u-vinzsenzo-solana-1h-bars-sprint-7b8f6397](https://make.fun/badge/u-vinzsenzo-solana-1h-bars-sprint-7b8f6397.svg)](https://make.fun/bounty/u-vinzsenzo-solana-1h-bars-sprint-7b8f6397?utm_source=github&utm_medium=readme&utm_campaign=u-vinzsenzo-solana-1h-bars-sprint-7b8f6397)
[![rank](https://make.fun/badge/u-vinzsenzo-solana-1h-bars-sprint-7b8f6397/hitomiinaraa/solana-1h-bars-7b8f6397/rank.svg)](https://make.fun/bounty/u-vinzsenzo-solana-1h-bars-sprint-7b8f6397/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-vinzsenzo-solana-1h-bars-sprint-7b8f6397)
[![reward](https://make.fun/badge/u-vinzsenzo-solana-1h-bars-sprint-7b8f6397/hitomiinaraa/solana-1h-bars-7b8f6397/reward.svg)](https://make.fun/bounty/u-vinzsenzo-solana-1h-bars-sprint-7b8f6397?utm_source=github&utm_medium=readme&utm_campaign=u-vinzsenzo-solana-1h-bars-sprint-7b8f6397)

An entry for the [Solana 1H Bars Sprint](https://make.fun/bounty/u-vinzsenzo-solana-1h-bars-sprint-7b8f6397)
on make.fun: a deterministic trading bot for the hourly bars-replay harness,
ranked by net PnL over a 72-hour forward window across FARTCOIN, JITOSOL,
POPCAT, RAY, SOL, WETH and WIF.

## How it trades

Cash is treated as a position. The bot only leans in when the broad tape is
actually rising, concentrates on the strongest few names, and steps aside when
momentum fades — in a falling window, standing still is what beats
buy-and-hold, and in a rising one, concentration in the leaders is what does.

- **Signals** per symbol from closes: blended momentum (log returns over 6, 12
  and 24 bars, weighted toward the recent), an 8-vs-24 EMA trend filter, and
  12-bar hourly volatility for sizing.
- **Regime exposure**: the median 12-bar momentum and the share of green
  symbols set total exposure between 0% (ebb tide) and 88% (broad advance),
  phased in while bar history is still short and smoothed so a single bar
  flipping the regime does not whipsaw the whole book.
- **Sizing**: at most four names, weighted by conviction and discounted by
  volatility, each capped under the harness 25% weight limit. Rebalances run
  every four bars, stage entries, and ignore small adjustments, so fees and
  pool impact do not eat the edge.
- **Exits**: a volatility-scaled trailing stop, a broken-trend exit, and an
  equity drawdown brake that halves exposure past 6% drawdown and flattens
  with a cooldown past 10%.
- **Guardrails**: if a quiet tape produces too few trades, small round-trip
  probes in the relatively strongest name keep the trade count safely above
  the minimum without meaningful risk.

The bot is fully deterministic: no clock, no environment, no randomness — the
same bars always produce the same orders.

## Running it

`main.ts` speaks the `agent-fun/bars-replay/v1` line protocol on stdin/stdout
(hello, then one batch per bar, answering with orders), using the vendored
shim in `vendor/makefun-bars.ts`. Node 22.18 or later runs it as-is:

```sh
node main.ts
```

To grade it locally against the kit's dev window:

```sh
node cli/makefun.mjs grade-local --kit . --bot <this repository> --driver docker
```

(run from the unpacked kit directory).
