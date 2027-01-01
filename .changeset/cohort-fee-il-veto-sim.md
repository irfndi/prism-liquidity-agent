---
"prism-liquidity-agent": patch
---

Read-only realized fee-vs-IL decomposition and a causal entry-veto simulator on the strategy scorecard: `prism forensics --strategy-scorecard --json` now carries a `vetoSimulation` block per cohort that splits every closed row into claimed fees and the liquidity leg, buckets the IL-dominant share by hold duration and quote leg, and replays candidate entry vetoes (pool prior loss, pool fee-vs-IL memory, pool fee-vs-IL coverage, exotic quote leg) strictly causally with a chronological train/test split. Diagnostic only — no gate is armed and no strategy default changes.
