# Prism CLI Reference

## Global Commands

### `prism register`

Register with Prism's Cloudflare Worker and get an API key.

```bash
prism register
# Output: API key saved to ~/.config/prism/credentials.json
```

### `prism login`

Validate an existing API key. The key is read from `PRISM_API_KEY`, piped stdin,
or an interactive hidden prompt — never from argv.

```bash
PRISM_API_KEY=sk-prism-xxxxxxxx prism login
printf '%s' "$PRISM_API_KEY" | prism login
# Output: Login successful — user_id: abc123
```

### `prism setup`

Interactive wizard to configure the local trading agent. No cloud account is required.
Setup writes a timestamped `.env` backup before changing provider settings.

```bash
# Interactive mode
prism setup

# Non-interactive (for agents/CI) — secrets via env, never argv:
SOLANA_RPC_URL=https://your-rpc.example.com prism setup --non-interactive
HELIUS_API_KEY=... prism setup --non-interactive
```

**Setup options:**

- `--non-interactive` — flag/env-driven setup (required in non-TTY shells; interactive setup refuses to hang)
- `--rpc-url <url>` — primary keyless Solana RPC URL (keyed URLs must use `SOLANA_RPC_URL` env; credential-bearing argv URLs are refused)
- `--rpc-fallback-url <url>` — optional keyless fallback RPC URL(s) (keyed URLs must use `SOLANA_RPC_FALLBACK_URL` env)
- `--rpc-url` / `--rpc-fallback-url` accept comma-separated provider lists (deduped + health-routed per leg)
- Secrets (`HELIUS_API_KEY`, `JUPITER_API_KEY`, keyed RPC URLs) are env-only; secret argv flags are not accepted
- `--wallet-key-file <path>` — Solana wallet keypair file (optional)
- `--watchlist <pools>` — Comma-separated pool addresses (optional)
- `--paper-trading` / `--no-paper-trading` — Enable paper trading (default) or live (requires wallet)

### `prism doctor`

Validate runtime, local paths, RPC providers, wallet mode, and optional cloud account
state. `--fix` creates missing directories and repairs permissions without
changing provider keys or wallet data.

```bash
prism doctor
prism doctor --fix
prism doctor --json
```

**Options:**

- `--fix` — create missing directories / repair permissions
- `--json` — machine-readable check list (exit 1 on any FAIL)

### `prism watch`

Live terminal dashboard: re-fetches `prism status --json --offline` on an interval and
redraws engine state, unrealized PnL, open positions, and recent decisions.
No lock or running engine required (reads the local DB like `status`).

```bash
prism watch                 # refresh every 10s
prism watch --interval 30   # slower refresh (min 2)
```

**Options:**

- `--interval <sec>` — refresh interval in seconds (default 10)

`prism tui` is the full-screen version, rendered by the Blood binary as a
fixed 100x30 text frame (keys: `r` refresh, `q` quit; interactive terminal
required — it refuses pipes/CI and points you at `prism watch`). Binary
resolution order: `PRISM_BLOOD_BIN`, the bundled `lib/prism-blood-kernels`,
`prism-blood-kernels` on `PATH`, then the source parity build
(`bun run scripts/blood/parity.ts --build`). With no binary, or a binary that
cannot render, the command exits 1 with an actionable message naming both
repair paths and pointing at `prism watch`; the Solid dashboard was removed,
so `--renderer blood` and `auto` both select Blood and any other name exits 1.
The `prism scan-diag` report, the `prism backtest` summary, the `prism forensics`
report, the `prism audit-replay` report, the `prism report` profitability text report,
the `prism status` human text and `--message` summary, the `prism audit-pnl` text report,
the `prism portfolio` text views (positions + summary, summary, history and `--charts`)
and the human venue paper-book reports (`prism dlmm-pro-paper status|list|history`,
`prism orca-paper`, `prism raydium-paper`) use the same binary resolution order, but have
no TypeScript text fallback:
with no binary they exit with an actionable message and point at `--json`. OpenCode users
also get the same data inside OpenCode via the TUI plugin in
`packages/opencode-prism/` (`/prism` route + footer pill).

### `prism whoami`

Show current user info.

```bash
prism whoami
# Output:
# User ID: abc123
# Tier: free
# Telegram: linked (123456789)   # or "not linked"
# Created: 2026-01-01T00:00:00.000Z
# API Key: …last4                # masked; never a key prefix
```

## Wallet Commands

### `prism wallet generate`

Generate a new Solana keypair.

```bash
prism wallet generate
# Output: New wallet created — pubkey: 7xKx...3f2a
# Saved to: ~/.config/prism/wallet.json (0600 permissions)
```

### `prism wallet import [--file <path> | --stdin | <keypair-file>]`

Import an existing Solana keypair. Inline keypair JSON passed as an
argument is rejected (secrets on argv are visible to `ps` and shell
history) — provide the keypair via `--file` or `--stdin`, or pass a
positional path to an existing keypair file.

```bash
prism wallet import --file ~/.config/solana/id.json
# or
cat ~/.config/solana/id.json | prism wallet import --stdin
# or (positional file path)
prism wallet import ~/.config/solana/id.json
```

### `prism wallet show`

Display wallet pubkey (never shows private key).

```bash
prism wallet show
# Output: 7xKx...3f2a
```

## Telegram Commands

### `prism link-telegram`

Generate a one-time code to link your Telegram account.

```bash
prism link-telegram
# Output: Link code: LINK-<16 hex chars> (expires in 10 minutes)
# Send this code to @prism_agent_bot
```

## Operations Commands

### `prism backup`

Archive the live SQLite databases with a verifiable manifest. Uses `VACUUM INTO`,
so it is safe against a running engine and never loads the database into memory.

```bash
prism backup                                   # active DB + every ~/.config/prism-* profile
prism backup --db /path/to/prism.db            # one explicit database
prism backup --profile ~/.config/prism-paper-bin20
prism backup --out /root/prism-archive-20261128
prism backup --out /root/prism-archive-20261128 --keep 3   # keep newest 3 archives
```

The archive holds `manifest.json` (source paths, byte sizes, SHA-256, schema
versions, per-table row counts, `PRAGMA quick_check`) and `SHA256SUMS`; all files
are mode `0600` in a `0700` archive directory. `--keep <n>` rotates older Prism
backup archives in the archive's parent directory (newest N kept, including the
new archive) so backup history cannot grow unbounded.

### `prism restore <archive>`

Verify and restore an archive.

```bash
prism restore ./prism-archive-20261128 --verify-only   # pre-cutover drill, writes nothing
prism restore ./prism-archive-20261128 --force         # restore to the recorded paths
prism restore ./prism-archive-20261128 --target-dir /new/root
```

Restore refuses a file whose hash, size, integrity or row counts do not match the
manifest. Existing databases are moved aside, not deleted. Restore also refuses
to run while a live `prism dev` daemon holds `dev.lock`; stop the daemon first,
or pass `--force` to override with an explicit warning. See
[`migration-2gb-host.md`](migration-2gb-host.md).

### `prism db compact`

Offline-safe SQLite maintenance for a large or bloated database. Refuses to run
while a live `prism dev` daemon holds `dev.lock` (prevents split-brain / fd
displacement); stop the daemon first.

```bash
prism db compact --dry-run                              # inspect before/after size + per-table stats
prism db compact --json                                 # compact + report as JSON
prism db compact --db /path/to/prism.db --max-vec-age-days 30
prism db compact --compact-legacy-audit                 # compact oversized legacy audit.metrics_json
```

In non-dry-run mode it compacts oversized legacy `audit.metrics_json` rows
(>3 KB with embedded bin arrays) in bounded chunks while preserving every scalar
field, prunes expired/over-age `vec_memory` and old `signal_snapshots`, switches
to `PRAGMA auto_vacuum = INCREMENTAL`, runs `VACUUM` + `PRAGMA optimize`, and
enforces `0600` permissions. `--dry-run` reports before/after database bytes,
per-table sizes (via `dbstat` when available, else row counts), `freelist_count`
and `auto_vacuum` mode without changing anything.

### `prism config reset-thresholds`

Clear persisted evolved-threshold metadata so the next engine start re-seeds
`MIN_FEE_IL_RATIO`, `VOLUME_AUTH_THRESHOLD`, and `MIN_BIN_UTILIZATION` from
current `config.toml`/env. Deletes the global `evolved_*` keys, every
`evolved_thresholds:<lane>` row, and `threshold_evolution_count` in one atomic
transaction; `--dry-run` prints what would be deleted using a read-only open.

```bash
prism config reset-thresholds --dry-run          # show persisted evolved keys, delete nothing
prism config reset-thresholds                    # clear them, then restart prism-agent
prism config reset-thresholds --dry-run --json
```

Restart the engine afterwards: a running instance keeps its in-memory evolved
thresholds (which can silently override configured gates, e.g. an evolved
`minFeeIlRatio` above `MIN_FEE_IL_RATIO`) until restarted.

### `prism audit-ledger`

Read-only daily ledger audit: re-runs the closed-position PnL identity audit
(`prism audit-pnl` logic) plus rule/hold-bucket attribution in one zero-RPC
command. Exit 1 on drift. (`prism audit-replay` is the separate W3-FIDELITY
paper-vs-live calibration command.)

```bash
prism audit-ledger --json
prism audit-ledger --db ./prism.db --window 90 --json
```

### `prism capture-cycle` / `prism replay-cycle`

Record one paper scan cycle to a JSON fixture and replay it offline through the
same decision code path. `capture-cycle` refuses a live-trading profile and a
profile with System One enabled; credentials are redacted before the file is
written. `replay-cycle` restores the fixture's database seed, answers the
recorded service and HTTP calls, freezes the clock at the captured instant and
diffs the replayed decisions against the captured ones, exiting 1 on drift.
Format, redaction list and determinism guarantees: `docs/replay.md`.

```bash
prism capture-cycle --fixture prism-cycle.json          # record (paper only)
prism capture-cycle --db ./prism.db --fixture /tmp/c.json --json
prism replay-cycle --fixture prism-cycle.json           # replay + diff
prism replay-cycle --fixture prism-cycle.json --json    # machine-readable report
```

### `prism scan-diag`

Run the live market gate against the live universe and print the rejection
histogram plus the top admitted pools. Additive pool-score diagnostic
(#709): each listed pool carries a `poolScore` block in `--json` (score,
status, the four components — trading activity, LP activity, LP fees,
liquidity — known/coverage flags, penalties, and the LP-fee source), and a
`poolScoreTriage` ordering ranks held pools first, then watchlist pools,
then score, reserving one exploration slot under `--top`. The score is
computed only from the already-fetched Data API universe rows (zero extra
RPC; unknown components are reported unknown, never fabricated) and is
diagnostic only — it does not change admission, ranking, or any live gate.

```bash
prism scan-diag                      # histogram + top admitted + pool scores
prism scan-diag --json               # JSON incl. poolScore + poolScoreTriage
prism scan-diag --top 20 --pages 3
```

The text report renders with the Blood binary (same resolution order as
`prism tui`). If no binary resolves, the command exits 1 with an actionable
message — reinstall the release bundle (or set `PRISM_BLOOD_BIN`) in an
installed release, or build the parity binary with
`bun run scripts/blood/parity.ts --build` in a source checkout. `--json` needs
no binary.

### `prism report`

Local-ledger markouts, capital-time, limits, performance, range-width cohorts
(`rangeCohorts` in `--json`: micro `<5%`, narrow `5-20%`, wide `20-50%`, and
ultra-wide `50%+` buckets over closed trades with entry range width / net
realized PnL / win rate / median hold), ticket-size cohorts
(`ticketSizeCohorts` in `--json`: `<$15`, `$15-25`, `$25-40`, `$40-60`,
`$60+` deposit buckets with the same closed-trade diagnostics), charts, and
the additive internal LP score diagnostic (`lpScore` in `--json`: USD + SOL
month-to-date plus trailing 7d/30d). All diagnostic only — not an official
Fabriq score, with no trading or risk-gate authority.

- `--json` — stable report envelope (frozen contract validated)
- `--charts` — ASCII charts in human output
- `--live-history` — optional keyless Data API gross history (tagged, never merged into realized PnL)
- `--card [outputPath]` — privacy-safe PnL card SVG (`-` for stdout)
- `--fabriq-snapshot <path>` — compare `lpScore` to a local manual Fabriq snapshot fixture (JSON or CSV; no network)
- `--lp-include-open` — diagnostic only: include active positions in `lpScore` (default closed-only)

The human text report is rendered in Blood (`native/blood/report_frame.blood`) from the
`{ report, charts }` wrapper document (the same report document that drives `--json`, plus
the `--charts` boolean); `--json` and `--card -` need no Blood binary. With no binary, or
one that cannot render, the text mode exits 1 with an actionable message pointing at
`prism report --json`.

The `deployEpochs` block answers "did performance drop after the last
deploy?" in one command. A deploy epoch opens whenever the agent boots a
release identity (Prism version + commit sha + bundle sha) the last recorded one
did not — a redeploy that changes no config still gets its own epoch, a plain
restart does not, and two builds shipped under the same version string (a held
Version Packages PR) stay separate epochs. Each epoch reports its closed/priced
closes with the unpriced count called out, W/L/N, net realized PnL, win
rate, fees, capital-days and return per capital-day, plus the delta against the
previous epoch and a `regression` flag. Closed trades are attributed to the
epoch they CLOSED in, win rate is over priced closes only, closes with no
realized PnL are counted as `unpricedTrades` (never folded in as zero), and an
epoch with no closes reports null rather than a fabricated zero. A regression needs at least 5 priced closes in BOTH compared
epochs AND (win rate down ≥10pp, or net PnL down ≥50% and ≥$5); the thresholds
come from the shared `DEPLOY_EPOCH_THRESHOLDS` constant set (5 priced closes,
10pp win-rate drop, 50% and $5 net-PnL drop) and are echoed in the report
footnote.
Diagnostic only — nothing trades on it.

See [lp-score-diagnostic.md](lp-score-diagnostic.md) for v2 curves,
active-scope semantics, policy-coverage limits, and fixture formats.

### `prism epoch-regression`

Show the current deploy/config epoch regression verdict in the same shape as
`prism status` (`currentEpochRegression`) and optionally file it to GitHub:

```bash
prism epoch-regression                  # human summary
prism epoch-regression --json           # verdict + numbers + bounded evidence
prism epoch-regression --file --dry-run # render the issue payload only
prism epoch-regression --file           # create/comment via gh auth or GITHUB_TOKEN
```

Deploy epochs (release identity) and config epochs (applied config snapshots,
per profile) both use the shared threshold constants above. Filing is
idempotent per epoch id (an existing issue titled with the deterministic
dedupe key gets an evidence comment instead of a second issue), redacts
credential-bearing URLs and tokens, and never closes issues or opens pull
requests. Unauthenticated filing fails with an actionable message instead of
a silent no-op. Each epoch reports which fields are missing honestly:
unpriced closes appear as `unpriced (not scored)` and a missing close reason
as `unreported (not recorded)`. Diagnostic only — nothing trades on it.

### `prism forensics`

Read-only per-rule and per-pool PnL attribution from the local ledger. Only
executed ENTERs are attributed, and the audit window is widened by the ENTER
lookback so a position closed just inside the window keeps the entry that
created it. The hold-bucket section reports SOL expectancy beside USD,
tallied from the stored event-time `realized_pnl_sol`; closes without that
figure (legacy/unpriced) stay `n/a` in the SOL columns — never converted at
a static or current SOL price.

The text report is rendered in Blood (`native/blood/forensics_frame.blood`)
from the report document; `--json` emits the document unchanged and needs no
Blood binary. With no binary, or one that cannot render, the text mode exits 1
with an actionable message pointing at `--json`.

`--strategy-scorecard [paperDbPath] [--live-db <path>]` emits a read-only
closed-cohort scorecard (JSON with `--json`, otherwise the Blood
`strategy_scorecard_frame.blood` text frame) slicing closed live and optional
paper cohorts by entry market stage (#574), ticket-size and measured
entry-overhead buckets (#590), the fee-realization arm observed in
`position_events` (#594: compound / accumulate-sol / accumulate-quote /
periodic claim / exit-sweep), hold duration (closed - opened: `<15m`, `15m-1h`,
`1h-4h`, `4h-12h`, `>=12h`; missing or negative timestamps land in `unknown`)
and the quote-leg token symbol (SOL/WSOL, USDC, stable-other USDT/PYUSD/EURC,
exotic, unknown). The `holdDurationByExitReason` cross-tab pairs each hold
bucket with the EXIT reason tag recorded on the EXIT event's `exitReason`
(legacy `reasoning`/`reason`, first `[bracket]` tag; unrecorded closes land in
`unknown`) so a future hold-duration exit policy can be evaluated against the
existing closes. Mark-to-market snapshots 15m / 60m / 4h after entry are not
reported: the ledger keeps no position-valuation history (positions carry only
the latest `current_value_usd`/`highest_value_usd`, and `position_events` has
no MARK rows), so a future policy cannot be scored on marks until a marks table
records one row per open position per cadence (`position_id`, `marked_at`,
`elapsed_ms` since entry, `mark_value_usd`, `mark_source`). It is evidence
only: no strategy knob or config
default changes. The live ledger is `--db` (or `--live-db`); the paper ledger
is the optional `--strategy-scorecard <path>` value or the `--paper-db` alias.
A bare `--strategy-scorecard` reads the live ledger only, and it cannot be
combined with `--reconcile` or `--paper-drift`.

`--venue-scorecard [--damm-db <path>]` emits a read-only side-by-side paper
venue scorecard (JSON with `--json`, otherwise the Blood
`venue_scorecard_frame.blood` text frame) comparing the Meteora DLMM Classic
paper closes (`positions` rows that are `paper-*` or `paper_exited_at` closes),
the isolated Meteora DLMM Pro, Raydium CLMM and Orca Whirlpool paper books, and
an optional offline `ops/damm-recorder.ts` capture via `--damm-db <path>` in
one table: closes, priced closes, win rate, net PnL, gross fees, fee retention,
profit factor, max drawdown, average hold and a unified promotion-readiness
verdict. Unpriced metrics render `n/a` and are never `$0.00`. It is evidence
only (no live strategy knob or default changes) and cannot be combined with
`--reconcile`, `--strategy-scorecard`, `--paper-drift`, `--paper-db` or
`--epoch-attribution`. `--damm-db` requires `--venue-scorecard`. The recorder's
`pools.fee_rate_ppm` is its steady-state/floor base fee: a transient launch
sniper-tax print lives in `fee_rate_current_ppm` (with the scheduler decay
metadata) and is never extrapolated as steady-state APR.

`--venue-allocation` emits the read-only venue allocation plan as JSON over the
`--venue-scorecard` cohorts: per-venue evidence grade, 95% Wilson win-rate
interval, 95% Student-t mean-PnL interval, promotion/demotion verdict with
explicit reasons, and the proposed default-off paper A/B arm weights
(`docs/venue-allocation.md`). It is read-only, changes no strategy knob or
default, accepts `--db` only, and cannot be combined with any other forensics
mode.

`--epoch-attribution` emits a read-only attribution report over the existing
`deploy_epoch:` and `config_history:` metadata journals: deploy epochs plus
config epochs derived from applied `config_history:` events (consecutive
events with the same `configHash` fold into one epoch carrying its exact
`{ key, from, to }[]` diff). Closed positions are attributed by CLOSE time over
half-open `[startedAtMs, nextStartedAtMs)` windows, with explicit
`preMarkerDeploy`/`preMarkerConfig` buckets for closes before the first
marker; unpriced closes stay `n/a` and never fabricate `$0.00`. `--json` emits
the report document. It accepts `--db` and `--json` only and cannot be
combined with `--reconcile`, `--strategy-scorecard`, `--paper-drift`,
`--paper-db`, `--window`, `--all`, `--out`, `--wallet`, `--live-db` or an
explicit `--top`.

`--paper-drift [paperDbOrDir] --live-db <path>` instead compares a
paper/shadow profile ledger against a live profile ledger on matched pools
(see `docs/chaos-paper-drift.md` for metric definitions, verdict thresholds and
fail-closed rules). The paper argument accepts either a SQLite `.db` file or a
Prism data directory containing `prism.db`; supply it as the option value
(`--paper-drift ./paper.db`) or with the retained v0.26.0-compatible alias
`--paper-drift --paper-db ./paper.db`. `--live-db` defaults to `--db`.
`--window` defaults to 7 days for this mode (30 for the attribution report),
and `--paper-drift` cannot be combined with `--reconcile`. A bare
`--paper-drift` with neither a value nor `--paper-db` is an error, as are two
differing paths. Its human output is plain text and needs no Blood binary.

```bash
prism forensics                     # trailing 30 days
prism forensics --all --top 30
prism forensics --json
prism forensics --paper-drift ./paper.db --live-db ./live.db
prism forensics --paper-drift --paper-db ./paper.db --live-db ./live.db
prism forensics --paper-drift ~/.config/prism-canary-paper --db ./live.db --json
prism forensics --strategy-scorecard --db ./live.db --paper-db ./paper.db
prism forensics --strategy-scorecard --json --db ./live.db
prism forensics --venue-scorecard --db ./prism.db
prism forensics --venue-scorecard --damm-db ./damm-recorder.db --json --db ./prism.db
prism forensics --venue-allocation --db ./prism.db
prism forensics --epoch-attribution --db ./prism.db
prism forensics --epoch-attribution --json --db ./prism.db
```

### `prism audit-replay`

Compare paper/backtest modeled PnL against closed live positions and report the
calibration bias: fee overestimation (exit-metadata or paper-cohort fee ratio),
exit-shortfall bps, win-rate gap, profit-factor gap, and the paper-fidelity
parity banner. `--days` bounds the closed-position lookback (default 30) and
`--db` selects the SQLite ledger. A missing or uninitialized DB reports a zero
cohort instead of crashing.

The text report is rendered in Blood (`native/blood/audit_replay_frame.blood`)
from the calibration document; `--json` emits the document unchanged and needs
no Blood binary. With no binary, or one that cannot render, the text mode exits
1 with an actionable message pointing at `--json`.

```bash
prism audit-replay                  # trailing 30 days, text report
prism audit-replay --days 90 --db ./prism.db
prism audit-replay --json
```

### `prism audit-pnl`

Re-derive every closed position's realized PnL from its stored legs and flag
drift or rent-unaccounted rows. Exits 1 on drift.

The text report is rendered in Blood (`native/blood/pnl_audit_frame.blood`)
from a projected audit frame document (a renderer-only shape: `counts.rentUnaccounted`
and an always-present `overheadRepair` field). `--json` retains the public audit
payload unchanged (`counts["rent-unaccounted"]`, optional `overheadRepair` with repair
plans) and needs no Blood binary. With no binary, or one that cannot render, the text
mode exits 1 with an actionable message pointing at `--json`.

```bash
prism audit-pnl
prism audit-pnl --apply-rent-backfill   # void phantom rows to NULL, never to 0
```

### `prism ledger-repair`

Reconstruct missing realized PnL (USD + SOL) on unpriced/legacy closed rows
from on-chain evidence — never from Meteora Data API gross totals (gross LP
PnL knows nothing of swap costs, settlement slippage, rent, or gas). Preview
by default; `--apply` writes a `VACUUM INTO` backup first, then applies one
transaction (idempotent: repaired rows are priced, so a second run plans
nothing). Evidence order per signature: keyless standard-RPC `getTransaction`
pre/post balances first (any Solana RPC, no key required), Helius enhanced
only as a fallback. Prices are event-time (Pyth historical for SOL/USDC/USDT,
GeckoTerminal pool OHLCV for the candidate pool's base token, daily bars as a
disclosed last resort); a missing price or ambiguous leg leaves the row NULL
with an explicit skip reason — never fabricated. Non-economic rows
(`tx_history_backfill` synthetic rows, empty reaps, zero-basis rows) are
quarantined: excluded from report/forensics/audit totals with explicit
counts and reasons, ledger history kept. A repaired backfill row (measured
deposit + overhead stamped on the EXIT event) counts as a real trade again.

```bash
prism ledger-repair                    # preview: plans + skip reasons + quarantine counts
prism ledger-repair --apply            # backup (.bak-ledger-repair-<ts>) then apply
prism ledger-repair --apply --out ./ledger-repair-report.json
prism audit-pnl --apply-overhead-repair  # priced rows missing only entry overhead (existing path)
```

### `prism copy-feed`

Serve the copy-trading signal feed consumed by `COPY_SIGNALS_ENDPOINT`.

```bash
export COPY_SIGNALS_TOKEN=<long random>
prism copy-feed --port 8787 --host 127.0.0.1
curl -H "Authorization: Bearer $COPY_SIGNALS_TOKEN" http://127.0.0.1:8787/health
```

`/health` reports feed health, not process liveness: `ok: false` with
`reason: "feed is empty …"` means the process is fine and nobody is publishing.

### `prism blizz assess`

Read-only Blizz wallet-quality lookup for the wallets behind the opt-in
copy-signal overlay (no DB or config writes):

```bash
prism blizz assess 7xKXtg2CW87d97TXJSDpbD5jBkheTqA83TZRuJosgAsU --json
prism blizz assess <wallet...> --period 30
```

Requires `BLIZZ_API_KEY` in `.env` (env-only secret). A remote cleartext-HTTP
`BLIZZ_API_URL` is refused locally (`insecure_blizz_url`, exit 1; loopback HTTP
is allowed for local stubs). Failures exit 1 with one JSON error envelope
(`missing_api_key`, `access_denied`, `invalid_wallet`, `invalid_period`). A
valid 200 response that omits requested wallets still exits 0: `--json` lists
them under `missing` and human output warns (omissions are treated as
unknown, fail-open). Blizz grades coin-trading wallets, not DLMM LP skill —
see `docs/blizz-wallet-data.md`.

## Harness Commands

External-harness control: the harness owns its loop/scheduling and writes
inert rows to the SQLite `proposals` queue. Nothing executes until a human
approves (supervised mode) and the daemon re-validates next cycle. Full
journeys and safety invariants: [`agent-harness.md`](agent-harness.md).

### `prism propose`

Enqueue a decision proposal (JSON from `--file <path>` or stdin). Stdout is
always one JSON envelope; exit 0 = ok, 1 = failure with a `code` field.

```bash
prism propose --file proposal.json
echo '{"action":"ENTER","poolAddress":"<pool>","confidence":0.8,"positionSizeUsd":50}' | prism propose --id my-intent-1
prism propose --dry-run --file proposal.json   # validate only, no enqueue
```

Options:

- `--file <path>` — read proposal JSON from a file (default: stdin)
- `--id <proposalId>` — client-supplied idempotency key (retry-safe)
- `--dry-run` — validate and report only; do not enqueue

Proposal JSON: `action`, `poolAddress`, `confidence`, optional
`positionSizeUsd` (required for ENTER), optional `rebalanceParams`
(required for REBALANCE), optional `reasoning`. In `autonomous` mode
(default) proposals are stored but never applied (the envelope says so);
in `supervised` mode ENTER/REBALANCE need `prism approve` first.

### `prism proposals`

List queued proposals (pending/approved/rejected).

```bash
prism proposals
prism proposals --pool <address> --status pending
```

### `prism approve <proposalId>...`

Human approval boundary: mark queued proposal(s) approved for supervised
execution on the next engine cycle. Refuses stale proposals (`stale`).
There is deliberately no MCP approve tool.

### `prism reject <proposalId>...`

Reject queued proposal(s) so they never execute.

### `prism mcp`

Run the MCP server over stdio (official SDK, DB-backed), spawned by your
agent harness. Tools: `prism_status`, `prism_positions`, `prism_decisions`,
`prism_policy` (read-only), `prism_propose` (write, idempotent),
`prism_pending_proposals`. No wallet key needed; works with the daemon
stopped.

### `prism close <positionId>`

Close an open position: direct on-chain EXIT + ledger close, bypassing the
proposal queue. The incident path — deterministic EXITs never need approval.

## Explorer Commands

On-demand read-only chain reads — no indexer and nothing is stored. Detail
reads are capped (`--limit`, default 60); outputs always state how many
positions were discovered on-chain vs actually detailed, and values cover
the detailed subset only when truncated.

### `prism pool <address>`

Any Meteora DLMM pool: stats (with their measured/modeled source), stocked
bins around the active bin, per-LP ranges/values/fees, and per-bin owner
shares for the detailed positions.

```bash
prism pool 5rCf1DM8LjKTw4YqhnoLcngyZYeNnQqztScTogYHAS6
prism pool <address> --limit 25 --json
```

### `prism raydium [address]`

Read-only Raydium market data/discovery (no trading execution, no wallet):
keyless Raydium API v3 provider with DexScreener age/USD-price enrichment,
paced, cached, and fail-open. Lists the top Raydium pools or inspects one pool
(venue/protocol, token mints/symbols/decimals, TVL, 24h volume/fees, APR,
fee/tick basics, pool age). `--stored` reads the latest snapshots written by
the opt-in engine radar (`RAYDIUM_RADAR_ENABLED=true`) from the isolated
`raydium_pool_snapshots` table.

```bash
prism raydium --top 20
prism raydium 7DF8soLq55dX77YJEbr2tAzHqNZ745Fo94zCtqfeYoRJ
prism raydium --stored --json
```

### `prism systemone report`

Read-only outcome report for persisted System One shadow judgments:
Brier scores + reliability buckets per Noul (`drain_risk`, `wash_manipulation`,
`spike_exhaustion`, `regime_stress`), stress-threshold expectancy lift
(win rate / profit factor / net PnL for `stress >= threshold` vs `< threshold`),
coverage, failure rate, cache hit rate, estimated spend vs daily budget, and an
explicit `readyForPromotion` verdict based on sample size + measured lift.

The human output also shows the configured provider/model and a per-provider /
per-provider-model breakdown (total/ok/failed/localSkips/failureRate/
cacheHitRate/spend), so after a provider switch the discontinued provider's
failures stay visible as their own row instead of polluting the active
provider's headline numbers. JSON adds the same breakdowns under `providers`
(`byProvider`, `byProviderModel`, `unattributedSpendUsd` for orphan budget
reservations with no verdict rows).

`cacheHitRate` counts persisted `from_cache` rows only: shadow-only cache hits
are not persisted (only fresh verdicts and verdicts consumed by an ENTER/halve
land in the DB), so the rate is a lower bound on true cache reuse. The shared
cache file is box-wide across profiles, so its entry count can exceed one
profile DB's verdict count.

```bash
prism systemone report
prism systemone report --json
prism systemone report --days 14 --min-samples 20
prism systemone report --provider opencode-go --model gemini-decision-2
```

**Options:**

- `-j, --json` — emit JSON (includes both flattened fields and a `report` object)
- `--days <n>` — lookback window in days (default 30)
- `--min-samples <n>` — minimum closed linked samples for promotion readiness (default 30)
- `--threshold <n>` — stress threshold for high/low cohorts (default 0.35)
- `--provider <id>` — restrict verdicts, reservations, coverage, calibration, and expectancy to one provider id (e.g. `opencode-go`)
- `--model <id>` — restrict the report to one model id (e.g. `gemini-decision-2`)
- `-d, --db <path>` — SQLite database path

`prism status --json` includes a `systemOne` summary
(`enabled`, `provider`, `model`, `callsToday`, `estimatedSpendUsd`, `breakerOpen`).

### `prism raydium-paper`

Read-only report of the opt-in paper-only Raydium CLMM simulation book
(`RAYDIUM_PAPER_ENABLED=true` + `PAPER_TRADING=true`): open positions,
range/entry/mark/fee accrual, unrealized PnL, closed history, and realized PnL
including modeled close costs. It never writes, migrates, or creates the DB
and never touches live/Meteora execution.

The text report is rendered in Blood (`native/blood/venue_paper_frame.blood`)
from the venue-paper document; the same shared frame also renders
`prism dlmm-pro-paper status|list|history` and `prism orca-paper`. `--json`
emits the JSON payload unchanged and needs no Blood binary. With no binary, or
one that cannot render, the text mode exits 1 with an actionable message
pointing at `--json`.

```bash
prism raydium-paper
prism raydium-paper --json
```

### `prism lp <address>`

Any wallet's open DLMM positions: ranges, live USD marks (null when a leg
cannot be priced), pending and lifetime claimed fees in token units.
Closed positions are not reconstructed. (`prism wallet` remains the
keypair-management command.)

```bash
prism lp <wallet>
prism lp <wallet> --pool <address> --json
```

### `prism share`

Shareable card for the local ledger's realized PnL over a trailing window
(default 90 days): net USD/SOL, priced vs unpriced closes (unpriced closes
are counted, never $0), win rate, green/red days, and a sha256 seal over
the JSON payload so the artifact can be re-derived and checked.

```bash
prism share                        # text card
prism share --json --out pnl.json  # sealed JSON artifact (+ file, 0600)
```

`prism portfolio history` carries the same daily realized series
(`--days <n>`, UTC) in text and `--json` (`daily`) output.

## Development Commands

These are used when developing Prism itself:

```bash
bun run dev        # Start agent with hot reload
bun run test       # Run Vitest suite
bun run lint       # Run oxlint + tsc --noEmit
bun run format     # Run oxfmt
bun run build      # Build with tsdown
bun run backtest   # Historical simulation
```

## Environment Variables

Key env vars (set via `prism setup` or `.env`):

| Variable                  | Required | Default                                           | Description                                                                                              |
| ------------------------- | -------- | ------------------------------------------------- | -------------------------------------------------------------------------------------------------------- |
| `HELIUS_API_KEY`          | NO       | empty                                             | Helius DAS/RPC API key                                                                                   |
| `SOLANA_RPC_URL`          | YES      | Helius or public fallback                         | Primary Solana RPC URL                                                                                   |
| `SOLANA_RPC_FALLBACK_URL` | NO       | keyless Solana Labs + PublicNode + Pocket Network | Comma-separated independent RPC providers; health-aware routing, per-provider pacing, immediate failover |
| `RPC_MIN_INTERVAL_MS`     | NO       | `250`                                             | Minimum interval per RPC provider; independent providers multiply aggregate capacity                     |
| `DEXSCREENER_ENABLED`     | NO       | `true`                                            | Keyless DexScreener pool stats and batch token prices                                                    |
| `GECKO_TERMINAL_ENABLED`  | NO       | `true`                                            | Keyless GeckoTerminal fallback pool stats                                                                |
| `DEFILLAMA_ENABLED`       | NO       | `true`                                            | Keyless DefiLlama batch coin prices and token metadata                                                   |
| `JUPITER_API_KEY`         | NO       | empty                                             | Jupiter Price API v3 key                                                                                 |
| `COINGECKO_API_KEY`       | NO       | empty                                             | CoinGecko Pro API key                                                                                    |
| `WALLET_PRIVATE_KEY`      | NO       | empty                                             | Solana wallet (live trading only)                                                                        |
| `WATCHLIST_POOLS`         | NO       | empty                                             | Comma-separated pool addresses                                                                           |
| `PAPER_TRADING`           | NO       | `true`                                            | Paper vs live trading                                                                                    |
| `SQLITE_DB_PATH`          | NO       | data dir                                          | SQLite database file (default resolves under the Prism data dir)                                         |

`prism setup` and `prism dev` are local-first: no registered account is required
(registration only owns opt-in cloud features). `prism issue` and
`prism feedback` file a sanitized GitHub issue by default:

```bash
prism issue "Status JSON drops diagnostics" --json
prism feedback "Add --yes to setup" --category improvement --dry-run --json
prism support
```

The report returns sanitized markdown plus a pre-filled GitHub URL and submits
through the authenticated `gh` CLI first, then `GITHUB_TOKEN` (or `GH_TOKEN`)
via the GitHub REST API when `gh` is unavailable. With neither, it prints the
pre-filled issue URL with an actionable auth hint. `--dry-run` previews
without submitting; `--github` is retained as an explicit alias for the same
default. `prism feedback --cloud` keeps the legacy Prism Cloud feedback store
(registered accounts only).

Redaction is **best-effort, not a guarantee**. Handled formats: configured
secret env values (API keys, wallet key, RPC/send-tx/history endpoint strings),
whole URLs (scheme + host only — path, query, userinfo and fragment dropped, so
QuickNode/Triton/Alchemy path-embedded keys go too), `Authorization: Bearer`
tokens, known API-key prefixes, `key=value` **and** quoted JSON credential
fields (`"apiKey":"..."`), Base58 Solana addresses/keys/signatures, hex
addresses/keys, `$1,234.56` / `1234.56 USD` / labeled `balance=...` amounts, and
local home paths/usernames. It does **not** catch every shape — e.g.
`"walletBalanceUsd": 123.45` in pasted JSON or unusual provider URL layouts can
survive. `--dry-run` prevents submission, not disclosure in the returned draft,
so remove anything sensitive from the body and inspect the preview (draft,
markdown and prefilled URL) before submitting.

`prism status --json --offline --limit 20` emits the shared DB-backed harness
read model (instance/mode fingerprint, safety pause, pending proposals,
settlements, lastCycle health, diagnostics, realized/net-if-closed PnL) with
pure JSON stdout and zero RPC. The human text and `--message` summary are
rendered in Blood (`native/blood/status_frame.blood`) from a status frame
document (the `--json` payload plus the render mode, effective-wallet error, and
settlement buckets); `--json` needs no Blood binary, and text modes exit 1 with
an actionable message pointing at `--json` when no binary resolves.

## Free public-data path

Prism is local-first and does not require a paid RPC or data plan:

- **Pool stats:** Meteora Data API → DexScreener → GeckoTerminal → heuristic.
- **Token prices:** Jupiter → DefiLlama → DexScreener → CoinGecko → Helius (if configured) → CoinGecko spot.
- **Token metadata:** known majors → DefiLlama → keyless Solana RPC → Helius (if configured).
- **RPC reads:** independent providers use health-aware earliest-slot routing, per-provider pacing, and immediate failover. The two Solana Labs hostnames share one quota and count as one leg. Pocket Network is a free fair-use leg; if its SPL enumeration is incomplete, wallet valuation fails closed by under-reporting rather than inventing balances.

Public responses are normalized into bounded in-memory TTL caches; identical concurrent reads are coalesced, and provider circuit breakers skip a rate-limited source instead of retrying it in a loop. Raw public responses are not stored. Only useful token metadata is persisted through the existing SQLite metadata cache.

See [`config-service.ts`](../engine/config-service.ts) for the full list.
