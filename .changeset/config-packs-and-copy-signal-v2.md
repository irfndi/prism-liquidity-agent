---
"prism-liquidity-agent": minor
---

Add local marketplace foundations (Part of #500): signed paper-first strategy config packs (`engine/config-pack.ts`) with strict strategy allowlists, Ed25519 verification, deterministic diff previews, and forced `PAPER_TRADING=true` installs; plus the signed copy-signal v2 wire envelope (`engine/copy-signal-v2.ts`) with canonical payload signing, expiry/replay protection, follower local-cap/fail-open compilation, additive v1-compatible feed routing, and local `prism copy-feed` sign/verify/compile modes.
