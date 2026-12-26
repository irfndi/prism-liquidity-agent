---
"prism-liquidity-agent": patch
---

Bundle `effect/*` subpath imports into both release bundles. PR #1017 switched the engine and CLI to Effect subpaths (`effect/Effect`, `effect/Layer`, `effect/Schema`, …), but the bare `effect` entry in `deps.alwaysBundle` only matched the barrel, so the canary release build failed `assertSelfContainedBundles()` with 114 unresolved bare imports. Both tsdown configs now match `/^effect(?:\/|$)/`.
