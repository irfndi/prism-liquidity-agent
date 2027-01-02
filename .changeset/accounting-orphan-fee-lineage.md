---
"prism-liquidity-agent": patch
---

fix(accounting): stop the orphan sweep double-counting claimed-fee inventory and segregate actualized PnL rows.

A claimed-fee leg whose conversion failed stays in the wallet and is retried by
`fee_conversion_pending`, but the orphan settlement sweep could sell the same
mint and the settlement actualizer then booked the full sale proceeds on top of
the claim-time fee accrual (F4: ~$0.98 counted twice on one position+mint).

- The orphan sweep now reserves `pending`/`partial` fee-conversion inventory
  (and defers when the queue is unreadable), selling only the wallet excess so
  genuine dust is never stranded. `terminal` rows stay sweepable — the retry
  budget is spent, so the sweep is the only recovery path.
- Settlement finalization treats a conversion-lineage sale as inventory
  transformation: the group's realized credits the proceeds and drops the
  replaced claim-time booking from prior fees, and the same transaction debits
  `cumulative_fees_claimed_usd` and consumes the queue rows, so only the
  conversion shortfall/gain moves net PnL and a refinalize can never apply the
  debit twice.
- `prism audit-pnl --json` reports an additive `actualization` block (F5):
  actualized-row and negative-residual counts, independently verified vs
  residual-forced segregation, replaced fee accrual, and a sale-vs-withdrawal
  cross-check against confirmed settlement job outputs. The Blood
  `pnl_audit_frame` document and every existing JSON field are unchanged.
