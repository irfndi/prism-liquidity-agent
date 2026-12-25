---
"prism-liquidity-agent": minor
---

Clamp single-sided entry ranges to the bins the deposit can actually fund, track OOR side, and mirror single-sided leg/bounds parity in paper mode.

- `engine/entry-range-guard.ts` adds `resolveFundedBinBounds` (single-sided-Y stops at the active bin; single-sided-X starts at it; fails closed when no funded bin remains), `classifyOorSide` (`"above" | "below" | null`), and legacy-position funded-bounds resolution.
- Live entry planning/execution (`engine/adapter/entry-planning.ts`, `engine/adapter/live/position-entry.ts`, `engine/cycle/live-entry.ts`) clamps single-sided bounds before opening the on-chain position and persists the funded bounds. Legacy single-sided rows keep their persisted range but OOR/valuation tracking uses the effective funded bounds.
- `engine/cycle/live-pool-valuation.ts` tracks and exposes `oorSide` on range-tracking output and position runtime state, so above-range (all-quote) and below-range (all-base) OOR are distinguishable.
- Paper entries (`engine/paper-ledger.ts`, `engine/cycle/paper-execution.ts`) apply the same funded bounds and single-sided leg split as live entries instead of booking a 50/50 two-sided symmetric range.
