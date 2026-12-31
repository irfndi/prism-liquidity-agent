---
"prism-liquidity-agent": minor
---

Wire the pure 8-gate early-token discovery filter into the launch/runner ENTER lane behind the opt-in, paper-only `EARLY_TOKEN_8GATE_ENABLED` flag (default `false`):

- `engine/cycle/early-token-8gate-adapter.ts`: builds `EarlyTokenGateSnapshot` honestly from cycle/pool/datapi/discovered/token-risk/mint-authority data, passing missing runtime inputs as `null` so `evaluateEarlyTokenGates` fails closed (`unknown:<gate>`). Exports `EARLY_TOKEN_8GATE_TAG` and `evaluateLaunchEarlyToken8Gate` returning `{ allowed: true }` or a rejection carrying `[early-token-8gate]` plus `formatEarlyTokenGateSummary(result)`, `status`, `failedGates` and `unknownGates`.
- `engine/cycle/live-entry-launch-lane.ts`: when `earlyToken8GateEnabled === true`, evaluates the gate before finalizing a launch/runner ENTER and records an explicit rejected ENTER audit row on failure; when `false` the lane is byte-identical. ENTER-only — EXIT evaluation, stop-loss, rebalance and cooldown logic are untouched.
- Config surface: `EARLY_TOKEN_8GATE_ENABLED` parsed in `engine/config/sections/launch-venues.ts`, classified as a paper-only Tier 2 research flag (`engine/config/paper-only-guard.ts`, `engine/config/research-registry.ts`, `engine/config/fields.ts`, `engine/config/types-core.ts`) and documented in `docs/research/tier2-research-flags.md` / `.env.example`. On live (`PAPER_TRADING=false`) the paper-only guard disarms an armed value with a structured warning.
- Tests in `bench/early-token-8gate-launch.test.ts` cover config defaults/env parsing/paper-only guard/registry ordering, adapter pass/fail/unknown/authority cases, and launch-lane wiring (off unchanged, reject audited, complete passing snapshot permitted).
