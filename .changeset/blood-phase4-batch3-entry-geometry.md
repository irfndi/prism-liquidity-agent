---
"prism-liquidity-agent": minor
---

Blood primary take-over for the entry-geometry families `entry-band`, `runner-guards` (runner provenance) and `sol-bid` (research-lane active): their kernel decisions now drive `isRunnerLaunchEntry`, `resolveRunnerEntryGeometry` and `resolveRunnerBandGeometry`, dispatch even when the kernel-worker flags are off, and fail closed when the worker is absent (entry-band `fits: false`, provenance `false`, sol-bid `false`, runner geometry refused). The duplicated TypeScript `fitsBelowMarketBand` predicate and the inline runner-provenance truth table are deleted; fixtures, parity scripts and tests remain the oracle.
