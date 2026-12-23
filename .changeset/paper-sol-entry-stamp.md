---
"prism-liquidity-agent": patch
---

Paper entry SOL stamp: a paper ENTER no longer carries the static SOL_PRICE_USD
fixture as its entry SOL price, on either ENTER path. When the cycle had no
validated cycle SOL price the paper path stamped that config value into
`entry_sol_price_usd`, which contradicts the documented contract for that
column (it is an event-time measurement, never the config fixture) and — because
the SOL-denominated launch take-profit compares exit proceeds at a validated
live SOL price against the entry basis at the stamped entry price — turned the
denomination ratio into a phantom SOL move. With the shipped fixture of 150
against a roughly $59 market, a +15% SOL take-profit fired at a 54.6% loss.

The same invalidation now covers the identity-reuse path: `savePosition`
upserts with `COALESCE`, so a reused live row (same position id) kept the
previous entry's stamp even though the new position tracked none, and a restart
re-hydrated the phantom stamp. A reused row now has its stamp refreshed from
the validated cycle price or explicitly cleared, so a non-null
`entry_sol_price_usd` always describes that row's own entry. Paper matches live
ENTER throughout: validated price, else NULL (SOL-denominated figures stay
unknown). No live path changes.
