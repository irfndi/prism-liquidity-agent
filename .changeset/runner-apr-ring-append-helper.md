---
"prism-liquidity-agent": patch
---

Extract the runner APR confirmation ring's append step so the persistence rule
is a pure, testable contract.

`recordRunnerAprObservation` both decided whether a fee-APR print was new and
performed the newest-first ring write inline, so the rule that keeps a single
fee spike from qualifying a pool ("no already-seen-or-older print is ever
recorded twice, the ring is bounded and newest-first") could only be checked by
driving the whole screening closure. `appendRunnerAprObservation` now owns that
step in `engine/market-runner.ts` and the screener calls it; behaviour is
unchanged.
