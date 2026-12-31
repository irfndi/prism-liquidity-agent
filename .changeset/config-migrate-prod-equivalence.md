---
"prism-liquidity-agent": patch
---

Harden `prism config migrate` for the v2→v3 rollout: activating `prism.toml` now pins every pre-migration Tier 1 derived value (round-trip thresholds, lane TVL floors, scan topology, min-ticket floor, loss stops, measured swap costs, SOL reserves) explicitly into `config.toml`, so a v2 box migrates with a zero-drift effective `AppConfig`. Ignore the runtime-only `tier0Active` marker in the equivalence diff, and add a production-shaped v2 fixture integration test covering dry-run zero drift, secret isolation in `.env` (0600), pubkey-list array formatting, `config show` provenance, and deep-equal AppConfig before/after apply.
