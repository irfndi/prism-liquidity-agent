---
"prism-liquidity-agent": minor
---

Make the `falling-knife` and `ta-profit-floor` Blood kernel families primary on the live paths (Phase 4 batch 20): the normal-lane falling-knife hysteresis gate dispatches the integer-bps/ms `falling-knife` kernel (fail closed), and the TA-exhaustion relative profit floor plus its P&L gate conjunction dispatch the integer-cents/bps `ta-profit-floor` kernel (fail safe, no exit). The mirrored TypeScript predicates (`evaluateFallingKnifeHysteresis`, `taExhaustionEffectiveMinNetUsd`, `taExhaustionPnlGateSatisfied`, `maybeTaExhaustionExit`) are deleted; the synchronous offline replay core keeps `ops/backtest/replay/ta-profit-floor.ts`, and the committed fixtures plus frozen oracles remain the parity contract.
