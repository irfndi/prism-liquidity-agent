---
"prism-liquidity-agent": patch
---

Add read-only `prism forensics --strategy-scorecard` (JSON + Blood text frame): closed live and paper cohorts sliced by entry market stage (#574), ticket-size/overhead bucket (#590) and fee-realization arm (#594), backed by the read-only Blood `strategy-scorecard-ledger` bsqlite query with TS fallback and parity oracle. Evidence only — no live strategy knob or config default changes.
