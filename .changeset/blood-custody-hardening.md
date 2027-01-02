---
"prism-liquidity-agent": patch
---

Harden Blood child-process custody. Every runtime Blood spawn (kernel worker, frame/query runner, DI sidecar and orchestrator supervisor) now builds its environment through a centralized `bloodChildEnv` allowlist instead of inheriting `process.env`, `PRISM_BLOOD_*_PASS_ENV` entries with secret-shaped names/values are refused with redacted config issues, and the pre-alpha `config-layers` kernel never receives `.env` secrets or raw env-only TOML values (TypeScript parses/restores them after the kernel round-trip, with a TS fallback when a rewrite cannot be proven lossless). Real-child-process tests assert the boundary.
