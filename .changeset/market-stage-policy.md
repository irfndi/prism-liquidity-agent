---
"prism-liquidity-agent": minor
---

Add market-stage shadow telemetry and paper-first Crash/Thin ENTER throttling (Issue #574 Slice 2–3).

- Always-on shadow telemetry wires the pure market-stage classifier once per scan cycle from pre-fetched inputs (persisted bounded SOL/USD daily ring, measured datapi aggregate fee altitude vs trailing baseline, shared herding assessment, optional SOL drawdown) and persists bounded history in SQLite metadata. `prism status` / `prism report` expose the current stage, known flags, reasons and recent history additively.
- New opt-in, default-OFF ENTER-only policy keys `MARKET_STAGE_POLICY_ENABLED` (false), `MARKET_STAGE_THIN_FEE_FLOOR_MULT` (2) and `MARKET_STAGE_THIN_SIZE_MULT` (0.5): crash blocks new ENTERs only; thin raises the measured market fee-APR floor and scales ENTER size down while respecting the min-ticket rule. Unknown/unmeasured stages fail open; EXIT/REBALANCE/risk gates are untouched.
- Formal coverage: Lean `market_stage_*` kernels/laws/parity vectors and `native/tla/MarketStage.tla` with a fixed config plus three single-defect negative controls.
