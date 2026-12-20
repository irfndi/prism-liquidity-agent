---
"prism-liquidity-agent": patch
---

Speed up hot paths with measured before/after benchmarks: cache prepared SQLite statements per connection (writes ~1.2-1.55x faster, read paths ~1.05-1.08x), skip redundant secret-redaction work and cache configured-secret candidates in the logger (~1.75x per log emit), compute strategy bin stats in one pass (~1.5x), and skip unused TA/maturity/expected-profit replay inputs plus the regular-cadence median sort in the backtest simulator (~1.55x faster with byte-identical replay output).
