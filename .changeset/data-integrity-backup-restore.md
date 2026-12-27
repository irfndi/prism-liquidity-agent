---
"prism-liquidity-agent": patch
---

Harden database restore ordering and crash recovery: displace the WAL/SHM pair before the target DB, write an in-progress restore marker, and reconcile an interrupted restore when the database next opens.
