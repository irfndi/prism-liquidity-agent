---
"prism-liquidity-agent": patch
---

Route the remaining frozen replay mirrors (`fee-il`, `fee-decay`, `capital-exit`, `ta-profit-floor`, `ops-market-guards`, `wallet-reserve`, `provenance`, `normal-bidask`, `risk`) through the batched `ReplayKernelSession` Blood seam and delete them from `ops/backtest/replay/`; their test/fixture oracles now live under `scripts/blood/oracle-replay-*.ts`.
