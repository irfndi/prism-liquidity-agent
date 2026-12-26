---
"prism-liquidity-agent": patch
---

ci(canary): bundle the Blood renderer and force the rolling `canary` release out of draft

Canary platform tarballs now ship `lib/prism-blood-kernels` on linux-x64,
linux-arm64 and darwin-arm64, built with the same pinned, SHA-256-verified
Blood 0.0.23 toolchain as `release.yml`; the cross-built darwin-x64 bundle
stays unbundled. The manifest pointer flip also passes `--draft=false
--prerelease` to `gh release edit canary`, so a rolling release left in draft
state can never 404 `releases/download/canary/manifest.json` for installers.
