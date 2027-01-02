---
"prism-liquidity-agent": patch
---

Expose per-label primary-mode counters (`primaryByLabel`: `decisions`, `mismatches`, `fallbacks` for the eight S4a–S4h assemblies plus the schedule resolver) on the read-only `/v1/capabilities` `bloodOrchestrator` block, with OpenAPI and contract updates, so the S6 cutover gate G3 can attest per-assembly exercise. Aggregates, defaults and behaviour are unchanged.
