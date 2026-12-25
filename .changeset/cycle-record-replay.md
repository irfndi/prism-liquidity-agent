---
"prism-liquidity-agent": minor
---

Record-and-replay of one scan cycle: `prism capture-cycle` records a paper cycle's input surface (redacted config, seeded database rows, every adapter/Data-API/venue/revenue/alert call, and the HTTP calls issued outside those services) plus the decision trace it produced; `prism replay-cycle` restores that state, answers the recording under a frozen clock, and re-runs the production scan loop through the unchanged decision chain, exiting 1 on the first divergent decision. The determinism gate pins both directions: an identical replay, insensitivity to fixture re-serialization, sensitivity to a changed decision gate, and independence from the capture source.
