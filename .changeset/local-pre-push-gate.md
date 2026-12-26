---
"prism-liquidity-agent": patch
---

Add `bun run check:pr`, a local pre-push gate mirroring the fast CI checks (toolchain, import boundaries, file-size ratchet, unused-export audit, migration-version guard, lint + knip, format:check, docs:audit, anti-slop rule tests, agent evals, changeset gate), and document the gates in AGENTS.md / CONTRIBUTING.md.
