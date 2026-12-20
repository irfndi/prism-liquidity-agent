---
"prism-liquidity-agent": minor
---

Replace the force-update `process.exit(1)` shutdown with an enter-only version halt: add `engine/version-policy.ts` (schema v1 signed `version-policy.json` with Ed25519 verification, grace window, fail-open staleness/override/unverified handling, and the `versionPolicyBlocksAction` ENTER-only invariant), enforce `[version-gate]` on every new ENTER in the shared decision tail and idle-redeploy path while leaving EXIT/REBALANCE/settlement/claims/reconcile/`prism close` free, persist `versionPolicyForceHalt` metadata instead of exiting, add `prism update --check-policy [--json]`, and add Lean kernels/laws + TLA+ `VersionPolicy` fixed/buggy models with differential and program tests.
