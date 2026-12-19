---
"prism-liquidity-agent": patch
---

Phase 1B god-file modularization (move-only): extract the pure adapter leaves
(`engine/adapter/types-and-constants.ts`, `discovery.ts`, `entry-planning.ts`,
`withdrawal-settlement.ts`) out of `engine/adapter-service.ts` and the pure
config parsing/warning policy (`engine/config/parse.ts`,
`engine/config/warnings.ts`) out of `engine/config-service.ts`, then tighten
both file-size caps to their measured close (9,302 and 4,490 lines). No logic,
signature, warning-text, or public-surface change; settlement/PnL arithmetic is
unchanged and still pinned by `bench/lean-parity.test.ts` and
`bench/pnl-cycle-audit.test.ts`. The import-boundary allowlist stays at the
single 17-module SCC: effectful config validators that need `errors.ts` stay in
`config-service.ts` until the Phase 6 section split. The plan ADR now assigns
every allowlisted file an owning phase (D1/D2) and records the validator
boundary (D3).
