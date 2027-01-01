---
"prism-liquidity-agent": patch
---

test(tla): model the autonomous EVM canary lane

Adds a pure-Everystate TLA+ model for the Wave 9C-1 EVM micro-canary lane policy: one 1-slot lane over a non-empty operator allowlist, unknown mint broadcasts blocking new opens until reconciled, daily entry/loss/gas caps gating ENTER only, closes booked exactly once with the seat vacated, and sovereign EXIT under a disabled lane switch, a cleared allowlist, exhausted caps, an armed pool cooldown and a diverging paper shadow. The fixed config holds every invariant; seven negative controls each first-violate exactly their named invariant (`AtMostOneOpen`, `ExitAlwaysAllowed`, `UnknownMintBlocksOpen`, `NoOpenWhenDisabled`, `LossCapBlocksEntryOnly`, `ClosedOnce`, `NoOpenWithoutPools`). `bun run verify:tla` executes the full registry (227 configs) with zero Java.
