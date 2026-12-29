---
name: prism
version: "0.31.0"
description: >
  Operate Prism, an autonomous Solana DLMM liquidity agent for Meteora pools,
  through its CLI-first harness contract (prism propose / approve queue and
  the prism mcp stdio server). Use when the user asks about "prism", "DLMM",
  "liquidity agent", "Meteora pools", "rebalance positions", "paper trade
  Solana", "start the trading agent", proposing or approving a trade, or
  closing a position.
license: BUSL-1.1
compatibility: Requires Bun >= 1.5.0 and the `prism` CLI. Any Solana RPC works (Helius key optional — pass it via env, never argv).
metadata:
  chain: solana
  protocol: meteora-dlmm
---

# Prism Liquidity Agent

Prism is an autonomous liquidity agent for Solana Meteora DLMM pools. It runs
locally, makes deterministic rebalancing decisions, and executes in paper mode
by default (live only with an explicit wallet key and `PAPER_TRADING=false`).

**CLI-first harness contract.** You (the harness) own the outer agent loop,
context compaction, and external/message scheduling. Prism never connects back
to you: no prompts, no check-ins, no push transports. You drive it one-way
through the `prism` CLI and the `prism mcp` stdio server. Writes are inert DB
queue rows until a human approves them and the daemon re-validates them — see
Safety below.

The daemon has its own built-in trading scan loop paced by `SCAN_INTERVAL_MS`
(default 600000 ms = 10 min). "No scheduler" below means no *external* message
or check-in scheduler — not that the trading agent has no scan loop.

## When to use

- User asks about liquidity pool management on Solana.
- User wants to check pool health or position performance.
- User needs to rebalance concentrated liquidity positions.
- User mentions Meteora DLMM, fee-IL ratio, volume authenticity, or bin arrays.
- User wants to start, stop, configure, or monitor the Prism trading agent.
- User wants to propose, approve, reject, or close a trade/position.

## Quick start

New to Prism? The one-line, pasteable end-user onboarding playbook is START.md.

Use the supported installer path (works from any shell, including non-TTY agent shells):

```bash
curl -fsSL https://raw.githubusercontent.com/irfandi/prism-liquidity-agent/main/scripts/install.sh | PRISM_SKIP_SETUP=1 bash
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
| `prism status --json` | Unified read-model JSON snapshot for agents/skills (`--offline` = zero-RPC, `--limit` bounds decisions) |
| `prism status --message` | Markdown summary for messaging apps (includes safety-pause/proposal banners) |
| `prism watch` / `prism tui` | Live dashboards (last-good frame + stale badge) |
| `prism dev` | Start the trading agent |
| `prism backtest --days 7` | Run historical simulation |
| `prism backtest --source replay --days 7 --pools <addr>` | Replay on-chain snapshots |
| `prism portfolio` | Open positions and PnL summary |
| `prism report --json` | Profitability analytics + additive `strategyTimeline` (config change events × applied epochs with per-epoch performance × Prism/config versions) |
| `prism config profile <path.toml>` | Install a strategy profile into `config.toml` (stamps `# prism-config-version: 3`) |
| `prism config history --json` | Strategy/config change journal: when/what changed (redacted key diffs), Prism + config version, pending vs applied |
| `prism wallet show` | Print wallet public key (stdout = pubkey only) |
| `prism doctor` | Config/RPC/wallet/SQLite/lock/permissions/tx-history health checks (exit 1 on FAIL; `--fix` honest) |
| `prism forensics --json` | Read-only rule/pool attribution + hold buckets |
| `prism audit-ledger --json` | Read-only ledger audit (identity drift + attribution, exit 1 on drift) |
| `prism issue "..."` / `prism feedback "..."` | File a sanitized GitHub issue (bug, feature request, regression); `gh`/`GITHUB_TOKEN` submission, pre-filled URL fallback |
| `prism update --check-only --json` | Machine-readable update check |
| `prism whoami` | Show account info |

Post-update regression triage for agents: check `prism status --json`
diagnostics (`config-version-drift`, `config-change-pending-restart`), inspect
`prism config history --json`, and compare per-epoch performance in
`prism report --json` (`strategyTimeline`) before blaming code; file a
sanitized bug/feature request with `prism issue "..."` (or preview with
`prism feedback "..." --dry-run`). Both submit through `gh` or `GITHUB_TOKEN`
and print a pre-filled issue URL when authenticated access is unavailable.

## Feedback, bugs, and feature requests (GitHub)

`prism issue "..."` and `prism feedback "..."` file a sanitized GitHub issue
in `irfndi/prism-liquidity-agent` by default — no account or cloud API needed.
They redact API keys, wallet addresses, exact USD balances, and local paths,
then submit through the authenticated `gh` CLI or `GITHUB_TOKEN` (or
`GH_TOKEN`). With neither, they print a pre-filled GitHub issue URL so the
report can still be filed manually.

- `prism issue "Status JSON drops diagnostics"` — bug report or feature request.
- `prism feedback "Add --yes to setup" --category improvement` — same path with
  local diagnostics; `--dry-run` previews, `--json` emits a machine-readable
  envelope, `--title`/`--body` control the issue text.
- `prism support` — GitHub Issues link plus issue/feedback commands.
- `prism feedback --cloud` keeps the legacy Prism Cloud feedback store
  (registered accounts only).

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
`REBALANCE`), optional `reasoning`, optional `sourceAgent` (also
`--source-agent` on the CLI) for multi-harness attribution. Propose only
managed pools (watchlist, market-scan top-K, eligible candidates, launch
radar, held positions). Re-proposing a pool replaces its pending row; it
never cancels a human-approved row — a conflicting propose returns
`code: "approved_exists"` with structured `conflict` metadata naming the
blocking approved row and a `remediation` hint. Envelopes carry `ok`,
`instanceId`, `paperTrading`, `code`, `remediation`.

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
5. Position targeting: explicit position id, deterministic target, or the
   pool's only position — otherwise fail closed when ambiguous. A pool may
   hold up to `MAX_POSITIONS_PER_POOL` positions (default 2).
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
| `prism_status` | read-only | Unified read model: instance/mode, safety pause, positions (active + pending close), realized PnL, proposals, settlements, lastCycle, diagnostics |
| `prism_positions` | read-only | Active + pending-close positions (optional `pool`/`poolAddress` filter) |
| `prism_decisions` | read-only | Compact recent decisions (optional `poolAddress`, `action`, `limit`) |
| `prism_policy` | read-only | Mode + hard caps a proposal must satisfy |
| `prism_propose` | write | Enqueue a proposal (`proposalId` idempotent, `sourceAgent` attribution, structured `approved_exists` conflict metadata) |
| `prism_pending_proposals` | read-only | Active pending + approved queue (filtered in SQL, never pruned by a read) |
| `prism_diagnostics` | read-only | Diagnostics warnings, safety pause, last-cycle health |
| `prism_health` | read-only | DB readability, heartbeat freshness (`stale`), running flag, version |
| `prism_settlements` | read-only | Settlement jobs + pending count/notional summary |
| `prism_managed_pools` | read-only | Managed pools with sources + lane flags |
| `prism_report` | read-only | Profitability report: markout cohorts (with snapshot pool-coverage reporting), capital-time, ASCII charts, strategy/config change timeline with per-epoch performance, optional Data API GROSS history (never net realized PnL) |
| `prism_scan_diag` | read-only | Live market-gate diagnostics: rejection histogram (which filter closed the door), top admitted pools with pool scores, and triage ordering (`pages` 1–10, `top` 1–50) |
| `prism_paper_drift` | read-only | Paper-vs-live realism drift: verdict, matched-pool deltas and DLMM Pro low-TVL audit from a paper profile DB vs the live ledger (`paperDbPath` required; `windowDays` default 7) |
| `prism_feedback` | read-only | Sanitized GitHub issue report draft (includes config-health version/unknown-key block; never submits externally — a human runs `prism issue` or `prism feedback`) |
| `prism_epoch_regression` | read-only | Current deploy/config epoch regression verdict, numbers, thresholds and bounded close evidence |
| `prism_epoch_regression_file` | external report (idempotent per epoch) | File the redacted regression report to GitHub as an issue / one evidence comment; uses `gh` auth or `GITHUB_TOKEN`, fails actionably unauthenticated, never opens PRs or closes issues |

Read-only MCP tools never mutate SQLite (expired rows filtered in SELECT,
never pruned during reads); errors return `isError: true` with
`{ ok: false, code, error, remediation, instanceId, paperTrading }`. There is
**no approve tool** by design. The read-only HTTP API (`AGENT_HTTP_PORT`;
JSON routes GET/HEAD-only: `/health` `/status` `/positions` `/decisions` `/proposals`
`/diagnostics` `/settlements` `/config` `/agent-policy`, plus the versioned
companion surface `/v1/summary` `/v1/positions` `/v1/scan/latest`; the
`/v1/events/stream` SSE stream is GET-only, `HEAD` returns 405) mirrors the same
read model for harnesses without MCP; `/health` reports heartbeat freshness
and DB readability, `/status` carries real SQLite `realizedPnlUsd`.

## Decision flow

For each pool in the active scan set (watchlist ∪ market-scan top-K ∪ eligible
candidates ∪ launch/fallen-angel/support-range pools ∪ held-position pools;
held pools scan first) on each scan cycle:

1. Fetch pool state and bin array from Meteora via RPC, then resolve
   TVL/volume/fees through the four-tier stats pipeline (datapi → dexscreener
   → geckoterminal → heuristic). Measured fees are datapi-only (`feesMeasuredOf`); modeled
   gecko/heuristic fees never vote in gates or fee accrual.
2. Safety-screen early rejects (blacklist/freeze/token-risk) and compute
   metrics: fee/IL ratio, volume authenticity, bin utilization, TVL velocity.
   Blacklist hits are never exempted (not by the stablecoin allowlist, a
   verified badge, or Smart Screening). Unknown metrics are explicit flags:
   they skip applicable gates with a warning and block ENTER (fail-closed).
3. Apply decision rules per held position in order: EXIT → REBALANCE → HOLD,
   then at most one ENTER per pool-cycle (a pool may hold up to
   `MAX_POSITIONS_PER_POOL` positions, default 2). A pool that exited a
   position this cycle never re-enters in the same pass.
4. Lanes: **normal** (default), **launch/runner**
   (`LAUNCH_SCAN_ENABLED`, `MARKET_SCAN_RUNNER_ENABLED`), **hot-window**
   (`HOT_WINDOW_ENABLED`), **fallen-angel** (`FALLEN_ANGEL_ENABLED`;
   TP-ladder + invalidation stop), **support-range** (`SUPPORT_RANGE_ENABLED`;
   paper-only asymmetric normal-lane range), **TP-ladder / take-profit**
   (`TAKE_PROFIT_ENABLED`, `TP_REARM_ENABLED`) and the **expected-profit**
   ENTER gate (`EXPECTED_PROFIT_MIN_NET_USD`, `EXPECTED_PROFIT_HOLDING_MS`).
   See [references/decision-rules.md](references/decision-rules.md) and your own
   local profile (the bundled `profiles/default.toml` is the conservative baseline).
5. In `supervised` mode, resolve the latest approved queued proposal for the
   pool (if any) and validate it (see Safety order).
6. Run risk gates: confidence, rolling PnL halt, per-pool position cap,
   portfolio drawdown, stop-loss, per-pool allocation/size, rebalance range.
7. Execute in paper or live mode; record audit and snapshot.

## Key metrics

- **feeIlRatio**: Fees earned vs impermanent loss. Target > 1.2 to hold,
  > 1.8 for a normal ENTER candidate (hard floor `MIN_FEE_IL_RATIO` default
  1.2; candidate gate ×1.5). Measured datapi fees only — modeled fees are
  excluded and unknown fees skip the check.
- **volumeAuthenticity**: 0–1 score filtering wash-traded volume. Pre-filter
  skip below 0.7 (`VOLUME_AUTH_THRESHOLD`); ENTER candidate requires > 0.8.
- **binUtilization**: Active-bin utilization. Pre-filter skip below 0.3
  (`MIN_BIN_UTILIZATION`); ENTER candidate requires > 0.4; unknown (no
  stocked bins) reports unknown.
- **tvlVelocity**: Recent TVL change. EXIT if drop exceeds
  `TVL_DROP_EXIT_PCT` (default 30%).

## Risk gates

- EXIT is always approved first (capital protection beats confidence); HOLD
  executes nothing and skips risk evaluation.
- Confidence below `CONFIDENCE_THRESHOLD` (default 0.65) → reject.
- Rolling realized-PnL halt (`REALIZED_PNL_HALT_ENABLED`) → pause new ENTERs
  across every lane.
- Max open positions (`MAX_OPEN_POSITIONS`) or per-pool position cap
  (`MAX_POSITIONS_PER_POOL`, default 2) reached → reject ENTER.
- Per-pool aggregate allocation > `MAX_PER_POOL_ALLOCATION_PCT` (default 40%)
  → cap/reject.
- Portfolio drawdown > 10% → pause new entries (daily drawdown pause is
  separate via `MAX_DAILY_DRAWDOWN_PCT`).
- Stop-loss `STOP_LOSS_PCT` (default 15%) blocks HOLD/REBALANCE below the
  threshold; trailing stop `TRAILING_STOP_PCT` (default 10%) from the equity
  peak (`TRAILING_STOP_CONFIRM_CYCLES`; launch-mode exempt).

## Messaging apps and companion bots (Telegram, Discord, Slack, WhatsApp)

Prism ships a **local-first BYO Telegram companion bot** and a read-only
companion surface; its harness contract stays one-way. Several harnesses and
bots may share one daemon at the same time; `prism bot init --target all`
prints the copy-paste MCP stdio config (Claude Code, Codex, OpenCode, pi), the
loopback `/v1` + SSE + OpenAPI recipe (OpenBot, Hermes, GrokBot, Muse,
OpenClaw, scripts), and the combined bundle with the Telegram bot and an
SSH/Tailscale tunnel (use `--target mcp` or `--target http-agent` for one
half). The legacy `--channel telegram|discord` form is unchanged. Pass
`sourceAgent` on `prism_propose` so multi-harness proposals stay attributable,
keep `AGENT_PROPOSAL_MODE=supervised` in the daemon environment, keep
`WALLET_PRIVATE_KEY` out of MCP env allowlists, and never bind
`AGENT_HTTP_PORT` on `0.0.0.0` (tunnel the loopback port). Supported patterns:

- **Shipped Telegram bot:** `prism bot init` prints a placeholder `.env` and
  systemd snippet and probes the loopback `/health`; `prism bot run` long-polls
  Telegram with your own BotFather token from `TELEGRAM_BOT_TOKEN` and an
  explicit `TELEGRAM_ALLOWED_CHAT_IDS` allowlist. It is read-only (`/open`,
  `/scan`, `/status`, `/pnl`, `/help`), refuses non-loopback `--api-url`
  values, and broadcasts SSE lifecycle alerts. `prism bot card open|pnl`
  renders the same deterministic cards locally for any chat app. No
  Cloudflare Worker, Prism account, or wallet key is involved. Token and
  allowlist are env-only (never argv), and errors/logs scrub the token.
- **Custom read-only companion bot:** read `prism status --json` (pure JSON),
  `prism portfolio --json`, `prism scan-diag --json`, and the optional
  loopback HTTP API (`AGENT_HTTP_PORT`), or use the `prism mcp` read tools.
  Never pass `WALLET_PRIVATE_KEY` or `.env` content to a bot. Copy-paste
  recipes, security rules, and an AI build prompt:
  [docs/companion-bots.md](../../docs/companion-bots.md).
- **One-way alerts:** Prism's local-first alert sinks push Telegram,
  Discord, Slack, or webhook notifications gated by `ALERTS_ENABLED`; verify
  with `prism alert test`. This is push-only, not a command channel.

Use `prism status --message` for a chat-ready markdown summary and forward it
yourself (cron/heartbeat). Discord bot runtime, outbound HMAC webhooks,
chat-driven mutations, and localized templates remain planned in Issue #1027;
the shipped bot is deliberately read-only.

## Files

- [references/decision-rules.md](references/decision-rules.md) — Decision logic, current lanes, and supervised proposal rules.
- [references/meteora-dlmm.md](references/meteora-dlmm.md) — Meteora DLMM concepts.
- [references/env-vars.md](references/env-vars.md) — Common environment variables (full reference: `docs/environment.md`).
- [references/agent-harness.md](references/agent-harness.md) — Proposal queue, modes, MCP tools, safety order.
- [scripts/prism-status.sh](scripts/prism-status.sh) — Helper to fetch status JSON.
- [scripts/prism-checkin.sh](scripts/prism-checkin.sh) — Helper to fetch the chat-ready status summary.
- Repo truth: `docs/environment.md` (human env reference) and
  `engine/config-service.ts` (canonical defaults/validation).
