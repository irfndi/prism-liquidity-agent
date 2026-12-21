---
"prism-liquidity-agent": patch
---

fix(history): dynamic SOL/fee-rate/cost provenance instead of static assumptions

Hold-bucket forensics now reports SOL expectancy beside USD expectancy, tallied from the stored event-time `realized_pnl_sol` (stamped at close from validated live SOL prices) instead of omitting SOL entirely; legacy/unpriced closes stay unknown in the SOL subset — never converted at a static or current price. The Pyth historical price book no longer caches transient null results forever (a later call retries) and bounds its cache. The modeled secondary/heuristic base-fee rate is resolved by one dynamic precedence (Data API `baseFeePct` → on-chain base fee → binStep model) with explicit provenance, replacing three duplicated `0.0025 + binStep/1e4` sites; modeled fees remain unmeasured for every gate. Paper entry-overhead rent valuation now tags whether its SOL price was provided or the static fixture default, paper parity no longer treats an unset SOL price as configured, and paper ENTER metadata records the source. No risk thresholds, report schemas (additive fields only), or live accounting identities change.
