---
"prism-liquidity-agent": patch
---

Add a batched async Blood kernel seam for the offline replay driver and switch the replay core to Blood-primary `decide-guards` dispatch, deleting the frozen `ops/backtest/replay/decide-guards.ts` mirror (moved to the frozen fixture/parity oracle `scripts/blood/oracle-decide-guards.ts`). The remaining frozen replay mirrors stay listed with reasons until their families move onto the same seam.
