---
"prism-liquidity-agent": patch
---

ci: fail PR CI on unresolved bare release-bundle imports

PR CI's `build` job compiled the engine bundle but never inspected it, so
unresolved bare imports (`@meteora-ag/dlmm-pro-sdk` in #1009, `effect/*`
subpaths in #1017) passed PR CI and only failed later in the canary
`scripts/build-bundle.ts` step. `scripts/build-bundle.ts` now shares its
`assertSelfContainedBundles` guard through `scripts/bundle-import-guard.ts`,
and the new `bun run check:bundle-imports` runs that same guard right after
`bun run build` in the PR `build` job. A failure names the
`deps.alwaysBundle` entries in `tsdown.config.ts` / `tsdown.cli.config.ts`
that must cover the unresolved specifier.
