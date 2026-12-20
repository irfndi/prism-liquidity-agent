---
"prism-liquidity-agent": patch
---

Harden cooldown, rotation, copy-signal and metadata-cache edge cases found by the tear/mutation audit:

- Pool cooldown exit writes (OOR, low-yield, churn throttle) now merge the persisted horizon and OOR count by max via `mergePoolCooldown`, so a shorter later exit can no longer overwrite an active longer cooldown when a pool holds multiple positions. Formal coverage extended in `Cooldown.tla` / `CooldownExitHorizonBuggy.cfg`, Lean kernels (`cooldown_merge_until`, `cooldown_merge_oor_count`) and parity vectors.
- Rotation arms stamped in the future (clock rollback or edited `rotarm:` metadata) are rejected as stale instead of a negative age extending the TTL indefinitely.
- Copy-signal feed `/health` clamps accepted future-skewed v2 envelope ages to 0 (never negative) and retention overflow keeps the newest rows by `observedAt` rather than arrival order; the follower consumer negative-caches feed fetch failures (bounded 30s backoff) and invalidates cached feed data when the endpoint/token changes, preventing an unreachable feed from retrying for every pool decision.
- Persisted token-metadata timestamps in the future now fail closed as stale/refreshable, and metadata-price promotion rejects prices with missing, non-finite or future `priceFetchedAt` instead of restamping them as fresh.
- Proposal enqueue uses an IMMEDIATE SQLite transaction, matching the approval boundary so concurrent daemon/CLI writes cannot fail a deferred read-to-write lock upgrade.
