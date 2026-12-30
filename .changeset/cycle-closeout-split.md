---
"prism-liquidity-agent": patch
---

refactor(engine): split the last three large cycle modules (`live-pool-screening`, `scan-universe`, `live-decision-risk`) into stage-scoped helper modules under 1,200 LOC each, with narrowed stage runtime/frame types and explicit replay-lane blocker classifications.
