---
"prism-liquidity-agent": minor
---

Add end-to-end SIGKILL crash-recovery chaos drills and paper-vs-live realism drift forensics (Issue #895).

- **Chaos drills:** `bench/chaos-drills.test.ts` spawns real worker processes running the production scan program on a file-backed SQLite DB + deterministic recorded-chain adapter, kills them with `SIGKILL` at durable ENTER-pending, EXIT-pending, partial-settlement-chunk and fee-claim phase boundaries, restarts against the same DB/chain, and asserts zero double-broadcast, zero orphaned/phantom positions, no double-counted realized PnL, and `prism audit-pnl --json` drift 0. The normalized repeatable report is written to `bench/tmp-chaos/chaos-report.json`; run with `bun run test:chaos`.
- **Test-only hooks:** new `engine/chaos-drill.ts` is a no-op unless `PRISM_CHAOS_DRILL_PHASE` and `PRISM_CHAOS_DRILL_READY` are set, keeping production behavior unchanged.
- **Paper-vs-live drift:** new pure/read-only `engine/paper-drift.ts` + `prism forensics --paper-drift --paper-db <path> --live-db <path>` reports windowed drift on matched pools for fill rate, fee accrual error, swap/settlement slippage shortfall, priority-fee drag and net SOL PnL, with JSON + concise plain-text output and fail-closed unknown handling for missing/mismatched/unmeasured fields.
- **Docs/tests:** `docs/chaos-paper-drift.md` documents the drill matrix, invariants, metric definitions and flags; `bench/paper-drift.test.ts` covers fixture identities, unknown handling, `fast-check` aggregation properties and CLI invocation.
