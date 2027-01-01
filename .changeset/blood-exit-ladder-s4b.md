---
"prism-liquidity-agent": patch
---

Add the default-off shadow exit-ladder decision assembly (Blood orchestration slice S4b): the `exit-ladder` family in `native/blood/exit_ladder_kernels.blood` decides the normal-lane economic exit precedence over the per-gate firing verdicts of `firstEconomicExit` (winning gate, EXIT/HOLD action, confidence in ppm, ordered firing gates), with a pure TS oracle (`engine/blood-exit-ladder.ts`), an exhaustive 256-case generated fixture, a stateless `exit_ladder_inputs`/`exit_ladder_verdicts` orchestrator-v1 round-trip and a shadow compare at the live call site. No live behaviour change: TypeScript stays authoritative, the flag stays `PRISM_BLOOD_ORCHESTRATOR=shadow` (default off), and keys/signing/RPC/TLS/HTTPS/ledger writes stay in TypeScript.
