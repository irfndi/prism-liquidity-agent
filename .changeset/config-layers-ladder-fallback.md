---
"prism-liquidity-agent": patch
---

Config layers: unify the §10.1 ladder slot fallback across the paper and live gate owners via the shared T1-7 helper (effectiveMaxPositionsPerPool), replacing the hardcoded ?? 2 with the derived slots only when lanes.ladder is on and the loader's one-slot default otherwise, and warn at config load when an explicit MAX_POSITIONS_PER_POOL=1 makes the ladder inert. Profiles with no prism.toml and no env override stay byte-identical.
