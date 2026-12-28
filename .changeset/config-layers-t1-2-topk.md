---
"prism-liquidity-agent": patch
---

Config layers: derive the T1-2 `MIN_ENTRY_SIZE_PCT` default (0.001 of equity) when Tier 0 `prism.toml` is active and the key is unset (`config show` T1-2 provenance; legacy profiles with no `prism.toml` stay byte-identical), pin the §10.3 exit-vs-rebalance ordering invariant with tests, and align the `LAUNCH_SCAN_TOP_K` loader range with the declared `1..30` cap used by the wash-evidence window and shared limit registry.
