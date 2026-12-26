---
"prism-liquidity-agent": patch
---

ci(canary): publish immutable canary prereleases and roll a manifest-only `canary` pointer

Canary builds now run nightly (plus `workflow_dispatch`) instead of once per
main CI run. Each build publishes an immutable `v<version>` prerelease, and
only after every asset URL validates does the workflow flip the rolling
`canary` release's `manifest.json` pointer (without deleting the `canary` tag
or recreating the release). The `canary` release stays tiny — only
`manifest.json` — while published tarballs are never rewritten in place, and
legacy assets are cleaned up. Old immutable canary prereleases are pruned to
the newest five. The linux-x64 builder is pinned to `ubuntu-24.04` (glibc
2.39), matching `release.yml`, so bundled native artifacts such as
`lib/prism-blood-kernels` keep working on Ubuntu 24.04 hosts.
