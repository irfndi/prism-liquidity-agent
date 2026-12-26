---
"prism-liquidity-agent": minor
---

Pin `@meteora-ag/dlmm-pro-sdk@0.2.0` and add an opt-in Meteora DLMM Pro live-execution seam (`DLMM_PRO_LIVE_ENABLED=false`): a plain-TypeScript SDK port, `PolicyGuardedSigner` DLMM Pro program allowlisting, and a fail-closed `DlmmProLiveAdapter` (the venue stays paper-only in the registry and is not wired into the scan loop).
