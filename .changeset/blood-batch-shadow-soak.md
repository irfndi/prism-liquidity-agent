---
"prism-liquidity-agent": patch
---

Add a `batch` NDJSON request to `prism-blood-kernels serve` (one response line for the whole ordered batch with per-item error isolation), plus the opt-in `PRISM_BLOOD_KERNEL_SHADOW=1` comparison mode in `engine/blood-kernels-worker.ts` with mismatch logging, rate-limited redacted warnings, and soak counters exposed under `bloodKernel` on `GET /v1/capabilities`. Flags stay default-off; TypeScript remains the fallback.
