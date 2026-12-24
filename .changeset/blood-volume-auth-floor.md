---
"prism-liquidity-agent": patch
---

Volume-authenticity floor compare is now integer-exact in milli units (no `/1000` before the ENTER, exit, candidate or pre-filter compare), with a Blood `volume-auth` kernel family, fixture table, parity gate entry and replayed Lean laws. No behaviour change; TypeScript stays the source of truth.
