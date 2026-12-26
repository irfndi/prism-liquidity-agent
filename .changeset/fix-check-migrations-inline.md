---
"prism-liquidity-agent": patch
---

Fix the migration-version guard to parse single-line inline migration objects (`{ version: 57, ... }`) and add a regression test.
