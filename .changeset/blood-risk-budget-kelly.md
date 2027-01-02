---
"prism-liquidity-agent": patch
---

Port the opt-in LP risk-budget and fractional-Kelly sizing ceilings into a `risk-budget-kelly` integer kernel (TS integer oracle → Lean `risk_budget_kelly` → Blood), proving the throttle is shrink-only (`kellyMultiplierBps <= 10000`, `finalSizeMicroUsd <= staticCeilingMicro`, monotone in the static ceiling, conservative on insufficient samples and non-positive edges) with fixtures/parity and an opt-in runtime shadow comparison. No config knobs, migrations, or live sizing behavior change.
