---
"prism-liquidity-agent": patch
---

Bump the pinned Blood toolchain from 0.0.21 to **0.0.22** in the parity job, the release build-bundles job and `docs/blood-migration.md`. The artifact digest (`BLOOD_SHA256`, from the release's `SHA256SUMS.txt`) and the installer digest (`BLOOD_INSTALL_SHA256`, from `tools/install/install.sh` at tag `v0.0.22`) are bumped in the same commit. No source change in `native/blood/`: all 14 kernel families (3,985 fixture rows) and the TUI, scan-diag and backtest-summary frame goldens agree on 0.0.22, and the release bundle still stages `lib/prism-blood-kernels` built with the pinned toolchain.
