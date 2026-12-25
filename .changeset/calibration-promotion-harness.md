---
"prism-liquidity-agent": minor
---

Add the calibration and promotion harness (#555 §1): four read-only, deterministic scripts with pure engine modules and fixture-DB tests.

- **Out-of-sample holdout calibration (`calibration:holdout`)**: evaluates System One `depositPick`, `toxicFlow`, `recoveryHold`, and `regimeStress` Brier score, ECE, and net profit-factor lift strictly on a timestamp-split holdout window (straddling samples purged), joining closed positions, `systemone_verdicts`, and `signal_snapshots` from a read-only SQLite path. Fail-closed on insufficient samples or unmeasured judgments.
- **Promotion readiness (`readiness:promote`)**: single machine-readable pass/fail gate for the #499 v1.0.0 graduation metrics (live days, priced closes, profit factor, positive mean net PnL, max drawdown, zero `prism audit-pnl` drift / rent-unaccounted, schema/binary compatibility) with explicit threshold constants and CLI overrides.
- **Rollback preflight (`rollback:preflight`)**: read-only check of backup archive manifest/checksums/DB integrity, live DB integrity, schema migration compatibility, binary/bundle/config compatibility, and an explicit no-destructive-step guarantee.
- **Bounded autoresearch (`autoresearch`)**: seeded, iteration-capped walk-forward threshold search over a profile with purged train windows, formal safety-floor/safety-switch/validator constraints that reject any relaxation, and advisory report/artifact output only (no automatic profile writes or promotions).
- Docs in `docs/calibration-promotion-harness.md`; tests in `bench/calibration-holdout.test.ts`, `bench/promotion-readiness.test.ts`, `bench/rollback-preflight.test.ts`, and `bench/autoresearch.test.ts`.
