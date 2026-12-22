---
"prism-liquidity-agent": patch
---

fix(risk): refuse a second ENTER on an already-held pool by default

The per-pool position cap now defaults to 1 instead of 2, so the global slot count
means distinct pools. A cap-3-vs-6-vs-10 paper A/B showed that raising the slot count
added duplicate positions on pools already held rather than new pools: 3 distinct pools
at cap 3 against 4 at cap 10 for 2.7x the capital, with the second tranche of capital
earning 21% of the first tranche's fee rate and the third earning nothing.

The refusal is audited as pool-held inside the allocation-gate census and names the pool
plus the position ids already held. It is an ENTER admission policy only: REBALANCE,
launch and runner scale-in, idle-redeploy of a new position, and positionless pools are
unaffected, and the multi-position machinery stays reachable by raising the knob to 2 —
which the ladder tight-and-wide legs need.
