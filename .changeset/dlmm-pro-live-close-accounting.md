---
"prism-liquidity-agent": patch
---

Count the native-SOL delta in live DLMM Pro close proceeds instead of dropping it: a 100%-SOL close (field `7nafFDet…`: `$25.00` deposited, zero token leg, `$25.13` native SOL) no longer books `-$25.00`, and a mixed SOL/token close (`Eurce6Gk…`) keeps its ~`$1.20` SOL/rent leg. `grossWithdrawnUsd` now means total gross proceeds (pool legs + native SOL), stablecoin legs stay counted exactly once (the direct-leg total is an audited subset, never added on top), and closed rows persist auditable `grossWithdrawnUsd`/`directLegProceedsUsd`/`closeCostsUsd`/`closeTxSignatures` (nullable, legacy rows read cleanly). Also adds a pure take-profit round-trip cost-hurdle helper and a redacted hook warning when a TP target cannot pay for its modeled round trip.
