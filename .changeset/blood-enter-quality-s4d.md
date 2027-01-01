---
"prism-liquidity-agent": patch
---

Add the default-off shadow enter-quality decision assembly (Blood orchestration slice S4d): the `enter-quality` family in `native/blood/enter_quality_kernels.blood` decides the shared ENTER quality gate precedence over the per-gate firing verdicts of `checkEnterQualityGates` (runner-drift gate, regime gate, TA gate, drift gate, falling-knife gate, overextension gate, fee/IL gate, fee-volatility gate, LVR gate): winning gate tag, REJECT/PASS action and the ordered firing-gate list. Adds a pure TS oracle (`engine/blood-enter-quality.ts`), a generated 512-case fixture, a stateless `enter_quality_inputs`/`enter_quality_verdicts` orchestrator-v1 round-trip and a shadow compare at the live `checkEnterQualityGates` call site. No live behaviour change: TypeScript stays authoritative, the flag stays `PRISM_BLOOD_ORCHESTRATOR=shadow` (default off), and keys/signing/RPC/TLS/HTTPS/ledger writes stay in TypeScript.
