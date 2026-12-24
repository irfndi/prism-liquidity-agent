---
"prism-liquidity-agent": patch
---

Add a partial `position_events` EXIT-by-time index (migration v55) so close-reason rollups range-seek instead of full-scanning the ledger, mirror the highest applied migration into `PRAGMA user_version` for foreign readers (contract documented in `docs/schema-contract.md`), and pin the `vec_memory` 5000-row cap with a test.
