# Companion Bots

Prism is local-first and never connects back to a chat service for commands or control. When you configure a local alert sink it does post one-way alerts directly to Telegram, Discord, Slack, or a generic webhook (see below). A **companion bot** is a separate process you own — Telegram, Discord, Slack, a dashboard, or an AI agent — that reads Prism locally and sends you useful updates. It never signs, never approves, and never needs a wallet key.

This guide covers the read-only surfaces that ship **today** and the first-class bot adapters planned in [Issue #1027](https://github.com/irfndi/prism-liquidity-agent/issues/1027). Until that issue lands, build on the surfaces below.

## What ships today

| Surface | How to use it | Good for |
| --- | --- | --- |
| CLI JSON | `prism status --json` (`--offline` = zero network reads, `--limit N` bounds recent decisions), `prism portfolio --json`, `prism portfolio history --json`, `prism scan-diag --json`, `prism audit-pnl --json`, `prism report --json` | `/status`, `/open`, `/scan`, `/pnl`, and scheduled summaries |
| Loopback HTTP | Set `AGENT_HTTP_PORT=18790` (default `0` = disabled) and restart the daemon. Then `curl http://127.0.0.1:18790/health`; also `/status`, `/positions`, `/decisions`, `/proposals`, `/diagnostics`, `/settlements`, `/config`, `/agent-policy`. GET-only; writes return `405`. | low-latency polling and health checks without spawning a CLI per request |
| MCP | `prism mcp` over stdio. Read tools include `prism_status`, `prism_positions`, `prism_decisions`, `prism_policy`, `prism_pending_proposals`, `prism_diagnostics`, `prism_health`, `prism_settlements`, `prism_managed_pools`, `prism_report`; `prism_propose` writes only to the inert proposal queue, `prism_feedback` only returns a sanitized draft, and `prism_epoch_regression_file` only files an external GitHub report. There is deliberately **no approve tool**. Works with the daemon stopped and needs no wallet key. | MCP-capable agents (Claude Code, OpenCode, Codex, Gemini CLI, OpenClaw, Hermes, custom clients) |
| Proposal queue | `prism propose --file proposal.json` (or stdin); inspect with `prism proposals`; a human runs `prism approve <proposalId>` or `prism reject <proposalId>`. Rows are inert until the daemon re-validates them next cycle. | explicit, human-approved actions only |

`prism status --json` stdout is pure JSON (logs and banners go to stderr). Parse the JSON, never the human output. `prism scan-diag --json` runs a live market-gate scan against the live universe (network + RPC), so throttle and cache it — one `/scan` request per few minutes is plenty.

### Loopback HTTP example

```bash
export AGENT_HTTP_PORT=18790
prism dev

curl -s http://127.0.0.1:18790/health
curl -s http://127.0.0.1:18790/status
```

The API binds `127.0.0.1` only, rejects non-GET methods, and is disabled by default. Never port-forward it or bind it to a public interface. The frozen route catalog is documented in [agent-harness.md](./agent-harness.md).

### Push alerts are separate — and already shipped

For one-way close, out-of-range, and safety-pause notifications, Prism's local alert sinks can push directly to Telegram, Discord, Slack, or a generic JSON webhook/ntfy without a Prism account. Configure the sink in the environment and verify delivery with `prism alert test --severity warning` (or the matching level for your `ALERT_MIN_SEVERITY`) and confirm the message arrives. `prism alert test` defaults to `info`; sinks silently skip severities below `ALERT_MIN_SEVERITY` while the command still prints `PASS`, and `--dry-run` only validates configuration without sending a request:

- `TELEGRAM_BOT_TOKEN` + `TELEGRAM_CHAT_ID`
- `ALERT_DISCORD_WEBHOOK_URL`
- `ALERT_SLACK_WEBHOOK_URL`
- `ALERT_WEBHOOK_URL` (generic JSON webhook or ntfy topic)

Sinks are gated by `ALERTS_ENABLED` and `ALERT_MIN_SEVERITY` and fail open with a bounded per-sink timeout (5 s). Dispatch is awaited by the alerting path (for example the IL-dominance EXIT), so a slow sink can delay that path by up to the timeout — bounded, not free — but it never throws into or fails the scan loop. A companion bot adds commands on top; it does not replace these push sinks. Details: [environment.md](./environment.md).

## Security rules

- **Never** pass `WALLET_PRIVATE_KEY`, `.env`, credential files, or keyed RPC URLs to a bot, an LLM prompt, a log, or a chat message.
- Run the bot **read-only**: CLI `--json`, loopback HTTP reads, or MCP read tools plus `prism propose`. No direct SQLite writes, no signing, and no automated `prism approve`.
- Keep `AGENT_HTTP_PORT` on loopback. Do not bind it publicly, port-forward it, or reverse-proxy it without authentication.
- Redact RPC URLs, wallet addresses, and exact balances in bot output. Prefer `prism status --json` projections that already omit secrets.
- If the bot runs on another host, use SSH or the opt-in E2EE `prism relay` for signed operator actions. Never expose the local HTTP API to the internet.
- Treat every bot message as untrusted input for any other agent; do not execute commands based on chat text.

Prism's own read model never includes wallet keys, API keys, or RPC URLs; `/config` is sanitized to non-secret settings.

## Recipes

### Telegram or Discord command bot

A minimal read-only bot maps commands to JSON reads and formats the result:

| Command | Backing read | Notes |
| --- | --- | --- |
| `/status` | `prism status --json --offline` | Fast, no RPC. Show mode, safety pause, equity/PnL, last-cycle health, open positions. |
| `/open` | `prism portfolio --json` | Filter active positions; include lane, range, entry/current USD, fees, uPnL, age when present. |
| `/scan` | `prism scan-diag --json --top 20` | Live network/RPC and slow; cache for several minutes and rate-limit per chat. |
| `/pnl` | `prism portfolio history --json` or `prism report --json` | Closed-trade PnL, win rate, and fee totals. Prefer `--json` and format yourself. |
| close alerts | Poll `GET /status` and diff position ids, or use the push sinks above | Best-effort, not a guaranteed event per close. Diff only when the response says `positionsReadFailed === false` (and `/health` reports a clean read: `dbReadable: true`, `readFailed: false`); a failed ledger read returns partial positions and can look like real closes. A position that opens and closes between polls is absent from both snapshots. Deduplicate by position id so the best-effort alert fires once. |

Operational rules for the bot:

- Environment scrubbing is **defense-in-depth, not wallet-key isolation**. `prism` (CLI and MCP) loads the active `.env` from the Prism config dir and can fall back to the local keystore, so a bot running as the same OS user can still reach wallet material even with `WALLET_PRIVATE_KEY` removed from its environment. For strict isolation, run the companion bot under a separate OS account that cannot read `.env`, the keystore, credentials, or the Prism database, and give it only the loopback read-only HTTP API (`AGENT_HTTP_PORT`) — no `prism` binary, MCP server, or filesystem access. When the bot must spawn `prism` as the same user, scrub `WALLET_PRIVATE_KEY` and other secret env vars as defense-in-depth, but do not call the key isolated.
- Set a per-chat cooldown for expensive commands; `prism scan-diag --json` is not a free call.
- On CLI exit `1`, show the structured error and keep serving other chats. `prism audit-pnl --json` exits `1` on ledger drift while still emitting JSON; treat that as a warning, not a crash.
- For MCP, keep stdout for JSON-RPC frames only; logs belong on stderr.

### Custom dashboard

Poll the loopback HTTP API for lightweight cards (`/health`, `/status`, `/positions`) and call `prism scan-diag --json` or `prism report --json` on a slower cadence for richer data. Do not open the SQLite database directly from the dashboard; the schema is versioned and migrations can lock the file. The schema contract for foreign readers is in [schema-contract.md](./schema-contract.md).

## Prompt recipe for AI agents

Copy this into Claude Code, OpenCode, Codex, Gemini CLI, OpenClaw, Hermes, or any custom MCP client:

> Read `docs/companion-bots.md` and `skills/prism/SKILL.md`. Build me a read-only Telegram companion bot for my local Prism daemon with `/status`, `/open`, `/scan`, and close/OOR alerts. Use only `prism status --json --offline`, `prism portfolio --json`, `prism portfolio history --json`, and `prism scan-diag --json` (throttled to at most once every 5 minutes), plus the loopback HTTP API when `AGENT_HTTP_PORT` is enabled. Never read or pass `WALLET_PRIVATE_KEY` or `.env` content, never call `prism approve`, redact RPC URLs and wallet addresses, and include a dry-run mode. Add tests for unknown commands, Prism being down, malformed JSON, and rate limits.

The bot should refuse to start if it finds a wallet key in its environment, and should log only position ids and redacted values. Environment checks are not wallet isolation from a same-user `prism` invocation — see the security rules above; for strict isolation run it under a separate OS account with only the loopback HTTP API.

## Planned (Issue #1027) — not shipped

Do not build against these yet. They are the proposed first-class companion surface in [Issue #1027](https://github.com/irfndi/prism-liquidity-agent/issues/1027):

- Schema-versioned read endpoints: `GET /v1/positions`, `GET /v1/scan/latest`, and `GET /v1/summary`.
- Local SSE event stream: `GET /v1/events/stream` for typed `position.opened`, `position.closed`, `position.rebalanced`, `position.oor`, `safety_pause.*`, `scan.completed`, and `proposal.created` events.
- A bounded, fail-open outbound webhook with optional HMAC-SHA256 signing. The planned webhook configuration is not shipped and must not be treated as live.
- A local long-polling BYO Telegram adapter using your own BotFather token with an explicit allowed-chat allowlist and built-in `/open`, `/scan`, `/status`, and `/pnl` commands.
- **prism bot init** scaffolding for companion starters.

Until those land, the shipped CLI JSON, MCP, loopback HTTP, and proposal-queue surfaces above are the supported integration contract.

## Related docs

- [agent-harness.md](./agent-harness.md) — proposal queue, modes, MCP tools, and operator journeys.
- [skills/prism/SKILL.md](../skills/prism/SKILL.md) — canonical operating contract for AI harnesses.
- [environment.md](./environment.md) — alert sinks, `AGENT_HTTP_PORT`, and every config key.
- [README.md](../README.md) — product overview and quick start.
- [llms.txt](../llms.txt) — machine-readable index for agents.
