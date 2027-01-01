---
"prism-liquidity-agent": patch
---

Add a read-only exit-band counterfactual replay for the live ledger (`engine/exit-band-policy.ts`, `bun run exit-band` / `scripts/exit-band-report.ts`, `docs/exit-band-policy.md`). It replays position-loss-cap, confirm-poll, trailing-stop, fee-decay and net-bleed thresholds over a reconstructed per-position mark path and reports win rate, expectancy, total PnL, max drawdown and saved-loser outcomes as a sensitivity curve. No live default, risk gate, config key or exit-path wiring changes.

