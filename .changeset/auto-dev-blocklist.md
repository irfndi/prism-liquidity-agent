---
"prism-liquidity-agent": minor
---

feat(risk): auto-learning dev-blocklist on a confirmed rug (opt-in, default off)

A confirmed rug — the same `RUG_EXIT_LOSS_PCT` catastrophic-loss predicate that
arms `token_rug_block` — can now also quarantine the rugged token's on-chain mint
authority (the documented deployer fallback) in the existing `metadata` table.
A later pool from that deployer is refused at ENTER admission with an audited
`[dev-blocklist]` safety rejection. ENTER-only: EXIT, settlement, claims,
reconcile and `prism close` never consult it.

Knobs (all default-safe): `DEV_BLOCKLIST_AUTO_LEARN_ENABLED` (false),
`DEV_BLOCKLIST_TTL_HOURS` (168, clamped 1–720) and `DEV_BLOCKLIST_ALLOWLIST`
(manual deployer exemption checked before every block).

The eligibility kernel is implemented TS → Lean → Blood
(`dev_blocklist_quarantines` / `dev_blocklist_new_expiry`, Blood family
`dev-blocklist`) with parity fixtures. No DB migration: quarantine rows reuse
the `metadata` table with TTL-aware expiry on read, and a re-learn never
shortens a longer existing quarantine.
