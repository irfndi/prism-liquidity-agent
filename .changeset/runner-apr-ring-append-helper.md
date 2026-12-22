---
"prism-liquidity-agent": patch
---

Record every fresh fee-APR print in the runner confirmation ring, and make the
ring's append step a pure, testable contract.

`recordRunnerAprObservation` both decided whether a print was new and wrote the
newest-first ring inline. Its dedupe keys on the print's own `observedAtMs` —
which a fresh detail fetch does not publish (it sends null and the ring stamps
the cycle clock instead). After a restart whose corrected clock sits at or
behind the persisted head, a fresh print was therefore refused as a duplicate:
the head kept its old observation and the new one was never persisted, so a
boundary-crossing print could leave the streak count reading 1 where the real
history says 0. `appendRunnerAprObservation` now owns that step: a print with an
identity is deduped against the recorded identities (the same universe print
served twice is still refused), a print without one is a distinct observation
and is always recorded, stamped one tick past the head when the clock runs
behind so the ring keeps its newest-first order.
