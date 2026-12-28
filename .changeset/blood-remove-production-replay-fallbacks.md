---
"prism-liquidity-agent": minor
---

Remove production TypeScript replay fallbacks: `evaluateRisk`, `evaluateAgentProposal`, `DLMMStrategy.checkVolumeAuthenticity` / `computeMetrics` and the shared quantized decision gates now require explicit Blood kernel verdicts and fail loudly or closed when an override is omitted. Relocate the eight frozen `engine/*-replay.ts` modules and the synchronous offline `decidePool` / `evaluateReplayPool` core into `ops/backtest/replay/`, where the offline backtest, fixture generators, parity scripts and replay tests inject frozen verdicts explicitly. Committed fixtures and parity gates are unchanged.
