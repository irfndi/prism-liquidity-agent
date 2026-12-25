---
"prism-liquidity-agent": minor
---

Small-book capital/fee efficiency (#590): SOL-aware idle-capital helper, refundable-rent vs sunk-cost overhead decomposition, honest min-viable-book doctor warning, additive fee-efficiency reporting, and a deterministic offline sizing/hold/idle-redeploy experiment. No live config defaults or safety/EXIT gates were changed.

- `engine/book-economics.ts`: pure SOL-aware idle capital (USDC at par, priced SPL holdings, free native SOL after the gas/fee reserve, fail-closed on unknown prices, paper cash ledger unchanged); ENTER/EXIT metadata overhead decomposition separating refundable rent from sunk costs with honest partial/legacy fallbacks; fee-efficiency metric helper.
- `engine/report-book-economics.ts` + `engine/report-analytics.ts` + `cli/report.ts`: additive `feeEfficiency` report block with capital deployed %, gross fee yield on deployed capital, and net-after-cost PnL overall, per lane, and per ticket-size bucket; ticket-size cohorts also expose refundable rent vs sunk/unallocated overhead. Existing fields/parsers stay intact.
- `cli/lib/doctor-book.ts` + `cli/doctor.ts`: `min-viable-book` doctor warning (never fail, fail-open when config/equity unknown) derived from configured ticket bounds and measured/default fixed entry overhead; live equity from the local cycle heartbeat + open marks, paper equity from `PAPER_PORTFOLIO_USD`.
- `engine/book-economics-experiment.ts` + `scripts/small-book-economics.ts` + `bun run small-book-economics`: deterministic offline experiment over a fixed $127 book and 224-opportunity fixture set comparing $10/$15/$25/$35 floors, `MAX_ENTRY_SIZE_PCT` 0.4/0.5/0.6, slot-aware sizing, 1h/2.1h/4h holds, and USDC-only vs SOL-aware idle redeploy, with explicit PASS/FAIL thresholds documented in `docs/small-book-economics.md`.
- Idle-redeploy lane remains removed (#806); its SOL/SPL-aware idle-capital behavior from #675 is preserved as a tested pure helper and experiment input, not a revived runtime lane.
