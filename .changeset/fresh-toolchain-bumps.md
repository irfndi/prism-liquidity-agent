---
"prism-liquidity-agent": patch
---

Dependency freshness sweep: bump the `@oxlint/plugins` anti-slop bundle base to
1.99.0 (bundles rebuilt) and `oxfmt` to 0.84.0, and move the separate
`cloudflare` workspace (hono 5.0.5, wrangler 4.176.2, TypeScript 7.1.2) and
`packages/opencode-prism` (`@opencode/plugin` 2.6.6) to their latest releases.
The Solana SDK (`@solana/web3.js` 1.99.0, `@coral-xyz/anchor` 0.31.0) and
`solid-js` 1.9 stay pinned to the versions `@meteora-ag/dlmm` and
`@opentui/solid` require, and the Effect toolchain stays on the single 4.2.1
release.
