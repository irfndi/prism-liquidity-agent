---
"prism-liquidity-agent": minor
---

Make the `epoch` and `provenance` Blood kernel families primary (Phase 4 batch 22): epoch window membership, config-epoch buckets, candidate precedence, lookback start and priced-close sample comparability dispatch through the shared primary path, and stats-source measured/comparable decisions dispatch through the `provenance` kernel. The retired TypeScript twins (`epochWindowContains`, `configEpochBucket`, `epochCandidatePrecedes`, `epochLookbackStart`, `epochSampleComparable`, `isMeasuredStatsSource`, `hasCompatibleMeasuredStatsSource`) are deleted and every live caller migrated; the Python-free frozen fixtures, new frozen oracle modules and parity checks remain the contract. Epoch diagnostics fail safe to no signal; provenance fails closed to not-comparable. Float epoch-regression arithmetic, source/provider projection and the synchronous offline simulator stay TypeScript.
