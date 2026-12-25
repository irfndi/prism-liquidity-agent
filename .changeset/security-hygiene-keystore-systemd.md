---
"prism-liquidity-agent": minor
---

Pre-v1.0 security hygiene slice of #551:

- **Fail-closed live keystore permissions** — live trading (`PAPER_TRADING=false`, non-Windows) now refuses to load a group/world-readable `wallet.json` with an actionable `chmod 600 <path>` error instead of warning and continuing; paper mode keeps the warning-only behavior. `prism dev` preflight and `ConfigLive` both enforce this.
- **Non-root systemd units** — `systemd/prism-profile@.service` and `systemd/prismd-shadow.service` now run as a dedicated unprivileged `prism` user/group from `/home/prism`, with `UMask=0077`, `ProtectSystem=strict`, `NoNewPrivileges=true`, `PrivateTmp=true`, and setup/migration guidance in `docs/migration-2gb-host.md`.
- **`SignerService` extraction** — new `engine/signer-service.ts` defines the `Signer` / `LocalKeypairSigner` contract and `SignerService` Effect interface; the harness read model and `prism wallet show` derive wallet addresses through it with zero live-signing behavior change.
