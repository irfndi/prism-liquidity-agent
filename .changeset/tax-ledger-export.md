---
"prism-liquidity-agent": minor
---

Add `prism export --tax` audit-grade tax & accounting ledger export (#549): deterministic CSV/JSON over the read-only local ledger with capital disposals (fifo/lifo/hifo cost-basis lots, short/long-term holding periods), ordinary fee/reward income, deductible execution overhead (gas/rent), UTC year/date window and live/paper/all mode filters, `generic`/`koinly`/`cointracker` CSV presets, RFC 4180 quoting with CSV formula-injection neutralization, and a SHA-256 integrity manifest with `--out` atomic mode-0600 writes.
