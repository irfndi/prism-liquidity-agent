---
"prism-liquidity-agent": patch
---

Move the offline analytics/report/PNL integer decisions into a new Blood `analytics` kernel family (hold-bucket classification, closed-ledger quarantine classification, rule-attribution ENTER window pick, consecutive-win streaks) with fixtures/parity; report and forensics callers dispatch the kernel while the TypeScript oracles stay alive.
