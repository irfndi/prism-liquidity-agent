---
"prism-liquidity-agent": patch
---

Reconstruct missing live entry overhead from chain evidence (`prism audit-pnl --apply-overhead-repair`), guard recent overhead-null rates above 5%, persist adapter-overhead/exit-SOL-price provenance on ENTER/EXIT events, and keep zero-basis / rent-unaccounted rows out of report performance cohorts while surfacing rent-unaccounted counts in the LP-score coverage line.
