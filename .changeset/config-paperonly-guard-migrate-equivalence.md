---
"prism-liquidity-agent": minor
---

Add a runtime startup guard for `paperOnly: true` Tier 2 research switches: on live (`PAPER_TRADING=false`) any explicitly armed paper-only activation switch from config.toml/.env/DB is fail-closed disabled with a structured config warning (code defaults and paper mode unchanged), closing the direct-startup gap left by the install/pack/rollback checks. Add `prism config migrate --verify-equivalent`, which loads the effective `AppConfig` before and after the simulated v3 layout and reports every key delta (dry-run always prints the diff summary; apply refuses on drift unless `--force`), and update the config-layers status table to close out the #888 phases 1–3 checklist.
