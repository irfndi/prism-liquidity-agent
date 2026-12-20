---
"prism-liquidity-agent": minor
---

feat(telemetry): local-first strict opt-in fleet telemetry consent (Part of #496 §1) — `PRISM_TELEMETRY` master opt-in plus per-category consent in `~/.config/prism/telemetry-consent.json` (atomic, mode `0600`, rotatable pseudonymous `installId`), privacy-safe bucketed event schemas for `pool_observation` / `rpc_health` / `systemone_verdict_outcome` with fail-closed Zod + PII rejection, a bounded local NDJSON spool (`~/.config/prism/telemetry-spool.ndjson`, mode `0600`, default 500 entries, wiped on disable), and `prism telemetry status|enable|disable|preview|export|rotate-id`. Nothing is uploaded by default; no network send path exists.
