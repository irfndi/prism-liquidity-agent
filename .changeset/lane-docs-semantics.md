---
"prism-liquidity-agent": patch
---

Finish lane docs/semantics: the Raydium paper lane now has a lifecycle-owned background refresh loop reusing the shared Orca/DLMM-Pro pattern (forked from the program fiber, interrupted on shutdown, deduped by the schedule interval + single-in-flight guard), and enabling any venue paper lane (Raydium/Orca/DLMM Pro) outside `PAPER_TRADING=true` is refused at config load by one unified guard. Add `docs/dlmm-pro-paper-lane.md` and AGENTS/llms mentions for the DLMM Pro paper lane. Fallen-angel TP-ladder semantics are now stated truthfully everywhere (exit reasoning, module header, lane and state-machine docs): any reached rung is a FULL exit at confidence 1, rung fractions are nominal only, and no remainder is automatically re-opened. Fix stale `MARKET_SCAN_UNIVERSE_SORT="tvl"` profile comments (paper-aggressive, paper-runner, live-bidask) that claimed a single-axis fee fetch — `"tvl"` is the dual-axis sentinel.
