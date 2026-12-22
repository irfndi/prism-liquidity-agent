---
"prism-liquidity-agent": patch
---

Stop a provider switch from reading as a real TVL move.

`statsSource: "geckoterminal"` is a trust class shared by two producers that measure TVL differently: DexScreener's `liquidity.usd` and GeckoTerminal's `reserve_in_usd`. A cycle where DexScreener answered, followed by one where it failed and GeckoTerminal answered, produced two snapshots tagged identically but measured differently — and TVL velocity banked the measurement gap as a real liquidity move into the capital-protection EXIT (floor 30%) and the depeg/drain detector, contradicting the compatibility helper's own docstring. It could force a spurious EXIT but never an ENTER, so it was bounded; it was still wrong.

The producer is now carried beside the tag: `StatsProvider` on `PoolState` and `PoolSnapshot`, stamped by each secondary enrich path (`enrichPoolFromDexscreener` / `enrichPoolFromGecko`), persisted in a new nullable `pool_snapshots.stats_provider` column (schema v53) and read back through the full and light projections. `hasCompatibleMeasuredStatsSource` takes both observations and requires the producer to agree as well as the tag, so a fail-through between the two secondary providers computes zero velocity instead of a fake move. Rows captured before v53 record no producer, and a comparison where BOTH sides are unrecorded keeps the previous tag-only behaviour — replay of existing history is unchanged, and an unknown producer is never guessed.

This is the minimal fix, not the tagged-union refactor: the tag keeps its meaning for every gate, only comparability gains the producer dimension.
