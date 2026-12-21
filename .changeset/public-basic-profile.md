---
"prism-liquidity-agent": minor
---

Public-repo hygiene: ship exactly one bundled profile (`profiles/default.toml`, a conservative paper baseline at code defaults) and remove the tuned/research profiles and internal research/strategy docs from the public tree (preserved locally by the operator). User-owned profiles now have a clean local path contract: `prism config profile` accepts absolute, relative, or `~/…` paths to a regular `.toml` file anywhere on disk, refuses directories/unreadable files, malformed TOML, and non-`.toml` extensions with named errors instead of crashing or misreporting "not found", and refuses paper-only lane keys (`SOL_BID_RESEARCH_ENABLED` / `SUPPORT_RANGE_ENABLED` / `HEDGE_SHADOW_ENABLED`) on a live box by value regardless of filename. `bun run docs:audit` now also fails if anything other than the single default profile is committed under `profiles/`. No config defaults, risk gates, or execution behavior change.
