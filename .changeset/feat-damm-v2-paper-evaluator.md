---
"prism-liquidity-agent": minor
---

Add a pure, deterministic Meteora DAMM v2 (`cp-amm`) paper position simulator and cohort evaluation harness (`engine/venues/damm-v2-paper.ts`) with a read-only recorder/JSON evaluator CLI (`ops/damm-v2-eval.ts`), covering fail-closed admission gates, constant-product and bounded-range IL + measured fee accrual, exit rules, and an explicit promotion-readiness report.
