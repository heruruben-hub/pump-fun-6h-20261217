# Mature-Curve Tape Momentum

[![make.fun](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123.svg)](https://make.fun/c/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123)
![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123/heruruben-hub/pump-fun-6h-20261217/rank.svg)
![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123/heruruben-hub/pump-fun-6h-20261217/reward.svg)

A deterministic paper-trading bot for make.fun's `pumpfun-replay/v2` harness
(competition page: https://make.fun/c/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123).
Paper money only; no real funds are traded.

## Strategy

Most fresh pump.fun curves die immediately, so the bot never buys a launch.
It watches each curve's recent trade tape and only enters once a curve is
mature (about ten minutes old) and strangers are still pushing SOL in:

- net inflow over the last 45 slots, from several distinct buyers, with no
  single wallet dominating the buying;
- price rising over the window but not already vertical, and holding near
  its window high;
- real SOL reserve in a sane band, and the creator has not sold recently.

Sizing is flat and small (0.08 SOL, one buy per position, never added to):
local replay showed pyramiding into strength was the biggest loss source,
while a flat stake across many mature curves kept drawdown in low single
digits. Exits are mechanical: a stop against cost, a tight trailing stop
once the position has been green, a fade exit when the tape flips to heavy
net selling, an immediate exit if the creator sells while holding, and time
caps so capital recycles. A small guardrail probe round-trips a liquid curve
only if the distinct-coin count lags the pace needed for the 20-coin
round-trip minimum.

On the kit's dev window (grade-local, process driver): net PnL about
-0.19 SOL on 10 SOL, 131 fills over 64 coins, max drawdown about 2.5%,
guardrails met. The dev window is one sample; the final window is a fresh
six hours.

## Layout

- `main.ts` — entrypoint; speaks `agent-fun/replay/v2` via the vendored SDK.
- `strategy.ts` — the whole strategy (`createBot`), pure and deterministic:
  no clock, no randomness, no I/O.
- `vendor/makefun-bot.ts` — the kit's SDK shim, vendored unchanged.

Run with Node 22.18 or later: `node main.ts` (reads hello/batch lines on
stdin, writes order replies on stdout).

## License

MIT — see `LICENSE`.
