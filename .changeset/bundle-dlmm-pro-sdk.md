---
"prism-liquidity-agent": patch
---

fix(bundle): bundle `@meteora-ag/dlmm-pro-sdk` into the release artifacts

The release bundle verifier (`scripts/build-bundle.ts`) rejected both bundles
with unresolved bare imports (`dist/index.mjs` and
`dist/cli/config-service-*.mjs`: `@meteora-ag/dlmm-pro-sdk`), because the
DLMM Pro SDK's dynamic import stayed external. A clean install without
`node_modules` would crash on the first DLMM Pro SDK access. `deps.alwaysBundle`
in `tsdown.config.ts` and `tsdown.cli.config.ts` now includes the pinned
`@meteora-ag/dlmm-pro-sdk@0.2.0`, keeping the engine and CLI bundles
self-contained.
