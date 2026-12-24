---
"prism-liquidity-agent": patch
---

feat(audit): money float audit and an integer-exact settlement sale-impact guard

`docs/money-float-audit.md` enumerates every float-derived value that reaches a host decision
(fee/IL, stop-loss, trailing drawdown, settlement shortfall, exit impact, cooldowns, sizing),
its source and precision, and ranks it by decision risk. The gate named in
`docs/blood-migration.md` is the float boundary: a Blood host has nothing integer-exact to diff
against.

The first slice moves the settlement sale-impact guard from float-compared to integer-compared:
`settlementShortfallBlocks` compares spot and quoted value as integer USD (1e-12-USD units)
with the exact BigInt inequality of the Lean twin `settlement_shortfall_blocks`, against the
cap in integer basis points. Decisions are bit-identical on the existing settlement fixtures
and a seeded sweep; the guard keeps its fail-open behaviour for unpriceable legs and premiums.
