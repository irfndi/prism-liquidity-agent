---
"prism-liquidity-agent": patch
---

`prism report` cards consume the report's own Blood `report-ledger` read: the calendar card no longer issues a second full `report-ledger` ledger read and the position card reuses the ledger-open/closed rows it already has. Report JSON and card output are unchanged.
