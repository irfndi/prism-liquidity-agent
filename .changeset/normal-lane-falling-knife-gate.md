---
"prism-liquidity-agent": minor
---

feat(gates): block falling-knife ENTERs on the normal lane while the bin-drift ring is cold.

`[drift-gate]` reads the in-memory recent-bin ring, so on a cold ring (fresh process, young pool) it
fails OPEN and a pool already proven to be bleeding over the last day could still be admitted. The
normal lane now uses the same `isKnownFallingKnife` predicate the runner/launch lanes rely on, anchored
to the DB snapshot instead: when drift is unknown, the known ~24h snapshot change (≥ 20 h anchor span)
is a drop beyond the floor, and the pool carries a non-major leg, the ENTER is rejected with an audited
`[falling-knife-gate]` row (confidence 0, not executed).

- `NORMAL_LANE_FALLING_KNIFE_BLOCK_ENABLED` (default `true`) — the gate's own switch; `false` restores
  the pre-gate behaviour exactly (cold-ring drift stays fail-open).
- `NORMAL_LANE_FALLING_KNIFE_DROP_PCT` (default `0.25`, accepted 0.01–0.9) — the drop floor, sharing
  the runner/launch default constant.

Fail-open is preserved where it matters: an unknown change (true cold start, < 20 h anchor span) never
blocks, and the runner/launch lanes keep their own drift floors untouched. Field basis (2026-12-23):
Cheese/SOL re-entered at 05:16 — ~24 h after a loss-cap close, with the token −36 % on the day — for
−$4.70, an entry the 12 h pool cooldown cannot reach because the gap exceeded it.
