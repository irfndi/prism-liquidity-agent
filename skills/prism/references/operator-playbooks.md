# Prism Operator Playbooks (Humans + System Two Agents)

Concise, repeatable workflows for human operators and System Two harnesses
(OpenCode, Claude Code, Codex, T3 Code, Hermes, OpenBot, Muse). Every read
shares the same DB-backed harness read model (`instanceId`, `paperTrading`,
positions, realized PnL, proposals, safety pause, settlements, last cycle
health, diagnostics). Prefer `--json` on read commands; stdout is pure JSON
and logger/startup noise routes to stderr.

## 1. Daily forensics & drift check

Run the same checklist every day (or per shift). `--offline` skips RPC reads
for instant inspection, and `prism audit-replay` / `prism audit-ledger` /
`prism forensics` / `prism audit-pnl` are zero-RPC as well. `prism doctor
--json` is NOT DB-only: it probes RPC, Helius and public-data endpoints. Pass
`--skip-network` to skip those probes when you need a local-only checklist.

```bash
prism status --json --offline --limit 50   # instance/profile, safety pause, proposals, lastCycle
prism doctor --json                        # local checks + network probes (rpc/tx/history); add --skip-network for DB-only
prism forensics --json                     # per-rule / per-pool attribution + hold buckets
prism audit-pnl --json                     # realized PnL identity + rent provenance
prism audit-ledger --json                  # combined read-only ledger audit (exit 1 on drift)
```

What to verify:

- `instanceId` starts with `paper:` or `live:` and matches the profile you
  expect; two profiles/DBs never get confused.
- `lastCycle.stale` is `false` while `prism dev` runs; `budgetSkipped` and
  `rpc429s` explain cycle pressure.
- `safetyPause` is `null` or `active: false`; if active, inspect `reason` and
  `diagnostics` before resolving (`prism resume` does NOT execute trades).
- `proposals.pending` is 0 unless a human-approved proposal is queued.
- `settlements.pendingCount` has no overdue/stranded surprises.
- `audit-ledger --json` returns `ok: true`; exit 1 means ledger drift —
  escalate and inspect `ledger.driftFindings` before opening new positions.

## 2. Supervised proposal & multi-harness coexistence

Multi-harness operators (T3 Code + OpenCode + Claude Code + Hermes + OpenBot +
Muse sharing one DB) must stay auditable and race-safe.

```bash
# 1. Read shared truth (no writes)
prism status --json --offline
prism mcp    # tools: prism_status, prism_positions, prism_decisions, prism_policy,
             # prism_pending_proposals, prism_diagnostics, prism_health,
             # prism_settlements, prism_managed_pools, prism_propose, prism_feedback

# 2. Propose with explicit harness attribution and a stable idempotency key
prism propose --id intent-2026-12-19-01 --source-agent t3-code --file proposal.json
# MCP equivalent: prism_propose { ..., proposalId: "<same>", sourceAgent: "opencode" }

# 3. Inspect the queue
prism proposals --status pending
prism proposals --pool <poolAddress>

# 4. Human approval boundary (CLI only — MCP has NO approve tool)
prism approve <proposalId>
prism reject <proposalId>
```

Coexistence rules:

- Always set `sourceAgent` (`t3-code`, `opencode`, `claude-code`, `codex`,
  `hermes`, `openbot`, `muse`, ...) on `prism propose`/`prism_propose`; stored
  with the proposal for audit (no schema migration).
- Re-proposing the same pool replaces a pending row (`replaced` +
  `replacedIds`) but NEVER cancels a human-approved row. A conflicting
  propose returns `code: "approved_exists"` with structured `conflict`
  metadata naming the existing proposal (`existingProposalId`,
  `existingSourceAgent`, `existingExpiresAt`) and `remediation`.
- `autonomous` mode stores proposals but never applies them; `supervised`
  applies only human-approved, non-stale rows after full re-validation and
  risk gates. EXIT stays free (`prism close <positionId>` bypasses the queue).
- Read-only tools never prune or mutate SQLite: expired rows are filtered in
  the SELECT query. Use CLI `prism proposals`/`prism approve` for lifecycle.
- Prefer `prism status --json --offline` / `prism mcp` over raw SQLite so every
  harness sees the same truth. `AGENT_HTTP_PORT` GET `/proposals`,
  `/diagnostics`, `/settlements`, `/status`, `/health` mirror the same model.

## 3. System One calibration & promotion

System One (Clef-2) is shadow/advisory only: never drives ENTER/EXIT and
never overrides hard EXITs/LAWS.

1. **Shadow baseline**: keep `SYSTEMONE_ENABLED=true` with
   `CLOUDFLARE_ACCOUNT_ID` + `CLOUDFLARE_API_TOKEN` in `.env` (never argv).
   `SYSTEMONE_STRESS_HALVE_ENABLED` stays `false`; cache TTL
   `SYSTEMONE_CACHE_TTL_MS` controls cadence/cost. Compare logged
   System One judgments against deterministic heuristics/outcomes on paper
   cohorts.
2. **Measure lift**: compute calibration (Brier score) and expectancy/PF lift
   on matched paper/live cohorts over a statistically meaningful window.
   Vendor benchmarks are not proof.
3. **Opt-in soft gate (paper-only)**: only after measured lift, flip
   `SYSTEMONE_STRESS_HALVE_ENABLED=true` (in-slot normal-lane paper ENTER
   halved at `SYSTEMONE_STRESS_HALVE_THRESHOLD`, default 0.35; idle-redeploy,
   runner/launch and hot-window lanes untouched, fail-open). Keep the gate off
   live unless separately approved.
4. **Promotion record**: document cohort dates, Brier/PF deltas, config diff,
   and rollback (`SYSTEMONE_STRESS_HALVE_ENABLED=false`). Never promote a
   model judgment into a hard veto.

## 4. Submitting sanitized improvement/bug reports

Human and agent operators file reports locally; nothing is sent until a
human runs `prism feedback --github` explicitly and `gh` is authenticated.
MCP `prism_feedback` is draft-only and never invokes `gh`.

```bash
# Preview only (default): sanitized markdown + pre-filled GitHub issue URL
prism feedback --github --category bug --title "Status JSON polluted" \
  --body "logger info lines..." --dry-run --json
prism feedback --github --category ax --title "..." --body "..." --dry-run --json
# Submit when gh is authenticated:
prism feedback --github --category profitability --title "..." --body "..."
```

MCP equivalent (draft only): `prism_feedback { category, title, body,
includeConfig? }` (categories: `bug`, `improvement`, `profitability`, `ux`,
`ax`).

Redaction is best-effort (not a guarantee): the shapes below are handled,
but unusual formats can survive — read the preview and strip anything
sensitive before submitting. `--dry-run` prevents submission, not disclosure
in the returned draft. Handled before preview / URL / submission:

- API keys / tokens / bearer headers / private keys and credential-shaped
  `key=value` pairs are removed; URLs lose userinfo, query strings, fragments.
- Wallet public keys, private keys, pool/mint addresses, and long base58/hex
  identifiers are replaced with `[REDACTED_ADDRESS]` / `[REDACTED_KEY]`.
- Exact USD/stablecoin balances are removed (`$[REDACTED]` /
  `[REDACTED_AMOUNT]`); labeled balances/equity/PnL numbers are scrubbed.
- Local usernames and home paths are stripped/replaced with `~`.

The bundle adds Prism version, install method, OS/arch, runtime, `paper`/
`live` mode, instance fingerprint, cycle health (`lastCycle.stale`,
`budgetSkipped`, `rpc429s`), active safety pause reason, and diagnostic codes
(optional sanitized non-secret config summary with `--include-config`). If
`gh` is missing/unauthenticated or `issue create` fails, the command returns
the sanitized draft + URL cleanly instead of failing the workflow.

## 5. Local-first health triage

- `prism doctor --json` — check `sqlite-integrity`, `dev-lockfile`,
  `file-permissions`, `tx-history-rpc`, `config-unknown-keys` (unknown
  `PRISM_*` / `.env` / `config.toml` typos), `entry-cap` (ENTRY_SIZE_FLOOR_USD
  and hot-window lane conflicts), config/RPC/wallet/System One. `--fix`
  repairs only what it truly fixed; `manual: true` checks are never claimed
  fixed.
- `prism watch` / `prism tui` — keep the last good frame on transient errors
  and show a `STALE` badge + error age; safety-pause and pending-proposal
  banners are always visible.
- `prism status --offline --json` — zero-RPC instant truth for constrained
  or remote-agent contexts.
