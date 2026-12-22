---
"prism-liquidity-agent": patch
---

Report promise-seam rejections through the typed error channel in the scan cycle. `Effect.promise` types its error as `never`, so a rejection became a fiber defect that `Effect.catch` cannot observe: three fail-open handlers (`holder-cluster` screen, SystemOne shadow/batch consult) could never run, and a defect escaping a per-cycle seam ends the engine process through `run-engine.ts`'s top-level cause handler. The affected seams now use `Effect.tryPromise` — behind one `consultTokenRisksFailOpen` helper for the ENTER-gate token-risk consults — so a failed consult yields "no signal" and the cycle continues, and the fallen-angel discovery lane keeps its previous candidate set instead of dying. "Fall back to no signal" for the holder-cluster screen and the runner/token-risk gates is unchanged intent, now actually reachable.

Also marks the cycle-teardown telemetry block non-fatal (a failure there replaced the cycle's own result) and gives the independent hot-path reads (token metadata, reserve balances, mint authorities, wallet composition) explicit `Effect.all` concurrency, per the repo's `Effect.all` rule.
