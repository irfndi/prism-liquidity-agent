---
"prism-liquidity-agent": minor
---

feat(proposals): add a rich dry-run preview and a stale-price approval recheck

`prism propose --preview` now renders a structured preview card (or `--json`
envelope) without enqueueing: quantized bin boundaries from the true DLMM
`(1 + binStep / 10_000)^(bin - activeBin)` formula, deposit mode, position
size, rent/reserve/tx/swap cost estimates, effective loss cap and
trailing/take-profit guards, warnings, and the price snapshot anchor it was
built from.

Normal `prism propose` enqueues unchanged but attaches the same preview
additively and persists the tiny `{ activeBinId, currentPrice, capturedAtMs }`
anchor in the existing `metadata` table (no migration). `prism approve` now
refuses a pending proposal whose pool price moved more than
`--max-drift-pct` (default 5%) or whose preview is older than 3 minutes, with
a structured `price_moved_preview_again` / `preview_expired` envelope naming
both prices and the drift; `--force` bypasses the recheck. Proposals without an
anchor (legacy rows, no snapshot) approve exactly as before. Anchor metadata is
deleted with its proposal row on replace/delete/prune.
