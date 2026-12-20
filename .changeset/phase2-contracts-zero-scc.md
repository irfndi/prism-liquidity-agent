---
"prism-liquidity-agent": patch
---

refactor(phase2): split `engine/services.ts` into domain contract modules under `engine/contracts/*`, compose `DbApi` and `AdapterApi` from cohesive domain/capability sub-interfaces, and remove the last 17-module SCC allowlist so the engine/CLI/ops import graph is cycle-free.
