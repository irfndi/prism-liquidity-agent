---
"prism-liquidity-agent": minor
---

Bump the pinned Blood toolchain from 0.0.22 to **0.0.23**, run every fixture generator in the parity workflow, and ship the release renderer binary on `linux-arm64` and `darwin-arm64` beside `linux-x64`.

- `.github/workflows/blood-parity.yml` and `.github/workflows/release.yml` pin Blood 0.0.23 with the reviewed artifact digest (`BLOOD_SHA256 = 22bc7b4896607dfc0d69dab91db54416b94367b81646e77d12054f682866ec9a` for `blood-0.0.23-linux-x86_64.tar.gz`) and installer digest (`BLOOD_INSTALL_SHA256 = efcfc001edd1fe2ca77705a0efbed7b780ce7efc7516ed6d64ec13699e1c6fc3`). The fixture-sync step runs all 21 `scripts/blood/gen-*-fixtures.ts` generators, including the five W8/W9 ones (entry-band, policy-guard, runner-guard, exit-ta-guard, ops-market-guard).
- Release bundles now ship `prism-blood-kernels` on `linux-x64`, `linux-arm64` and `darwin-arm64`, built with the pinned Blood 0.0.23 toolchain from its official prebuilt archives (per-platform SHA-256 verified: `linux-arm64` `d91624e00ac7560d213b17b6e0e44bd147710971a15a4fbd6985bf6efb506d7e`, `darwin-arm64` `f211878a859e2c230a952092a10b07979783afc18d68ab321f4ea927c3e34355`), staged at `lib/prism-blood-kernels` inside the platform tarball, and published as versioned standalone assets with checksums. `darwin-x64` has no upstream Blood 0.0.23 prebuilt archive and stays unbundled: set `PRISM_BLOOD_BIN`, or use `--json` on the text-only commands.
- Verified on 0.0.23 with no source change in `native/blood/`: all 21 kernel families (12,434 fixture rows) and seven frame renderers agree, `blood check` + `blood lint` are clean, and `blood test` passes all 188 tests.
