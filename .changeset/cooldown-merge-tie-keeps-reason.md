---
"prism-liquidity-agent": patch
---

Keep a pool cooldown's recorded reason when a second writer only ties its
horizon.

`computeCooldownForExit("low-yield", …)` returns the static `oorCooldownMs`
whenever fee density is unavailable or the density feature is off — the same
duration an OOR exit arms. Two positions exiting one pool in one cycle produce
identical horizons, and the tie handed the row to the second writer, rewriting
an OOR-escalation cooldown's reason to `low-yield`. `reason` is the only record
of why a pool is blocked, so that relabel erased the escalation history the
merge exists to protect. A tie now keeps the persisted reason; a longer horizon
still takes over.
