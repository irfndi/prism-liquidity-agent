---
"prism-liquidity-agent": patch
---

Add a persistent NDJSON worker mode to the Blood kernel host (`prism-blood-kernels serve`) plus the opt-in `PRISM_BLOOD_KERNEL_WORKER` TypeScript client with timeouts, crash restart, and in-process fallback. The flag is default-off and the existing TypeScript kernel math stays in place pending a canary soak.
