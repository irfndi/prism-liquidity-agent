---
"prism-liquidity-agent": patch
---

Cross-build the `darwin-x64` release and canary bundle on `ubuntu-latest` instead of the scarce `macos-15-intel` runner: `scripts/build-bundle.ts` honours `PRISM_BUNDLE_PLATFORM`/`PRISM_BUNDLE_ARCH` so the tarball is JS + the lockfile's `sqlite-vec-darwin-x64` binary (no Blood prebuilt exists for darwin-x64), and the workflows fetch only that vec0 package for cross-built rows.
