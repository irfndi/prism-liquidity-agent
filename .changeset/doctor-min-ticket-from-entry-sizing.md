---
"prism-liquidity-agent": patch
---

Make the doctor read the engine's effective min ticket instead of recomputing it.

`engine/config-conflicts.ts` re-derived `max(ENTRY_SIZE_FLOOR_USD, MIN_ENTRY_SIZE_USD, equity × MIN_ENTRY_SIZE_PCT)` locally while `engine/entry-sizing.ts` owns that definition for the execution tail. The two formulas agree today, so the doctor could only become wrong later — and when it did it would advise an operator to change a knob the engine no longer reads. The module now calls `effectiveEntryMinTicketUsd` and keeps the individual terms purely to attribute which knob is binding in the operator-facing message.

A grid test pins the doctor's value against the engine's across floor × min × pct × equity (including 0, negative, NaN and fractional inputs), and a source pin fails if a local re-derivation reappears.
