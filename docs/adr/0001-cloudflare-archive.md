# ADR 0001: Archive `cloudflare/` as cold code; never destroy Cloudflare data

**Status: Accepted** (2026-12-30, #892)

## Context

- The product direction is local-first (`AGENTS.md`: "No Cloudflare compute;
  local-first product path"). The trading engine, SQLite ledger, keys, signing,
  wallets and settlement stay local; `cloudflare/` is not on the hot path.
- The API and Telegram Workers are undeployed and manual-only, with no
  automatic deploy workflow. The worker test job was gated off after the
  2026-09-18 sunset (Cloudflare compute is frozen pending a data decision).
- Strictly opt-in edge capabilities remain scoped separately in #896 and are
  independent of the local engine; legacy billing/referral endpoints are
  already retired and answer 404.
- Cloudflare D1, KV, R2 and Vectorize still hold historical user, telemetry
  and backup data. Repo policy is explicit: data stays until it is exported
  and verified — never destroy it in a cleanup wave.

## Decision

1. `cloudflare/` stays in the repository as a **cold archive**: the workers,
   D1 migrations, Alchemy infra and `cloudflare/README.md` remain readable
   and buildable, but nothing deploys them automatically and the local engine
   never requires them.
2. **No Cloudflare data is deleted, dropped or migrated away** in this or any
   cleanup change. Retiring a table, bucket or namespace requires a verified
   archive first: run `scripts/cf-export.sh [OUT_DIR]` and confirm
   `sha256sum -c MANIFEST.sha256` inside the export directory.
3. New work does not add Cloudflare compute to the product path. Any opt-in
   edge service must stay strictly consent-gated, fail-open and independent of
   the local engine, as scoped in #896.
4. Legacy billing, referral and revenue-sharing revival stays retired.

## Consequences

- Local-first installs are unaffected: no Cloudflare account, credentials or
  network access is needed to run the engine.
- The archived worker tree can bit-rot against newer Wrangler/Alchemy
  versions; it is reference material, not a deployment target. If it is ever
  revived, it must be re-validated and consciously undeprecated first.
- Any future proposal to physically remove `cloudflare/` or its data must
  first produce and verify a checksummed export archive, then record a new ADR
  superseding this one.
- Cleanup PRs can shrink the local engine without waiting on Cloudflare data
  lifecycle work, because the archive boundary is explicit.

## References

- `AGENTS.md` (no Cloudflare compute; data stays until exported and verified)
- `docs/edge-plane.md` (#896 opt-in edge plane boundaries)
- `cloudflare/README.md` (data export procedure)
- `scripts/cf-export.sh` (read-only D1/R2 export with SHA-256 manifest)
