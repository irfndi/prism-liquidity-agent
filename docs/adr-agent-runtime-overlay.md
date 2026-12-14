# ADR: Agent runtime overlay

**Status: Superseded.** The sync in-process advisor overlay described by the
original version of this ADR (engine-spawned agent runtimes, inline decision
review, push check-ins) was deleted. It has been replaced by external harness
control: the harness drives Prism one-way through the `prism` CLI proposal
queue and the in-tree `prism mcp` stdio server; proposals are inert rows in
the SQLite `proposals` table until a human runs `prism approve` and the
daemon re-validates them next cycle.

**Superseded by:** [`docs/agent-harness.md`](agent-harness.md) (journeys,
modes, safety invariants) and the "Agent runtime overlay" section of
`AGENTS.md`.

Kept env: `AGENT_HTTP_PORT`, `AGENT_PROPOSAL_MODE`, `AGENT_PROPOSAL_MAX_QUEUE_SIZE`,
`AGENT_PROPOSAL_STALE_MS`, `AGENT_PROPOSAL_MAX_POSITION_SIZE_PCT`,
`AGENT_PROPOSAL_MIN_CONFIDENCE`, `AGENT_INSTANCE_ID`. All other `AGENT_*`
overlay knobs, the sync transports, and the standalone MCP subproject were
removed with the redesign.
