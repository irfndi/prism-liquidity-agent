---
"prism-liquidity-agent": patch
---

Remove personal-box references from the public repository

The audit ledger helper takes its database path from an argument or
`SQLITE_DB_PATH` instead of hardcoding one machine's path, and two test
comments no longer name a host or an internal artifact path. No behaviour
change.
