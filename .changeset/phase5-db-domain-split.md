---
"prism-liquidity-agent": patch
---

Phase 5 god-file modularization: split `DbLive` into domain stores under
`engine/db/*` (positions, position events, settlements, proposals, snapshots,
signals, audit/memory/System One, candidates/operations, paper lanes) over a
shared connection/row-mapping context. `engine/db-service.ts` is now a thin
composition root and drops off the file-size ratchet. Move-only: no schema, SQL,
or behavior changes; every statement, row mapper, transaction, and
`COALESCE(closed_at, ?)` / `BEGIN IMMEDIATE` approval guard is preserved.
