---
"prism-liquidity-agent": patch
---

refactor(gates): audit candidate-gate rejections and stop stamping HOLD execution errors

The measured ENTER candidate conditions (fee/IL > 1.5x minimum when measured, volumeAuth > 0.8, binUtilization > 0.4, TVL > 2x minimum) are now one pure verdict helper (`evaluateCandidateGates` in strategy-service.ts) returning `{passed, failures: [{leg, actual, required}]}` with the floors as named constants, shared by the live ENTER slot, idle-redeploy capture, and replay (`evaluate-pool.ts`) — replacing `passesMeasuredCandidateGates`. A failing live candidate now writes an explicit `[candidate-gate]` ENTER audit row naming every failing leg's actual/required values (consuming the slot like `[weighted-score]`) instead of silently falling through to the default HOLD, so gate forensics no longer bucket the largest rejection class as `other`. HOLD decisions return error-free from both the live and paper executors (HOLD executes nothing by design), so HOLD audit rows no longer carry a `No live/paper execution path for action: HOLD` error. ENTER/EXIT decisions are unchanged; the Lean `candidate_gates` kernel and parity vectors are untouched and remain green.
