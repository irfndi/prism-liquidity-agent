---
"prism-liquidity-agent": patch
---

Freeze `native/rust/` to bugfix/parity-only maintenance (#890) and codify the Blood pre-alpha continuous-upgrade policy.

- `native/rust/src/main.rs` carries a header note pointing new native work to `native/blood/`; `AGENTS.md` and `docs/blood-migration.md` record the freeze, the Stage 5 `native/rust/` (`prismd`) retirement target, and the policy to always upgrade to the latest `anomalyco/blood` release with verified SHA-256 pins across `.github/workflows/blood-parity.yml`, `.github/workflows/release.yml` and local toolchains until Blood 1.0.
- Added `bun run blood:check-latest` (`scripts/blood/check-latest.ts`), a read-only helper that parses `BLOOD_PIN` from `.github/workflows/blood-parity.yml`, queries the latest `anomalyco/blood` GitHub release, lists the new tag and asset SHA-256s, supports `--json`, and exits 1 with `--check` when the pin is behind.
- Unit tests in `bench/blood-check-latest.test.ts` cover pin parsing, semver comparison, status formatting and cross-workflow pin agreement offline.
