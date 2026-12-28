---
"prism-liquidity-agent": minor
---

Add per-family Blood kernel soak visibility for the 24h canary: `GET /v1/capabilities` → `bloodKernel.families` now carries `calls`, `mismatches`, `fallbacks`, `lastMismatchAt` and `p95LatencyMs` for each native family that executed (the aggregate shape is unchanged and backwards-compatible), and `bun run blood:probe [--family <name>] [--json]` dispatches a representative fixture per wired family through the worker + shadow path to prove it executes and agrees with the TypeScript oracle. Worker/shadow flags stay default-off and no TS math changes.
