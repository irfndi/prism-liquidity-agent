# Agent Harness Integration

Prism is operated by an external agent harness (OpenCode, pi, Claude Code,
OpenClaw, Hermes, acpx, or a script/cron job). Control flows **one way**:
the harness owns its own loop, context compaction, and scheduling
(cron/heartbeats); it drives Prism through the `prism` CLI and the in-tree
MCP server. Prism never connects back, never runs a prompt loop, and never
pushes check-ins — the deterministic daemon keeps scanning locally and only
ever reads inert proposal rows the harness (or a human) wrote to the DB.

Setup and dev are local-first: no cloud account is required. Registration
only owns opt-in cloud features (telemetry, cloud feedback, Telegram).
Telegram remains optional.

## Surfaces

| Surface | Entry point | Direction | Notes |
| ------- | ----------- | --------- | ----- |
| CLI proposal queue | `prism propose`, `prism proposals`, `prism approve`, `prism reject` | Harness/human → Prism (write) | Canonical write path. Always one JSON envelope on stdout; exit 0 = ok, 1 = failure with a `code` field. |
| Config history | `prism config history --json` | Prism → harness (read) | Strategy/config change timeline (when/what changed, Prism + config version, pending restart) for regression analysis alongside `prism report --json` `strategyTimeline`. |
| MCP server | `prism mcp` (stdio) | Harness → Prism (read + propose) | Official SDK, DB-backed. Works with the daemon stopped; no wallet key needed. Read tools include `prism_scan_diag` (live market-gate rejection histogram, top pools, triage) and `prism_paper_drift` (paper-vs-live realism drift). **No approve tool** — approval is CLI-only. |
| HTTP status API | `AGENT_HTTP_PORT` (loopback; JSON routes GET/HEAD, SSE GET-only) | Prism → harness (read) | `/health`, `/status`, `/positions`, `/decisions`, `/proposals`, `/diagnostics`, `/settlements`, `/config`, `/agent-policy`, plus the versioned companion surface `/v1/summary`, `/v1/positions`, `/v1/scan/latest` (JSON, `schemaVersion: 1`) and the `/v1/events/stream` SSE stream. The JSON routes accept GET/HEAD; the SSE stream is GET-only (`HEAD` returns `405`). Writes → 405. |
| Incident close | `prism close <positionId>` | Human/harness → Prism (write) | Direct on-chain EXIT + ledger close, bypasses the queue entirely. |
| Skill | `skills/prism/SKILL.md` | Harness config | Operating contract for CLI-first harnesses (also linked at `.agents/skills/prism`). |

The acpx install guide is maintained independently at
`.agents/skills/prism-install.md`; update that file directly when changing
acpx installation guidance.

## Multi-harness and remote connections

Several harnesses and bots can share one Prism daemon at the same time. Prism
still never connects back: every harness spawns its own `prism mcp` process or
reads the loopback API, and every write is an inert proposal row until a human
approves it and the daemon re-validates it. `prism bot init` prints the
copy-paste recipes (placeholders only — no token, wallet key, or RPC URL is
ever echoed):

```bash
prism bot init --target mcp          # stdio config: Claude Code, Codex, OpenCode, pi
prism bot init --target http-agent   # loopback /v1 + SSE + OpenAPI: OpenBot, Hermes, GrokBot, Muse, OpenClaw, scripts
prism bot init --target all --json   # combined MCP + HTTP/SSE + Telegram BYO bot + remote tunnel
prism bot init --channel telegram    # legacy single-channel form (unchanged)
prism bot init --channel discord
```

- **Attribution:** pass `sourceAgent` on `prism_propose` (`claude-code`,
  `codex`, `opencode`, `pi`, `hermes`, `openbot`, `muse`, ...) so proposals
  from different harnesses stay distinguishable. Re-proposing the same pool
  still replaces only the pending row; a human-approved row can never be
  silently cancelled.
- **Supervised writes:** set `AGENT_PROPOSAL_MODE=supervised` in the daemon
  environment (the MCP process does not need it). ENTER/REBALANCE then require
  `prism approve`; the MCP server has no approve tool and needs no wallet key.
- **Key isolation:** keep `WALLET_PRIVATE_KEY` out of harness MCP env
  allowlists. A bot that only reads HTTP should run as a separate OS user or
  container with no `.env`, keystore, `prism.db`, `prism` binary, or MCP server.
- **Remote:** keep `AGENT_HTTP_PORT` on loopback and forward it, e.g.
  `ssh -N -L 18790:127.0.0.1:18790 <user>@<host>` (plain SSH or over
  Tailscale/WireGuard). Never bind the API on `0.0.0.0`, port-forward it
  publicly, or put it behind an unauthenticated proxy — it has no
  authentication.
- **Concurrency:** multiple `prism mcp` servers, up to 16 concurrent
  `/v1/events/stream` SSE subscribers, and one `prism bot run` Telegram
  process can read the same daemon simultaneously. Only the daemon executes.

The two read-only diagnostic MCP tools:

- **`prism_scan_diag`** (`pages` 1–10, `top` 1–50, both optional) — runs the
  production market gate against the live Meteora universe (Data-API discovery,
  no wallet) and returns the rejection histogram (which filter closed the
  door), the top admitted pools with pool scores, and the diagnostic triage
  ordering. It never writes decisions, proposals, positions, or config.
- **`prism_paper_drift`** (`paperDbPath` required; optional `liveDbPath`,
  `windowDays` default 7, `top` 1–50) — reads the paper profile database and
  the live ledger with SQLite `readonly` and returns the bounded realism-drift
  verdict, matched-pool deltas, and the DLMM Pro paper low-TVL audit. Advisory
  only: it never mutates config or execution.

## Frozen envelope contracts (1.x compatibility)

All machine surfaces are frozen in `engine/harness-contracts.ts` and checked by
the golden E2E suite `bench/harness-envelopes-golden.test.ts` (writes its
repeatable artifact under `bench/tmp-e2e/`):

- **CLI JSON envelopes:** `prism status --json`, `prism portfolio --json`,
  `prism proposals --json`, `prism audit-pnl --json`, `prism report --json`
  (`schemaVersion: 1`, additive-only).
- **MCP stdio tool catalog (`prism mcp`):** exact tool names, input JSON
  schemas, and read-only annotations; `prism_approve` (or any approve-like
  tool) must never be exposed — approval stays a human CLI boundary.
- **HTTP status API GET endpoints:** `/health`, `/status`, `/positions`,
  `/decisions`, `/proposals`, `/diagnostics`, `/settlements`, `/config`,
  `/agent-policy`; all write methods are rejected with 405. `/config` never
  includes wallet keys, API keys, or RPC URLs.

Compatibility policy (`HARNESS_ENVELOPE_SCHEMA_VERSION = 1`): within 1.x,
envelopes may only add fields. Existing field names, types, and meanings never
change or disappear; consumers must ignore unknown fields. Removing, renaming,
or retyping a field (or changing its semantics) requires a schema-version bump
(2.0) and updated golden contracts. MCP tool names/input schemas and the HTTP
route catalog are exact — adding or removing a tool/endpoint is an intentional
contract update covered by the golden suite.

**DB schema forward-safety:** an older binary refuses to open a database whose
`_migrations` max version is newer than the binary's compiled schema
(`MAX_SUPPORTED_DB_MIGRATION_VERSION`), failing with `SchemaVersionMismatchError`
and an actionable upgrade message (`prism update`). Fresh/pre-migration
databases remain compatible. `PRAGMA user_version` mirrors the highest applied
migration on every open for foreign readers (the schema contract is documented
in `docs/schema-contract.md`).

## Privacy-safe shareable PnL card

`prism report --card [outputPath]` writes a self-contained dark-mode SVG card
(`engine/pnl-card.ts`) with net realized PnL % in USD and SOL, win rate /
profit factor, closed-trade count, claimed fees vs net IL-adjusted PnL, top
lane/bin-step badge, and generated timestamp. Use `--card -` to write the SVG
to stdout, or omit the path for `prism-pnl-card.svg`. The card never renders
wallet addresses, pubkeys, RPC URLs, API keys, hostnames, or local paths; every
dynamic string is redacted and XML-escaped. Covered by `bench/pnl-card.test.ts`.
Default `prism report` output is unchanged.

## Proposal queue and modes

Proposals live in the SQLite `proposals` table (migration v36). A row is
inert until the daemon's next cycle validates and applies it — enqueueing
never executes anything and never blocks the scan loop.

```bash
# Enqueue (JSON file or stdin). --id makes retries idempotent; --dry-run validates only.
prism propose --file proposal.json
echo '{"action":"ENTER","poolAddress":"<pool>","confidence":0.8,"positionSizeUsd":50}' | prism propose --id my-idem-key
prism proposals --status pending        # inspect the queue
prism approve <proposalId>              # human boundary (supervised mode)
prism reject <proposalId>               # drop a queued proposal for good
```

Proposal JSON: `action` (`ENTER`/`EXIT`/`REBALANCE`/`HOLD`), `poolAddress`,
`confidence` (0–1), optional `positionSizeUsd` (required for `ENTER`),
optional `rebalanceParams` (`{lowerBinId, upperBinId}`, required for
`REBALANCE`), optional `reasoning`, optional `sourceAgent` (multi-harness
attribution: `t3-code`, `opencode`, `claude-code`, `codex`, `hermes`,
`openbot`, `muse`, ...). Executable params apply only to their own action.
Enqueue outcomes: `enqueued`, `replaced` (a pending row for the same pool was
superseded; `replacedIds` listed), or rejected `queue_full` /
`approved_exists` (a human-approved row is never silently cancelled by
re-proposing; the error carries structured `conflict` metadata naming the
blocking approved row and a `remediation` hint). Envelopes include `ok`,
`instanceId`, `paperTrading`, `code`, `remediation`. Approve/reject failures
carry `code` values `not_found`, `not_pending`, or `stale`.

Read-only MCP tools never mutate SQLite (expired rows are filtered
SQL-side); MCP errors return `isError: true` with `{ ok: false, code, error,
remediation, instanceId, paperTrading }`. `prism_status` / `/status` / TUI /
watch share the DB-backed read model (`instanceId`, `paperTrading`, active +
pending-close positions, real `realizedPnlUsd`, safety pause, pending
proposals summary, settlements count/notional, `lastCycle` health,
diagnostics, `netIfClosedUsd`, additive `currentEpochRegression`: `{ tripped,
epoch, epochType, epochIndex, metric, delta, reasons }`). The field is
diagnostic only and covers BOTH epoch journals in the profile's own SQLite
metadata: deploy epochs (version + commit + bundle sha, trades attributed by
close time) and config epochs (applied config snapshot, trades attributed by
entry time). Each profile tracks only its own epochs.

Epoch-regression agent tools:

- `prism_epoch_regression` (MCP) / `prism epoch-regression --json` (CLI) —
  read the current regression verdict, epoch identity, thresholds, previous vs
  current numbers and the bounded per-close evidence rows.
- `prism_epoch_regression_file` (MCP, optional `dryRun`) /
  `prism epoch-regression --file [--dry-run]` (CLI) — file the maintainer-ready
  report to GitHub as an issue, or add an evidence comment to the existing
  issue for the same epoch id. Filing is idempotent per epoch id, redacts
  credential URLs/tokens, and never closes issues or opens PRs. It uses the
  operator's existing `gh` auth or `GITHUB_TOKEN` (never config); when
  unauthenticated it returns `ok: false` with an actionable remediation
  instead of silently doing nothing. `prism_feedback` (MCP) is draft-only: it
builds a strictly sanitized GitHub issue report (redacts API keys, URL
query/userinfo tokens, private keys, wallet addresses, exact USD balances,
local usernames/home paths) and returns markdown + a pre-filled issue URL
without external writes. Every report carries a sanitized config-health block
(detected vs expected config version, migration status, legacy `config.yaml`
presence, and unknown `config.toml` key names — never values), so a maintainer
can spot post-update config drift or retired strategy knobs; `--include-config`
adds the non-secret strategy thresholds summary. `prism issue` and
`prism feedback` (human CLI) file a sanitized GitHub issue by default, using
the authenticated `gh` CLI first and `GITHUB_TOKEN`/`GH_TOKEN` through the
GitHub REST API when `gh` is unavailable; with neither, they print a
pre-filled GitHub issue URL instead of failing silently. Agent flow: call
`prism_feedback` (draft-only) or `prism issue --dry-run --json`, show the
draft/pre-filled URL to the human, and then let the human (or an authenticated
harness) submit with `prism issue` / `prism feedback`.

Modes (`AGENT_PROPOSAL_MODE`, default `autonomous`. Legacy `veto`/`suggest`/`full`
fail config load with a `ConfigError` — run `prism config migrate` to rewrite
them to `supervised`/`autonomous`; other unrecognized values warn and fall
back to `autonomous`):

| Mode | Applied? | Meaning |
| ---- | -------- | ------- |
| `autonomous` | Never | Deterministic chain alone. Proposals are stored/readable but never applied; the `prism propose` envelope carries an explicit notice. |
| `supervised` | Approved rows only | `ENTER`/`REBALANCE` require a human-approved, non-stale queued proposal for the pool. Deterministic `EXIT` stays free. |

Quotas and floors: `AGENT_PROPOSAL_MAX_QUEUE_SIZE` (default 50),
`AGENT_PROPOSAL_STALE_MS` (default 1800000 = 30 min; stale approvals are
refused at `prism approve`), `AGENT_PROPOSAL_MAX_POSITION_SIZE_PCT`
(default 0.4), `AGENT_PROPOSAL_MIN_CONFIDENCE` (default 0.65). Propose
only managed pools — watchlist, market-scan top-K, eligible autonomous
candidates, launch radar, or pools with held positions.

## Journeys

### 1. Observer (read-only)

For status questions and dashboards, never write proposals:

```bash
prism status --json --offline --limit 20
prism mcp   # read-only: status/positions/decisions/policy/pending_proposals/diagnostics/health/settlements/managed_pools/report/scan_diag/paper_drift
curl http://127.0.0.1:18790/status   # when AGENT_HTTP_PORT is set (same unified read model)
```

### 2. Scanner → propose → approve → gated execute

The supervised trading loop:

1. Scan: `prism status --json` / MCP reads; shortlist managed pools.
2. Propose: `prism propose` (or MCP `prism_propose`) with a stable `--id`
   per intent so retries are idempotent. Check the envelope `code`.
3. Human approves: a person runs `prism approve <proposalId>` (CLI only —
   there is deliberately no MCP approve tool, so a loop cannot self-approve).
4. Daemon applies next cycle **after full re-validation** (see Safety
   invariants) and the unchanged risk gates. Approval grants nothing by
   itself.

### 3. Portfolio manager

Review positions (`prism portfolio`, MCP `prism_positions`), check recent
decisions (MCP `prism_decisions`, GET `/decisions`), then propose
`REBALANCE` with explicit `rebalanceParams` or `EXIT` for managed pools.
Deterministic scan-cycle EXITs (trailing stop, fee/IL, drawdown) fire
without any proposal — capital protection is never approval-gated.

### 4. Incident close

When a position must exit now, skip the queue:

```bash
prism close <positionId>
```

Direct on-chain withdraw + ledger close (both-legs-or-NULL realized PnL,
same costing model as scan-cycle exits). Wrong/unknown ids fail with
exit 1 and change nothing on-chain.

### 5. Scheduled headless

Cron/heartbeat jobs own scheduling; Prism exposes no scheduler:

```bash
# e.g. hourly observer (harness cron) — read-only, safe unattended:
prism status --message   # chat-ready markdown; forward it yourself
# supervised proposer: propose in quiet hours, human approves in the morning.
```

## Safety invariants

- **EXIT is always free.** Deterministic EXITs and `prism close` never
  require approval; risk evaluation approves EXIT first (capital
  protection beats the confidence gate). HOLD executes nothing.
- **A proposal grants nothing.** On apply, the daemon re-runs, in order:
  structural gates (known action, pool match, no safety-EXIT downgrade,
  no non-`ENTER`→`ENTER` promotion), the confidence floor (with
  preserve/defensive-downgrade waivers), sizing (positive `positionSizeUsd`
  for `ENTER`, capped to the stricter of the proposal cap and per-pool
  allocation), the rebalance range gate (integer bins within the max range,
  containing the active bin when known), and position targeting (explicit
  id, deterministic target, or the pool's single position — else fail
  closed). A proposal-applied `ENTER` additionally re-runs the hard
  fee/IL, drift, and launch-drift floors and is forced to `HOLD` on any
  hit. The adjusted decision still passes the full `risk.evaluate` chain.
- **No self-approval.** Approval exists only as `prism approve` on a CLI;
  the MCP server has no approve tool and needs no wallet key — proposals
  cannot sign or execute anything by themselves.
- **Staleness is enforced twice:** enqueue stamps expiry, `prism approve`
  refuses stale rows, and the daemon re-checks staleness on apply.
- **Modeled fees never vote** (see AGENTS.md): harnesses must not treat
  secondary-source modeled fee APRs as measured economics.
- **Secrets via env, never argv:** pass RPC URLs/keys through the
  environment (e.g. `SOLANA_RPC_URL=... prism setup --non-interactive`);
  argv lands in process listings and shell history.

## Quick start

```bash
curl -fsSL https://raw.githubusercontent.com/irfndi/prism-liquidity-agent/main/scripts/install.sh \
  | PRISM_SKIP_SETUP=1 bash
export PATH="$HOME/.local/bin:$PATH"

SOLANA_RPC_URL=... prism setup --non-interactive   # or HELIUS_API_KEY=... (writes .env)
prism doctor                                        # verify before trading
prism dev                                           # paper trading (default)
```

Local setup and dev do not require a cloud account. `prism register` is
optional and only enables cloud account features (feedback, Telegram).

For the supervised loop, set `AGENT_PROPOSAL_MODE=supervised` in `.env`,
restart `prism dev`, then use the propose/approve flow above.

## Common mistakes

1. **Expecting proposals to execute in `autonomous` mode.** They are stored
   only. The enqueue envelope says so; set `supervised` to apply approved rows.
2. **Looking for an MCP approve tool.** There is none by design — approval
   is the human CLI boundary (`prism approve`).
3. **Proposing unmanaged pools or oversized ENTERs.** Proposals must target
   managed pools; sizes are capped on apply and invalid proposals are
   rejected at validation, never partially executed.
4. **Editing the Prism checkout while operating an installed agent.** Use
   the installed `prism` wrapper and `prism update`. `bun install` and
   source edits belong to Prism development only.
5. **Using `bun add --global prism`.** Prism is not published under that npm
   name. The release installer is the supported global install.
6. **Skipping `prism doctor`.** Run it before `prism dev`; use `--fix` only
   for missing directories or permissions.

## Environment for harnesses

Kept harness variables (defaults in `engine/config-service.ts`; full table
in [`environment.md`](environment.md)):

```bash
export SOLANA_RPC_URL="https://your-paid-rpc.example.com"
export AGENT_PROPOSAL_MODE="supervised"        # autonomous (default) | supervised
export AGENT_HTTP_PORT="0"                     # read-only HTTP API; non-zero enables
export AGENT_PROPOSAL_STALE_MS="1800000"       # proposal validity (30 min)
export AGENT_PROPOSAL_MAX_QUEUE_SIZE="50"
export AGENT_PROPOSAL_MAX_POSITION_SIZE_PCT="0.4"
export AGENT_PROPOSAL_MIN_CONFIDENCE="0.65"
```

System One shadow judgments (`SYSTEMONE_ENABLED`, default off) are
advisory-only and never drive decisions; see AGENTS.md → System One shadow
judgments. Vendor benchmarks are not proof of superiority — promotion
requires measured lift on Prism's own cohorts.

## Troubleshooting

| Symptom | Cause | Fix |
| ------- | ----- | --- |
| Status JSON looks polluted or truncated | old build / huge DB | Use `--json` (stdout pure JSON, logs on stderr) with `--limit`/`--offline`; upgrade |
| Proposal stored but never applied | `autonomous` mode (default) | Set `AGENT_PROPOSAL_MODE=supervised`, restart, then `prism approve` |
| `prism approve` returns `stale` | Proposal older than `AGENT_PROPOSAL_STALE_MS` | Re-propose with a fresh id/timestamp and approve promptly |
| Enqueue rejected `queue_full` / `approved_exists` | Queue cap reached, or an approved row already exists for the pool | `prism proposals` to inspect; reject/consume stale rows first |
| "No wallet configured" on live commands | Missing private key | Add `WALLET_PRIVATE_KEY` to `.env` or stay in paper trading |
| HTTP API unreachable | `AGENT_HTTP_PORT=0` (disabled) | Set a non-zero loopback port and restart `prism dev` |

## Reference

- Main README: [`../README.md`](../README.md)
- Install guide: [`install.md`](install.md)
- CLI reference: [`cli.md`](cli.md)
- Environment variables: [`environment.md`](environment.md)
- Cron examples: [`cron-examples.md`](cron-examples.md)
- Repo conventions: [`../AGENTS.md`](../AGENTS.md)
