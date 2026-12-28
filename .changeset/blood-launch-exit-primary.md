---
"prism-liquidity-agent": minor
---

Make the `launch-exit` Blood kernel family Blood primary: the live launch exit path (`launchExitEvaluation` in the cycle exit evaluation) now quantizes USD to integer cents, percentages to basis points and timestamps/durations to integer milliseconds at the edge and dispatches the five-rule chain (timebox > volume-decay > drawdown > fee-il > stale-no-fee) through the shared primary batch path with no TypeScript twin; the five mirrored TypeScript predicates are deleted from `engine/launch-position.ts` and the dust-fee freshness gate plus the `[launch-...]` reasoning string stay host projections. Worker absence, malformed responses and out-of-grid projections fail safe (no EXIT).
