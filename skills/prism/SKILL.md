---
name: prism
version: "0.3.19"
description: >
  Operate Prism, an autonomous Solana DLMM liquidity agent for Meteora pools,
  through its CLI-first harness contract (prism propose / approve queue and
  the prism mcp stdio server). Use when the user asks about "prism", "DLMM",
  "liquidity agent", "Meteora pools", "rebalance positions", "paper trade
  Solana", "start the trading agent", proposing or approving a trade, or
  closing a position.
license: MIT
compatibility: Requires Bun >= 1.4.0 and the `prism` CLI. Any Solana RPC works (Helius key optional — pass it via env, never argv).
metadata:
  chain: solana
  protocol: meteora-dlmm
---

# Prism Liquidity Agent

Prism is an autonomous liquidity agent for Solana Meteora DLMM pools. It runs
locally, makes deterministic rebalancing decisions, and executes in paper mode
by default (live only with an explicit wallet key and `PAPER_TRADING=false`).

**CLI-first harness contract.** You (the harness) own the loop, context
compaction, and scheduling. Prism never connects back to you: no prompts, no
check-ins, no push transports. You drive it one-way through the `prism` CLI
and the `prism mcp` stdio server. Writes are inert DB queue rows until a
human approves them and the daemon re-validates them — see Safety below.

## When to use

- User asks about liquidity pool management on Solana.
- User wants to check pool health or position performance.
- User needs to rebalance concentrated liquidity positions.
- User mentions Meteora DLMM, fee-IL ratio, volume authenticity, or bin arrays.
- User wants to start, stop, configure, or monitor the Prism trading agent.
- User wants to propose, approve, reject, or close a trade/position.

## Quick start

Use the supported installer path (works from any shell, including non-TTY agent shells):

```bash
curl -fsSL https://raw.githubusercontent.com/irfndi/prism-liquidity-agent/main/scripts/install.sh | PRISM_SKIP_SETUP=1 bash
export PATH="$HOME/.local/bin:$PATH"

# Configure — secrets via env, never argv (argv lands in ps/history):
SOLANA_RPC_URL=... prism setup --non-interactive
# or: HELIUS_API_KEY=... prism setup --non-interactive

prism doctor            # verify config/RPC/wallet before trading
prism dev               # paper trading (default)

# Live trading (requires a wallet key in config; PAPER_TRADING=false):
PAPER_TRADING=false prism dev
```

Source checkout (development only): `bun install`, then `bun cli/index.ts setup --non-interactive` / `bun cli/index.ts dev`.

## Common commands

| Command | Purpose |
|---------|---------|
| `prism status --json` | JSON snapshot for agents/skills |
| `prism status --message` | Markdown summary for messaging apps |
| `prism dev` | Start the trading agent |
| `prism backtest --days 7` | Run historical simulation |
| `prism backtest --source replay --days 7 --pools <addr>` | Replay on-chain snapshots |
| `prism wallet show` | Print wallet public key (stdout = pubkey only) |
| `prism doctor` | Config/RPC/wallet health checks (exit 1 on FAIL) |
| `prism update --check-only --json` | Machine-readable update check |
| `prism whoami` | Show account info |

## Harness workflow: propose → approve → gated execute

Writes go through the DB-backed proposal queue (SQLite `proposals` table).
Stdout is always one JSON envelope; exit 0 = ok, 1 = failure with a `code`
field (`invalid_proposal`, `not_found`, `not_pending`, `stale`, `queue_full`,
`approved_exists`).

```bash
# 1. Propose (JSON file --file or stdin; --dry-run validates only;
#    --id <proposalId> makes retries idempotent)
prism propose --file proposal.json
echo '{"action":"ENTER","poolAddress":"<pool>","confidence":0.8,"positionSizeUsd":50}' | prism propose --id my-intent-1

# 2. Inspect
prism proposals --status pending

# 3. Human approves (CLI only — there is deliberately NO MCP approve tool,
#    so a loop cannot self-approve) or rejects
prism approve <proposalId>
prism reject <proposalId>

# 4. Incident exit — bypasses the queue entirely
prism close <positionId>
```

Proposal JSON: `action` (`ENTER`/`EXIT`/`REBALANCE`/`HOLD`), `poolAddress`,
`confidence` (0–1), optional `positionSizeUsd` (required for `ENTER`),
optional `rebalanceParams` (`{lowerBinId, upperBinId}`, required for
`REBALANCE`), optional `reasoning`. Propose only managed pools (watchlist,
market-scan top-K, eligible candidates, launch radar, held positions).
Re-proposing a pool replaces its pending row; it never cancels a
human-approved row.

Modes (`AGENT_PROPOSAL_MODE`, default `autonomous`):

- `autonomous` — proposals are stored but **never applied**; the
  deterministic chain runs alone (the enqueue envelope says so).
- `supervised` — `ENTER`/`REBALANCE` require an approved, non-stale queued
  proposal. Deterministic `EXIT` always stays free.

## Safety order (never bypass gates)

A stored approval grants nothing by itself. On the next cycle the daemon
re-validates from scratch, in order:

1. Structural gates: known action, pool match, no safety-EXIT downgrade,
   no non-ENTER→ENTER promotion.
2. Confidence floor (`AGENT_PROPOSAL_MIN_CONFIDENCE`, default 0.65; waivers
   only for preserving the original decision or defensive downgrades).
3. Sizing: ENTER needs positive `positionSizeUsd`, capped to the stricter
   of the proposal cap (`AGENT_PROPOSAL_MAX_POSITION_SIZE_PCT`, default 0.4)
   and per-pool allocation.
4. Rebalance range gate: integer bins within `MAX_REBALANCE_RANGE_BINS`,
   containing the active bin when known.
5. Position targeting: explicit id, deterministic target, or the pool's
   single position — otherwise fail closed.
6. Hard floors for proposal-applied ENTERs (fee/IL, drift, launch drift) —
   any hit forces HOLD. Then the unchanged `risk.evaluate` chain runs.

**EXIT is always free:** deterministic EXITs and `prism close` never need
approval, and EXIT is approved first in risk evaluation (capital protection
beats the confidence gate). HOLD executes nothing. Never try to route
around these gates — there is no flag, token, or endpoint that skips them.

## MCP server (`prism mcp`)

Spawned by your harness over stdio (official SDK, DB-backed; works with the
daemon stopped; no wallet key needed — proposals cannot sign or execute.
Configure the harness MCP env allowlist WITHOUT `WALLET_PRIVATE_KEY` — the
server never reads it, and a compromised tool process should hold no signing
material):

| Tool | Kind | Purpose |
|------|------|---------|
| `prism_status` | read-only | Paper mode, proposal mode, open/queued counts |
| `prism_positions` | read-only | Open positions (optional `pool` filter) |
| `prism_decisions` | read-only | Recent audit decisions (optional `pool`/`limit`) |
| `prism_policy` | read-only | Mode + hard caps a proposal must satisfy |
| `prism_propose` | write | Enqueue a proposal; supply `proposalId` for idempotent retries |
| `prism_pending_proposals` | read-only | Pending + approved queue (optional `pool` filter) |

There is **no approve tool** by design. The read-only HTTP API
(`AGENT_HTTP_PORT`, GET-only `/health` `/status` `/positions` `/decisions`
`/config` `/agent-policy`) is the fallback for harnesses without MCP.

## Decision flow

For each pool on each scan cycle:

1. Fetch pool state and bin array from Meteora via RPC.
2. Compute metrics: fee/IL ratio, volume authenticity, bin utilization, TVL velocity.
3. Apply decision rules in order:
   - EXIT — TVL drop, stop-loss, trailing-stop, high volatility, low volume auth.
   - REBALANCE — drift > 60%, OOR grace expired, net benefit positive.
   - HOLD — existing position with healthy fee/IL ratio.
   - ENTER — new pool, strict thresholds (fee/IL > 1.8, auth > 0.8, util > 0.4).
4. In `supervised` mode, resolve the latest approved queued proposal for the pool (if any) and validate it (see Safety order).
5. Run risk gates: confidence, max positions, allocation cap, paper validation.
6. Execute in paper or live mode.

## Key metrics

- **feeIlRatio**: Fees earned vs impermanent loss. Target > 1.2 to hold, > 1.8 to enter.
- **volumeAuthenticity**: 0–1 score filtering wash-traded volume. Skip below 0.7.
- **binUtilization**: Active bins / total bins. Skip below 0.3.
- **tvlVelocity**: Recent TVL change. EXIT if drop exceeds 30%.

## Risk gates

- Confidence below `CONFIDENCE_THRESHOLD` (default 0.65) → reject.
- Max open positions reached → reject ENTER.
- Per-pool allocation > `MAX_PER_POOL_ALLOCATION_PCT` (default 40%) → cap.
- Portfolio drawdown > 10% → pause new entries.
- Stop-loss `STOP_LOSS_PCT` (default 15%) triggered → EXIT.
- Trailing stop `TRAILING_STOP_PCT` (default 10%) from peak → EXIT.

## Messaging apps (Telegram, WhatsApp, Discord, Slack)

Prism does not send messages directly. Your harness owns the messaging
channel and forwards summaries. Use `prism status --message` to get a short
markdown summary formatted for messaging apps. Schedule it yourself
(cron/heartbeat) — Prism has no scheduler and no check-in transport.

## Files

- [references/decision-rules.md](references/decision-rules.md) — Full decision logic.
- [references/meteora-dlmm.md](references/meteora-dlmm.md) — Meteora DLMM concepts.
- [references/env-vars.md](references/env-vars.md) — Environment variable reference.
- [references/agent-harness.md](references/agent-harness.md) — Proposal queue, modes, MCP tools, safety order.
- [scripts/prism-status.sh](scripts/prism-status.sh) — Helper to fetch status JSON.
- [scripts/prism-checkin.sh](scripts/prism-checkin.sh) — Helper to fetch the chat-ready status summary.
