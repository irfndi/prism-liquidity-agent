# Companion Bots

Prism is local-first and never connects back to a chat service for commands or control. When you configure a local alert sink it does post one-way alerts directly to Telegram, Discord, Slack, or a generic webhook (see below). A **companion bot** is a separate process you own — Telegram, Discord, Slack, a dashboard, or an AI agent — that reads Prism locally and sends you useful updates. It never signs, never approves, and never needs a wallet key.

This guide covers the read-only surfaces that ship **today**, including the versioned `/v1` HTTP API, the local SSE event stream, the local-first BYO Telegram bot (`prism bot init|run|card`), the MCP stdio server, and multi-harness onboarding for Claude Code, Codex, OpenCode, pi, OpenBot, Hermes, GrokBot, Muse, OpenClaw, and custom scripts. Discord bot runtime, outbound HMAC webhooks, and chat-driven mutations remain planned in [Issue #1027](https://github.com/irfndi/prism-liquidity-agent/issues/1027).

## What ships today

| Surface | How to use it | Good for |
| --- | --- | --- |
| CLI JSON | `prism status --json` (`--offline` = zero network reads, `--limit N` bounds recent decisions), `prism portfolio --json`, `prism portfolio history --json`, `prism scan-diag --json`, `prism audit-pnl --json`, `prism report --json` | `/status`, `/open`, `/scan`, `/pnl`, and scheduled summaries |
| Loopback HTTP | Set `AGENT_HTTP_PORT=18790` (default `0` = disabled) and restart the daemon. Then `curl http://127.0.0.1:18790/health`; also `/status`, `/positions`, `/decisions`, `/proposals`, `/diagnostics`, `/settlements`, `/config`, `/agent-policy`. JSON routes are GET/HEAD only (the `/v1/events/stream` SSE stream is GET-only); writes return `405`. | low-latency polling and health checks without spawning a CLI per request |
| Versioned read API | `GET /v1/summary`, `GET /v1/positions`, `GET /v1/scan/latest` on the same loopback port. Every envelope carries `schemaVersion: 1`. | stable bot-ready payloads (lanes, ranges, PnL, gates) without scraping logs or SQLite |
| SSE event stream | `GET /v1/events/stream` (`text/event-stream`) on the same loopback port. Typed `position.*`, `safety_pause.*`, `scan.completed`, and `proposal.created` events with `Last-Event-ID` replay. | real-time open/close/OOR/pause alerts instead of polling diffs |
| MCP | `prism mcp` over stdio. Read tools include `prism_status`, `prism_positions`, `prism_decisions`, `prism_policy`, `prism_pending_proposals`, `prism_diagnostics`, `prism_health`, `prism_settlements`, `prism_managed_pools`, `prism_report`, `prism_scan_diag` (live market-gate rejection histogram + pool scores) and `prism_paper_drift` (paper-vs-live realism drift); `prism_propose` writes only to the inert proposal queue, `prism_feedback` only returns a sanitized draft, and `prism_epoch_regression_file` only files an external GitHub report. There is deliberately **no approve tool**. Works with the daemon stopped and needs no wallet key. | MCP-capable agents (Claude Code, OpenCode, Codex, pi, Gemini CLI, OpenClaw, Hermes, custom clients) |
| Proposal queue | `prism propose --file proposal.json` (or stdin); inspect with `prism proposals`; a human runs `prism approve <proposalId>` or `prism reject <proposalId>`. Rows are inert until the daemon re-validates them next cycle. | explicit, human-approved actions only |
| Multi-harness onboarding | `prism bot init --target mcp\|http-agent\|all` prints copy-paste MCP stdio config (Claude Code, Codex, OpenCode, pi) or the loopback `/v1` + SSE + OpenAPI recipe (OpenBot, Hermes, GrokBot, Muse, OpenClaw, scripts), plus SSH/Tailscale remote guidance. `--channel telegram\|discord` remains the legacy single-channel form. | wiring several harnesses and bots to one daemon without copying secrets |
| Local-first BYO Telegram | `prism bot init` prints a placeholder `.env` + systemd snippet and probes `/health`; `prism bot run` long-polls Telegram with your own BotFather token and an explicit `TELEGRAM_ALLOWED_CHAT_IDS` allowlist; `prism bot card open\|pnl` renders deterministic cards from the loopback `/v1` API. | `/open`, `/scan`, `/status`, `/pnl`, `/help` plus SSE lifecycle alerts, with no Cloudflare Worker and no wallet key |

`prism status --json` stdout is pure JSON (logs and banners go to stderr). Parse the JSON, never the human output. `prism scan-diag --json` runs a live market-gate scan against the live universe (network + RPC), so throttle and cache it — one `/scan` request per few minutes is plenty.

### Loopback HTTP example

```bash
export AGENT_HTTP_PORT=18790
prism dev

curl -s http://127.0.0.1:18790/health
curl -s http://127.0.0.1:18790/status
curl -s http://127.0.0.1:18790/v1/summary
curl -s http://127.0.0.1:18790/v1/positions
curl -s http://127.0.0.1:18790/v1/scan/latest
```

The API binds `127.0.0.1` only, rejects writes, and is disabled by default. Never port-forward it or bind it to a public interface. The frozen route catalog is documented in [agent-harness.md](./agent-harness.md).

### Versioned read API (v1)

The `/v1` envelopes are the stable contract for companion bots. Every body is JSON with `schemaVersion: 1`; additive fields can appear in later 1.x releases, so ignore unknown keys. A ledger read failure is reported honestly (`dbReadable: false`, `positionsReadFailed: true`) — never as a flat book.

- **`GET /v1/summary`** — `{ schemaVersion, timestamp, version, paperTrading, running, healthy, dbReadable, positionsReadFailed, safetyPause, walletUsd, deployedUsd, equityUsd, realizedPnlUsd, realizedPnlSol, openCount, maxOpenPositions }`.
- **`GET /v1/positions`** — totals (`count`, `totalValueUsd`, `totalUnrealizedPnlUsd`, `totalAccruedFeesUsd`) and one item per open position: `positionId`, `poolAddress`, `pair` (`tokenX/tokenY`), `lane` (`normal` | `hot-window` | `launch` | `fallen-angel`), `inRange`, `oorSide`, `openedAt`, `ageMinutes`, `entryUsd`, `currentUsd`, `accruedFeesUsd`, `unrealizedPnlUsd`, `unrealizedPnlPct`, `lowerBinId`, `upperBinId`, `activeBinId`. `inRange`, `oorSide`, and `activeBinId` are projected from the latest pool snapshot (the stored entry bin is never reported as the current bin); bin/range fields are `null` when unavailable — never fabricated.
- **`GET /v1/scan/latest`** — `lastCycleAt`, `slots` (`open`, `max`, `byLane`), and the latest per-pool decision rows (bounded to 20): `action`, `confidence`, `executed`, `reasoning` (redacted/truncated), structured `gates` (for example `fee-il-gate`, `candidate-gate`), `ruleIds`, and `error`.

### Local SSE event stream

`GET /v1/events/stream` serves `text/event-stream` on the same loopback listener. It sends `: connected`, then one frame per typed event:

```
id: 42
event: position.closed
data: {"schemaVersion":1,"id":42,"type":"position.closed","timestamp":"...","payload":{"positionId":"...","realizedPnlUsd":1.23}}
```

Event types: `position.opened`, `position.closed`, `position.rebalanced`, `position.oor`, `safety_pause.triggered`, `safety_pause.resolved`, `scan.completed`, `proposal.created`. Payloads carry structured fields only (ids, pool, pair, lane, USD/SOL PnL, range bins, cycle counters, pause reason) — no wallet keys, RPC URLs, filesystem paths, or free-form reasoning.

- **Replay:** send `Last-Event-ID: <id>` on reconnect (browsers do this automatically) to receive buffered events with a larger id. History is bounded to the last 50 events.
- **Heartbeat:** a `: keepalive` comment is sent every 30 seconds.
- **Backpressure:** per-client writes are dropped when a slow reader's buffer is full, so a stuck bot can never block the scan loop or another client.
- **Capacity:** at most 16 concurrent streams; beyond that the endpoint returns `503` with code `sse_capacity_exceeded`. Reconnect after a short backoff.
- **Cleanup:** closing the connection or stopping the daemon unsubscribes and closes the stream.

Browser/EventSource example:

```js
const stream = new EventSource("http://127.0.0.1:18790/v1/events/stream");
stream.addEventListener("position.closed", (message) => {
  const event = JSON.parse(message.data);
  console.log(event.payload.positionId, event.payload.realizedPnlUsd);
});
```

### Local-first BYO Telegram bot

`prism bot` runs your own BotFather bot directly from the Prism box. It needs **no Cloudflare Worker, no Prism account, and no wallet key**. It is read-only and every incoming chat command still passes the fail-closed companion guard before the bot touches a read or a formatter.

```bash
# 1) Enable the loopback /v1 API on the daemon, then restart it.
export AGENT_HTTP_PORT=18790

# 2) Put the token + allowlist in ~/.config/prism/.env (mode 0600).
#    TELEGRAM_BOT_TOKEN=<BotFather token>
#    TELEGRAM_ALLOWED_CHAT_IDS=123456789,-1001234567890

# 3) Scaffold + verify (prints placeholders only, probes /health non-fatally).
prism bot init --port 18790

# 4) Run it.
prism bot run --api-url http://127.0.0.1:18790

# 5) Render a card locally without a chat (paste it into any app).
prism bot card open --api-url http://127.0.0.1:18790
prism bot card pnl --period 30d --percent --hide-tip --api-url http://127.0.0.1:18790
```

- **Credentials are env-only.** `TELEGRAM_BOT_TOKEN` is read from the environment / `.env`, never from argv. Startup errors, transport errors, and logs scrub the token and any Telegram URL.
- **Allowlist is mandatory.** `TELEGRAM_ALLOWED_CHAT_IDS` must be a comma-separated list of integer chat ids. The bot refuses to start with an empty or invalid list, and unallowlisted chats are dropped silently before any Prism read.
- **Loopback is enforced.** `--api-url` must resolve to `127.0.0.1`, `localhost`, or `[::1]`; a non-loopback URL is refused unless a caller explicitly opts in through the library's `allowRemoteApi` escape hatch.
- **Read-only by default.** `/open`, `/scan`, `/status`, `/pnl`, and `/help` are the shipped commands. Mutations (`/close`, `/approve`, `/pause`, config writes) are denied; there is no chat-driven execution path.
- **Cards render through Blood.** `prism bot card open|pnl` and the chat `/open` and `/pnl` replies render with the `companion-card` Blood frame (`requireBloodFrame`); there is no TypeScript text fallback, so the Blood binary (`PRISM_BLOOD_BIN`, bundled `lib/prism-blood-kernels`, or the source parity build) must resolve. `--json` prints the card document without a binary.
- **SSE alerts.** With the stream enabled (default), the bot subscribes to `GET /v1/events/stream`, reconnects with bounded backoff, forwards `Last-Event-ID`, and broadcasts `position.*`, `safety_pause.*`, and `proposal.created` alerts to the allowlisted chats. Delivery failures are logged (redacted) and never crash the poll loop.
- **`/pnl` data.** The `/pnl` card reads the additive `GET /v1/summary?include=pnl` settled (priced, economic) closed-trade block (per-period closed count, win rate, realized USD/%, capital, fees, best/worst). A daemon that does not return that block produces an explicit "unavailable" message — never a fabricated zero card. `%` (or `percent`) hides every USD figure; `no-tip` hides the voluntary tip hint.

### Multi-harness and remote bot connections

One Prism daemon can be driven and watched by several harnesses and bots at the same time. Prism stays one-way: each harness spawns its own `prism mcp` process or reads the loopback API, and every write is an inert proposal row until a human approves it and the daemon re-validates it.

```bash
# Copy-paste MCP stdio config for Claude Code, Codex, OpenCode, and pi.
prism bot init --target mcp

# Loopback /v1 + SSE + OpenAPI recipe for OpenBot, Hermes, GrokBot, Muse,
# OpenClaw, and custom scripts.
prism bot init --target http-agent

# Everything at once (MCP + HTTP/SSE + Telegram BYO bot + remote tunnel).
prism bot init --target all --json

# Legacy single-channel form, unchanged.
prism bot init --channel telegram
prism bot init --channel discord
```

`prism bot init` prints placeholders only: it never echoes a bot token, wallet key, or RPC URL. Passing both `--target` and `--channel` is refused instead of silently picking one.

**MCP harnesses (Claude Code, Codex, OpenCode, pi).** The printed stdio config spawns `prism mcp`; each harness gets its own process while all of them share the same SQLite queue and read model:

```json
{
  "mcpServers": {
    "prism": {
      "command": "prism",
      "args": ["mcp"]
    }
  }
}
```

Codex uses the equivalent `[mcp_servers.prism]` TOML section and OpenCode uses the `mcp` block printed by the command. Add `PRISM_CONFIG_DIR` / `PRISM_DATA_DIR` to the server env only when it should read a non-default profile (one config directory = one wallet/identity). Never put secrets in the snippet or argv.

- **Attribution:** pass `sourceAgent` on `prism_propose` (`claude-code`, `codex`, `opencode`, `pi`, ...) so proposals from several harnesses stay distinguishable in the queue.
- **Supervised writes:** set `AGENT_PROPOSAL_MODE=supervised` in the daemon environment; ENTER/REBALANCE then need a human `prism approve`, and the MCP server never needs a wallet key.
- **Key isolation:** keep `WALLET_PRIVATE_KEY` out of every harness MCP env allowlist. For a hard boundary, run HTTP/remote bots as a separate OS user or container that cannot read `.env`, the keystore, or `prism.db`.
- **Read-only diagnostics:** `prism_scan_diag` returns the live market-gate rejection histogram, top admitted pools and triage ordering; `prism_paper_drift` compares a paper profile database with the live ledger (verdict, matched-pool deltas, DLMM Pro low-TVL audit). Both are read-only and bounded.

**HTTP / SSE agents (OpenBot, Hermes, GrokBot, Muse, OpenClaw, scripts).** Set `AGENT_HTTP_PORT=18790` on the daemon and restart it. The read-only API binds `127.0.0.1` only:

```bash
curl -s http://127.0.0.1:18790/health
curl -s http://127.0.0.1:18790/v1/summary
curl -s http://127.0.0.1:18790/v1/positions
curl -s http://127.0.0.1:18790/v1/scan/latest
```

Every route is GET/HEAD-only (the SSE stream is GET-only) and writes return `405`. The command also prints the OpenAPI spec URL (`/v1/openapi.json`) for client generators; a build that predates the OpenAPI route returns 404, so fall back to the endpoint list.

- **Same server, isolated user/container:** give the bot only the loopback API — no `.env`, wallet key, `prism` binary, MCP server, or filesystem access.
- **Remote / cross-place:** keep the API on loopback and tunnel it. `ssh -N -L 18790:127.0.0.1:18790 <user>@<host>` (over plain SSH, or over Tailscale/WireGuard to the Prism host) makes the remote bot talk to `http://127.0.0.1:18790` locally.
- **Never bind `AGENT_HTTP_PORT` on `0.0.0.0`**, port-forward it publicly, or put it behind an unauthenticated reverse proxy: the read API has no authentication.
- **Concurrency:** several `prism mcp` stdio servers, up to 16 concurrent `/v1/events/stream` subscribers (beyond that the stream returns `503` with `sse_capacity_exceeded`), and one `prism bot run` Telegram process can all read the same daemon simultaneously. Only the daemon executes; bots never sign or approve.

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

Prism's own read model never includes wallet keys, API keys, or RPC URLs, and `/config` is sanitized to non-secret settings. SSE payloads carry structured position/cycle fields only (no free-form reasoning, paths, or identities). The `/v1` JSON envelopes are structured too, with one exception: `GET /v1/scan/latest` includes free-form `reasoning` and `error` audit strings after credential redaction and truncation — redaction removes configured secrets, not arbitrary filesystem paths or identities, so treat that text as untrusted. Still treat every bot message as untrusted input.

## Recipes

### Custom command bot (CLI-backed)

The shipped Telegram bot above is the zero-code path. Build your own only when you need a different transport or formatting: a minimal read-only bot maps commands to JSON reads and formats the result.

| Command | Backing read | Notes |
| --- | --- | --- |
| `/status` | `prism status --json --offline` | Fast, no RPC. Show mode, safety pause, equity/PnL, last-cycle health, open positions. |
| `/open` | `prism portfolio --json` | Filter active positions; include lane, range, entry/current USD, fees, uPnL, age when present. |
| `/scan` | `prism scan-diag --json --top 20` | Live network/RPC and slow; cache for several minutes and rate-limit per chat. |
| `/pnl` | `prism portfolio history --json` or `prism report --json` | Closed-trade PnL, win rate, and fee totals. Prefer `--json` and format yourself. |
| close alerts | Subscribe to `GET /v1/events/stream` (`position.closed` / `position.opened`) or use the push sinks above | Preferred: each lifecycle edge is one typed event, so no poll-diffing is needed. The legacy fallback is polling `GET /status` and diffing position ids only when `positionsReadFailed === false` (and `/health` reports `dbReadable: true`, `readFailed: false`); a position that opens and closes between polls is absent from both snapshots. Deduplicate by event `id`/position id so the alert fires once. |

Operational rules for the bot:

- Environment scrubbing is **defense-in-depth, not wallet-key isolation**. `prism` (CLI and MCP) loads the active `.env` from the Prism config dir and can fall back to the local keystore, so a bot running as the same OS user can still reach wallet material even with `WALLET_PRIVATE_KEY` removed from its environment. For strict isolation, run the companion bot under a separate OS account that cannot read `.env`, the keystore, credentials, or the Prism database, and give it only the loopback read-only HTTP API (`AGENT_HTTP_PORT`) — no `prism` binary, MCP server, or filesystem access. When the bot must spawn `prism` as the same user, scrub `WALLET_PRIVATE_KEY` and other secret env vars as defense-in-depth, but do not call the key isolated.
- Set a per-chat cooldown for expensive commands; `prism scan-diag --json` is not a free call.
- On CLI exit `1`, show the structured error and keep serving other chats. `prism audit-pnl --json` exits `1` on ledger drift while still emitting JSON; treat that as a warning, not a crash.
- For MCP, keep stdout for JSON-RPC frames only; logs belong on stderr.

### Custom dashboard

Poll the loopback HTTP API for lightweight cards (`/health`, `/status`, `/v1/summary`, `/v1/positions`, `/v1/scan/latest`) and call `prism scan-diag --json` or `prism report --json` on a slower cadence for richer data. Use `GET /v1/events/stream` for live updates instead of a tight poll loop. Do not open the SQLite database directly from the dashboard; the schema is versioned and migrations can lock the file. The schema contract for foreign readers is in [schema-contract.md](./schema-contract.md).

## Prompt recipe for AI agents

Copy this into Claude Code, OpenCode, Codex, Gemini CLI, OpenClaw, Hermes, or any custom MCP client:

> Read `docs/companion-bots.md` and `skills/prism/SKILL.md`. Build me a read-only Telegram companion bot for my local Prism daemon with `/status`, `/open`, `/scan`, and close/OOR alerts. Prefer the loopback `GET /v1/summary`, `GET /v1/positions`, and `GET /v1/scan/latest` JSON envelopes, and subscribe to `GET /v1/events/stream` (SSE) for `position.opened`/`position.closed`/`position.oor`/`safety_pause.*` alerts; fall back to `prism status --json --offline`, `prism portfolio --json`, `prism portfolio history --json`, and `prism scan-diag --json` (throttled to at most once every 5 minutes) when `AGENT_HTTP_PORT` is disabled. Never read or pass `WALLET_PRIVATE_KEY` or `.env` content, never call `prism approve`, redact RPC URLs and wallet addresses, and include a dry-run mode. Add tests for unknown commands, Prism being down, malformed JSON, SSE reconnects, and rate limits.

The bot should refuse to start if it finds a wallet key in its environment, and should log only position ids and redacted values. Environment checks are not wallet isolation from a same-user `prism` invocation — see the security rules above; for strict isolation run it under a separate OS account with only the loopback HTTP API. For a mixed setup (a coding harness plus a chat/ops bot), start from `prism bot init --target all --json` and keep the printed placeholders — never paste real tokens, keys, or RPC URLs into a prompt.

## Planned (Issue #1027) — not shipped

Do not build against these yet. They remain the proposed first-class companion surface in [Issue #1027](https://github.com/irfndi/prism-liquidity-agent/issues/1027):

- A bounded, fail-open outbound webhook with optional HMAC-SHA256 signing. The planned webhook configuration is not shipped and must not be treated as live.
- A Discord bot runtime (slash commands + rich embeds). Discord **push alerts** via `ALERT_DISCORD_WEBHOOK_URL` ship today.
- Chat-driven mutations (approve/reject/close/pause/config-set with confirmations). The shipped bot is read-only by design.
- Localization templates (e.g. `en`/`id`) and a scheduled daily PnL digest.

The shipped CLI JSON, MCP, loopback HTTP (including `/v1` and SSE), proposal-queue surface, and `prism bot init|run|card` are the supported integration contract.

## Related docs

- [agent-harness.md](./agent-harness.md) — proposal queue, modes, MCP tools, and operator journeys.
- [skills/prism/SKILL.md](../skills/prism/SKILL.md) — canonical operating contract for AI harnesses.
- [environment.md](./environment.md) — alert sinks, `AGENT_HTTP_PORT`, and every config key.
- [README.md](../README.md) — product overview and quick start.
- [llms.txt](../llms.txt) — machine-readable index for agents.
