---
"prism-liquidity-agent": minor
---

Make the `strategy-guards` (`drift_rejects`, `accrual_allowed`), `tx-priority` and `version-policy` (`blocks_action`) Blood kernels primary: they always dispatch through the persistent Blood worker regardless of the opt-in worker/shadow flags and carry no TypeScript twin. Delete the duplicated TypeScript predicates (`driftGateRejected`, `paperFeeAccrualAllowed`, `cappedPriorityFeeMicroLamports`, `versionPolicyBlocksAction`) and migrate their callers, with documented per-gate worker-unavailable failure policies (drift fail-closed reject, paper accrual fail-closed skip, priority fee fail-safe zero fee, version policy fail-open) while keeping the committed fixtures, parity harness and tests as the frozen oracle. The skipped `fee_known` and `blocks_enter` subkernels remain TypeScript.
