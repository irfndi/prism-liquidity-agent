---
"prism-liquidity-agent": patch
---

Replay parity for the AX-X pool cooldown and consecutive-loss breaker, so cooldown policy can be
measured offline before it ships. The replay kernel had no cooldown model and no position loss-cap
exit at all, so `LOSS_CAP_COOLDOWN_MS` (#809) could only be argued from the closed-row ledger.

`ops/backtest/cooldowns.ts` models the arm/merge/block sequence over the engine's own
`computeCooldownForExit` (no second copy of the duration math): an EXIT arms the cooldown its live
trigger class deserves (loss-cap, OOR with its repeat escalation, low-yield), the generic re-entry
throttle arms on every exit, and a per-pool consecutive-loss streak arms the breaker cooldown at the
Nth priced loss and resets on a priced win or flat. Blocks merge by max horizon and never shorten an
active block, matching the live persisted cooldown. The driver arms on EXIT and rejects a cooled
ENTER with an audited `[cooldown]` census tag instead of a phantom hold.

The replay kernel also gained the age-free `[position-loss-cap]` EXIT (`--max-position-loss-pct`,
live default 0.35, absent = off) with live confidence and the shared
`isPositionLossCapBreached`/`positionLossCapReasoning` helpers, because a loss-cap cooldown knob with
no loss-cap exit would be dead. Every new duration defaults to 0, so an unconfigured replay keeps its
previous close sequence exactly.

`bench/backtest-cooldowns.test.ts` pins the model (defaults, trigger mapping, max-horizon merge, OOR
escalation, breaker trip/reset) and measures the #809 counterfactual on the recorded 2026-12-22/23
window: `handoffs/lp-ledger/2026-12-23.json` Cheese/SOL + SAPLING/SOL closed 6 times for −$24.80 net,
and the shipped 12h loss-cap cooldown blocks the two re-entries that sit inside it, leaving 4 closes
and −$15.12 (−$9.68 avoided). That fixture is a LEDGER replay of the recorded open/close times, not a
tick replay: real ticks for the window are not available offline. A separate synthetic tick series
asserts the kernel wiring (cooldown rejections and fewer closes).
