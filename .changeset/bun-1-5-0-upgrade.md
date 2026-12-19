---
"prism-liquidity-agent": patch
---

chore(toolchain): upgrade to Bun 1.5.0 and adopt `bun check --no-script`

- Bun pins moved together to `1.5.0`: `packageManager`, `engines.bun` (`>=1.5.0`), `bun-types`, both Dockerfile `FROM` tags, `BUN_VERSION` in every workflow, the `prism.sh`/`install.sh` runtime gates, `prism doctor`'s `checkRuntime` floor, and the install/semver tests.
- `bun run lint` now runs `bun check --no-script` (Bun's native multi-threaded type checker) before `oxlint`. `tsc --noEmit` stays available as `bun run typecheck:tsc`. The `@effect/tsgo`/TypeScript/oxlint/tsgolint cluster is unchanged.
- Daily DB retention now calls a guarded `Bun.gc(true)` after the prune + SQLite lifecycle maintenance, returning freed prune pages to the OS once per day on small boxes.
- `rust-host` CI gained `cargo clippy --all-targets -- -D warnings` (host is at zero warnings since #510).
- The compiled-binary/AOT path stays informational: Bun 1.5.0 still reproduces `exports_esm is not defined` (JIT) and `exports is not defined` (AOT) via the anchor ESM bundle — oven-sh/bun#42664 / oven-sh/bun#51171.
