# Gemini / agent entry point

Read [`AGENTS.md`](AGENTS.md) — it is the canonical, always-loaded instruction
file for every harness (CLAUDE.md symlinks to it; this file exists so Gemini
CLI and other `GEMINI.md`-convention harnesses find the same contract).

- Operating Prism: follow [`skills/prism/SKILL.md`](skills/prism/SKILL.md)
  (also linked at `.agents/skills/prism/`).
- Machine-readable index: [`llms.txt`](llms.txt).
- Harness transports (MCP/HTTP/ACP): [`docs/agent-harness.md`](docs/agent-harness.md).
- Config truth: `engine/config-service.ts`; human reference: `docs/environment.md`.
