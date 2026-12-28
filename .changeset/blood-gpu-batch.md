---
"prism-liquidity-agent": minor
---

Blood: add an opt-in GPU batch evaluation path (`bun run blood:gpu --gpu`) for the `pool-score`, `config-units`, and `fee-il` integer kernel families — PTX-compiled device C launched through the CUDA driver API, bit-identical to the Blood CPU binary on all 1,434 fixture rows, default-off with fail-open to CPU Blood then the TypeScript oracle, plus batch benchmarks and `docs/blood-gpu.md`.
