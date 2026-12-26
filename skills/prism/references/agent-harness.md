# Agent Harness Reference (CLI + MCP proposal queue)

Prism never connects back to a harness. The harness owns its loop, context
compaction, and scheduling; it drives Prism one-way through the `prism` CLI
and the `prism mcp` stdio server. Writes are inert rows in the SQLite
`proposals` table until a human approves them and the daemon re-validates
them next cycle.

## CLI queue

```bash
prism propose --file proposal.json          # or pipe JSON on stdin
prism propose --dry-run --file proposal.json  # validate only, no enqueue
prism propose --id <proposalId> --file proposal.json  # idempotent retries
prism proposals [--pool <address>] [--status pending|approved|rejected]
prism approve <proposalId>...               # human boundary (no MCP equivalent)
prism reject <proposalId>...
prism close <positionId>                    # direct EXIT, bypasses the queue
```

Stdout is always one JSON envelope; exit 0 = ok, 1 = failure with `code`
(`invalid_proposal`, `not_found`, `not_pending`, `stale`, `queue_full`,
`approved_exists`). Re-proposing a pool replaces its pending row
(`replaced` + `replacedIds`) and never cancels an approved row.

Proposal JSON fields: `action` (`ENTER`/`EXIT`/`REBALANCE`/`HOLD`),
`poolAddress`, `confidence` (0–1), `positionSizeUsd` (required for `ENTER`),
`rebalanceParams` (`{lowerBinId, upperBinId}`, required for `REBALANCE`),
`reasoning` (optional), `sourceAgent` (optional harness attribution, 1–64 chars
of `[A-Za-z0-9._:@/-]`; the CLI `--source-agent` flag overrides it). Only
propose managed pools (watchlist, market-scan top-K, eligible candidates,
launch radar, held).

## Modes

`AGENT_PROPOSAL_MODE` (default `autonomous`; other values fall back to it):

- `autonomous` — stored, never applied. The deterministic chain runs alone.
- `supervised` — `ENTER`/`REBALANCE` need an approved, non-stale proposal;
  deterministic `EXIT` stays free.

## MCP tools (`prism mcp`, stdio, DB-backed, no wallet key)

Read-only: `prism_status`, `prism_positions`, `prism_decisions` (filters:
`poolAddress`, `action`, `limit`), `prism_policy`, `prism_pending_proposals`,
`prism_diagnostics`, `prism_health`, `prism_settlements`, `prism_managed_pools`,
`prism_report` (profitability analytics: markout cohorts, capital-time, ASCII
charts, optional Data API GROSS history — never net realized PnL),
`prism_feedback` (sanitized GitHub report draft; returns markdown + pre-filled
issue URL, never submits externally — a human runs `prism issue` or
`prism feedback`),
`prism_epoch_regression` (current deploy/config epoch regression verdict +
bounded evidence).
External filing (idempotent per epoch id): `prism_epoch_regression_file`
(redacted public GitHub issue / one evidence comment; `gh` auth or
`GITHUB_TOKEN`, actionable failure when unauthenticated, never PRs/issue
closes).
Write: `prism_propose` (idempotent via `proposalId`, optional `sourceAgent`
attribution, structured `approved_exists` conflict metadata).
**No approve tool** — approval is `prism approve` CLI only, so a loop
cannot self-approve. Read-only tools never prune/mutate SQLite; structured
errors return `isError: true` with `{ ok: false, code, error, remediation,
instanceId, paperTrading }`.

Harness wiring (stdio command is always `prism mcp`; exclude
`WALLET_PRIVATE_KEY` from the server env):

```jsonc
// opencode.json
{ "mcp": { "prism": { "type": "local", "command": ["prism", "mcp"], "enabled": true } } }
```

```bash
# Claude Code
claude mcp add prism -- prism mcp
```

Any other MCP client: launch `prism mcp` as a stdio server with no special
arguments; it reads the same SQLite DB the daemon uses.

Read-only HTTP fallback (`AGENT_HTTP_PORT`, loopback; JSON routes GET/HEAD-only,
SSE GET-only so `HEAD /v1/events/stream` returns 405):
`/health` (heartbeat freshness + DB readability), `/status` (realized PnL
from SQLite), `/positions`, `/decisions`, `/proposals`, `/diagnostics`,
`/settlements`, `/config`, `/agent-policy`, plus the versioned companion
surface `/v1/summary`, `/v1/positions`, `/v1/scan/latest` and the
`/v1/events/stream` SSE stream. Every surface shares the unified
read model (`instanceId`, `paperTrading`, safety pause, proposals,
settlements, lastCycle).

## Safety order on apply

1. Structural: known action, pool match, no safety-EXIT downgrade, no
   non-ENTER→ENTER promotion.
2. Confidence floor (`AGENT_PROPOSAL_MIN_CONFIDENCE`, default 0.65).
3. Sizing caps (proposal cap vs per-pool allocation, stricter wins).
4. Rebalance range gate (integer bins, max width, contains active bin).
5. Position targeting (explicit position id, deterministic target, or the
   pool's only position — else fail closed when ambiguous; a pool may hold up
   to `MAX_POSITIONS_PER_POOL` positions).
6. Hard floors for proposal ENTERs (fee/IL, drift, launch drift → HOLD),
   then the unchanged `risk.evaluate` chain.

EXIT never requires approval (`prism close` or deterministic scan-cycle
EXITs). Staleness (`AGENT_PROPOSAL_STALE_MS`, default 1800000) is enforced
at approve time and again on apply.

## Kept env

`AGENT_HTTP_PORT` (0 = disabled), `AGENT_PROPOSAL_MODE`,
`AGENT_PROPOSAL_MAX_QUEUE_SIZE` (50), `AGENT_PROPOSAL_STALE_MS` (1800000),
`AGENT_PROPOSAL_MAX_POSITION_SIZE_PCT` (0.4), `AGENT_PROPOSAL_MIN_CONFIDENCE`
(0.65), `AGENT_INSTANCE_ID` (primary). See `docs/agent-harness.md` for journeys.
