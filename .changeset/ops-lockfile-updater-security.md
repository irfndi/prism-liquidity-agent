---
"prism-liquidity-agent": patch
---

Harden ops surfaces: atomic identity-checked dev lockfiles (compiled-binary detection, corrupt-lock grace, orphan temp cleanup), updater safety (refuse update while engine runs unless `--force`, atomic staged install swap, profile-scoped `version-installed-at`, HTTPS-only download/manifest URLs, canary pre-publish `curl -fsSL` asset validation, installer WAL/SHM preservation + rollback copy, derived manifest `min_cli_version`), systemd unit fixes (stop timeout/signal + shadow prose comments), backup restore path-traversal containment and PRISM_DATA_DIR/profile DB discovery with missing-source warnings, config migration preservation for `.env` default-equivalent values shadowing non-default `config.toml` values plus single-query config metadata reads, wallet/setup/keystore/API/error-reporter security hardening, and HTTP status server DNS-rebinding protection with defect-to-500 handling and engine unhandledRejection/graceful-interrupt handling.
