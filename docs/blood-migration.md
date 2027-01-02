# Blood migration: dual lane

Status: **Phase 4 complete (measured).** Blood is the primary computation for 53 of the
66 integer kernel families; the `scoring` and `range-stats` families are Blood primary at
their live call sites with load-bearing TypeScript oracle twins kept as fail-safe fallbacks
(the TA/System One slice-4 subkernels remain fixture-covered parity additions whose TS
callers stay in place), the `analytics` family retains its TypeScript oracle twins by design
(see the analytics family section below), and Blood renders all 14 text-frame families.
`clmm-paper`, `fee-decay`, `fee-il`, `config-units`, `exit-impact`, `falling-knife`,
`ta-profit-floor`, `copy-signal`, `rebalance-force`, `market-stage`,
`pool-score`, `ops-market-guards`, `normal-bidask`, `probe`, `robinhood`,
`robinhood-permissions`, `epoch`, `provenance`, `small-predicates`, `trailing-tp`,
`launch-exit`, `decide-guards`, `scoring`, `range-stats` and `config-layers`
(the config-loader TOML + `.env` document normalization, with the TS loader as
its fallback and parity oracle)
are Blood primary, and the read-only ledger reads behind `prism audit-pnl` /
`prism audit-ledger`, `prism forensics`, `prism report`, `prism audit-replay`,
`prism forensics --paper-drift` / MCP `prism_paper_drift`, `prism export --tax`,
the `bun run readiness:promote` graduation gate, the
`bun run calibration:holdout` report and `prism jupiter-v2 report`, plus the harness read model's position-ledger snapshot behind `prism status` and the `/v1` endpoints, are Blood
primary through the read-only `ledger-audit`, `forensics-ledger`,
`report-ledger`, `audit-replay-ledger`, `paper-drift-ledger`,
`tax-export-ledger`, `promotion-readiness-ledger`, `calibration-holdout-ledger`
`jupiter-v2-evidence` and `harness-ledger-snapshot` `bsqlite` subcommands (the TS queries stay as fallback
and parity oracles).
Keys, signing, wallets, settlement submission, RPC auth and the SQLite ledger
writer stay in TypeScript. A module only leaves the TS lane when its parity gate is green.

Blood: <https://blood-lang.org/> · source <https://github.com/anomalyco/blood>

GPU batch path (opt-in, default-off): Blood 0.0.30 has no GPU backend, so
`pool-score`, `config-units`, and `fee-il` are mirrored into PTX-compiled
device C and parity-gated against the Blood CPU binary for dev sweeps — see
`docs/blood-gpu.md` and `bun run blood:gpu --gpu --verify`.

## Rust host retirement (#890) and continuous-upgrade policy

**`native/rust/` (`prismd`) is retired and deleted.** The 576 KB single-file Rust
host was frozen to bugfix/parity-only maintenance (#890) as a shadow oracle; the
Blood shadow-oracle parity lane covers its integer decision surface (52 kernel
families, 14 frame families, 72 subcommands, plus `serve`), and nothing in
the TS engine, production path, or release product called it. The retirement
removed `native/rust/`, the `rust-host` CI job, the `prismd` release asset,
`systemd/prismd-shadow.service`, the prismd parity scripts and their tests; the
shared screener gold fixture moved to `bench/fixtures/`.

Coverage note: after W24 (`strategy-guards`), the only Lean kernels the Rust host
shelled with no Blood family are `clamp_thr` (called as `lean::clamp_fee_il`) and
`evolve_thr`; both are float-dependent in production and stay TS/Lean. New
integer kernels go TS → Lean → Blood only.

### Wiring status (2026-12-28)

**Current measured totals:** 66 kernel families (53 Blood primary, 13 shadow-parity), 17 frame families, 100 subcommands (+ `serve`), 435 named Blood tests, 23,593 fixture rows plus the synthetic read-only ledger fixture. The 66th subcommand, `ledger-parity`, is a read-only SQLite ledger parity prototype (`native/blood/ledger_parity.blood` on `bsqlite` over `bench/fixtures/ledger-parity-fixture.sqlite`; TS oracle `scripts/blood/oracle-ledger-parity.ts`, generator `scripts/blood/gen-ledger-parity-fixture.ts`); it is not a kernel family and no runtime caller is switched. The 67th subcommand, `ledger-audit` (`native/blood/ledger_audit.blood`), is the read-only closed-position ledger read behind `prism audit-pnl` and `prism audit-ledger`: Blood is primary on the same `bsqlite` read path, the TS query in `engine/pnl-audit.ts` stays as the fallback on outage and the parity oracle (`scripts/blood/oracle-ledger-audit.ts`), and the ledger writer stays TypeScript (see the `ledger-audit` section below). The 68th subcommand, `forensics-ledger` (`native/blood/forensics_ledger.blood`), is the read-only audit-row and closed-position ledger read behind `prism forensics`: Blood is primary on the same `bsqlite` read path, the TS reads in `cli/forensics.ts` stay as the fallback on outage and the parity oracle (`scripts/blood/oracle-forensics-ledger.ts`), and the ledger writer stays TypeScript (see the `forensics-ledger` section below). The 69th subcommand, `report-ledger` (`native/blood/report_ledger.blood`), is the read-only ledger read behind `prism report`: Blood is primary on the same `bsqlite` read path for the closed/open positions, closed-position events, metadata, settlement/execution rows and the report snapshot window/latest lookups, the TS reads in `engine/report-analytics.ts` stay as the fallback on outage and the parity oracle (`scripts/blood/oracle-report-ledger.ts`), and the ledger writer stays TypeScript (see the `report-ledger` section below). The 70th subcommand, `audit-replay-ledger` (`native/blood/audit_replay_ledger.blood`), is the read-only closed-position ledger read behind `prism audit-replay`: Blood is primary on the same `bsqlite` read path, the TS read in `cli/audit-replay.ts` stays as the fallback on outage and the parity oracle (`scripts/blood/oracle-audit-replay-ledger.ts`), and the ledger writer stays TypeScript (see the `audit-replay-ledger` section below). The 71st subcommand, `paper-drift-ledger` (`native/blood/paper_drift_ledger.blood`), is the read-only single-profile ledger read behind `prism forensics --paper-drift` and the MCP `prism_paper_drift` tool: Blood is primary on the same `bsqlite` read path, the TS reads in `engine/paper-drift.ts` stay as the fallback on outage and the parity oracle (`scripts/blood/oracle-paper-drift-ledger.ts`), and the ledger writer stays TypeScript (see the `paper-drift-ledger` section below). The 72nd subcommand, `jupiter-v2-evidence` (`native/blood/jupiter_v2_evidence.blood`), is the read-only metadata evidence read behind `prism jupiter-v2 report`: Blood is primary on the same `bsqlite` read path, the TS read in `engine/jupiter-v2-report.ts` stays as the fallback on outage and the parity oracle (`scripts/blood/oracle-jupiter-v2-evidence.ts`), and the ledger writer stays TypeScript (see the `jupiter-v2-evidence` section below). The 73rd subcommand, `calibration-holdout-ledger` (`native/blood/calibration_holdout_ledger.blood`), is the read-only ledger read behind the calibration holdout report: Blood is primary on the same `bsqlite` read path, the TS loader in `engine/calibration-holdout.ts` stays as the fallback on outage and the parity oracle (`scripts/blood/oracle-calibration-holdout-ledger.ts`), and the ledger writer stays TypeScript (see the `calibration-holdout-ledger` section below). The 74th subcommand, `promotion-readiness-ledger` (`native/blood/promotion_readiness_ledger.blood`), is the read-only schema-probe and position-metadata read behind the v1.0.0 readiness gate: Blood is primary on the same `bsqlite` read path (the closed-position audit rows reuse the `ledger-audit` kernel), the TS probes in `engine/promotion-readiness.ts` stay as the fallback on outage and the parity oracle (`scripts/blood/oracle-promotion-readiness-ledger.ts`), and the ledger writer stays TypeScript (see the `promotion-readiness-ledger` section below). The 75th subcommand, `tax-export-ledger` (`native/blood/tax_export_ledger.blood`), is the read-only ledger read behind `prism export --tax`: Blood is primary on the same `bsqlite` read path, the TS reader in `engine/tax-export-ledger.ts` stays as the fallback on outage and the parity oracle (`scripts/blood/oracle-tax-export-ledger.ts`), and the ledger writer stays TypeScript (see the `tax-export-ledger` section below). The 76th subcommand, `strategy-scorecard` (`native/blood/strategy_scorecard_frame.blood`), renders the `prism forensics --strategy-scorecard` text frame; the 77th, `strategy-scorecard-ledger` (`native/blood/strategy_scorecard_ledger.blood`), is its read-only closed-cohort ledger read: Blood is primary on the `bsqlite` path, the TS read in `cli/forensics.ts` stays as the fallback on outage and the parity oracle (`scripts/blood/oracle-strategy-scorecard-ledger.ts`), and the ledger writer stays TypeScript (see the `strategy-scorecard-ledger` section below). The 78th subcommand, `harness-ledger-snapshot` (`native/blood/harness_ledger_snapshot.blood`), is the read-only position-ledger snapshot behind the harness read model (`prism status`, `prism mcp` and the `/v1` HTTP endpoints): Blood is primary on the same `bsqlite` read path, the TS snapshot read in `engine/harness-read-model.ts` stays as the fail-safe fallback on outage and the parity oracle (`scripts/blood/oracle-harness-ledger-snapshot.ts`), and the ledger writer stays TypeScript (see the `harness-ledger-snapshot` section below). The 79th subcommand, `mcp` (`native/blood/readonly_mcp.blood`), is an opt-in read-only MCP stdio server backed directly by `bsqlite` (`pkg/mcp` + `pkg/mcp/stdio`) exposing `prism_status`, `prism_audit_pnl`, `prism_forensics`, `prism_report`, `prism_paper_drift`, `venue_scorecard` and `epoch_attribution`; no production path selects it, `tls.Disabled` stays mandatory at the DI entrypoint, and every write/proposal tool stays in TypeScript (see the read-only MCP stdio prototype section below). The 80th subcommand, `venue-scorecard` (`native/blood/venue_scorecard_frame.blood`), renders the `prism forensics --venue-scorecard` text frame; the 81st, `venue-scorecard-ledger` (`native/blood/venue_scorecard_ledger.blood`), is its read-only paper-book ledger read (classic paper closes, isolated DLMM Pro / Raydium / Orca books): Blood is primary on the `bsqlite` path, the TS reads in `engine/venue-scorecard.ts` stay as the fallback on outage and the parity oracle (`scripts/blood/oracle-venue-scorecard-ledger.ts`); the 82nd, `venue-scorecard-damm-ledger`, is the read-only offline DAMM v2 recorder capture read (`pools` + `bars`, schema-aware for `fee_rate_ppm` / `fees_usd`) behind the same report, with the same TS fallback and parity oracle (see the `venue-scorecard-ledger` section below). The 83rd subcommand, `epoch-attribution` (`native/blood/epoch_attribution_frame.blood`), renders the `prism forensics --epoch-attribution` text frame; the 84th, `epoch-attribution-ledger` (`native/blood/epoch_attribution_ledger.blood`), is its read-only prefix-range metadata, closed-position and EXIT-audit ledger read: Blood is primary on the `bsqlite` path, the TS reads in `engine/config-epoch-attribution.ts` stay as the fallback on outage and the parity oracle (`scripts/blood/oracle-epoch-attribution-ledger.ts`), and the ledger writer stays TypeScript (see the `epoch-attribution-ledger` section below). The 88th subcommand, `orchestrate` (`native/blood/orchestrate.blood`), is the default-off shadow tick scheduler behind the orchestrator-v1 NDJSON protocol (`PRISM_BLOOD_ORCHESTRATOR=shadow`; `engine/blood-orchestrator-protocol.ts`, `engine/blood-orchestrator-supervisor.ts`, `engine/cycle/blood-orchestrator-shadow.ts`); no production path selects it with the flag unset, `tls.Disabled` stays mandatory, and keys/signing/tx submission/RPC/TLS/HTTPS feeds/the SQLite ledger writer stay TypeScript (see the shadow scheduler section below). The 51st family is `config-layers`, the primary path for the config loader's TOML + `.env` document normalization (`engine/blood-config-layers-kernel.ts` → `engine/config-document.ts`; synchronous via the frame runner, since config loading runs before the Effect layers); the TS loader stays as the fallback on outage and the parity oracle (`scripts/blood/oracle-config-layers.ts`). The 52nd family is `capital-policy` (`native/blood/capital_policy_kernels.blood`), the integer micro-USD / bps twin of the AX-CAP derived capital policy (`derive_capital_policy` in Lean); `engine/capital-policy-kernels.ts` dispatches it on the integer core behind the float-edge projection in `engine/capital-policy.ts` while preserving the exact `status` / `binding` / `refusalCode` contract, with the TS integer oracle (`engine/capital-policy-integer.ts`) as fallback and parity oracle. The 53rd family is `venue-allocation-router` (`native/blood/venue_allocation_router_kernels.blood`), the 50-close / 7-day / positive-LCB promotion gate and equal-share capital-weight split behind the default-off paper venue allocation policy; `engine/venue-allocation-router.ts` dispatches it primary from `evaluateVenueAllocationWithRouterKernel` behind the opt-in `PRISM_BLOOD_VENUE_ROUTER=shadow|primary` read-only seam, with the TS integer oracle as fallback and parity oracle. The TA-indicator and System One advisory subkernels added in slice 4 are fixture-covered parity kernels inside existing primary families; their TS callers stay in place.

**Blood-primary kernel families (53, no TypeScript twin except `analytics`, `scoring`, `range-stats` and `venue-allocation-router`, which keep their TS oracle twins as fail-safe fallbacks and parity oracles):** `exit-ta-guards`,
`volume-auth`, `bin-utilization`, `market-gate`, `downtrend-guard`, `entry-band`,
`runner-guards`, `sol-bid`, `ticket-sizing`, `tremor-exit`, `low-yield`, `cooldown`,
`cooldown-win`, `shortfall`, `maker-unwind`, `policy-guards`, `companion-guard`,
`wallet-reserve`, `tx-priority`, `strategy-guards`, `systemone`, `version-policy`,
`token2022`, `capital` (`capital-exit`), `tvl-threshold`, `clmm-paper`, `fee-decay`, `fee-il`, `config-units`, `exit-impact`, `falling-knife`, `ta-profit-floor`, `copy-signal`, `rebalance-force`, `market-stage`, `pool-score`, `ops-market-guards`, `normal-bidask`, `probe`, `robinhood`, `robinhood-permissions`, `epoch`, `provenance`, `small-predicates`, `trailing-tp`, `launch-exit`, `decide-guards`, `scoring`, `range-stats`, `analytics`, `config-layers`, `capital-policy`, `venue-allocation-router`. These dispatch
through the persistent worker regardless of the opt-in flags; `scoring` and `range-stats`
(like `analytics`) keep retained TypeScript oracles and fall back to them when the kernel
is unavailable or an input is off the integer grid, while every other family has no TS
fallback. `bun run blood:probe` covers all 53 async-worker runtime kernel families (`config-layers` is the synchronous config-loader document normalization, verified by `verify:blood` and `bench/config-document.test.ts`), with one representative
fixture per family dispatched through its production wiring path (including the batch-17
shared-entry additions and the batch-18 through batch-27 families, which are primary
through the shared primary path).

### `venue-allocation-router` — default-off paper venue capital router (TS fallback + oracle)

`prism forensics --venue-allocation` reports the read-only venue allocation
framework (`engine/venue-allocation.ts`): sample-size-aware grade, promotion /
demotion verdict and a default-off paper A/B proposal. The additive `router`
block describes the fixed-point capital weights the policy WOULD route, and the
`venue-allocation-router` family owns that integer kernel:

- **Gate** — a venue is promoted only when its master switch is on, it has at
  least `minCloses` priced closes (policy default 50), its observation window
  spans at least `minWindowDays` whole days (default 7) and its net-EV lower
  confidence bound is strictly positive in basis points. Any single miss means
  `promoted == false` and `weightBps == 0` (Lean
  `venue_router_*_never_promotes` / `venue_router_gate_zero_weight`).
- **Weights** — 10,000 bps split equally among promoted venues
  (`10000 / promotedCount`, floored) capped by each venue's `maxWeightBps`.
  Unpromoted venues and batches with no promoted venue route zero; the batch
  never allocates more than 100% (Lean `venue_router_conserves_capital`), and
  every venue stays under its own ceiling (Lean
  `venue_allocation_weight_within_ceiling`).
- **EXIT sovereignty** — the kernel takes no position, mark or exit state, so a
  route can never gate, delay or veto a local EXIT (Lean
  `venue_allocation_route_exit_sovereign`). The `router` block is diagnostic
  (`applied: false`); no execution, sizing or routing path reads it, and the
  proposed policy stays default-off.

The seam is opt-in: `PRISM_BLOOD_VENUE_ROUTER` unset (or `off`) keeps the plan
byte-identical to the pure TypeScript evaluation; `shadow` runs the Blood kernel
and reports `{ mode, source, agreedWithOracle }` beside the unchanged oracle
routes; `primary` adopts the kernel routes only when they agree with the oracle.
Any outage, off-grid input, desynced venue order or mismatch falls back to the
oracle (`engine/venue-allocation-router.ts`), which is also the parity oracle
(`scripts/blood/venue-router-fixture.ts`, `scripts/blood/parity-venue-router.ts`,
`bun run scripts/blood/gen-venue-router-fixtures.ts`). No database migration, no
live config change, no router consumer. Lean twins live in
`native/lean/PrismFormal/Kernels.lean` with laws in `Laws.lean`; TS/Lean parity
is `bench/venue-router-lean-parity.test.ts`, Blood-primary dispatch and fallback
are `bench/venue-allocation-router.test.ts`, and the plan attachment is covered
by `bench/venue-allocation.test.ts`.

### `config-layers` — config-loader document normalization (TS fallback + oracle)

`engine/config-toml.ts` (`parseConfigTomlText`, `parseDotEnvText`) and the file-layer
loader in `cli/lib/config-layers.ts` call the Blood `config-layers` kernel as the
primary path for the TOML + `.env` parse and normalization that happens before the
TypeScript zod/AppConfig validation. The kernel is invoked synchronously through the
shared frame runner because the config loader runs at process boot, before the async
worker: `engine/blood-config-layers-kernel.ts` resolves the binary via
`bloodBinaryPath` (`PRISM_BLOOD_BIN` → bundled lib → PATH → `native/blood/.out`),
runs one document (or a batch), and zod-validates the result. Any outage — missing
binary, timeout, malformed output, count/name mismatch — falls back to the TS loader
implementation, which is also the parity oracle (`scripts/blood/oracle-config-layers.ts`
imports `engine/config-document.ts` `normalizeConfigLayersDocumentTs`, built on the real
`engine/config-toml.ts` functions). `bench/config-document.test.ts` asserts that the TS
fallback and the Blood primary path emit byte-identical documents for every fixture.

Typed AppConfig validation, defaults, derived Tier 1 policy, the prism.toml / preset /
DB precedence layers and the full runtime redaction path stay TS.

Adapters that make the Blood output match the TS loader document byte-for-byte:

- **dotenv `#`-in-value** — Blood's `config.dotenv` keeps `#` inside unquoted values
  (`URL=https://host/path#frag`, `HASH=#only`) while Bun's `util.parseEnv` treats `#`
  as a comment start; the kernel strips unquoted `#` comments before parsing.
- **dotenv escapes** — `config.dotenv` unescapes `\t`, `\"` and `\\` in double-quoted
  values, while Bun `util.parseEnv` unescapes only `\n`/`\r` and keeps the rest
  literal; the kernel doubles the other escaped pairs before parsing.
- **f64 formatting** — Blood prints integral floats and positive exponents differently
  from JS (`100.0` vs `100`, `1e21` vs `1e21`); `js_float_string` matches JS
  `String(number)` on all normal values.
- **parse-error wording** — the kernel emits a boolean `toml_parse_error` flag; the TS
  parser keeps the detailed error message and the loader takes the TS wording on parse
  failure.

Known divergences kept outside the gate fixture (documented, not hidden):

- **`-0.0`** formats as `-0` in Blood vs `0` in JS.
- **TOML integers above the JS safe-integer range** (e.g. `9007199254740993`): Blood
  parses the exact `i64`, while Bun's TOML rejects the file with `toml_parse_error`.
  Blood is more permissive than the TS parser on that edge.

### `ledger-audit` — read-only ledger read for `prism audit-pnl` (TS fallback + oracle)

`prism audit-pnl` and `prism audit-ledger` read the closed-position ledger
through the Blood `ledger-audit` subcommand as the primary path
(`native/blood/ledger_audit.blood` → `engine/blood-ledger-audit-kernel.ts` →
`engine/pnl-audit.ts` `readClosedPositionsPrimary`). Blood opens the ledger
database reader-only with `bsqlite` and runs the closed-position query — position
legs, the first EXIT/ENTER event metadata via `json_extract`, and the
per-position CLAIM `exit_sweep` / `exit_sweep_reward` group sums — projecting
every numeric cell as `printf('%!.17g', ...)` text so the IEEE-754 doubles
round-trip exactly through JS `Number` (no float-formatting dependence on
either side). The rows feed the unchanged TypeScript audit classification and
report, so the JSON and text output are byte-identical between the two paths.

The TypeScript query (`queryClosedPositions` in `engine/pnl-audit.ts`) stays the
fallback and the parity oracle: a missing binary, bsqlite error/timeout, or a
malformed/non-finite document logs at debug and falls back to the schema-aware
TS read (pre-migration databases that lack a column the Blood SQL selects land
there too). The Blood SQL orders by `p.rowid`, matching the TS full-scan row
order. `scripts/blood/oracle-ledger-audit.ts` runs the same SQL through
`bun:sqlite`; `scripts/blood/parity-ledger.ts` (`ledgerAuditParityDiffs`, wired
into `verify:blood`) diffs the Blood document against it; and
`bench/blood-ledger-audit.test.ts` asserts identical rows and byte-identical
audit JSON on `bench/fixtures/ledger-parity-fixture.sqlite`, plus the outage and
malformed-output fallbacks.

No writes, no schema change: `applyRentBackfill`, `--apply-overhead-repair`,
migrations, the ledger writer and every other SQLite write stay TypeScript.

### `forensics-ledger` — read-only ledger read for `prism forensics` (TS fallback + oracle)

`prism forensics` reads the ledger through the Blood `forensics-ledger`
subcommand as the primary path (`native/blood/forensics_ledger.blood` →
`engine/blood-forensics-ledger-kernel.ts` → `cli/forensics.ts`
`readForensicsLedger`). Blood opens the ledger database reader-only with
`bsqlite` and runs two queries: every `audit` row ordered newest first (matching
the TypeScript `loadAuditRows` / `loadExitReasons` ordering) and every closed
`positions` row with the first EXIT/ENTER event metadata via `json_extract`
(provenance kind, quarantine flags, market stage). Every numeric cell is
projected as `printf('%!.17g', ...)` text so the IEEE-754 doubles round-trip
exactly through JS `Number`. The rows feed the unchanged attribution / hold
bucket / market-stage aggregations (whose decision kernels are already Blood),
so the `--json` and text output are byte-identical between the two paths; the
window filter now runs in TypeScript over the read rows.

The TypeScript reads (`loadAuditRows`, `loadPositionRows`,
`extractExitReasons` in `cli/forensics.ts`) stay the fallback and the parity
oracle: a missing binary, bsqlite error/timeout, or a malformed/non-finite
document logs at debug and falls back to the schema-aware TS read
(pre-migration databases that lack a column or table the Blood SQL selects or a
missing `audit` table land there too). `scripts/blood/oracle-forensics-ledger.ts`
runs the same SQL through `bun:sqlite`; `scripts/blood/parity-ledger.ts`
(`forensicsLedgerParityDiffs`, wired into `verify:blood`) diffs the Blood
document against it; and `bench/blood-forensics-ledger.test.ts` asserts
byte-identical attribution/hold-bucket/market-stage JSON on
`bench/fixtures/ledger-parity-fixture.sqlite` (windowed and all-history), plus
the outage and malformed-output fallbacks.

### `strategy-scorecard-ledger` — read-only closed-cohort read for `prism forensics --strategy-scorecard` (TS fallback + oracle)

`prism forensics --strategy-scorecard` reads closed live and optional paper
cohorts through the Blood `strategy-scorecard-ledger` subcommand as the
primary path (`engine/blood-strategy-scorecard-ledger-kernel.ts` →
`cli/forensics.ts`). Blood opens the ledger with `bsqlite` reader-only and
projects every closed position with its ENTER market stage, deposited USD,
entry overhead, claimed fees, quarantine flags, the per-position
fee-realization event counts (COMPOUND, SOL/quote accumulation, periodic
claims, exit sweeps), the open/close timestamps and the quote-leg token
symbol. The scorecard slices closed cohorts by hold duration (`closed -
opened`, missing or negative timestamps in `unknown`) and quote token
(SOL/WSOL, USDC, stable-other USDT/PYUSD/EURC, exotic, unknown) alongside the
existing market-stage, ticket/overhead and fee-realization tables. A kernel
outage, bsqlite error or malformed document
falls back to the schema-aware TypeScript read in `cli/forensics.ts`, which is
also the parity oracle (`scripts/blood/oracle-strategy-scorecard-ledger.ts`
runs the same SQL through `bun:sqlite`); `scripts/blood/parity-ledger.ts` diffs
the two documents and the text frame is goldened under
`native/blood/golden/strategy-scorecard/`. The ledger writer stays TypeScript.

### `venue-scorecard-ledger` / `venue-scorecard-damm-ledger` — read-only paper-book and DAMM recorder reads for `prism forensics --venue-scorecard` (TS fallback + oracle)

`prism forensics --venue-scorecard` reads the Meteora DLMM Classic paper
closes (`positions` rows that are `paper-*` or `paper_exited_at` closes) and
the isolated Meteora DLMM Pro, Raydium CLMM and Orca Whirlpool paper books
through the Blood `venue-scorecard-ledger` subcommand as the primary path
(`native/blood/venue_scorecard_ledger.blood` →
`engine/blood-venue-scorecard-ledger-kernel.ts` → `engine/venue-scorecard.ts`).
Blood opens the ledger with `bsqlite` reader-only and projects every closed
paper row; a missing venue table is read as an empty book, and legacy
`positions` schemas fall back to the schema-aware TypeScript read. With
`--damm-db <path>` the optional offline `ops/damm-recorder.ts` capture is read
through the Blood `venue-scorecard-damm-ledger` subcommand (`pools` + `bars`,
schema-aware for the optional `fee_rate_ppm` / `fees_usd` columns) and fed to
the pure deterministic DAMM v2 cohort simulator. Any kernel outage, bsqlite
error or malformed document falls back to the TypeScript reads in
`engine/venue-scorecard.ts`, which are also the parity oracles
(`scripts/blood/oracle-venue-scorecard-ledger.ts` runs the same SQL through
`bun:sqlite`); `scripts/blood/parity-ledger.ts` diffs the documents and the
text frame is goldened under `native/blood/golden/venue-scorecard/`. The
report is evidence only and the ledger writer stays TypeScript.

### `epoch-attribution-ledger` / `epoch-attribution` — read-only epoch attribution reads and text frame for `prism forensics --epoch-attribution` (TS fallback + oracle)

`prism forensics --epoch-attribution` reads its attribution inputs through the
Blood `epoch-attribution-ledger` subcommand as the primary path
(`native/blood/epoch_attribution_ledger.blood` →
`engine/blood-epoch-attribution-ledger-kernel.ts` → `cli/forensics.ts`). Blood
opens the ledger with `bsqlite` reader-only and emits the raw
`deploy_epoch:` / `config_history:` metadata values via a prefix-range index
scan (`key >= prefix AND key < upper`), the schema-aware closed positions
(`closed_at` and/or `paper_exited_at`) and the EXIT audit rows for those
closed positions; every numeric cell is projected as `printf('%!.17g', ...)`
text. The unchanged `buildEpochAttributionReport` in
`engine/config-epoch-attribution.ts` owns the backward-pass `minLaterAppliedAt`
supersession filter, the full sanitized snapshot diff and the NULL-safe
PnL/fee-retention aggregation, so the report is byte-identical between the
Blood and TypeScript paths. Any kernel outage, bsqlite error or malformed
document falls back to the schema-aware TypeScript SQLite read, which is also
the parity oracle (`scripts/blood/oracle-epoch-attribution-ledger.ts` runs the
same SQL through `bun:sqlite`); `scripts/blood/parity-ledger.ts` diffs the
documents and the text frame is rendered in Blood
(`native/blood/epoch_attribution_frame.blood`, goldened under
`native/blood/golden/epoch-attribution/`) with the TypeScript renderer as the
automatic fallback. The ledger writer stays TypeScript.

### `report-ledger` — read-only ledger read for `prism report` (TS fallback + oracle)

`prism report` reads its ledger through the Blood `report-ledger` subcommand as
the primary path (`native/blood/report_ledger.blood` →
`engine/blood-report-ledger-kernel.ts` → `engine/report-analytics.ts`). Blood
opens the ledger database reader-only with `bsqlite` and emits the report's
ledger tables as typed column/row documents — closed positions, open
positions, closed-position events, metadata, settlement jobs and execution
operations — plus a `snapshots START END POOL...` mode (the report's snapshot
window bound to the pool selection) and a `latest POOL...` mode (latest light
snapshot per closed pool). Every numeric cell is projected as
`printf('%!.17g', ...)` text so the IEEE-754 doubles round-trip exactly through
JS `Number`; text cells are `CAST(... AS TEXT)`. The rows feed the unchanged
TypeScript report computation, so the JSON and text output are byte-identical
between the two paths.

The TypeScript DB reads in `engine/report-analytics.ts` stay the fallback and
the parity oracle: a missing binary, bsqlite error/timeout, malformed document,
or pre-migration database that lacks a selected column logs at debug and falls
back to the schema-aware TS reads (the report card's single position lookup
stays a TS primary-key read). `scripts/blood/oracle-report-ledger.ts` runs the
same SQL through `bun:sqlite`; `scripts/blood/parity-ledger.ts`
(`reportLedgerParityDiffs` / `reportSnapshotsParityDiffs`, wired into
`verify:blood`) diffs the Blood documents against it; and
`bench/blood-report-ledger.test.ts` asserts byte-identical report JSON on
`bench/fixtures/ledger-parity-fixture.sqlite` (with snapshot/metadata rows
seeded in a temp copy), plus the outage and malformed-output fallbacks.


### `audit-replay-ledger` — read-only ledger read for `prism audit-replay` (TS fallback + oracle)

`prism audit-replay` reads the closed-position ledger through the Blood
`audit-replay-ledger` subcommand as the primary path
(`native/blood/audit_replay_ledger.blood` →
`engine/blood-audit-replay-ledger-kernel.ts` → `cli/audit-replay.ts`
`readObservations`). Blood opens the ledger database reader-only with `bsqlite`
and runs the closed-position query — live `closed_at` and paper
`paper_exited_at` rows with the calibration columns plus the first EXIT event's
value and metadata — projecting every numeric cell as `printf('%!.17g', ...)`
text so the IEEE-754 doubles round-trip exactly through JS `Number`. The rows
feed the unchanged TypeScript window filter and calibration report, so the
`--json` and text output are byte-identical between the two paths.

The TypeScript read (`readObservations` in `cli/audit-replay.ts`) stays the
fallback and the parity oracle: a missing binary, bsqlite error/timeout, a
malformed/non-finite document or a schema the Blood SQL cannot select logs at
debug and falls back to the schema-aware TS read. The query orders by
`COALESCE(closed_at, paper_exited_at) DESC, rowid ASC` on both sides, so the
Blood document filtered by the window keeps the TS query's row order exactly.
`scripts/blood/oracle-audit-replay-ledger.ts` runs the same SQL through
`bun:sqlite`; `scripts/blood/parity-ledger.ts` (`auditReplayLedgerParityDiffs`,
wired into `verify:blood`) diffs the Blood document against it; and
`bench/blood-audit-replay-ledger.test.ts` asserts byte-identical calibration
JSON on `bench/fixtures/ledger-parity-fixture.sqlite` (full window and a short
window), plus the outage and malformed-output fallbacks.


### `harness-ledger-snapshot` — read-only ledger snapshot for the harness read model (TS fallback + oracle)

The harness read model (`engine/harness-read-model.ts`) reads the position
ledger through the Blood `harness-ledger-snapshot` subcommand as the primary
path when a real `dbPath` is available
(`native/blood/harness_ledger_snapshot.blood` →
`engine/blood-harness-ledger-snapshot-kernel.ts` → `readPositionSnapshot`). That
snapshot backs `prism status`, `prism mcp`, and the `/v1/summary`,
`/v1/positions`, `/v1/decisions` and `/v1/settlements` HTTP endpoints. Blood
opens the ledger database reader-only with `bsqlite` and returns one snapshot:
the active rows (neither closed, paper-exited nor pending close), the
pending-close rows, and the closed-ledger realized PnL totals in USD and SOL.
All four queries share one read transaction so a concurrent close cannot
double-count or vanish mid-read. Every numeric cell is projected as
`printf('%!.17g', ...)` text so the IEEE-754 doubles round-trip exactly through
JS `Number`.

Because this read backs live HTTP endpoints, the failure policy is strictly
fail-safe: the live path spawns the kernel asynchronously with a tight 2s
timeout (never blocking the event loop), and `readPositionSnapshot` takes the
Blood snapshot only when the kernel returns a valid document (matching column
set, every numeric column finite, `rowToPosition` not throwing) and otherwise
falls through to the unchanged TypeScript `readHarnessPositionSnapshot`
transaction read (and its failure-recording fallback), logging at debug. A
`:memory:` DB path or a handle not bound to that exact file skips Blood
entirely. The
TypeScript snapshot read stays the fallback and the parity oracle
(`scripts/blood/oracle-harness-ledger-snapshot.ts` runs the same SQL through
`bun:sqlite`); `scripts/blood/parity-ledger.ts`
(`harnessLedgerSnapshotParityDiffs`, wired into `verify:blood`) diffs the Blood
document against it; and `bench/blood-harness-ledger-snapshot.test.ts` asserts
byte-identical read-model output on `bench/fixtures/ledger-parity-fixture.sqlite`
(active + pending rows seeded in a temp copy) plus the outage and
malformed-output fallbacks.

No writes, no schema change: migrations, the ledger writer and every other
SQLite write stay TypeScript.

### `jupiter-v2-evidence` — read-only metadata read for `prism jupiter-v2 report` (TS fallback + oracle)

`engine/jupiter-v2-report.ts` reads the raw Jupiter Swap V2 shadow evidence
JSON through the Blood `jupiter-v2-evidence` subcommand as the primary path
(`native/blood/jupiter_v2_evidence.blood` →
`engine/blood-jupiter-v2-evidence-kernel.ts` → `readJupiterV2ShadowEvidenceRaw`).
Blood opens the ledger database reader-only with `bsqlite` and selects
`CAST(value AS TEXT)` from `metadata` for the evidence key; a missing database,
missing `metadata` table or absent key yields no value and the TS read below
becomes the fallback/parity oracle (`scripts/blood/oracle-jupiter-v2-evidence.ts`).
The TS read still propagates real SQLite read errors so the CLI fails honestly.
`bench/blood-jupiter-v2-evidence.test.ts` covers the seeded-value equality,
absent-key parity, zero writes and the outage/malformed-output fallbacks.

### `calibration-holdout-ledger` — read-only ledger read for the calibration holdout report (TS fallback + oracle)

`engine/calibration-holdout.ts` loads the holdout rows through the Blood
`calibration-holdout-ledger` subcommand as the primary path
(`native/blood/calibration_holdout_ledger.blood` →
`engine/blood-calibration-holdout-ledger-kernel.ts` → `loadCalibrationHoldoutSource`).
Blood opens the ledger database reader-only with `bsqlite` and emits the table
list plus the closed positions, passing verdicts and outcome-recorded signal
snapshots, projecting every numeric cell as `printf('%!.17g', ...)` text. When a
required table is missing the kernel returns the table list with empty row sets,
so the caller reports the same `missing tables:` failure as the TS loader.
The TS loader stays the fallback and parity oracle
(`scripts/blood/oracle-calibration-holdout-ledger.ts`), and
`bench/blood-calibration-holdout-ledger.test.ts` asserts byte-identical report
JSON, precision on a 17-digit double, zero writes and the fallback paths.

### `promotion-readiness-ledger` — read-only schema probes and position metadata for the readiness gate (TS fallback + oracle)

`engine/promotion-readiness.ts` reads the schema probes (`sqlite_master` table
list, `PRAGMA user_version`, `MAX(_migrations.version)`) and the
closed-position metadata through the Blood `promotion-readiness-ledger`
subcommand as the primary path (`native/blood/promotion_readiness_ledger.blood` →
`engine/blood-promotion-readiness-ledger-kernel.ts` → `loadPromotionReadinessInput`),
while the closed-position audit rows keep using the Blood `ledger-audit` kernel
(`readClosedPositionsPrimary`). bsqlite has no `PRAGMA quick_check`, and its
`PRAGMA integrity_check` admission walker refuses some Prism ledger schema
features, so the integrity probe stays in TypeScript over `bun:sqlite` (the one
bsqlite gap in this reader) while every other probe moves to Blood. The TS
probes stay the fallback and parity oracle
(`scripts/blood/oracle-promotion-readiness-ledger.ts`); a missing `positions`
table skips the metadata query and the caller reports the same `missing tables:`
failure. `bench/blood-promotion-readiness-ledger.test.ts` asserts byte-identical
readiness JSON, double precision, zero writes and the fallback paths.

### `tax-export-ledger` — read-only ledger read for `prism export --tax` (TS fallback + oracle)

`cli/export.ts` loads the ledger rows through the Blood `tax-export-ledger`
subcommand as the primary path (`native/blood/tax_export_ledger.blood` →
`engine/blood-tax-export-ledger-kernel.ts` → `engine/tax-export-ledger.ts` →
`loadTaxExportLedger`). Blood opens the ledger database reader-only with
`bsqlite`, introspects each table with `PRAGMA table_info` (absent columns are
projected as `NULL`, matching the schema-aware TS reader), and emits the
positions, events, fee claims and settlement jobs, projecting every numeric cell
as `printf('%!.17g', ...)` text. A missing `positions` table fails the kernel
read so the TS fallback raises its original "ledger database has no positions
table" error. The TS reader `readLedgerRowsFromDb` stays the fallback and parity
oracle (`scripts/blood/oracle-tax-export-ledger.ts`), and
`bench/blood-tax-export-ledger.test.ts` asserts byte-identical export JSON/CSV
artifacts, precision on a 17-digit double, older schema variants, zero writes and
the fallback paths.

### `paper-drift-ledger` — read-only ledger read for `prism forensics --paper-drift` / MCP `prism_paper_drift` (TS fallback + oracle)

`prism forensics --paper-drift` and the MCP `prism_paper_drift` tool read each
profile database through the Blood `paper-drift-ledger` subcommand as the
primary path (`native/blood/paper_drift_ledger.blood` →
`engine/blood-paper-drift-ledger-kernel.ts` → `engine/paper-drift.ts`
`readPaperDriftSide`). Blood opens one profile database reader-only with
`bsqlite` and runs five queries: closed positions (live `closed_at` or paper
`paper_exited_at`), the ENTER audit decisions, the ENTER/EXIT position-event
metadata for closed positions, settlement jobs and the DLMM Pro paper closes.
Every numeric cell is projected as `printf('%!.17g', ...)` text so the IEEE-754
doubles round-trip exactly through JS `Number`. The role filter, trailing
window, cost normalization and drift aggregation stay in TypeScript over those
rows, so the `--json` and text output are byte-identical between the two paths.

The TypeScript reads in `engine/paper-drift.ts` stay the fallback and the parity
oracle: a missing binary, bsqlite error/timeout, a malformed/non-finite document
or a pre-migration schema the Blood SQL cannot select logs at debug and falls
back to the schema-aware TS read. `scripts/blood/oracle-paper-drift-ledger.ts`
runs the same SQL through `bun:sqlite`; `scripts/blood/parity-ledger.ts`
(`paperDriftLedgerParityDiffs`, wired into `verify:blood`) diffs the Blood
document against it; and `bench/blood-paper-drift-ledger.test.ts` asserts
byte-identical drift JSON on `bench/fixtures/ledger-parity-fixture.sqlite`
(all-history and a windowed read), plus the outage, malformed-output and
pre-migration-schema fallbacks.

No writes, no schema change: migrations, the ledger writer and every other
SQLite write stay TypeScript.


**Shadow-parity (unwired) kernel families (2).** `net-ev` (`native/blood/net_ev_kernels.blood`)
and `quote-allowlist` (`native/blood/quote_allowlist_kernels.blood`) are the Wave 5 pure entry
guards: `engine/blood-net-ev-kernels.ts` and `engine/blood-quote-allowlist-kernels.ts` project
the production inputs to integers and dispatch through `runBloodKernelWithFallback`, which is
opt-in behind `PRISM_BLOOD_KERNEL_WORKER` / `PRISM_BLOOD_KERNEL_SHADOW` and returns the
TypeScript verdict (`scoreNetEvEntry` in `engine/net-ev-entry.ts`, `evaluateQuoteAllowlist` in
`engine/quote-allowlist.ts`) whenever the kernel is off, absent or malformed — no live caller
is switched, so the strategy defaults and risk gates are unchanged. `net-ev` owns the two
integer legs (`feeCaptureMicro - ilMicro - roundTripCostMicro >= minNetMicro`, and the
cross-multiplied `feeCaptureMicro * 10000 >= roundTripCostMicro * minFeeToCostRatioBps`) and
fails closed to `unknown-ev` on a missing, negative or out-of-domain component;
`quote-allowlist` owns the fail-closed mint-set verdict, with the empty allowlist disabling the
gate and a blank quote leg or blank allowlist entry never matching. Fixtures are generated by
`scripts/blood/gen-net-ev-fixtures.ts` (168 rows) and
`scripts/blood/gen-quote-allowlist-fixtures.ts` (140 rows) from the integer oracles
`scripts/blood/oracle-net-ev.ts` and `scripts/blood/oracle-quote-allowlist.ts`; both families
are in `bun run blood:probe` and the real-binary wire contract test.

**Guarded sub-dust burn eligibility (`ata-reclaim`).** `native/blood/ata_reclaim_kernels.blood`
owns the fail-closed verdict behind the opt-in (`ATA_RENT_RECLAIM_DUST_BURN_ENABLED`, default
false) sub-dust burn+close ATA rent reclaim: enabled, known valuation, non-major mint, unfrozen
account, safe Token-2022 extensions, no open position / active settlement / pending fee
conversion, proven bot provenance, and dust valuation at or under BOTH 0.0005 SOL and $0.03 USD.
`engine/ata-dust-burn.ts` is the TypeScript source of truth and `engine/blood-ata-reclaim-kernels.ts`
dispatches the same integer verdict through `runBloodKernelWithFallback` (opt-in behind the same
worker/shadow flags, TS verdict on any absence/error) — no live caller is switched by the kernel.
Transaction construction (`createBurnInstruction` + `createCloseAccountInstruction` in one
atomic transaction), RPC and signing stay TypeScript in `engine/ata-rent-reclaim.ts` /
`engine/adapter/live/ata-reclaim.ts`. Fixture table:
`scripts/blood/gen-ata-reclaim-fixtures.ts` (83 rows) from `scripts/blood/oracle-ata-reclaim.ts`;
Lean twin `ata_dust_burn_verdict` with the `ata_dust_burn_*` no-allow laws.

**Fixture-covered but unwired kernel families (13).** `dev-blocklist`, `net-ev`, `bin-array-rent`, `quote-allowlist`, `candidate-gate`, `exit-ladder`, `exit-ordering`, `enter-quality`, `enter-skip`, `rebalance-lane`, `launch-lane`, `weighted-score` and `ata-reclaim` (above);
every other runtime kernel family has a production call site; `config-layers` was wired on 2026-12-30 as the primary config
document normalization with its TS fallback/parity oracle, and `scoring` and
`range-stats` were wired on 2026-12-30 (see their wiring notes below) with their TS
twins retained as parity oracles and fail-safe fallback.

**Unwired subkernels inside primary families.** These fixture-covered kernels or
output columns are not consumed by any production call site.

| Primary family | Wired at call site | Unwired subkernels |
| --- | --- | --- |
| `exit-ta-guards` | `ta_enter_blocked`, `capital_exit`, `loss_magnitude_fires`, `dust_exit_fires`, `ta_exhausted`, `ta_income_c`, `ta_outgo_c`, `ta_gain_c`, `ta_loss_c`, `ta_known`, `ta_label`, `ta_nonnegative`, `ta_pnl_gate`, `ta_hold_ok`, `ta_rsi_trips`, `ta_vote`, `ta_maturity_rt_h`, `ta_maturity_dynamic_h`, `ta_maturity_ge`, `ta_maturity_h`, `ta_signed_loss_c`, `ta_pnl_gate_min` | `exit_order` (pure precedence spec; intentionally not wired — see the family header) |
| `entry-band` | band-fit `cases`, `funded_bounds`, `oor_side` | — |
| `downtrend-guard` | `combined`, `chart`, `mcap` | — |
| `runner-guards` | `runner_provenance`, `scale_in_band`, `scale_in_topup`, `net_bleed_range`, `falling_knife` | — |
| `sol-bid` | `lane`, `entry`, `fill`, `width` | — |
| `ticket-sizing` | `min_ticket_below` (`below_min_ticket`), `below_fixed_floor`, `pct_capped_micro`, `entry_cap_micro` outputs (`max_cap_micro` / `lane_cap_micro`) | — |
| `policy-guards` | `lane_cap_allows`, `should_hold_for_supervised_approval`, `rebalance_direction_ok`, `cooldown_min_reentry_floor`, `reshape_due`, `active_depth_cap_cents`, `entry_range_compatible` | — |
| `strategy-guards` | `drift_rejects`, `accrual_allowed`, `fee_known` | — |
| `version-policy` | `version_policy_blocks_action` (`blocks_action`), `version_policy_blocks_enter` (`blocks_enter`) | — |
| `token2022` | `token2022_entry_rejects`, `token2022_screen_safe`, `token2022_tlv_rejects` | — |
| `small-predicates` | `max_age`, `fee_starved`, `single_sided_oor`, `per_token_cap`, `session_window`, `consec_loss`, `risk_reward`, `severe_loss_cap`, `confirm_loss_cap`, `watchdog_cache`, `quote_impact` | — |
| `scoring` | `win_class`, `coverage`, `profit_source`, `weighted`, `promotion` | `labels` (its only caller, the db close stamp, runs synchronously via `Effect.runSync`) |
| `range-stats` | `range_stats_min_tracked_ms`, `range_stats_advance`, `range_stats_trusted` | — |

**Phase 4 batch 22 — unwired subkernel cleanup.** After batches 19-21, the remaining integer-exact
subkernels in primary families were wired through the shared primary path
(no TypeScript twin; the mirrored helpers were deleted and callers migrated):

- `policy-guards`: `cooldown_min_reentry_floor` (exit-pipeline cooldown arm;
  failure policy fail-safe: keep the longer duration) and `reshape_due`
  (redistribution plan; failure policy fail-closed: no reshape). Both dispatch
  from `engine/blood-policy-gates.ts` so the exit pipeline does not drag the
  companion-guard/config graph into the DB import cycle.
- `version-policy`: `blocks_enter` (state conjunction batched with
  `blocks_action`; failure policy fail-open, matching the trust model).
- `entry-band`: `funded_bounds` (funded-bounds clamp in live entry planning;
  worker-unavailable fail-closed; the width-preservation stretch stays
  host-side policy). The paper executor keeps a synchronous host mirror because
  its Effect host (`test:tear`) runs synchronously. `oor_side` stayed
  TypeScript in this batch and was wired in the subkernel follow-up below.
- `runner-guards`: `scale_in_band`, `scale_in_topup` (exact integer-cent
  projection; non-cent inputs stay on the documented host split; the paper
  path keeps a sync mirror) and `net_bleed_range` (failure policy fail-closed:
  not in range). `falling_knife` was already made primary in batch 20.
- `sol-bid`: `entry` (batched with the lane decision; fail-closed) and `fill`
  (paper fill evidence; fail-closed). `width` stayed TypeScript in this batch
  and was wired in the subkernel follow-up below.
- `strategy-guards`: `fee_known` stays TypeScript — `hasMeasuredFees` is a
  synchronous provenance-string predicate threaded through dozens of sync
  gate/sizing call sites, outside an integer-exact asynchronous surface.
- `exit-ta-guards`: every subkernel other than the already-primary
  `ta_enter_blocked` stayed TypeScript in batch 22. The remaining 21 were
  wired in batch 27 (below); `exit_order` remains the documented pure
  precedence spec.

**Subkernel follow-up — cheap unwired subkernel wiring (2026-12-28).**
The cheap unwired subkernels remaining after batch 22 were wired through the
shared primary path (no TypeScript twin; the mirrored helpers were deleted or
moved to frozen parity oracles):

- `entry-band` `oor_side`: `classifyOorSideKernel` in
  `engine/blood-entry-subkernels.ts` (failure policy fail-safe: `null` =
  in range). The retired `classifyOorSide` TS twin was deleted; its live
  consumers (`engine/cycle/live-pool-valuation.ts`,
  `engine/cycle/live-rebalance-evaluation.ts`) call the kernel at their
  async seams, and `hot-window-sol-bid` takes the precomputed `oorSide`
  verdict from `engine/cycle/live-pool-support.ts`.
- `downtrend-guard` `chart` and `mcap`: `downtrendGuardRequest` now populates
  all three subkernel row sets and returns `{ combined, chart, mcap }` per
  leg; `engine/market-gate.ts` consumes both subverdicts (a missing or
  inconsistent subverdict fails the leg closed as `[blood-kernel-unavailable]`).
- `sol-bid` `width`: `solBidWidthOkKernel` in
  `engine/blood-entry-subkernels.ts` decides the research band's bin count;
  `resolveSolBidBand` takes the width decision as an injected check
  (fail-closed when the decision is absent or mismatched) and the retired
  `solBidWidthFeasible` TS twin was deleted (frozen copy stays in
  `scripts/blood/oracle-sol-bid.ts`).
- `ticket-sizing` `below_fixed_floor` / `pct_capped_micro`: `minTicketRequest`
  now fills the cap inputs and returns the full micro-USD decision;
  `entryPercentageCeilingUsdKernel` replaces the deleted
  `applyEntryPercentageCeiling` TS twin at the live ENTER ceiling sites
  (failure policy: keep the uncapped size). The `entry_cap_micro` outputs
  (`dynamicMaxEntrySizeUsd` / `dynamicLaneMaxUsd`) stayed TypeScript in this
  batch and were wired later (see the sync-seam cleanup below).
- `token2022` `token2022_tlv_rejects`: the mint screen batches `tlv` rows with
  the entry/screen rows and requires the whole-mint TLV verdict (a missing TLV
  verdict fails closed as a partial result).

Still TypeScript at the time (since wired in the sync-seam cleanup below):
`ticket-sizing` `entry_cap_micro` outputs, `policy-guards`
`active_depth_cap_cents` / `entry_range_compatible`, and `strategy-guards`
`fee_known`.

**Sync-seam subkernel cleanup (2026-12-29).** The remaining integer-exact
subkernels whose callers were synchronous are wired through the shared primary
path with async seams and no production TypeScript twin:

- `ticket-sizing` `entry_cap_micro`: `maxEntrySizeUsdKernel` /
  `laneMaxSizeUsdKernel` (`engine/blood-entry-kernels.ts`) replace the retired
  `dynamicMaxEntrySizeUsd` / `dynamicLaneMaxUsd`. The live runtime ceiling
  accessors (`maxEntrySizeUsdFor`, `launchPositionMaxSizeUsdFor`,
  `runnerMaxSizeUsdFor`) now return promises and every caller waits at its
  Effect seam; `capitalDeploymentPlanFromConfig`, `minTicketCapDetail` and the
  doctor/status/harness read-model callers are async. Worker-unavailable
  failure policy: fail SAFE to the configured static cap. Offline replay keeps
  the frozen copy in `engine/entry-sizing-replay.ts`.
- `policy-guards` `active_depth_cap_cents`: `activeDepthCapUsdKernel`
  (`engine/blood-policy-gates.ts`) projects the measured band depth to whole
  cents and the fraction to integer bps; worker-unavailable fails open to no
  active-depth cap (the wallet/TVL/allocation caps still bound the ticket).
- `policy-guards` `entry_range_compatible`: `entryRangeCompatibleKernel`
  replaces the retired side-orientation predicate in
  `resolveEntryRangeSupportKernel` (`engine/entry-range-guard.ts`); the
  empty-bin margin and slippage budget stay host-side, and kernel absence
  fails CLOSED (never broadcast a zero-fill deposit).
- `strategy-guards` `fee_known`: `feeKnownKernel` (`engine/blood-policy-kernels.ts`)
  produces the measured-fees verdict once at the live metric-construction seam
  (`computeMetrics` carries `feesMeasured` on `PoolMetrics`), replacing the
  retired synchronous `hasMeasuredFees`; kernel absence fails CLOSED to
  unmeasured. The frozen replay projection stays in
  `engine/fee-known-replay.ts` for offline fixture/parity/test callers.
- `exit-ta-guards` `exit_order` remains the documented pure precedence spec
  (intentionally not wired into `checkDeterministicExits`).

**Offline replay mirror routing (2027-01-01).** The offline replay decision
core (`ops/backtest/replay/`) resolves the last copied Blood decisions through
the batched replay seam (`ops/backtest/replay/kernel-batch.ts`) with the live
dispatcher's row shapes:

- `normal-bidask` band plan — `ops/backtest/replay/normal-bidask.ts` keeps
  only the host projection (`binStep × 1000`, `dipOffsetPct × 1e6`,
  `floor(halfWidthBins)`, `max(1, |dipOffsetBinsForPct|)`), the quote guard
  and the worker-absent fail-safe (null = centered plan); the four integer
  kernels resolve through `ReplayKernelSession`.
- `volume-auth` EXIT compare — `evaluateReplayVolumeAuthExit` takes the
  `volume-auth` kernel verdict (`volumeAuthExitFires`, exit fail-safe
  `fires: false`).
- `exit-ta-guards` `ta_exhausted` — the replay TA-exhaustion vote asks the
  kernel for the confluence (`taExhaustedFires`, fail-safe `false` = no EXIT)
  and keeps only the shared `taExhaustionSignals` host projection and the
  net-PnL/label helpers.

Still frozen TypeScript, with the reason each cannot move without a live
behaviour change:

- `engine/fee-known-replay.ts` — synchronous live consumers
  (`feesMeasuredOf` across `engine/cycle/live-*`); a kernel verdict would need
  an async seam on every live metric read.
- `engine/hold-policy-replay.ts` — `economicExitMatureAt` backs the shared
  synchronous `economicExitMature` gate in `engine/cycle/decide-pool.ts`, used
  by live and replay alike.
- `engine/entry-sizing-replay.ts` — synchronous live callers
  (`engine/capital-deployment.ts`, `engine/book-economics-experiment.ts`,
  `engine/blood-policy-gates.ts`, `engine/blood-ticket-cap-kernels.ts`) beside
  the sync replay core.
- `engine/entry-range-guard-replay.ts` and
  `engine/position-loss-cap-replay.ts` — oracle-only (scripts/blood parity and
  fixture generators plus tests); never on a live or replay decision path.
- `engine/ta-exhaustion-replay.ts` — the remaining net-PnL/label projection
  helpers plus the oracle copy of the confluence gate used by the
  `scripts/blood/` parity fixtures.

**Risk/watchdog/settlement guard port (2026-12-30, Issue #1243).** The live
settlement/watchdog regression fixes added pure integer predicates that now
live in the `small-predicates` family with Lean twins in
`native/lean/PrismFormal/Kernels.lean` and law pins in `Laws.lean`:

- `risk_reward`: `evaluateRiskRewardPayoff` in `engine/position-loss-cap.ts`
  (micro-USD amounts, ppm cap/ratio; exact 192-bit cross-multiplied equality
  pass and full-loss cap clamp). Wired in `engine/cycle/entry-economic-gates.ts`;
  worker-unavailable fails OPEN (no payoff block).
- `severe_loss_cap` / `confirm_loss_cap`: `isSeverePositionLossCapBreach` and
  the `confirmLossCapBreach` fresh-observation state machine (1 ppb float
  tolerance, 61 s anchor gap, severe 1.5× bypass). Wired in
  `engine/cycle/position-risk-watchdog.ts`; severe fails SAFE (not severe) and
  confirmation fails SAFE to an immediate exit (capital protection).
- `watchdog_cache`: `shouldBypassWatchdogMarkCache` (pending streak, OOR, or
  mark loss at/over half the effective cap). Wired in the watchdog mark refresh;
  worker-unavailable fails SAFE to a fresh read (`bypass = true`).
- `quote_impact`: effective base cap `min(configured, hard max)`, bounded
  exit-settlement ceiling `max(base, min(exit, 500))` (0/absent off) and strict
  `>` refusal. Wired into the production exit-settlement path
  (`engine/adapter/live/swaps-and-quotes.ts`) through `evaluateQuoteImpact`
  (`engine/quote-impact-cap.ts`); the mirrored TypeScript cap arithmetic and
  comparator were deleted and the host projects fractional quote impact bps to
  integer micro-bps so the kernel comparison stays exact. Failure policy per
  gate: the **base impact-cap gate** (every executable quote, re-enforced at
  quote/prepare/simulate/submit) fails CLOSED — an unavailable kernel refuses
  the quote with a non-impact `AdapterError` instead of admitting an unverified
  impact; the **exit-settlement ceiling gate** fails CLOSED — an unavailable
  kernel never grants the raised ceiling and never fabricates a confirmed
  `price_impact_exceeded` refusal, so the settlement unwind is not armed (the
  unavailable error is classified transient for settlement retry).
  Measurement-only quotes still skip the cap gate.

All five groups are covered by the regenerated `small-predicates` fixture
table, the TS replica, the Blood binary tests and the test serve shim. Keys,
signing, tx construction/submission, RPC/TLS and SQLite stay in TypeScript.

**Blood pre-alpha continuous-upgrade policy.** Blood is early pre-alpha with no
back-compat before 1.0. Until Blood reaches `1.0` stable, always track and
upgrade to the latest `anomalyco/blood` release: update the verified `BLOOD_PIN`
and SHA-256 pins across `.github/workflows/blood-parity.yml`,
`.github/workflows/release.yml` and local toolchains in the same commit, and fix
any pre-alpha breaking syntax, stdlib or lint change immediately so version debt
never accumulates. `bun run blood:check-latest` (read-only, implemented in
`scripts/blood/check-latest.ts`) parses `BLOOD_PIN` from
`.github/workflows/blood-parity.yml`, queries
`https://api.github.com/repos/anomalyco/blood/releases/latest` (honoring
`GITHUB_TOKEN`/`GH_TOKEN` when present, then falling back to `gh auth token`),
and reports whether the pin is up to date or behind with the new tag and asset
SHA-256s. Add `--check` to exit 1 when behind, or `--json` for machine-readable
output.

### Optional porting/verification aid: blood-anything (#890 follow-up)

[`blood-anything`](https://github.com/vincentkoc/blood-anything) (MIT; npm
`@vincentkoc/blood-anything`, Node.js 24+) is an optional, local
function-by-function TypeScript→Blood porting helper: `plan` (read-only
classification), `bridge`/`convert` (draft `.blood` + reviewable workspace),
`record`/`props` (record original behavior + frozen scalar properties) and
`gate`/`diff` (differential verification + `blood check`/`lint`/`build`, plus
optional `blood test` only when the workspace contains `port_tests.blood`;
Prism's law checks in Blood remain separately required).
It is not a repo dependency and is not wired into CI or the parity gate.

**Evaluated on Prism (2026-12-25, v0.1.3, Node v26.13.1).** `plan` runs
read-only on Prism's TypeScript, but its scalar contract is narrow (signed
32-bit integer/bool/string scalars; no interfaces/type aliases, `bigint`,
`number | null | undefined`, `Number.*` or object parameters), so
`engine/entry-range-guard.ts`, `engine/pool-score.ts` and `engine/fixed-usd.ts`
classify as `manual`/`outside_contract` with no automatic drafts. Prism's
integer kernels use wide `i64`/`u64`/BigInt domains (micro-USD, 1e-12 USD,
ppm/ppb), so the Blood port remains hand-written even when this workflow harness
is used.

**Hard boundaries.**

- Generated drafts are drafts only. They NEVER bypass Prism's fixture parity,
  negative control, law checks in Blood, `bun run verify:blood`, Lean/TLA+
  proofs; the parity gate above stays the sole
  switch authority.
- `plan` is read-only; `record`/`convert`/`gate` execute the original and the
  port without a sandbox. Only run trusted code, never untrusted input or
  secrets, and keep workspaces private.
- Verification is sampled, not proof: a pass covers recorded + fresh + nearby
  inputs and frozen scalar properties, not all inputs. Lean/TLA+ remain the
  proof lanes.
- **Pin compatibility caveat.** The tool targets Blood **0.0.19** (`doctor`
  asks for 0.0.19; README and install docs reference v0.0.19), while Prism pins
  Blood **0.0.30**. Re-verify compatibility on every pre-alpha Blood bump,
  alongside `bun run blood:check-latest`; when the tool lags, adapt/fork it or
  write the port manually under the same fixture + negative-control + law-check
  gate.
- **Similar tools (evaluated, not adopted).** `QromaDigital/blood-anything` is
  an MIT Rust CLI fork of `rust-anything` targeting Blood 0.0.19+ with broader
  language coverage and a bridge/record/gate workflow;
  `cmdr-chara/blood-anything` is an agent skill/CLI/MCP focused on Rust→Blood
  FFI and benchmarks (no license file). Other `blood-anything` repositories are
  early forks/experiments with no evidence beyond the above; none replaces the
  parity gate.

## What Blood is, in its own terms

A self-hosting systems language that compiles to native code and WebAssembly: memory safety
by an ownership checker with no garbage collector and no lifetime parameters, declared
effects (`needs { std.sys.Fs }`) and failures (`fails { … }`) resolved at compile time,
refinement/contract clauses (`ensures`), property-based testing that shrinks failures, and
model checking through the `pkg/verify` library. `@derive` does JSON/CLI/HTTP code
generation at compile time. The standard library ships native UI, TUI, SQL, HTTP, image and
compression packages in the same repository.

Its README carries the two warnings this plan is built around:

> Blood is early pre-alpha and will change a lot, with no backward compatibility before 1.0.
> The ownership checker has known gaps. The cryptography and TLS are unaudited. **Do not use
> them in production.**

Pre-1.0 means no compatibility layer, no deprecation cycle, and a compiler that changes
semantics between releases. A Blood module is a live dependency on someone else's
pre-alpha, which is exactly why it starts on kernels with a numeric oracle.

## Measured toolchain spike

Machine: Ubuntu 24.04, x86-64, 2 vCPU, 7 GiB RAM behind a 6.6 GiB cgroup cap, Clang 18.1.3,
glibc 2.39. Numbers are wall clock from this box, not vendor claims.

| Step                                              | Result                                                            |
| ------------------------------------------------- | ----------------------------------------------------------------- |
| Prebuilt install (`tools/install/install.sh`)     | 5.4 s, 229 MB at `~/.blood/toolchains/v0.0.20`, checksum-verified |
| `blood --version`                                 | `blood 0.0.20 (#46d1449e, store vintage #c0ae8ad1)`               |
| `git clone --depth 1` of the repo                 | 12.7 s, 7,068 files                                               |
| `blood new hello && blood test`                   | 0.7 s, 1 test passed                                              |
| `blood check` on this package (cold / warm)       | 7.2 s / 1.4 s                                                     |
| `blood test` on this package, 17 tests            | 1.5 s warm                                                        |
| `blood lint` on this package                      | 0.9 s, 0 findings                                                 |
| `blood build` of this package (cold store / warm) | 2.08 s / ~1.6 s, 264 KB binary, 293 MB peak RSS, 79 MB store      |
| Parity run: 312 fixture rows                      | 4–6 ms (52k–78k rows/s)                                           |
| **Compiler self-build from source**               | **did not complete: OOM-killed twice**                            |

**Toolchain pin (0.0.30).** The lane is pinned to **Blood 0.0.30** (store vintage
`#0a10e4f8`; `blood --version` is `blood 0.0.30 (#b47e811c, store vintage #0a10e4f8)`)
in `.github/workflows/blood-parity.yml`, the release build-bundles job
(`.github/workflows/release.yml`) and the canary build (`.github/workflows/canary.yml`) —
the BLOOD_PIN env var — not to `latest`: pre-alpha has no back-compat, so a compiler bump
is a deliberate commit that re-verifies the lane. The 0.0.29 → 0.0.30 upgrade moves no
`std/` or `pkg/` signature (`api-diff.txt`: 0 removed, 0 changed, 0 added) and carries no
automatic migration rules; what it does change is the ownership rules — rebinding a lent
local while an inline slot borrow derived from it is still live is now rejected (including
across sibling call arguments), and returning or storing a `view buf<T>` formed from a lent
local is rejected with `view_escapes` — a `pkg/grammar` cumulative tag-dispatch limit
(65,536 states / 262,144 suffixes, returning the grammar compile limit error), non-Windows
AArch64 requiring Clang 18+ (Apple Clang 17+), the oldest auto-dispatched checkout pin
raised to `0.0.30` (older checkouts need `BLOOD_TOOLCHAIN=local`), and the store vintage
unchanged at `#0a10e4f8`. It needed **no
source change** in `native/blood/`: `blood rewrite --to 0.0.30 --from 0.0.29` reports 0
files would change, `blood load .` / `blood check` are clean, no lent local is rebound
while an inline slot borrow is live and no `view buf<T>` escapes a lent local, and no
grammar over the exclude patterns in this tree crosses the new cumulative limits. `blood
pkg update` refreshed `package.lock` to `v0.0.30` (commit `e81cbcb1b714` →
`c28f09053cb2`; all eight dependency hashes are byte-identical this time, so this bump
changes refs only), a full run of all 54 `scripts/blood/gen-*-fixtures.ts` generators
produced no fixture change, every kernel family, text renderer and read-only `bsqlite`
ledger read agrees, and `blood test` is 391/391. `blood lint` is not advice-only and was
not before this bump: the same tree reports 88 findings under both 0.0.29 and 0.0.30 (74
advice + 14 warnings, exit 1 both ways) — byte-identical output, zero new findings and
zero fixed, so the 14 warnings (`silent_catch` ×12, `clone_in_loop`, `conditional_assert`)
and the 74 advice findings (`needless_clone` ×52, `bool_param_flag` ×17, `unmarked_copy`
×3, `unused_needs`, `manual_for_else`) are unchanged. The previous 0.0.28 → 0.0.29 upgrade is a
compiler/store release with 365 migration rules (103 automatic renames, 262 notes) aimed
almost entirely at packages this kernel lane never calls (`arrow`, `audio`, `decimal`,
`msgpack`, `yaml`, `uint`, `tree_sitter`, `trie`, `ui`). The changes a Blood package can
actually see are: package-scoped `impl` binding keys (`~impl:` becomes a reserved prefix
like `~priv:`), bare `@sealed` reserved for `trait`/`service`/`struct`, `pub impl` and
`priv impl` (and `pub` on `impl` methods or `layer` operations) rejected, `blood map
--smells` removed, nine new RSA/P-256/P-384 operations on `crypto.Crypto` (with
`crypto.awslc` now declaring `caps: [.Random]`), a `groups` argument on
`tls.Tls.open_client`, `bsqlite` moving `write_tsv` / `execute_script` / `Spill` onto
`std.os.Fd` handles, `std.sys.Poller` turning move-only, `std.ffi.CStr` turning into a
scope-bound handle, `std.os.from_raw` plus the `watch` / `pal_watch_linux_*` surface
requiring `std.os.Libc`, and a sweep of format bumps in `blood_core` (cache format 47 →
52, form 5 → 7, catalog 10 → 11), with the signature-hash domain moving to
`blood.sig.v18` and the hot-state ABI from v14 to v15 — full details in the release's
`UPGRADE.md`. It needed **no source change** in `native/blood/`: `blood rewrite --to 0.0.29
--from 0.0.28` reports 0 files would change (and `--apply` changes 0), the tree declares no
`impl` blocks and nothing `@sealed`, no `crypto.*` layer is reached, and the only TLS
surface is the std `tls.Disabled` layer provided at `prism_main` (a custom `tls.Tls` layer
would have needed the new `groups` argument). `blood load .` rebuilds the store, `blood pkg
update` refreshed `package.lock` to `v0.0.29` (commit `c3b7430d145e` → `e81cbcb1b714`; the
`bsqlite`, `jsonrpc`, `mcp`, `tls`, `toml` and `uint` hashes changed while `config` and
`mcp.stdio` are byte-identical), a full run of all 54 `scripts/blood/gen-*-fixtures.ts`
generators produced no fixture change, and all 54 kernel families (19,143 fixture rows),
the 17 text renderers (TUI, scan-diag, backtest-summary, forensics, strategy-scorecard,
venue-scorecard, epoch-attribution, audit-replay, venue-paper, report, doctor, proposals,
watch, status, pnl-audit, portfolio and companion-card) and the 15 read-only `bsqlite`
ledger reads agree, with `blood check` clean and `blood test` 391/391 passing. `blood lint`
is not advice-only and was not before this bump: the same tree reports 88 findings under
0.0.28 and 87 under 0.0.29 (73 advice + 14 warnings, exit 1 both ways) — zero new findings
and exactly one fewer, `kernel_tests.blood` `cap_policy_case` no longer tripping
`bool_param_flag`. The 14 warnings (`silent_catch` ×12, `clone_in_loop`,
`conditional_assert`) predate this bump, are byte-identical across both compilers, and are
unrelated to it. The previous 0.0.27 → 0.0.28 upgrade removes the
`crypto.openssl` / `tls.openssl` packages in favour of the AWS-LC-backed `crypto.awslc` /
`tls.awslc` (pinned static archives, no system OpenSSL), keeps the store/wire/cache ABI
unchanged from 0.0.27, and adds the `blood lint` lexicon `banned_knob_name` suffixes
(`Ctx`, `Ctrl`, `Err`) plus two type-checker relaxations — full details in the release's
`UPGRADE.md`. It needed **no source change** in `native/blood/`: the kernel lane only
`provide`s the fail-closed `tls.Disabled` layer (it links no OpenSSL), `blood rewrite
--to 0.0.28 --from 0.0.27` reports 0 files would change, `blood pkg update` refreshed
`package.lock` to `v0.0.28` (the `bsqlite` and `tls` package hashes changed; `config`,
`toml` and `uint` hashes are byte-identical), and all 52 kernel families (their fixture
tables), the 14 text renderers (TUI, scan-diag, backtest-summary, forensics,
audit-replay, venue-paper, report, doctor, proposals, watch, status, pnl-audit, portfolio
and companion-card) and the four read-only `bsqlite` ledger reads agree, with `blood
check` and `blood test` (368 tests) clean and `blood lint` advice-only. The previous
0.0.26 → 0.0.27 upgrade moved TLS and crypto onto explicit `tls.Tls` / `crypto.Crypto`
capabilities chosen at `main`, added the fail-closed `tls.Disabled` layer, required
`source:` on root `Grant` entries, added `.Random` to `bsqlite`/`sql.sqlite` deps, and
tightened ownership (owned interior-mutable values; a borrowed `str` local later
reassigned an owned string now needs `.clone()`). It needed **one source change** in
`native/blood/`: `tui_frame.emit_decision` initialized `short` from the borrowed
`d.pool` and later reassigned an interpolated string, so it now starts with
`d.pool.clone()`. `blood pkg update` bumped the `uint` dependency ref/`package.lock` from
`v0.0.26` to `v0.0.27`. The 0.0.25 → 0.0.26 upgrade was a larger compiler/stdlib release
(100+ changes; notably the silent `{ CONST }` pattern change #7118, `std.bytes.Writer`
removal, `--frozen` tightening, `gpu` `CacheHeader`, `json` `Pull` fused tails and
`std.Tape` skip semantics) that needed no source change (two unused copy-signal action
constants were removed from the new `blood lint --dead` findings). The 0.0.24 → 0.0.25
upgrade likewise needed no source change; 0.0.23 → 0.0.24's breaking list did not touch
this single-package kernel tree either.

The pin carries two digests, bumped in the same commit as BLOOD_PIN:

- BLOOD_SHA256 = `634709a5df3dcea0b6922ad6d48c426cfe92987f1457c4a13e678ab4915cf1ab` for
  `blood-0.0.30-linux-x86_64.tar.gz`, from the release's `SHA256SUMS.txt`
  (`anomalyco/blood` tag `v0.0.30`; independently re-computed on download).
- BLOOD_INSTALL_SHA256 = `aa370ee4ec5204e7c76273840e27af55ca55a72f8171f29de323aae0ad6a2a6e`
  for `tools/install/install.sh` at tag `v0.0.30` (unchanged from v0.0.29, which changed
  from v0.0.28's `29e42b57…`).

The release workflow bundles the renderer binary on `linux-x64`, `linux-arm64` and
`darwin-arm64` from the matching v0.0.30 prebuilt archives, each pinned by digest in the
matrix: `blood-0.0.30-linux-x86_64.tar.gz`
(`634709a5df3dcea0b6922ad6d48c426cfe92987f1457c4a13e678ab4915cf1ab`),
`blood-0.0.30-linux-arm64.tar.gz`
(`db755c912a1de54152ba1cb7bebcc0cf7266356416df4f29e650df3bae96a387`), and
`blood-0.0.30-macos-arm64.tar.gz`
(`302e8fa1c7cdf15822870f8c4577eb7fd1f4796f06beedba6f545f2ac55007ed`). `darwin-x64` has no
upstream v0.0.30 prebuilt archive and stays unbundled (set `PRISM_BLOOD_BIN`, or use `--json`
on the text-only commands).

The 0.0.20 → 0.0.21, 0.0.21 → 0.0.22, 0.0.22 → 0.0.23 and 0.0.23 → 0.0.24
upgrades likewise needed no source change.

Toolchain requirements actually exercised here:

- **No Rust, no LLVM build, no Nix.** The prebuilt path is a tarball plus a symlink; the
  compiler is written in Blood and self-hosts.
- **Clang 16+ is required to emit native code.** With `BLOOD_CC=/nonexistent-clang`,
  `blood build` fails closed: `[lower] rejected emit: could not start /nonexistent-clang`.
  `blood test --engine vm` still passes without Clang, which is what makes the check/test
  legs of CI usable on a runner without a toolchain.
- glibc 2.27+ on Linux x86-64 (2.39 here); `x86-64-v3` CPU baseline.

The one hard failure, verbatim and unworked-around:

```
[  358.247467] Memory cgroup out of memory: Killed process 3144 (blood)
    total-vm:7637896kB, anon-rss:6928840kB
Memory cgroup out of memory: Killed process 3130 (bash)
```

That was `blood build blood.drive.main` (a release self-build of the compiler) after 287 s
at default parallelism; `BLOOD_JOBS=1` was killed again (exit 137). **The compiler self-build
peaks above 6.6 GiB and needs a larger machine.** Building the compiler from source is
therefore not part of this migration's toolchain; the released prebuilt toolchain is, and it
is the only Blood artifact any Prism build touches.

Friction worth knowing before writing Blood:

- The syntax is strict and the diagnostics are good, but the idioms are unfamiliar: `let mut`
  was removed (locals are mutable until borrowed), a `///` block must attach to the item
  immediately below it, a catch arm cannot `fail` (use `try { f()? } catch { … => return … }`
  in `main`), and a public function with four `bool` parameters trips `bool_param_flag`, so
  the flags travel in a struct.
- `blood lint` exits non-zero on warnings, including an advice-tier one; there is no per-rule
  allow flag, so the fix is to satisfy the lint, not to suppress it.

## Viable now vs. not viable yet

**Viable now** — pure, deterministic, integer-domain logic where a second oracle is cheap:

- Integer kernels and economic formulas already proven in Lean (the tier/clamp family in
  `engine/pool-score.ts`): a third implementation is a real cross-check because a
  three-way disagreement localizes a bug faster than two.
- Model checking as an independent oracle (`pkg/verify`) for invariants the TS tests
  approximate with property tests, where the state space is small and finite.
- Offline analysis and reporting tools: fixture generators, ledger math, backtest reducers —
  the batch shapes in `bench/` and `scripts/`.
- Eventually the terminal UI (`pkg/tui`, `pkg/terminal` exist in-tree) and the native UI
  library, which is the most opinionated and least audited part of anything we ship and the
  part with no crypto exposure.

**Not viable yet** — anything that holds value, identity, or a secret:

- **Keys, signing, wallets, settlement.** `std.crypto`, BLAKE3 in `std.hash`, `pkg/bls`,
  `pkg/kzg`, `pkg/merkle`, `pkg/secp256k1`, `pkg/jwt` are unaudited, and the ownership
  checker has known gaps. A signing path is the one place where "unaudited" is disqualifying
  regardless of how good the code looks.
- **TLS and RPC auth.** `pkg/tls`, `pkg/tls/io`, `pkg/http/tls` are unaudited; a Solana RPC
  endpoint carrying an API key is a credential path. Terminate TLS in front of Blood if it
  ever happens, and do not hold the key in Blood.
- **SQLite, the position ledger, and the paper ledger.** `pkg/bsqlite` exists, but this
  ledger is the accounting record of real money and every row has a Rust/TS consumer. The
  migration risk is not "can Blood open the DB", it is "two writers with two transactional
  models on one ledger".
- **The Solana client.** Account decoding, transaction assembly and the RPC surface are the
  TypeScript lane by design; they are where the crash surface and the money are.
- **Anything on the `prism` hot path.** Until a module's parity gate is green and has run
  under observation, it stays where it is.

## Staged order

Each stage is independently revertible and does not start until the previous gate is green.

1. **Stage 0 — toolchain + one kernel + parity (this change).** The Blood port of
   `pool_score_penalty_bps` / `pool_score_final`, a fixture table generated from the TS
   oracle, a diff harness, and a non-blocking CI job. No runtime wiring, no file deleted.
2. **Stage 1 — widen the kernel lane.** Port the remaining kernels that already have Lean
   twins in `native/lean/PrismFormal/Kernels.lean`, one at a time, each with the same
   fixture + parity treatment. Still nothing runs in production; this measures how much of
   the kernel surface Blood holds without friction.
3. **Stage 2 — Rust host (`native/rust/`) → Blood shadow host — retired (#890).** The frozen
   Rust host was deleted once the Blood kernel/frame parity lane covered its integer decision
   surface and no production caller remained. No dedicated Blood shadow-host executable was
   built; the Blood parity oracle (`native/blood/prism_kernels.blood` + `verify:blood`) took
   over the verification role. The remaining uncovered Lean kernels (`clamp_thr`,
   `evolve_thr`) stay TS/Lean because they are float-dependent in production.
4. **Stage 3 — terminal UI (`cli/tui.ts`, `cli/tui-command.ts`).** A pure presentation
   surface reading the same state; a rendering diff plus a keyboard-interaction test is the
   gate. It has no money paths, which is why it comes before tooling that touches the ledger.
5. **Stage 4 — general tooling and infrastructure.** Scripts, offline analysis, report
   generators: lowest risk, highest churn, and the place where Blood's compile-time effects
   and `blood test` skip advantage pay off most.
6. **Stage 5 — evidence-based retirement.** A module's old implementation is deleted only
   after the parity gate has held and no production caller remains. `native/rust/`
   (`prismd`) was retired (#890) with zero production callers; the Blood kernel/frame parity
   lane and Lean proofs remain the oracles.

Lean and TLA+ stay. They are the proof lanes, not migration targets: a Blood port is
another implementation to check against the proved model, never a replacement for the proof.

## The parity gate

A leg may not switch until all four hold:

1. **Fixture parity.** A committed fixture table of inputs and expected outputs generated
   from the incumbent implementation; the new leg must reproduce every expected value. The
   gate fails on a stale fixture too, so it cannot pass by drifting along with a change to
   the incumbent.
2. **Negative control.** The gate must demonstrably fail when the new leg is wrong. Proven
   here by mutating a tier constant (`2_500` to `2_600`): 40 of 312 rows diverge and the
   harness exits 1. A gate that cannot fail is decoration.
3. **Metamorphic/law checks in the new language.** The laws the Lean twin states must exist
   as tests in the new leg, so the new language's own test runner checks them.
4. **Observation.** For a module that does real work (host, TUI), the parity above plus a
   measured run under observation: CPU/RSS per deploy, and for a decision path a shadow
   comparison of decisions over recorded inputs.

Until all four hold, the new leg is informative only. Stage 0 satisfies (1)–(3) for the
pool-score kernels and deliberately not (4), because nothing runs it.

## Stop conditions

A module stays in Rust or TypeScript, with this document recording why, when any of these is
true:

- **The new leg needs a dependency that is unaudited or absent** (crypto, TLS, the Solana
  client, the wallet, the position ledger) — value-bearing or credential-bearing code is
  disqualified today regardless of parity.
- **The permanent projection outgrows the kernel.** If a "kernel" port needs float→integer
  projection logic in the host to stay faithful, the numbers being compared are no longer the
  numbers production computes. Keep it in TS.
- **Parity needs a shim that changes the contract.** If making Blood agree requires the
  incumbent to be redefined, the port is not a port.
- **Compiler churn costs more than the port buys.** Under the continuous-upgrade policy
  above, a Blood release that breaks the leg is fixed immediately rather than deferred; only
  an explicit, recorded decision that the time to re-green exceeds the value of the second
  oracle may freeze the lane, recording the version it last worked at.
- **Toolchain friction blocks a machine class.** A leg that cannot be built on a standard CI
  runner, or that needs more memory than the smallest supported box has (as the compiler
  self-build does above), is not a lane we can maintain.
- **The proof lanes already cover it cheaply.** If Lean proves the property and the TS tests
  check the projection, a third implementation adds maintenance, not confidence.

## Delivered so far

### Stage 0 — toolchain + one kernel family

- `native/blood/pool_score_kernels.blood` — `pool_score_penalty_bps` (tier ladder in the
  same order as the Lean `let` chain) and `pool_score_final` (integer-centi clamp).
- `native/blood/fixtures/pool-score-cases.json` — 312 generated cases: boundary sweeps on both
  sides of every tier threshold, worst-tier-wins combinations, unknown-input cases, and a
  seeded random sweep.
- `scripts/blood/gen-pool-score-fixtures.ts` regenerates the table from the TS oracle.

### Stage 1 — the next two integer-exact families

- `native/blood/risk_kernels.blood` — the OOR cooldown ladder, the escalation counter, the
  cooldown merge (max horizon, max count, tie-keeps-existing-reason) and the consecutive-loss
  streak/trip. Fixtures: `native/blood/fixtures/cooldown-cases.json` (103 cases) from
  `engine/cooldown.ts` and `engine/pool-pnl-kill-switch.ts`.
  The streak is read out of the live detector itself (the largest threshold it still trips
  on), so the rule has one implementation in TS and one in Blood, not three.
- `native/blood/probe_kernels.blood` — the settlement dyadic probe: floor chunk, remainder,
  chunk usability and the probed-size ladder. Fixtures:
  `native/blood/fixtures/probe-cases.json` (76 cases) from
  `engine/autonomous/settlement-execution.ts`.
- `native/blood/provenance_kernels.blood` — `stats_source_measured` / `stats_source_comparable`:
  the measured-vs-modeled rule, Blood primary since Phase 4 batch 22 through
  `engine/blood-provenance-kernels.ts` (the old `engine/types.ts` helpers are retired; frozen
  expectations live in `scripts/blood/oracle-provenance.ts`). Two observations are comparable
  only when both are measured and from the same source; unknown ids fail closed. 19 fixture rows.
- Total: **510 fixture rows across four families** agreeing on every compared field, plus the
  two TUI golden frames (stage 2), and the stage-5 + F5 kernel families below (843 rows across
  seven families).

**The float boundary, found at stage 1 and deliberately not crossed.** Two kernels in the same
families are NOT ported, because the TypeScript side computes them in floating point and the
Lean twin computes them in `Nat`, so a port would have to reimplement the float path rather
than diff against it:

- `cooldown_low_yield_ms` — the fee-density interpolation. TS used to walk
  `t = (density - low) / (high - low)` through `number` and then clamp while the
  kernel divided in Nats. That deferral was resolved by F9 (integer ppm density
  - integer ms interpolation in production, `low_yield_kernels.blood` family).
- `settlement_shortfall_bps` / `settlement_shortfall_blocks` — TS derives the shortfall from
  USD floats (`settlementQuoteShortfallPct`); the Nat-cent twin models that float.

Both stay in Rust/TS. A future stage can move them only after the production path itself
becomes integer-exact (cents and bps end to end), which is a change to the money path on its
own merits, not a migration step.

### Stage 2 — the TUI renderer, cell for cell

- `native/blood/tui_frame.blood` — the dashboard frame as one pure function over the
  `prism status --json` payload, meeting the golden contract above: 30 lines at 100 columns,
  text only, no clock and no filesystem. It reproduces the header, both banner shapes, the
  summary line, the positions panel (with the `OOR` / `PENDING CLOSE` tags), the five newest
  decisions with the 12-character pool abbreviation, and the footer hint.
- `native/blood/prism_kernels.blood` gained a fifth subcommand, `tui <fixture.json> <out.txt>`:
  JSON families print one trailing newline, the frame already fills its viewport.
- **One rounding rule, both lanes.** Money and percentages round half-up over the shortest
  decimal text of the value (`fixed_abs` in the Blood renderers), not over the binary value.
  JS `toFixed` prints 2.15 as `2.1` and 2.25 as `2.3`; no second language reproduces that
  cheaply, so the TypeScript dashboard switched to the shared rule before it was retired. That
  is a deliberate display change: the `full` golden now reads `2.2%` where #826's harness
  recorded `2.1%`, and the goldens were regenerated from the TypeScript harness.
- `scripts/blood/parity.ts` diffs both frames (`full`, `empty`) line by line against
  `native/blood/golden/tui/frame-*-100x30.txt`; the CI job also regenerates the goldens from
  the TypeScript harness and fails on a diff, so the goldens cannot drift from the live
  component tree.
- Five new Blood tests (39 total): viewport fill, empty-state copy, the half-up rounding rule
  on a shared position row and summary line, the pool-name abbreviation, and a malformed
  payload rendering nothing.
- The CI install step now pins the release artifact by sha256 alongside the version: the
  installer verifies `SHA256SUMS.txt`, but that file comes from the same origin as the
  artifact, so the reviewed digest is the real pin. Bumping the version means bumping that
  digest in the same commit.

**Default renderer: Blood.** Stage 2 made `auto` the default with a Solid fallback; Stage 5
deleted that fallback, so `auto` and `blood` both select Blood (see Stage 5 below). `prism tui`
draws the dashboard with the Blood binary — the same poll, the same keys, one spawn per
refresh, the payload over a temp file and the frame written to the alternate screen.
`--renderer solid` (and any name other than `blood`/`auto`) exits 1 explaining that the Solid
dashboard was removed and naming `prism watch`; `PRISM_TUI_RENDERER` sets the same choice.
Binary resolution order, first hit wins:

1. `PRISM_BLOOD_BIN` — explicit override (absent path fails closed).
2. Bundled `lib/prism-blood-kernels` — `$PRISM_INSTALL_DIR/lib/` in an installed release, or
   `<install root>/lib/` relative to the CLI bundle. The release workflow builds the binary
   with the pinned Blood toolchain on linux-x64, linux-arm64 and darwin-arm64 (per-platform
   archive + sha256; same version and install digest as the parity job) and stages it into
   the platform bundle tarball; darwin-x64 ships unbundled.
3. `prism-blood-kernels` on `PATH`.
4. `native/blood/.out/prism-blood-kernels` — the parity build in a source checkout.

The renderer binary is a pure frame function over the `prism status --json` payload: it needs
no credentials and writes no state (it reads its input file and writes its output frame file).
With no binary present, or a binary that cannot render, the command exits 1 with an actionable
message naming the release repair (reinstall Prism / set `PRISM_BLOOD_BIN`), the source-checkout
repair (`bun run scripts/blood/parity.ts --build`), and `prism watch`.

What stage 2 did **not** do: the Blood frame is text only (no colour, no cursor placement),
which is the golden contract, and the TypeScript dashboard (then cli/tui.tsx) stayed as the
fallback renderer and golden oracle until Stage 5 deleted the Solid tree and its harness — the
goldens are now the contract.

### Stage 3 — the scan-diag report formatter

The first whole **tooling job** in Blood that is not a kernel and not the TUI: the text
report `prism scan-diag` prints.

- `cli/scan-diag.ts` builds one `ScanDiagReport` — the `--json` document — and both
  output modes are renderings of it: `--json` prints it, the human report is rendered in
  Blood from it. The `--json` payload therefore is the renderer's whole input, which is
  what makes the fixture a captured document rather than a new schema.
- `native/blood/scan_diag_frame.blood` renders that document: universe/admitted/rejected
  counts, the gate thresholds, the rejection histogram (examples cut at 78 cells), the
  admitted rows, and the #709 triage section (tier, score or `n/a`, known weight, penalty
  tags).
- **Two reproducibility fixes on the way.** TVL lost its `toLocaleString()` grouping — the
  separators changed with the operator's locale, so the output was not a function of the
  payload. And the shared half-up rounding rule moved into a small TypeScript helper, now
  that a third consumer needed it; the Blood renderers implement the same rule. That helper
  (cli/fixed.ts) and the dead backtest-summary preformatting it formatted were later deleted
  with zero rendered output change.
- Goldens: `native/blood/golden/scan-diag/frame-<fixture>.txt` (fixtures `full` and
  `empty`), gated by the `scan-diag` family in `scripts/blood/parity.ts`. They were
  originally generated from the TypeScript formatter, which has since been removed; the
  goldens are now the contract.
- `native/blood/prism_kernels.blood` gained the `scan-diag` subcommand; five new Blood tests
  (44 total) cover the empty report, the integer TVL plus half-up rounding, the triage
  section with and without a score, the 78-cell cut, and a malformed payload.

Default renderer: `prism scan-diag` renders with the Blood binary (the same resolution
order as `prism tui`). When no binary resolves or it cannot render, the command exits 1
with an actionable message naming both repair paths (release reinstall / `PRISM_BLOOD_BIN`,
or the source parity build) and the `--json` escape hatch — there is no TypeScript text
fallback. `--json` needs no binary.

### Stage 4 — the backtest summary printer

The backtest compute path logged its tables as JSON blobs interleaved with the sweep passes,
so nothing else could consume them. Stage 4 splits the two:

- `ops/backtest/summary.ts` — `BacktestSummary` (a plain document: pool header, one row per
  sweep config, bootstrap CIs, walk-forward split, stress grid) plus
  `buildBacktestSummary(poolReport)` and the Blood renderer entry. `processBacktestPool`
  logs one rendered summary instead of the scattered table/CI/walk-forward/best/stress
  lines; the `--json` document is unchanged.
- `native/blood/backtest_summary_frame.blood` renders the same document: the fixed-width
  configuration table, the CI lines, the walk-forward split and the stress grid.
- Goldens: `native/blood/golden/backtest-summary/frame-<fixture>.txt` (fixtures `full`
  and `minimal`), gated by the `backtest-summary` family in `scripts/blood/parity.ts`.
  They were originally generated from the TypeScript formatter, which has since been
  removed; the goldens are now the contract.
- `bench/e2e-backtest.test.ts` now reads the `--json` report and asserts the same seeded
  values (the seeded synthetic run still reports the same −$45.78), plus the missing-binary
  error path; the evidence assertions are unchanged apart from the money format.

Operator-visible change: the per-pool backtest output is a single readable block, money prints
as `+$12.34` / `-$4.05` (no locale grouping), counts and percentages are fixed-width.

Default renderer: the summary prints through the Blood binary (the same resolution order
as `prism tui`). When no binary resolves or it cannot render, `prism backtest` exits 1
with the same actionable message (release reinstall / `PRISM_BLOOD_BIN`, or the source
parity build) and the `--json` escape hatch — there is no TypeScript text fallback.
`--json` needs no binary.

### Stage 5 — the TypeScript fallback legs are deleted

Once Blood became the default output path for `prism scan-diag`, the `prism backtest`
summary and `prism tui`, the old TypeScript legs were removed in the same wave so the repo
cannot grow a dead dual implementation:

- Deleted `formatScanDiagText` and its `padEnd`/`padStart`/`gateLines`/`histogramLines`/
  `topLines`/`triageLines` helpers from `cli/scan-diag.ts`.
- Deleted `formatBacktestSummary` and its `padEnd`/`padStart`/`signedUsd`/`metric` helpers
  from `ops/backtest/summary.ts`.
- Deleted the two TS-oracle golden generator scripts (scan-diag-frame and
  backtest-summary-frame under scripts/blood/) plus the two TS-oracle golden tests
  (scan-diag-golden and backtest-summary-golden under bench/).
- Kept `ScanDiagReport` and `BacktestSummary` as the documents both output modes share,
  and kept the golden frames under `native/blood/golden/` as the pinned contracts.
- The shared resolver in `engine/blood-binary.ts` (moved down from the CLI layer,
  since `engine/companion-cards.ts` and the bot router use it too) now fails honestly
  (`requireBloodFrame`)
  when the binary is missing or cannot render; release users are told to reinstall
  Prism (or set `PRISM_BLOOD_BIN`), source checkouts to run
  `bun run scripts/blood/parity.ts --build`, and both are pointed at `--json`.
- Deleted the Solid dashboard component tree from the TUI module (then cli/tui.tsx; the
  poll, keys, spawn and alternate-screen handling stay in `cli/tui.ts`). Deleted the Solid
  golden harness (scripts/blood/tui-frame.tsx) and the Solid-oracle test
  (bench/tui-golden.test.ts); the
  golden frames under `native/blood/golden/tui/` stay as frozen contracts and the `tui`
  family in `scripts/blood/parity.ts` still diffs them.
- `prism tui` fails honestly on the same terms as the other two renderers: with no Blood
  binary, or a binary that cannot render, it exits 1 naming the release repair (reinstall
  Prism / set `PRISM_BLOOD_BIN`), the source-checkout repair
  (`bun run scripts/blood/parity.ts --build`), and `prism watch`. `--renderer solid` (or any
  name other than `blood`/`auto`) exits 1 saying the Solid dashboard was removed.
- Removed the now-unused Solid stack from the root project (`@opentui/core`,
  `@opentui/solid`, `solid-js`), the `tsconfig.cli.json` JSX runtime config, and the OpenTUI
  bundle/external allowances in `tsdown.cli.config.ts`, `scripts/compile-binary.ts`,
  `scripts/bundle-import-guard.ts`, `scripts/build-bundle.ts` and `scripts/check-toolchain.ts`.
  The separate `packages/opencode-prism` plugin keeps its own Solid dependencies.

### Stage 4b — the forensics report renderer (W3)

`prism forensics` was the last text report still formatted in TypeScript:

- `cli/forensics.ts` keeps the read-only report readers (`readForensicsReport`,
  `readHoldBucketReport`) and the unchanged `--json` payload, and builds one forensics
  document (`buildForensicsDocument` — the report plus `holdBuckets`,
  `marketStage`, `syntheticSettlements`, `dbPath` and `top`) as the renderer's whole input.
- `native/blood/forensics_frame.blood` renders that document: the rule-attribution table,
  the pool table, rejected decisions, attribution/quarantine/realized notes, the hold-bucket
  rows and totals (USD + SOL), the market-stage attribution rows, and the synthetic
  settlement recovery section. Cells clip with
  `~` at their column width like the retired TypeScript formatter.
- Goldens: `native/blood/golden/forensics/frame-<fixture>.txt` (fixtures `full` and
  `empty`), gated by the `forensics` family in `scripts/blood/parity.ts`. They were captured
  from the TypeScript formatter before its helpers were deleted; the goldens are now the
  contract.
- `native/blood/prism_kernels.blood` gained the `forensics` subcommand; five new Blood tests
  cover the empty report, full/top slicing and cell formatting, the `~` clip, the synthetic
  settlement section, and a malformed payload.
- `renderForensicsReport` renders through the shared Blood binary resolver; with no binary or
  a binary that cannot render, the text mode exits 1 with an actionable message pointing at
  `--json` (which needs no binary).

### Stage 4c — the audit-replay report renderer (W5)

`prism audit-replay` was the last text report still formatted in TypeScript:

- `cli/audit-replay.ts` keeps the read-only observation reader (`readObservations`) and the
  unchanged `--json` payload (`AuditReplayOutput`), and renders the human report through the
  shared Blood binary resolver (`renderAuditReplayReport`). The TypeScript formatter
  (`formatAuditReplayHuman`) and its `pct`/`money`/`ratio` helpers were deleted.
- `native/blood/audit_replay_frame.blood` renders that document: the title/separator, parity
  banner, database path with the `(missing)` marker, lookback window plus live/paper cohort
  counts, the live/paper cohort lines (signed money, win rate, PF), fee-overestimation and
  exit-shortfall bias, the win-rate and profit-factor gaps, and the optional notes list.
  Money prints `-$x.xx`, percentages carry an explicit `+` when non-negative, and rounding
  follows the shared half-up rule.
- Goldens: `native/blood/golden/audit-replay/frame-<fixture>.txt` (fixtures `full` and
  `empty`), gated by the `audit-replay` family in `scripts/blood/parity.ts`. They were
  captured from the TypeScript formatter before it was deleted; the goldens are now the
  contract.
- `native/blood/prism_kernels.blood` gained the `audit-replay` subcommand; five new Blood
  tests cover the empty/missing-database report and notes list, the full formatting path,
  fractional lookback days, negative gaps, and a malformed payload.
- `renderAuditReplayReport` renders through the shared Blood binary resolver; with no binary
  or a binary that cannot render, the text mode exits 1 with an actionable message pointing
  at `--json` (which needs no binary).

### Stage 4d — the venue paper-book report renderers (W6)

`prism dlmm-pro-paper status|list|history`, `prism orca-paper` and `prism raydium-paper`
shared one text layout in TypeScript (title, summary line, open position blocks, closed
rows); the three formatters were ported to one Blood frame and deleted:

- `cli/lib/venue-paper-render.ts` builds the venue-paper document — `venue` title (`DLMM
  Pro`, `Orca`, `Raydium`), `kind` (`summary`, `list`, `history`), the book summary and the
  raw rows — and renders it through the shared Blood binary resolver. The TypeScript
  formatters (`formatDlmmProSummaryText`, `formatOrcaSummaryText`, `formatSummaryText`) and
  their private `formatUsd`/`formatPct`/`formatPrice`/`sanitizeText`/row helpers were
  deleted; `--json` is unchanged and needs no binary.
- `native/blood/venue_paper_frame.blood` renders that document: the venue title, summary
  line, open position blocks (`id`/deposited/value/fees/equity/entryAPR plus
  range/entry/opened), closed rows (`reason`/closed/id), newest-first closed ordering with
  the summary's recent-10 slice and the full history list, C0/DEL sanitization, UTC ISO-8601
  timestamps, `en-US` thousands-grouped USD at ≤2 decimals, half-up percentages, and
  prices with ≤8 significant digits or six-decimal exponential form outside `[1e-4, 1e9)`.
- Goldens: `native/blood/golden/venue-paper/frame-<fixture>.txt` (fixtures `full`, `empty`,
  `dlmm-pro-list`, `dlmm-pro-history`, `orca-summary`, `raydium-summary`), gated by the
  `venue-paper` family in `scripts/blood/parity.ts`. They were captured from the existing
  TypeScript formatters before deletion; the goldens are now the contract.
- `native/blood/prism_kernels.blood` gained the `venue-paper` subcommand; six new Blood tests
  cover the empty summary, USD/price/timestamp/control-byte formatting, half-up rounding and
  large/tiny prices, closed ordering with the recent-10 slice, list/history filtering, and a
  malformed payload.
- The three CLIs render through the shared resolver; with no binary or a binary that cannot
  render, the text mode exits 1 with an actionable message pointing at `--json` (which needs
  no binary).

### Stage 4e — the report renderer (W7)

`prism report` was the last whole profitability report formatted in TypeScript (the text
helpers in `cli/report.ts` plus `formatLpScoreSnapshotComparisons` in
`engine/lp-score-calibration.ts`); the formatter stack was ported to one Blood frame and
deleted:

- `cli/report.ts` keeps `loadReport`, the JSON envelope validation, `--card`/`--fabriq-snapshot`
  and the `--charts` tip, and exports `renderReportText(report, options, env)` which sends the
  wrapper document `{ report, charts }` through the shared Blood binary resolver. The ~500
  lines of `formatUsd`/`formatSol`/`formatPct`/markout/capital/LP/lever/snapshot-comparison/
  cohort/chart/timeline/deploy-epoch/economic/Meteora formatters were deleted; `--json`,
  `--card -` and a missing snapshot fixture still need no binary.
- `native/blood/report_frame.blood` renders the wrapper document: title with UTC ISO-8601
  `generatedAtMs` (or `unknown` outside `±8.64e15`), markouts + omitted-pool coverage,
  capital-time, the LP score diagnostic + trailing 7d/30d windows + active scope + Fabriq
  policy note, lever sensitivity + ranked backlog (6-item slice), external snapshot
  comparisons, range-width and ticket-size cohorts, economic accounting, the fixed-key-order
  quarantine counts (`tx_history_backfill`, `empty_reap`, `zero_fill_unverified`,
  `zero_deposit`), deploy epochs (release label, delta, regression warning), the strategy
  timeline (change events, 10-change slice, config epochs), the optional `--charts` block
  (sparkline, heatmap, position range bars) and Meteora gross history. Integer civil-date
  arithmetic formats signed epoch milliseconds (`?` for null/non-finite) including
  zero/pre-1970 instants.
- Goldens: `native/blood/golden/report/frame-<fixture>.txt` (fixtures `full` with
  `charts:true` covering every section and `minimal` with `charts:false`, null/missing fields
  and pre-1970 ISO output), gated by the `report` family in `scripts/blood/parity.ts`. They
  were captured from the TypeScript formatter before it was deleted; the goldens are now the
  contract.
- `native/blood/prism_kernels.blood` gained the `report` subcommand; six new Blood tests
  cover the empty/unknown report, the charts toggle, full section formatting and fixed
  quarantine key order, snapshot-comparison lines, ISO timestamps (zero/negative/pre-1970)
  and a malformed payload.
- `renderReportText` renders through the shared resolver; with no binary or a binary that
  cannot render, the text mode exits 1 with an actionable message pointing at
  `prism report --json` (which needs no binary).

### Kernel lane widening — integer-exact families

The next slice of the kernel lane ports only kernels whose TypeScript production path is
already integer-exact. Four candidates named in the ledger were checked against that rule;
two were ported and two (with the float-bound half of a third) stay in TS.

- `native/blood/shortfall_kernels.blood` — the settlement sale-impact guard
  `settlement_shortfall_blocks`/`max_bps * spot < (spot - quoted) * 10000` over integer USD
  in 1e-12 USD units. TS became integer-exact in #831 and the TypeScript
  `settlementShortfallBlocks` predicate was retired when the kernel became primary in Phase 4
  batch 9 (the committed fixture is the frozen oracle); the Lean twin is
  `settlement_shortfall_blocks` in `Kernels.lean`. Fixtures:
  `native/blood/fixtures/settlement-shortfall-cases.json` (66 cases, including the 2026-12-14
  WEIGHTS 15.7% field vector, the exact-cap boundary from both sides, premiums, and
  unpriceable legs) from `scripts/blood/gen-shortfall-fixtures.ts`.
- `native/blood/volume_auth_kernels.blood` — the volume-authenticity floor
  `volume_auth_meets_floor` (inclusive ENTER floor) and `volume_auth_fires` (strict
  exit/pre-filter gate) over the integer milli score and the TS-quantized integer milli
  floor (`volumeAuthFloorMilli` projection; the predicate helpers were retired to the
  Blood kernel in phase 4 batch 2). TS became integer-exact in #831's follow-up slice (F6):
  `checkVolumeAuthenticity` returns `scoreMilli`, `PoolMetrics`/the live frame carry it,
  and the ENTER/exit/pre-filter gates compare it without dividing. The Lean twin is the
  volume leg of `candidate_gates` and `volume_auth_fires` in `Kernels.lean`. Fixtures:
  `native/blood/fixtures/volume-auth-cases.json` (258 cases, including floor boundary
  deltas, off-grid thresholds, reachable score tiers, pool-derived scores and unmeasured
  fail-closed rows) from `scripts/blood/gen-volume-auth-fixtures.ts`.
- `native/blood/epoch_kernels.blood` — the integer-exact comparator layer of the epoch
  regression surfaces: half-open epoch window membership, the config epoch bucket, candidate
  precedence (flagged first, then newest start, ties keep input order), the lookback start,
  and the priced-close sample gate. Blood primary since Phase 4 batch 22 through
  `engine/blood-epoch-kernels.ts` (the old comparator helpers are retired; frozen expectations
  live in `scripts/blood/oracle-epoch.ts`); the kernel sorts the config starts the way
  `appliedConfigEvents` does before picking the second-newest. Fixtures:
  `native/blood/fixtures/epoch-cases.json` from `scripts/blood/gen-epoch-fixtures.ts`. No Lean
  twin exists for this family.
- `native/blood/exit_impact_kernels.blood` — the exit-impact entry gate
  (`exit_impact_blocks`, the same cross-multiplied inequality as the Lean twin) over
  integer USD in 1e-12 USD units, Blood primary since Phase 4 batch 19. The live path calls
  `exit_impact_blocks_units`, the same cross-multiplied inequality at the production cap
  scale of 1e-7 fraction units (`cap_units = bps × 1000`, so fractional-basis-point
  `EXIT_IMPACT_MAX_PCT` ceilings keep their exact boundary) evaluated overflow-free across
  the whole u64 leg domain; `engine/exit-impact.ts` keeps only the 1e-12 USD quantization
  (`exitImpactLegsFixedUsd`) and dispatches the comparison through the shared primary batch
  path (`engine/blood-exit-impact-kernels.ts`). The retired TS guard
  (`exceedsExitImpactFixedUsd`/`blocksAtFixedUsd`) lives on as the frozen
  `scripts/blood/oracle-exit-impact.ts` oracle. The float
  `computeExitImpactPct`/`exceedsExitImpactPct` stay for display and the Lean parity test,
  `effectiveEntrySwapCostPct` stays a TS float projection for the entry economic gates,
  and quote failures/unpriceable legs still fail open while an unavailable kernel fails
  closed (skip the ENTER). Fixtures:
  `native/blood/fixtures/exit-impact-cases.json` (226 cases, including the 2026-12-14
  WEIGHTS 15.7% field vector, the exact-cap boundary one 1e-12 USD unit from both sides,
  prefixes, premiums, quoted zero, and unpriceable legs) from
  `scripts/blood/gen-exit-impact-fixtures.ts`.
- `native/blood/fee_il_kernels.blood` — the fee/IL integer decision kernel (money-float audit
  F1; Blood primary in Phase 4 batch 18): the EXIT floor (0.5), the `[fee-il-gate]` ENTER
  floor and the ×1.5 candidate leg over the fixed-point model (`engine/fee-il-model.ts`
  projection; frozen oracle `scripts/blood/oracle-fee-il.ts`, replay copy
  `scripts/blood/oracle-replay-fee-il.ts`). Inputs are integer micro-USD fees/TVL
  (the F8 `engine/fixed-usd.ts` contract; the former nano-USD scale left the JSON-safe
  integer grid above ~$9.007M of TVL and silently blinded the fee/IL EXIT), pico price
  ratio, ppb concentration/thresholds; the comparison is an exact integer
  cross-multiply after squaring the IL into `(r−1)²/((1+r)(1+√r)²)` (no `sqrt` approximation on
  the decision path). The model quantizes at the ingestion edge and agrees with the float
  projection outside a ≤ ~1e-7 relative boundary band (see `docs/money-float-audit.md` §4b). The kernel tests replay the Lean `fee_exit_fires`
  flag laws (`modeled_never_forces_exit`, `fee_exit_requires_bin_known`) plus the strict
  boundary/cap semantics and a deep-pool micro-USD domain pin. Fixtures:
  `native/blood/fixtures/fee-il-cases.json` (253 cases, including exact transition sweeps
  around 0.5 / `minFeeIlRatio` / ×1.5, the full flag matrix, the bin-step fallback, a
  seeded sweep across $1K–$1B TVL, and cutoff rows on both sides of the former ~$9.007M
  nano ceiling plus $50M/$500M/$1B) from `scripts/blood/gen-fee-il-fixtures.ts`.
  **Domain policy:** a model still outside the micro-USD grid is a deterministic domain
  rejection, not an outage — the EXIT gate fires (never silently degrades an active
  position to "no exit"), the ENTER floor and candidate leg fail closed, and every
  rejection increments the per-family `domainRejections` soak counter
  (`/v1/capabilities` → `bloodKernel.families["fee-il"]`) with an explicit warning.
  The EXIT decision carries the rejection provenance, so the audit reason names the
  numeric-grid domain rejection and protective EXIT instead of claiming a measured
  ratio below 0.5 (which can be false off-grid). A transiently unavailable worker or
  a missing legacy model keeps the fail-safe EXIT policy (no exit).
- `native/blood/bin_utilization_kernels.blood` — the bin-utilization cross-multiplied
  compares (money-float audit F7): `bin_util_below` (strict pre-filter reject) and
  `bin_util_above` (strict candidate floor) over the integer stocked-bin count, bin-array
  length and integer-bps threshold (`binUtilizationThresholdBps` projection in
  `engine/bin-utilization.ts`; the predicate helpers were retired to the Blood kernel in
  phase 4 batch 2). TS became integer-exact:
  `PoolMetrics` carries `binUtilizationActive` / `binUtilizationTotal`, and the pre-filter,
  candidate gate and screener cross-multiply the counts instead of dividing; unknown
  provenance (no stocked bins / reserves unknown) still skips the pre-filter and fails ENTER
  closed, and replay capture overrides without counts keep the legacy float fallback. The
  Lean twin is the bin leg of `candidate_gates` (`bin_known && 400 < bin_util_milli`).
  Fixtures: `native/blood/fixtures/bin-utilization-cases.json` (544 cases, including zero
  total, zero active, full utilization, exact bps boundaries, off-grid threshold rounding,
  pool-derived counts and a seeded sweep) from
  `scripts/blood/gen-bin-utilization-fixtures.ts`. Seeded equivalence sweep:
  `bench/bin-utilization-exact.test.ts` (exhaustive count pairs for `total ≤ 120` across 13
  bps-grid thresholds plus 20k seeded pairs across totals up to 100k; bps-grid thresholds
  exact, off-grid thresholds round to the nearest bp with differences only inside the
  ≤0.5 bp band).
- `native/blood/tvl_threshold_kernels.blood` — the TVL threshold compares (money-float audit
  F8) over the shared micro-USD ingestion contract (`engine/fixed-usd.ts`): `below_floor`
  (pre-filter + market-gate TVL floor), `above_multiple` (candidate `2 ×` floor),
  `share_below` / `share_above` (hot-window `entry / sharePct` bounds, cross-multiplied
  without u64 overflow onto integer-ppm shares) and `depth_band_empty`. TS quantizes provider
  TVL once at ingestion (`PoolState.tvlUsdMicro` / `DiscoveredPool.tvlUsdMicro`) and the
  pre-filter, candidate gate, hot-window depth band and market gate compare integers; the
  float `tvlUsd` stays for display. The Lean twins are the `candidate_gates` TVL leg
  (`min_tvl_usd * 2 < tvl_usd`) and `hot_window_depth_band_empty`, whose laws are replayed in
  `native/blood/kernel_tests.blood`. Fixtures:
  `native/blood/fixtures/tvl-threshold-cases.json` (368 cases, including floor/2× floor and
  hot-window share boundaries ±1 micro-USD, the double-rounding floor2 boundary, the Lean
  vectors, provider-float quirks and a seeded sweep) from
  `scripts/blood/gen-tvl-threshold-fixtures.ts`. The candidate threshold is the once-quantized
  `2 × floor` product (`floor2_micro`, TS `usdToMicroUsdScaled`), matching TS's single rounding. Seeded equivalence sweep:
  `bench/fixed-usd.test.ts` (20k pre-filter, 20k candidate, 12k hot-window and 4k market-gate
  integer-vs-float comparisons across 1e-3 .. 1e9 USD; differences only inside the
  half-micro-USD quantization band).

**Rejected under the float rule (stays in TS/Rust):**

- **Effective min-ticket minimum** (`effectiveEntryMinTicketUsd` / `dynamicMinEntrySizeUsd` in
  `engine/entry-sizing.ts`): computes `equityUsd * minEntrySizePct` over USD `number`s and a
  fractional pct; the Lean twin `dynamic_min_ticket_cents` takes cents and basis points, so a
  port would have to quantize production's operands first and stop comparing the numbers
  production compares.
- **Entry-size clamps** (`applyEntryPercentageCeiling` in `engine/cycle/program-policy.ts`,
  `dynamicMaxEntrySizeUsd` in `engine/entry-sizing.ts`, and the `MAX_TICKET_ABSOLUTE_USD`
  clamp that flows through them): same USD-float percentage arithmetic; the Lean twins
  `cap_entry_size_pct_c` / `dynamic_max_ticket_cents` are cents/bps kernels.
- **Epoch-regression metric gate** (`evaluateEpochRegression` in `engine/deploy-epochs.ts`):
  `winRatePct = wins / pricedTrades * 100` and `netRealizedPnlUsd` (a `REAL` ledger sum) are
  JavaScript floats and `pnlDropRelative` is `0.5`; its integer-exact comparator layer is the
  `epoch` family above.

The negative controls for the new families pass: mutating the shortfall cap constant
(`10_000` → `9_000`) turns the gate red on 3 of 66 rows; mutating the epoch window end from
exclusive to inclusive turns it red on 1 of 41 rows; dropping the applied-starts sort turns
it red on 4 of 41 rows. For `volume-auth`, mutating the inclusive floor into a strict one in
`volume_auth_meets_floor` turns the gate red on every measured score at the floor. Mutating
the exit-impact cap constant (`10_000` → `9_000`) turns the gate red on 12 of 226 rows.
Mutating the fee/IL exit floor (`500_000_000` → `400_000_000` ppb) turns the gate red on 3 of
253 rows, and dropping the fee/IL `fees_measured` veto turns it red on 21 of 253 rows.
Mutating the bin-utilization strict candidate compare (`>` → `>=`) turns the gate red on 75 of
544 rows. Mutating the tvl-threshold candidate compare (`>` → `>=`) turns the gate red on 15 of
368 rows. All revert to green.

### F9 — low-yield fee-density cooldown family

The stage-1 deferral (`cooldown_low_yield_ms`) is resolved now that the TS path is
integer-exact:

- `engine/cooldown.ts` quantizes the datapi density at the derive point to **integer ppm**
  (`feeDensityPpmPerDay`: 1 ppm = 1e-6 fee/TVL per day; `resolveFeeDensityPpmPerDay` in
  `engine/cycle/program-policy.ts`) and interpolates in integer milliseconds with BigInt
  cross-multiplication and floor division (`ceiling - floor((density - low) * (ceiling - floor)
  / (high - low))`). Unknown/unmeasured density and non-datapi provenance stay fail-closed to
  the static duration. The seeded equivalence sweep in `bench/cooldown-density.test.ts`
  compares the integer decision against the legacy float formula over >6,000 exact density
  points per config set and 6,000 arbitrary fees/TVL inputs; the only divergences are the
  fractional-ms ceiling (difference < 1 ms) and IEEE-754 whole-ms boundary roundoff, bounded
  and documented there.
- `native/blood/low_yield_kernels.blood` — the Blood port of `cooldown_low_yield_ms`
  (family `low-yield`), matching the Lean twin in `native/lean/PrismFormal/Kernels.lean`.
  Fixtures: `native/blood/fixtures/low-yield-cooldown-cases.json` (530 cases: Lean concrete
  vectors, clamp edges ±1 ppm, static fallbacks, non-divisible spans and a seeded sweep) from
  `scripts/blood/gen-low-yield-cooldown-fixtures.ts`; the parity entry is the `low-yield`
  family in `scripts/blood/parity.ts` and the Lean laws are replayed as Blood tests in
  `native/blood/kernel_tests.blood` (7 new tests, 69 total).
- Negative control: mutating the low band edge by 1 ppm (`density <= low` →
  `density <= low + 1`) turns the gate red on 8 of 530 rows; reverting returns green.

Measured on this box after the F9 widening: **1,629 fixture rows across nine kernel families**
(312 + 103 + 530 + 76 + 19 + 66 + 41 + 256 + 226) plus the three frame families; `blood test`
78 tests passed, `blood lint` 0 findings; parity run ≈0.5 s wall including the build check.

### Capital-protection exit kernels (F2, F3)

The two capital-protection EXIT comparisons moved to integers first and then to Blood
(docs/money-float-audit.md §4):

- `engine/capital-exit-guards.ts` — the stop-loss and trailing-drawdown projection legs
  (USD readings quantized once into 1e-12-USD integer units, thresholds into integer bps).
  The decision predicates (`stopLossBreached`, `trailingDrawdownBreached`) retired from
  production in Phase 4 batch 17 when the `capital` family became Blood primary; the
  synchronous offline replay oracle lives in `scripts/blood/oracle-replay-capital-exit.ts`. Short-circuit
  semantics are unchanged (missing/non-positive deposit is blind; a missing peak falls
  back to the deposit; a non-positive peak reads zero drawdown). The float ratio is kept
  for display only.
- `native/blood/capital_kernels.blood` — `stop_loss_breached` and
  `trailing_drawdown_breached`, using a 10000-split multiply that stays exact across the full
  u64 range (the cross-product overflows a naïve u64 on a $10,000 ticket at 1e-12 USD units).
  No Lean twin exists for these two comparisons.
- Fixtures: `native/blood/fixtures/capital-exit-cases.json` (324 cases from
  `scripts/blood/gen-capital-fixtures.ts`, covering the exact threshold from both sides,
  fractional remainders mod 10000, missing/non-positive peaks, zero thresholds, gains, and a
  $10,000 boundary in the property tests).
- Equivalence sweeps: `bench/capital-exit-guards.test.ts` — 6000 seeded stop-loss points and
  6000 seeded trailing points (including persisted `REAL` peaks) plus 2000 equity-stock cases;
  float and integer agree outside the 1e-12 USD quantization grain, and the three deliberate
  differences (non-finite readings fail closed, sub-bps thresholds round to the nearest bps,
  sub-half-unit deposits are blind) are pinned explicitly.
- Negative controls: flipping the remainder comparison to `>=` turns 4 of 324 rows red;
  changing the bps split divisor to 9000 turns 97 of 324 rows red. Both revert to green.

Measured after the capital-protection addition: **1,953 fixture rows across ten kernel
families** (1,629 + 324) plus the three frame families; `blood test` 90 tests passed,
`blood lint` 0 findings.

### Normal-lane 1h fee-decay EXIT kernels (#575)

- `engine/fee-decay-exit.ts` — host projections only: measured datapi 1h fees
  USD (`feeTvlRatio1h / 100 × tvlUsd`), the normal-lane mode predicate and the
  human-readable `[fee-decay]` reasoning. The live decision predicate and peak
  update are Blood primary (`engine/cycle/fee-decay-kernels.ts`); the retired
  synchronous replay copy (`replayFeeDecayFires` / `replayUpdateFeeDecayPeak`)
  lives in `scripts/blood/oracle-replay-fee-decay.ts` for the offline replay core and
  backtest simulator.
- `native/blood/fee_decay_kernels.blood` — `fee_decay_peak` (measured cents
  raise the peak monotonically, unmeasured preserves it) and `fee_decay_fires`
  (enabled, normal lane, measured, minimum age, strictly positive peak, no
  hold-bias suppression for in-range non-underwater positions, and strict
  `current_cents × 10000 < peak_cents × decay_bps` with a 64×64 → 128-bit split
  so no intermediate u64 overflow can flip a decision). Lean twins:
  `fee_decay_peak` / `fee_decay_fires` in
  `native/lean/PrismFormal/Kernels.lean` with the laws in `Laws.lean`.
- Fixtures: `native/blood/fixtures/fee-decay-cases.json` (295 cases from
  `scripts/blood/gen-fee-decay-fixtures.ts`: the Lean pins, gate/hold-bias/age
  matrices, threshold boundaries ±1 cent, off-grid fractional boundaries and a
  seeded 160-row sweep). Parity: `scripts/blood/parity-fee-decay.ts` (frozen
  expected columns from `scripts/blood/oracle-fee-decay.ts`). Lean parity:
  every fixture row replays against the compiled Lean kernels in
  `bench/lean-parity.test.ts`; `native/blood/kernel_tests.blood` replays the
  named laws and the complete gate conjunction. Negative control: relaxing the
  strict threshold to `<=` (or dropping the hold-bias gate) turns the gate red
  on fixture rows; reverting returns green.

### Positive-PnL-floored trailing take-profit kernels

- `engine/blood-trailing-tp-kernels.ts` — the live `evaluateTrailingTakeProfit`
  predicate (opt-in `TRAILING_TP_ACTIVATION_PCT` + `TRAILING_TP_DROP_PCT`,
  called by the cycle exit evaluation and the 30 s position-risk watchdog) now
  dispatches the `trailing-tp` family through the shared primary batch path
  with no TypeScript twin. The host quantizes the float USD inputs at the edge
  to integer micro-USD (`depositedUsd`, `currentEquityUsd`, `peakEquityUsd`,
  `minNetUsd` → 1e-6-USD units, preserving fractional-cent thresholds) and the
  fractions to basis points (activation rounds up, drop rounds down, so
  configuration-valid bands stay active; hard floor = 10 bps), and keeps only
  the display P&L fields and the `[trailing-tp]` reasoning string. Failure
  policy: fail SAFE (no EXIT) on worker absence, crash/timeout, malformed
  response, an invalid trail band or an out-of-grid projection; after a worker
  timeout a 60 s shared cooldown skips trailing-TP dispatch so repeated hangs
  cannot delay later positions' protective checks. The mirrored TypeScript
  predicate is deleted.
- `native/blood/trailing_tp_kernels.blood` — `trailing_tp_armed` (the
  effective peak, current or persisted peak equity, reaches `activation_bps`
  over the deposited basis) and `trailing_tp_fires` (usable basis, known net
  floor, valid band `0 < drop_bps < activation_bps`, armed peak, current
  equity at or above the 10 bps profit floor, retraced to
  `max(floor, peak_pnl − drop)` with equality firing, and net PnL cents at or
  above `min_net_cents`). All threshold comparisons are integer cross-products
  with a 64×64 → 128-bit split. Lean twins: `trailing_tp_armed` /
  `trailing_tp_fires` in `native/lean/PrismFormal/Kernels.lean` (laws in
  `Laws.lean`, probes in `native/lean/Main.lean`).
- Fixtures: `native/blood/fixtures/trailing-tp-cases.json` (426 cases from
  `scripts/blood/gen-trailing-tp-fixtures.ts`: the Lean pins, gate/band
  matrix, activation and trail-trigger boundaries ±1 cent, profit-floor
  boundaries, min-net boundaries and a seeded 160-row sweep). Parity:
  `scripts/blood/parity-trailing-tp.ts` (frozen expected columns from
  `scripts/blood/oracle-trailing-tp.ts`). Lean parity: every fixture row
  replays against the compiled Lean kernels in `bench/lean-parity.test.ts`;
  `native/blood/kernel_tests.blood` replays the named laws, the complete gate
  conjunction and a randomized sweep.
### Launch-mode exit kernels (launch-exit family)

- `engine/blood-launch-exit-kernels.ts` — the live `launchPositionExit`
  predicate now dispatches the `launch-exit` family through the shared primary
  batch path with no TypeScript twin. Five independent rules evaluated in
  priority order by the kernel, first hit wins: timebox > volume-decay >
  drawdown > fee-il > stale-no-fee. The live launch exit path
  (`launchExitEvaluation` in `engine/cycle/live-exit-evaluation.ts`)
  quantizes float USD to integer cents, percentages to basis points and
  timestamps/durations to integer milliseconds at the edge (hours rounded up
  with a float epsilon so the timebox boundary is exact; fractional minutes
  are out of grid) and keeps only the dust-fee freshness gate and the
  human-readable `[launch-...]` reasoning as host projections. Failure policy:
  fail SAFE (no EXIT, gate inert) on worker absence, crash/timeout, malformed
  response or an out-of-grid projection. The five mirrored TypeScript
  predicates (`isTimeboxExpired`, `hasVolumeDecayed`, `hasDrawdownHit`,
  `hasFreshDustFees`, `hasStaleNoFeeExit`) and the synchronous
  `launchPositionExit` are deleted from `engine/launch-position.ts`, which
  keeps the entry sizing, mint-authority runner cap, scale-in helpers and
  runner identity.
- `native/blood/launch_exit_kernels.blood` — integer cents/bps/ms kernel with
  reason codes `0 = none, 1 = timebox, 2 = volume-decay, 3 = drawdown,
  4 = fee-il, 5 = stale-no-fee`. Subpredicates match the TS predicates:
  timebox at exact elapsed ms (clock-before-open quiet); volume-decay strict
  `current_cents × 10000 < peak_cents × decay_bps`; drawdown inclusive
  `current_cents × 10000 ≤ peak_cents × (10000 − drawdown_bps)` (zero
  disabled, >10000 bps fails closed); fee-il verdict pass-through; stale
  no-fee at the dust floor (≤ 1 cent) and whole-minute threshold with fresh,
  known fees only. Cross-products use a 64×64 → 128-bit split. Lean twins:
  `launch_timebox_fires`, `launch_volume_decay_fires`,
  `launch_drawdown_fires`, `launch_stale_no_fee_fires` and
  `launch_exit_reason` in `native/lean/PrismFormal/Kernels.lean` with the
  laws in `Laws.lean`.
- Fixtures: `native/blood/fixtures/launch-exit-cases.json` (352 cases from
  `scripts/blood/gen-launch-exit-fixtures.ts`: Lean pins, rule-priority
  cascades, timebox/volume-decay/drawdown/stale boundary matrices, ±1
  cent/ms edges, 128-bit overflow guards and a seeded 160-row sweep).
  Parity: `scripts/blood/parity-launch-exit.ts` (frozen expected columns
  from `scripts/blood/oracle-launch-exit.ts`). Lean parity: every fixture row
  replays against the compiled Lean kernel in `bench/lean-parity.test.ts`;
  `native/blood/kernel_tests.blood` replays the named laws, the priority
  chain and a seeded first-hit-wins check.

After the fee/IL addition (F1): **2,194 fixture rows across eleven kernel families**
(1,953 + 241) plus the three frame families; `blood test` 96 tests pass, `blood lint` 0
findings.

After the bin-utilization addition (F7): **2,738 fixture rows across twelve kernel families**
(2,194 + 544) plus the three frame families; `blood test` 100 tests pass, `blood lint` 0
findings.

After the tvl-threshold addition (F8): **3,106 fixture rows across thirteen kernel families**
(2,738 + 368) plus the three frame families; `blood test` 104 tests pass, `blood lint` 0
findings.

After the ticket-sizing addition (F10): **3,985 fixture rows across fourteen kernel families**
(3,106 + 879) plus the three frame families; `blood test` 107 tests pass, `blood lint` 0
findings. The `ticket-sizing` family ports the Lean `min_ticket_blocks`,
`dynamic_min_ticket_cents`, `dynamic_max_ticket_cents` and `cap_entry_size_pct_c` laws over
micro-USD + integer-ppm percentages (`native/blood/ticket_sizing_kernels.blood`, fixtures from
`scripts/blood/gen-ticket-sizing-fixtures.ts`), matching `belowEffectiveMinTicket`,
`applyEntryPercentageCeiling`, `dynamicMaxEntrySizeUsd` and `dynamicLaneMaxUsd`; the negative
control (inclusive fixed-floor compare) turns 134 of 879 rows red.

After the market-gate addition (F12): **5,018 fixture rows across fifteen kernel families**
(3,985 + 1,033) plus the three frame families; `blood test` 110 tests pass, `blood lint` 0
findings. The `market-gate` family ports the fee-APR and turnover strict cross-multiplies over
micro-USD operands and integer-ppm thresholds (`native/blood/market_gate_kernels.blood`,
fixtures from `scripts/blood/gen-market-gate-fixtures.ts`), matching
`feeAprBelowFloorMicro`, `turnoverBelowFloorMicro` and `turnoverAboveCeilingMicro` (moved in
phase 4 batch 5 to the frozen parity oracle `scripts/blood/oracle-market-gate.ts`; no Lean twin
exists for these compares); the negative control
(inclusive fee-APR floor compare) turns 8 of 1,033 rows red, and the inclusive turnover
floor/ceiling controls each turn 45 rows red.

After the wallet-reserve addition (F11): **6,255 fixture rows across sixteen kernel families**
(5,018 + 1,237) plus the three frame families; `blood test` 116 tests pass, `blood lint` 0
findings. The `wallet-reserve` family ports the drawdown cross-multiply, the per-pool allocation
cap/headroom/within-cap compares and the Lean `alloc_headroom_c`, `alloc_approved_c`,
`alloc_adjusted_c`, `size_gate_c` and `size_gate_adjusted_c` gates over micro-USD +
integer-ppm thresholds, plus the exact lamport ceiling and `estimateEntrySolLamports` shape
(`native/blood/wallet_reserve_kernels.blood`, fixtures from
`scripts/blood/gen-wallet-reserve-fixtures.ts`), matching `portfolioDrawdownExceeded`,
`allocationCapUsd`, `allocationHeadroomUsd`, `withinAllocationCap`, `usdToLamports` and
`estimateEntrySolLamports`; the negative controls (inclusive boundary compare, floored lamport
ceiling, dropped wSOL wrap buffer) turn 858, 278 and 1,012 of 1,237 rows red.

After the forensics frame addition (W3): **6,255 fixture rows across sixteen kernel families**
plus the four frame families; `blood test` 121 tests pass, `blood lint` 0 findings. The
`forensics` frame ports the `prism forensics` text report (`native/blood/forensics_frame.blood`)
from the forensics document, covering rule attribution, pools, rejected decisions,
quarantine/realized notes, hold buckets and synthetic settlement recovery; the goldens are
`native/blood/golden/forensics/frame-<fixture>.txt` (fixtures `full` and `empty`) and
`prism forensics --json` is unchanged and needs no binary.

After the entry-band addition (W4): **7,530 fixture rows across seventeen kernel families**
(6,255 + 1,275) plus the four frame families; `blood test` 129 tests pass, `blood lint` 0
findings. The `entry-band` family ports the below-market entry-band margin contract
(`native/blood/entry_band_kernels.blood`): `min_dip_offset_bins`, `fits_below_market_band`,
`guard_below_market_bins`, `guard_accepts_below_market_band` and
`clamp_dip_offset_to_guard`, matching `minDipOffsetBins`, `fitsBelowMarketBand`,
`resolveEntryRangeSupport` (forced-Y below-market band at active bin 5000) and the planner
clamp `Math.min(raw, minDipOffsetBins(hw))` in `engine/entry-range-guard.ts`; since
Phase 4 batch 3 this family is Blood primary and fixture/parity use the frozen
fixture-authoring copies in `scripts/blood/oracle-entry-band.ts`. Fixtures from
`scripts/blood/gen-entry-band-fixtures.ts` (Lean boundary vectors, half-width 0..120 ×
offset floor−4..floor+4 boundary sweeps, and a seeded sweep). Parity lives in
`scripts/blood/parity-entry-band.ts` (split out to keep `scripts/blood/parity.ts` under the
2,000-line cap). Negative control: mutating `entry_empty_bin_margin` from 1 to 0 turns 1,977
field mismatches across the 1,275 rows red (exit 1); reverting returns green.

After the venue-paper frame addition (W6): **7,530 fixture rows across seventeen kernel
families** plus the six frame families; `blood test` 140 tests pass, `blood lint` 0
findings. The `venue-paper` frame ports the shared `prism dlmm-pro-paper status|list|history`,
`prism orca-paper` and `prism raydium-paper` text report
(`native/blood/venue_paper_frame.blood`) from the venue-paper document, covering the venue
title, summary line, open position blocks, closed rows, recent-10 slice and history list;
the goldens are `native/blood/golden/venue-paper/frame-<fixture>.txt` (fixtures `full`,
`empty`, `dlmm-pro-list`, `dlmm-pro-history`, `orca-summary`, `raydium-summary`) and `--json`
is unchanged and needs no binary.

After the report frame addition (W7): **7,530 fixture rows across seventeen kernel
families** plus the seven frame families; `blood test` 146 tests pass, `blood lint` 0
findings. The `report` frame ports the `prism report` human text report
(`native/blood/report_frame.blood`) from the `{ report, charts }` wrapper document, covering
markouts, capital-time, LP score + levers + snapshot comparisons, range/ticket cohorts,
economic accounting, fixed-order quarantine counts, deploy epochs, strategy timeline,
optional charts and Meteora history; the goldens are
`native/blood/golden/report/frame-<fixture>.txt` (fixtures `full` and `minimal`) and
`--json` is unchanged and needs no binary.

### Stage 4f — the portfolio text views

`prism portfolio`, `prism portfolio summary` and `prism portfolio history` were the last
text views formatted in TypeScript; the legacy TypeScript text formatter module was
ported to one Blood frame and deleted:

- `cli/lib/portfolio-render.ts` builds the portfolio document — the positions view (active
  and pending-close rows plus the summary), the summary-only view, and the history view
  (closed rows, stats, unit/exit-reason/pool evidence, the daily realized calendar and the
  optional `--charts` sparkline/heatmap strings) — and renders it through the shared Blood
  binary resolver. Analytics, evidence aggregates and age labels are computed in
  TypeScript; the frame does all layout and number/date formatting. The old TypeScript
  formatters (`formatPosition`, `formatSummary`, `formatPositionsList`,
  `formatDailyCalendar`, `formatHistoryCharts`, `formatHistoryList`) were deleted;
  `formatAge` and `dailyClosesOf` moved to `cli/lib/portfolio-common.ts` because the
  unchanged `--json` projection still uses them, and `--json` keeps needing no binary.
- `native/blood/portfolio_frame.blood` renders the document: the positions list and
  summary (USD grouping at two decimals, signed percentages, SOL amounts at four
  decimals), the pending-close marker and out-of-range warning, closed-trade rows with
  cohort/pair/exit evidence, the stats/unit/exit-reason/pool reconciliation sections, the
  daily realized calendar (newest first, 14-day slice) and the optional charts tail.
- Goldens: `native/blood/golden/portfolio/frame-<fixture>.txt` (fixtures `positions`,
  `positions-empty`, `summary`, `history`, `history-minimal`, `history-empty`), gated by
  the `portfolio` family in `scripts/blood/parity.ts`. They were captured from the
  TypeScript formatter before deletion; the goldens are now the contract.
- `native/blood/prism_kernels.blood` gained the `portfolio` subcommand; six new Blood tests
  cover the empty positions header, summary formatting, pending rows and warnings, the
  history evidence/calendar/charts view, charts-off and empty history, and a malformed
  payload.
- The three CLIs `console.log(renderPortfolioReport(...))` through the shared resolver;
  with no binary or a binary that cannot render, the text mode exits 1 with an actionable
  message pointing at `--json`, which needs no binary.

### Stage 4g — CLI renderer cleanup audit

An audit of the ten Blood-rendered CLI views confirmed no TypeScript text-formatting fallback
remains in their production render paths:

- `prism status`, `prism audit-pnl`, `prism portfolio`, `prism doctor`, `prism propose`
  preview (`proposals`), `prism watch`, `prism report`, `prism forensics`, `prism audit-replay`
  and the venue paper-book views all render through `requireBloodFrame` against their frozen
  goldens (`scripts/blood/parity-frames.ts`).
- Dead internal exports and stale re-exports in those modules were removed and their
  `.knip-suppressions.json` entries deleted (`cli/doctor.ts` / `cli/lib/doctor-*.ts`,
  `cli/portfolio.ts` / `cli/lib/portfolio-*.ts`, `cli/audit-replay.ts`, `cli/status.ts`,
  `cli/watch.ts`).

Two live TypeScript text paths remain in the production path and were deliberately kept:

- `prism report` appends the fee-efficiency lines (`formatReportFeeEfficiencyLines`,
  `cli/report.ts`) and the market-stage lines (`formatMarketStageStatusLines`,
  `cli/report.ts`) after the Blood frame, plus the `--charts` tip.
- `prism forensics --paper-drift` renders through `renderPaperDriftReport`
  (`cli/forensics.ts` → `engine/paper-drift.ts`).

### W8 — core policy-guard and runner-guard integer families

Two cohesive kernel families port the high-safety remaining Lean→Blood guards:

- `native/blood/policy_guard_kernels.blood` — `cooldown_min_reentry_floor`
  (vs `applyMinReentryFloor`), `active_depth_cap_cents` (vs
  `activeBandDepthCapUsd` on exact cent/bps grid points), `lane_cap_allows`
  (vs `laneCapAllows`; TS twin retired in Phase 4 batch 10),
  `should_hold_for_supervised_approval` (vs `shouldHoldForSupervisedApproval` /
  Lean `supervisedHold`; TS twin retired in Phase 4 batch 10),
  `rebalance_direction_ok` (vs `rebalanceDirectionOk`; TS twin retired in
  Phase 4 batch 10), `reshape_due` (vs
  `redistributionDue`'s inner predicate after host drift/in-range projection),
  and `entry_range_compatible` (vs `resolveEntryRangeSupport`'s side-orientation
  half; the empty-bin margin stays owned by `entry_band_kernels.blood`).
  Fixtures: `native/blood/fixtures/policy-guard-cases.json` (1,385 rows: 159
  cooldown floor, 374 depth cap, 138 lane cap, 16 supervised hold, 27 rebalance
  direction, 411 reshape due, 260 entry range) from
  `scripts/blood/gen-policy-guard-fixtures.ts`; parity in
  `scripts/blood/parity-policy-guards.ts`.
- `native/blood/runner_guard_kernels.blood` — `runner_provenance` (vs
  `isRunnerLaunchEntry` with the managed-lane host projection),
  `scale_in_band_side` and `scale_in_topup_x` / `scale_in_topup_y` (vs
  `scaleInBandLeg` / `scaleInTopUpLegUsd`), `net_bleed_in_range` (vs
  `isNetBleedInRange`), and `falling_knife_blocks` (vs `isKnownFallingKnife` on
  the 1e-4 magnitude projection). Fixtures:
  `native/blood/fixtures/runner-guard-cases.json` (507 rows: 16 provenance, 132
  band side, 90 top-up split, 162 net-bleed range, 107 falling knife) from
  `scripts/blood/gen-runner-guard-fixtures.ts`; parity in
  `scripts/blood/parity-runner-guards.ts`. Since Phase 4 batch 3 this family is
  Blood primary and fixture/parity use the frozen fixture-authoring copies in
  `scripts/blood/oracle-runner-guards.ts`. The top-up parity rows stay on even
  cents where the TS float USD split is exact; the kernel tests pin the Lean
  odd-cent floor/conservation laws.
- `native/blood/prism_kernels.blood` gained `policy-guards` and `runner-guards`
  (26 subcommands: 19 integer kernel families plus 7 frames);
  `native/blood/kernel_tests.blood` gained 17 law-replay/property/malformed
  tests (163 total: Lean vectors, flag matrices, boundaries and property tests).
- Negative controls: mutating `lane_cap_allows` to an inclusive cap boundary
  (`open_count < lane_cap` → `<=`) turned `verify:blood` red on 8 of 1,385
  policy-guards rows (exit 1); mutating `falling_knife_blocks` to an inclusive
  drop floor (`floor_mag < change_mag` → `<=`) turned it red on 5 of 507
  runner-guards rows (exit 1). Both revert to green.

After the W8 addition (2026-12-25): **9,422 fixture rows across nineteen kernel
families** (7,530 + 1,385 + 507) plus the seven frame families; `blood test`
163 tests pass, `blood lint` 0 findings, and `blood check` is clean.

### W9 — exit/TA and ops/market-guard integer families

Two more cohesive kernel families port the remaining integer-exact exit, TA,
risk-halt, market-hours and ops guards:

- `native/blood/exit_ta_guard_kernels.blood` — exit precedence/capital exits
  `exit_order` (vs the documented TS precedence mirror `tsExitOrder`; a pure
  spec kernel not wired into `checkDeterministicExits`), `capital_exit` (vs
  `evaluateRisk` gate 1, confidence-free), `loss_magnitude_fires` (vs
  `isPositionLossCapBreached` on the precomputed cent floor) and
  `dust_exit_fires` (vs `isDustExit`); plus all 19 integer-exact `ta_*`
  kernels: `ta_exhausted` (vs `isTaExhausted`), `ta_enter_blocked` (the TS
  predicate retired in Phase 4 batch 1; the committed fixture is the frozen
  oracle), `ta_income_c`/`ta_outgo_c`/`ta_gain_c`/`ta_loss_c` (vs
  `taExhaustionNetPnlUsd`, with Lean saturating Nat subtraction),
  `ta_known` (provenance conjunction vs `taExhaustionNetPnlUsd` finite/NaN),
  `ta_label` (vs `taExhaustionReasoning`), `ta_nonnegative`/`ta_pnl_gate`/
  `ta_pnl_gate_min` (vs `taExhaustionPnlGateSatisfied`), `ta_hold_ok`/
  `ta_rsi_trips`/`ta_vote` (vs `taExhaustionVote`/`taExhaustionSignals`/
  `maybeTaExhaustionExit`), `ta_maturity_rt_h`/`ta_maturity_dynamic_h`/
  `ta_maturity_ge`/`ta_maturity_h` (vs `resolveExitMaturityMs`/
  `resolveTaMaturityFloorMs`; fixtures stay on the hour-exact grid while the
  kernel tests replay the Lean sub-hour rounding law) and `ta_signed_loss_c`.
  Fixtures: `native/blood/fixtures/exit-ta-guard-cases.json` (1,970 rows:
  8 exit order, 18 capital exit, 155 loss magnitude, 166 dust exit, 8
  ta_exhausted, 16 ta_enter_blocked, 63 ta_income, 63 ta_outgo, 74 ta_pnl,
  16 ta_known, 10 ta_label, 14 ta_nonnegative, 14 ta_pnl_gate, 105
  ta_hold_ok, 45 ta_rsi_trips, 16 ta_vote, 6 ta_maturity_rt, 12
  ta_maturity_dynamic, 506 ta_maturity_ge, 575 ta_maturity_h, 10
  ta_signed_loss, 70 ta_pnl_gate_min) from
  `scripts/blood/gen-exit-ta-guard-fixtures.ts`; parity in
  `scripts/blood/parity-exit-ta-guards.ts`.
- `native/blood/ops_market_guard_kernels.blood` — risk/capacity gates
  `halt_blocks_enter` and `pool_count_blocks_enter` (vs real `evaluateRisk`
  gates 2a/3a), rolling-halt state `halt_armed` and `halt_armed_since` (vs
  `rollingRealizedPnlHaltedFromCloses`/`trailingRealizedPnlSumUsd` with
  override-baseline filtering), RWA market-hours gates
  `rwa_market_hours_blocks_enter` and `rwa_market_hours_exits` (vs
  `evaluateRwaMarketHoursGate` with NYSE calendar/buffer/probe projection),
  fee-rate band `volume_auth_fee_rate_ceiling_bps` and
  `volume_auth_fee_rate_outlier` (vs newly exported pure helpers
  `volumeAuthFeeRateCeilingBps`/`volumeAuthFeeRateOutlier` in
  `engine/strategy-service.ts`, cross-checked against
  `DLMMStrategy.checkVolumeAuthenticity`), settlement probe selection
  `resolve_probe_aux` (vs newly extracted pure `resolveDyadicSaleProbe` in
  `engine/autonomous/settlement-execution.ts`) and retry state machine
  `settlement_retry_state` (vs `retryableJob`/`isTransientSettlementError`).
  Fixtures: `native/blood/fixtures/ops-market-guard-cases.json` (1,042 rows:
  8 halt_blocks_enter, 160 pool_count_blocks_enter, 176 halt_armed, 73
  halt_armed_since, 184 rwa_market_hours, 101 volume_auth_fee_ceiling, 200
  volume_auth_fee_outlier, 126 resolve_probe_aux, 14 settlement_retry_state)
  from `scripts/blood/gen-ops-market-guard-fixtures.ts`; parity in
  `scripts/blood/parity-ops-market-guards.ts`.
- `native/blood/prism_kernels.blood` gained `exit-ta-guards` and
  `ops-market-guards` (28 subcommands: 21 integer kernel families plus 7
  frames); `native/blood/kernel_tests.blood` gained 25 law-replay/property/
  malformed tests (188 total: Lean vectors, flag matrices, boundaries and
  property tests).
- Negative controls (both reverted to green): mutating `ta_rsi_trips` to an
  inclusive RSI threshold (`threshold < rsi` → `<=`) turned `verify:blood` red
  on 13 of 1,970 exit-ta-guards rows (exit 1); mutating `halt_armed` to an
  inclusive loss threshold (`threshold_mag < rolling_mag` → `<=`) turned it
  red on 9 of 1,042 ops-market-guards rows (exit 1).

After the W9 addition (2026-12-25): **12,434 fixture rows across twenty-one
kernel families** (9,422 + 1,970 + 1,042) plus the seven frame families;
`blood test` 188 tests pass, `blood lint` 0 findings, and `blood check` is
clean.

### W10–W12 — cooldown-win, funded bounds, rebalance-force, config units and market stage

- **W10** — `native/blood/cooldown_win_kernels.blood` ports `cooldown_win_reentry_ms`
  against `resolveReentryCooldownMs` / `isWinReentryEligible`
  (`cooldown-win`, 547 rows); `native/blood/entry_band_kernels.blood` gained
  P0-1 funded single-sided bounds + OOR side (`funded_lower_bin`,
  `funded_upper_bin`, `funded_bounds_valid`, `classify_oor_side`, Lean twins +
  laws/pins + `Main.lean` probes; `entry-band` grew to 1,680 rows: 1,275 band
  - 274 funded_bounds + 131 oor_side). After W10: 22 families, 13,388 rows,
    `blood test` 195 tests.
- **W11** — `native/blood/rebalance_force_kernels.blood` ports
  `adjusted_rebalance_benefit_cents`, `rebalance_benefit_ok` and
  `rebalance_force_ok` against `adjustedRebalanceBenefitUsd` /
  `phase2RebalanceVerdict` (`rebalance-force`, 2,297 rows: 1,113
  adjusted_benefit + 953 benefit_ok + 231 force_ok; Blood primary since Phase 4
  batch 21, the float mirrors are retired) plus 10 Blood law replays.
  After W11: 23 families, 15,716 rows, `blood test` 205 tests.
- **W12** — `native/blood/market_stage_kernels.blood` ports
  `market_stage_entry_action`, `market_stage_blocks_enter`,
  `market_stage_fee_floor_mult_bps` and `market_stage_size_mult_bps` against
  `resolveMarketStageEntryPolicy` (`market-stage`, 1,748 rows: disabled/unknown/
  growth/reversal and out-of-range codes fail open to action 0 with unit
  multipliers; crash blocks ENTER only; thin throttles and clamps the fee-floor
  multiplier to [1x, 10x] and size multiplier to [0.05x, 1x]) plus 6 Blood law
  replays. After W12: 25 families, 18,345 rows, `blood test` 213 tests.

### W13 — profitability kernels (falling-knife, normal-bidask, ta-profit-floor)

Three profitability families port the W13 TS oracles with Lean twins, laws and
fixture parity:

- **`falling-knife`** (`native/blood/falling_knife_kernels.blood`) —
  `falling_knife_recovery_floor_bps`, `falling_knife_fresh_trip`,
  `falling_knife_active_window`, `falling_knife_change_recovered`,
  `falling_knife_recovered`, `falling_knife_mode`, `falling_knife_blocked` and
  `falling_knife_tripped_at` against `evaluateFallingKnifeHysteresis` in
  `engine/falling-knife.ts` (integer-bps change/drop/hysteresis, ms cooldown;
  fresh trip only with unknown drift + non-major leg + known change strictly
  below `-dropFloor`; an active trip blocks until the cooldown expires or the
  known change recovers strictly above `-(dropFloor - hysteresis)`; unknown
  change never trips and never recovers). Lean kernels + laws in
  `native/lean/PrismFormal/Kernels.lean` / `Laws.lean` (monotonicity,
  zero-hysteresis equivalence, strict hysteresis boundary, cooldown expiry,
  unknown-change safety, mode/tripped-at pins) and `Main.lean` probes;
  fixtures `native/blood/fixtures/falling-knife-cases.json` (5,217 rows: Lean
  pins, float-exact bps-pair boundary grid × flags × cooldown edges, seeded
  sweep) via `scripts/blood/gen-falling-knife-fixtures.ts`; parity in
  `scripts/blood/parity-falling-knife.ts`; 5 Blood law-replay/property/malformed
  tests in `native/blood/kernel_tests.blood`.
- **`normal-bidask`** (`native/blood/normal_bidask_kernels.blood`) —
  `normal_bidask_eligible`, `normal_bidask_band_bins`, `normal_bidask_upper_bin`
  and `normal_bidask_lower_bin` against `resolveNormalBelowSpotBidAskPlan` in
  `engine/normal-bidask-entry.ts` (opt-in + non-major + valid geometry;
  `upper = active - emptyMargin - dipOffset`,
  `band = clamp(2 × halfWidth + 1 - emptyMargin - dipOffset, minBandBins,
  maxBins - 1)`, `lower = upper - band + 1`; host projects the float
  `dipOffsetBinsForPct` log/round step to `dip_offset_bins`). Lean laws prove
  eligible bands keep `upper <= active - 2` (strictly below active with the
  empty-bin margin), `lower <= upper` and `bandFloor <= band <= maxBins - 1`
  (the floor preserves the winning >=60-bin depth); fixtures
  `native/blood/fixtures/normal-bidask-cases.json` (313 deduplicated rows:
  Lean pins, invalid-input matrix, valid-geometry grid, seeded sweep) via
  `scripts/blood/gen-normal-bidask-fixtures.ts`; parity in
  `scripts/blood/parity-normal-bidask.ts`; 3 Blood tests.
- **`ta-profit-floor`** (`native/blood/ta_profit_floor_kernels.blood`) — (Blood primary
  since Phase 4 batch 20; see the batch-20 entry for wiring and failure policy).
  `ta_min_net_pct_cents` (`round_div(deployedCents × minNetBps, 10_000)`
  matching the `Math.round(usd * 100)` projection),
  `ta_effective_min_net_cents` (`max(minNetUsdCents, relative floor)`) and
  `ta_pnl_gate_relative` against `taExhaustionEffectiveMinNetUsd` /
  `taExhaustionPnlGateSatisfied` in `engine/ta-exhaustion.ts` (PR #945 relative
  floor). Lean laws prove floor monotonicity in deployed cents and bps,
  `effective >= minNetUsdCents`, `effective >= pct floor`, zero clamps and gate
  safety; fixtures `native/blood/fixtures/ta-profit-floor-cases.json` (1,453
  rows: 845 floor + 608 gate) via `scripts/blood/gen-ta-profit-floor-fixtures.ts`;
  parity in `scripts/blood/parity-ta-profit-floor.ts`; 3 Blood tests.
- `native/blood/prism_kernels.blood` gained `falling-knife`, `normal-bidask` and
  `ta-profit-floor` (35 subcommands: 28 integer kernel families plus 7 frames);
  `native/blood/kernel_tests.blood` gained 12 law-replay/property/malformed
  tests (225 total).
- Negative controls (reverted to green): mutating `falling_knife_change_recovered`
  to an inclusive recovery boundary (`>` → `>=`) turned `verify:blood` red on
  268 of 5,217 falling-knife rows; the normal-bidask upper-edge off-by-one
  mutation remains that family's negative control (its row count changed with
  the 60-bin floor refresh); mutating
  `ta_min_net_pct_cents` to floor instead of nearest-cent rounding (`+ 5_000`
  removed) turned it red on 338 of 1,453 ta-profit-floor rows.

After the W13 addition (2026-12-26): **25,328 fixture rows across twenty-eight
kernel families** (18,345 + 5,217 + 313 + 1,453) plus the seven frame families;
`blood test` 225 tests pass, `blood lint` 0 findings, and `blood check` is clean.

### W14 — downtrend/micro-cap entry guard and repeated-tremor bounce exit

Two P0 guard families port the Wave 3 TS oracles with Lean twins, laws and
fixture parity:

- **`downtrend-guard`** (`native/blood/downtrend_guard_kernels.blood`) —
  `downtrend_guard_verdict_bps`, `mcap_floor_verdict_micro` and
  `downtrend_and_mcap_guard_verdict` against `downtrendGuardVerdictBps`,
  `mcapFloorVerdictMicro` and `evaluateDowntrendAndMcapGuard` in
  `engine/downtrend-entry-guard.ts` (macro downtrend: drawdown ≥ 3,500 bps
  with 24h change ≤ −1,500 bps, checked before dead-cat bounce 24h ≤ −1,000
  bps with 1h ≥ +1,200 bps; micro-USD mcap floor compares quantized micro
  values with unknown/non-positive fail-open; major legs/pairs always
  exempt). Lean kernels + laws in `native/lean/PrismFormal/Kernels.lean` /
  `Laws.lean` (major-leg exemption, disabled/unknown fail-open, exact
  threshold pins, mcap token-antitone / floor-monotone laws, combined
  precedence pins) and `Main.lean` probes; fixtures
  `native/blood/fixtures/downtrend-guard-cases.json` (1,266 rows: 614 chart
  - 302 mcap + 350 combined) via `scripts/blood/gen-downtrend-guard-fixtures.ts`;
    parity in `scripts/blood/parity-downtrend-guard.ts`; 5 Blood
    law-replay/property tests plus the shared malformed-payload test in
    `native/blood/kernel_tests.blood`.
- **`tremor-exit`** (`native/blood/tremor_exit_kernels.blood`) —
  `tremor_prune`, `tremor_advance`, `tremor_exit_reason` and `tremor_step`
  against the TypeScript `evaluateTremorStep` oracle in `engine/tremor-exit.ts`
  (retired in Phase 4 batch 7: Blood is primary and the committed fixture is
  the frozen oracle) (integer-bps
  `pnlBps`, explicit `nowMs`/`windowMs`, normalized `drop_bps`,
  `severe_drop_bps`, `rearm_bps`, `bounce_exit_bps`, `rebreak_bps` and
  `min_drops`, prior tremor state → exit/reason (`none`/`bounce`/`rebreak`)
  - next state; `inDip` hysteresis counts a prolonged dip once, a severe dip
    arms immediately, an armed bounce at/above `bounceExitBps` exits, and a
    rebreak after recovery or a third dip exits; invalid/disabled input fails
    closed with the prior state unchanged). Lean kernels + laws in
    `Kernels.lean` / `Laws.lean` (`minDrops = 0`/invalid never exits and returns
    the prior state, in-dip no double count, severe dip immediately arms, armed
    bounce recovery exits with reason 1, window-prune and sequence pins) and
    `Main.lean` probes; fixtures
    `native/blood/fixtures/tremor-exit-cases.json` (3,600 rows: Lean sequence
    pins, config-normalization grid × prior states, seeded sweep) via
    `scripts/blood/gen-tremor-exit-fixtures.ts` (shared projection in
    `scripts/blood/tremor-exit-projection.ts`); parity in
    `scripts/blood/parity-tremor-exit.ts`; 5 Blood law-replay/property tests
    plus the shared malformed-payload test.
- `native/blood/prism_kernels.blood` gained `downtrend-guard` and
  `tremor-exit` (37 subcommands: 30 integer kernel families plus 7 frames);
  `native/blood/kernel_tests.blood` gained 11 law-replay/property/malformed
  tests (236 total).
- Negative controls (reverted to green): mutating `tremor_step` bounce
  recovery to a strict boundary (`pnl_bps >= bounce_exit_bps` → `>`) turned
  `verify:blood` red on 218 of 3,600 tremor-exit rows; mutating
  `mcap_floor_verdict_micro` to an inclusive floor boundary (`<` → `<=`)
  turned it red on 35 of 1,266 downtrend-guard rows; removing the `inDip`
  hysteresis guard in `tremor_step` (double-counting a prolonged dip) turned
  it red on 2,550 of 3,600 tremor-exit rows.

After the W14 addition (2026-12-26): **33,026 fixture rows across thirty
kernel families** (28,160 + 1,266 + 3,600) plus the seven frame families;
`blood test` 236 tests pass, `blood lint` 0 findings, and `blood check` is
clean.

### W15 — maker-unwind normal-lane policy

The normal-lane maker unwind (`engine/maker-unwind.ts`) relists a filled-out-of-range
position's Token X as a single-sided Ask just above the active bin instead of eating taker
impact, while keeping hard exit sovereignty. The port pins the integer-bps/bin/ms policy
1:1:

- **`maker-unwind`** (`native/blood/maker_unwind_kernels.blood`) —
  `maker_unwind_gas_bps` (the conservative relist-gas ceiling:
  `ceil(gasMicro × 10_000 / sizeMicro)` over floor-quantized notional and
  ceil-quantized gas) and `evaluate_maker_unwind` against `makerUnwindGasCostBps` /
  `evaluateMakerUnwind` in `engine/maker-unwind.ts`. The host projects USD with the same
  quantizers production uses (`usdToMicroUsdScaledFloor(size, 1)` /
  `usdToMicroUsdScaledCeil(gas, 1)`), so the compared operands are the production
  operands; NaN/Infinity/fractional inputs cannot occur in the integer domain and stay
  TS-side `invalid-input` rejections. Action codes 0 = force-taker-exit, 1 = place,
  2 = hold; force reasons 1..9 are loss-cap, timeout, downtrend-break, quote-leg-x,
  no-token-x, not-oor-below, unprofitable-vs-gas, disabled and invalid-input.
- **Lean twins** in `native/lean/PrismFormal/Kernels.lean` / `Laws.lean`
  (`maker_unwind_gas_bps`, `evaluate_maker_unwind` + helpers) with the five contract
  laws the TS comment enumerates: (1) **EXIT sovereignty** — a breached loss cap
  (explicit flag OR PnL at/below the floor) always forces `force-taker-exit`
  (`loss-cap`), even inside an active window or with a malformed config; (2) **timeout
  supremacy** — an active window at/over `maxTimeoutMs` always forces `timeout` unless
  the loss cap fired first; (3) **strictly-above-active Ask geometry** — a place always
  has `lowerBinId > activeBinId` and `upperBinId >= lowerBinId` and stamps
  `nowMs + maxTimeoutMs` as its deadline; (4) **non-negative economic edge** — a
  negative `minExpectedSaveBps` is rejected as `invalid-input`, a negative expected edge
  never places, and a place clears both `0` and the configured floor; (5) **non-quote,
  non-empty X guard** — a quote/stable/SOL X leg or an empty Token X never places. Plus
  the gas ceiling laws (never understates, minimal integer bound) and a held window
  always having positive remaining time. `Main.lean` probes:
  `maker_unwind_gas_bps <sizeMicro> <gasMicro>` and the 22-arg
  `evaluate_maker_unwind`.
- **Fixtures** `native/blood/fixtures/maker-unwind-cases.json` (776 rows: 89 gas +
  687 verdict rows — Lean concrete pins, a gas ceiling grid, the OOR-side/enabled/band/
  window/edge/config-invalid axis sweeps and a seeded sweep) via
  `scripts/blood/gen-maker-unwind-fixtures.ts`; parity in
  `scripts/blood/parity-maker-unwind.ts`; 8 Blood law-replay/property/malformed tests.
- `native/blood/prism_kernels.blood` gained `maker-unwind` (38 subcommands: 31 integer
  kernel families plus 7 frames); `native/blood/kernel_tests.blood` gained 8
  law-replay/property/malformed tests (244 total).
- Negative controls (reverted to green): relaxing the loss-cap comparison to a strict
  one (`unrealized_pnl_bps <= max_loss_bps` → `<`) turned `verify:blood` red on 75
  maker-unwind rows; shifting the Ask upper edge from `lower + width − 1` to
  `lower + width` turned it red on 30 rows; flooring the gas ceiling instead of
  ceiling it turned it red on 33 rows.

After the W15 addition (2026-12-26): **33,802 fixture rows across thirty-one
kernel families** (33,026 + 776) plus the seven frame families; `blood test`
244 tests pass, `blood lint` 0 findings, and `blood check` is clean.

### W16 — companion command guard + deterministic chat cards

Issue #1027 Slice 2 carries the companion surface's PURE parts into the dual
lane: chat command authorization and the deterministic chat cards. Keys, TLS,
bot tokens, SQLite and signing stay in TS/Rust; the policy kernel and the card
renderer are the parts with an integer contract, so they gate here.

- **`companion-guard`** (`native/blood/companion_guard_kernels.blood`) —
  `evaluate` against the frozen `evaluateCompanionCommandGuard` oracle in
  `scripts/blood/oracle-companion-guard.ts` (the production TS twin in
  `engine/companion-guard.ts` was retired in Phase 4 batch 13 when the family
  went Blood primary). Chat is untrusted input, so the order is the
  contract: (1) an unallowlisted chat is DENIED every command, including reads
  (a leaked loopback URL must not become an unauthenticated read API); (2) an
  allowlisted read command (`open`, `scan`, `status`, `pnl`, `audit`,
  `config-show`, `proposals`, `issue`) is ALWAYS allowed; (3) every mutation
  (`propose`, `approve`, `reject`, `close`, `pause`, `resume`, `config-set`)
  is DENIED while mutations are disabled (the default); (4) a `config-set`
  aimed at a blocked/sensitive key is DENIED even with mutations enabled and
  an allowlisted chat — the chat-writable class is the DB-sidecar allowlist
  minus every env-only/secret key, with `WALLET_PRIVATE_KEY`,
  `SOLANA_RPC_URL`, `PAPER_TRADING`, `DLMM_PRO_LIVE_ENABLED`,
  `RAYDIUM_LIVE_ENABLED`, `PRISM_CREDENTIALS_FILE`/`PRISM_CONFIG_DIR` and auth
  tokens hard-blocked by name; (5) `approve`/`reject`/`close` REQUIRE a
  confirmation, and a non-positive TTL or a passed deadline is a hard
  confirmation-expired DENY, never a prompt loop; (6) a valid allowlisted
  mutation is allowed. Unknown command codes are DENIED, and non-integer /
  non-finite clock or TTL input on an approval command fails closed as
  expired. Verdict codes: 0 allowed-read, 1 allowed-mutation,
  2 confirmation-required, 3 unallowlisted-chat, 4 mutations-disabled,
  5 sensitive-key-blocked, 6 confirmation-expired, 7 unknown-command.
- **Lean twins** in `native/lean/PrismFormal/Kernels.lean` / `Laws.lean`
  (`companion_cmd_guard` + helpers) with the fail-closed laws: an
  unallowlisted chat is denied every command (even reads, even with mutations
  enabled); the read-only default denies every mutation; a sensitive
  `config-set` key is denied even with mutations enabled; an expired approval
  is denied even when confirmed; an unconfirmed approval never returns
  allowed-mutation; an allowlisted read is always allowed; and a concrete pin
  block covers every verdict code plus the expiry boundaries (`now == deadline`
  fresh, one millisecond past expired, `ttl <= 0` expired). `Main.lean` adds
  the 8-arg `companion_cmd_guard` probe.
- **`companion-card`** (`native/blood/companion_card_frame.blood`) — the
  deterministic `/open` position card and shareable `/pnl` card renderer. It is
  the only card renderer: `renderCompanionCard` in `engine/companion-cards.ts`
  flattens the validated document and renders through `requireBloodFrame`, and
  the old TypeScript text formatter was deleted. `prism bot card open|pnl` and
  the bot router's `/open` and `/pnl` replies both render through it.
  Every USD figure arrives as integer cents and every percentage as integer
  basis points, so the frame has no float formatting, locale grouping or
  clock. The `/pnl` card supports `percent` privacy mode (hides every USD
  figure — the frame then contains no `$`), an optional voluntary tip hint
  (`hide_tip_hint`; the tip destination is deliberately not part of the card),
  and both cards end with `Powered by Prism`. `open`/`pnl` card kinds are
  dispatched on the document; unknown card kinds, lanes, range statuses,
  periods or a win rate above 100% fail closed (`none`).
- **Fixtures** `native/blood/fixtures/companion-guard-cases.json` (782 rows:
  every command × chat allowlist × mutation opt-in, the approval
  confirmation/expiry grid, the sensitive/safe key classes, unknown codes 0/16/99,
  chat edge cases and a 600-row seeded sweep) via
  `scripts/blood/gen-companion-guard-fixtures.ts` (shared projection in
  `scripts/blood/companion-guard-projection.ts`; the frozen bot-facing
  `authorizeCompanionCommand` oracle is re-checked beside the kernel projection
  on every gate run); parity in `scripts/blood/parity-companion-guard.ts`. The
  card inputs and goldens live beside it
  (`native/blood/fixtures/companion-card-<case>.json` +
  `companion-card-<case>.golden.txt`, 9 cases: open full/empty/unknown-range/
  single and pnl full/percent/no-tip/empty/zero-sign), with
  `scripts/blood/parity-companion-card.ts` diffing the Blood binary against
  those committed goldens (the goldens are the contract; the TS text formatter
  and its golden generator were deleted).
- `native/blood/prism_kernels.blood` gained `companion-guard` and
  `companion-card` (40 subcommands: 32 integer kernel families plus 8 frames);
  `native/blood/kernel_tests.blood` gained 12 law-replay/property/malformed
  tests (256 total).
- Negative controls (reverted to green): relaxing the approval TTL boundary
  (`ttl_ms <= 0` → `< 0`) turned `verify:blood` red on 8 companion-guard rows;
  dropping the sensitive-key gate on `config-set` turned it red on 11 rows;
  loosening the win-rate half-up boundary (`bps + 5` → `bps + 4`) turned the
  companion-card leg red on 2 diffs (the pnl-no-tip golden line and its
  TS-vs-Blood twin before the TS formatter was deleted); renaming the card
  footer turned it red on 18 diffs (9 cases × golden + TS-vs-Blood legs).

After the W16 addition (2026-12-26): **34,584 fixture rows across thirty-two
kernel families** (33,802 + 782) plus the eight frame families; `blood test`
256 tests pass, `blood lint` 0 findings, and `blood check` is clean.

### W17 — Token-2022 mint safety screen kernels

The Token-2022 mint screen (`engine/token2022-screen.ts`) is integer/boolean-exact:
extension-type numbers, TLV byte lengths, decoded `config_unsafe` flags and the
operator `allow_transfer_fee_tokens` opt-in are all integers/booleans with no
floating-point intermediate. Its Lean twins already existed
(`token2022_entry_rejects`, `token2022_tlv_rejects`, `token2022_screen_safe` in
`native/lean/PrismFormal/Kernels.lean` with laws in `Laws.lean`), so this slice adds no
Lean changes.

- **`token2022`** (`native/blood/token2022_kernels.blood`) — `token2022_entry_rejects`
  (PermanentDelegate/NonTransferable/TransferHook always reject; DefaultAccountState and
  PausableConfig reject when their decoded payload flag is unsafe; TransferFeeConfig
  rejects only when unsafe and the opt-in is off; MetadataPointer and TokenMetadata are
  allowed; every unknown/unsupported kind fails closed), `token2022_tlv_rejects` (any
  rejecting entry rejects the stream) and `token2022_screen_safe` (an undecodable account
  is never safe; otherwise safe iff no entry rejects).
- **Fixtures** `native/blood/fixtures/token2022-cases.json` (118 rows: 60 per-entry
  kind × unsafe × opt-in rows across the Token-2022 extension type numbers (1..28) plus
  unknown kinds 99/255, 48 multi-entry TLV rows, 10 screen rows including malformed short
  and duplicate-TLV accounts) generated over raw mint buffers by
  `scripts/blood/gen-token2022-fixtures.ts` (shared projection in
  `scripts/blood/token2022-projection.ts`); parity in
  `scripts/blood/parity-token2022.ts`. Since Phase 4 batch 14 the fixture expected
  values are the frozen oracle (the TypeScript screen predicate is retired): the gate
  rebuilds the raw mint bytes, re-validates the byte round-trip and the frozen
  entry/TLV/screen law copy in the projection script against the stored expectations.
- **What stays in TS.** Raw account decoding (`unpackMint`, TLV boundary/padding/duplicate
  parsing), pubkey/authority extraction, the per-entry `(kind, config_unsafe)` projection,
  extension-name and reject-reason diagnostics, and the `decodable` boundary stay in
  `engine/token2022-screen.ts`; the kernel covers the per-entry decision table and its
  whole-stream composition. Since Phase 4 batch 14 the screen is Blood primary (see the
  batch 14 entry below).
- **Rejected under the float rule.** Hedge-shadow (`engine/hedge-model.ts`), SOL bid
  close costs (`engine/sol-bid-research.ts`), adaptive range half-width
  (`resolveRangeHalfWidth`), slot-aware entry sizing (`computeSlotAwareEntrySizeUsd`),
  the support-range lifecycle stop percentages and the DLMM Pro fee schedule carry
  floating-point USD/percentage intermediates; Jupiter V2 fee/probability arithmetic
  also quantizes a float `feeBps` / `landingProbability` with `Math.round` before its
  bigint math.
- Negative control: dropping the TransferFeeConfig opt-in exemption
  (`config_unsafe && !allow_transfer_fee` → `config_unsafe`) turned `verify:blood` red on
  6 of 118 rows (exit 1); reverting returns green.

After the W17 addition (2026-12-27): **34,702 fixture rows across thirty-three kernel
families** (34,584 + 118) plus the eight frame families; `blood test` 264 tests pass,
`blood lint` 0 findings, and `blood check` is clean.

### W18 — transaction priority-fee kernels

The tx-priority family ports the two integer-exact priority-fee kernels from
`engine/tx-priority.ts`: production `cappedPriorityFeeMicroLamports` already does the
clamp in BigInt, and the Lean twins already existed (`priority_fee_micro_lamports` and
`priority_fee_lamports` in `Kernels.lean`, with laws `priority_fee_lamports_le_cap`,
`priority_fee_le_requested` and `priority_fee_zero_requested` in `Laws.lean`).

- **`tx-priority`** (`native/blood/tx_priority_kernels.blood`) —
  `priority_fee_micro_lamports` (`min requested (max_fee * 1e6 / cu_limit)`) and
  `priority_fee_lamports` (`floor(cu_limit * price / 1e6)`), with zero compute-unit
  limit, cap or request disabling the fee (0).
- **Fixtures** `native/blood/fixtures/tx-priority-cases.json` (505 rows: a
  compute-unit × lamport-cap × request grid, exact cap boundaries `allowed−1/0/+1`, a
  160-row seeded sweep, and all-zero axes) generated from
  `cappedPriorityFeeMicroLamports` plus the exact BigInt worst-case fee formula by
  `scripts/blood/gen-tx-priority-fixtures.ts`; parity in
  `scripts/blood/parity-tx-priority.ts` also asserts the clamp never exceeds the
  request and the implied worst-case fee never exceeds the lamport cap.
- **What stays in TS.** Float/NaN input normalization (`boundedPositiveInteger`,
  `Math.floor`/clamp to `MAX_SAFE_INTEGER`), the exit-fee selection, the RPC
  estimators/percentiles, instruction construction and cache/TTL handling stay in
  `engine/tx-priority.ts`. The kernels cover the two integer price/lamport formulas;
  inputs are projected to positive integers by the host, and invalid/zero values
  project to 0.
- Negative control: dropping the requested-price clamp (returning the raw cap
  `max_fee * 1e6 / cu_limit`) turned `verify:blood` red on 640 field mismatches across
  the 505 rows; reverting returns green.

After the W18 addition (2026-12-27): **35,207 fixture rows across thirty-four kernel
families** (34,702 + 505) plus the eight frame families; `blood test` 270 tests pass,
`blood lint` 0 findings, and `blood check` is clean.

### W19 — version-policy ENTER-gate kernels

The version-policy family ports the two integer/boolean-exact gates from
`engine/version-policy.ts` (Lean twins `versionPolicyBlocksAction` and
`versionPolicyBlocksEnter` already existed in `Kernels.lean` with laws in
`Laws.lean`):

- **`version-policy`** (`native/blood/version_policy_kernels.blood`) —
  `version_policy_blocks_action` (only action code 1 = ENTER can ever be blocked;
  every other/unknown code returns false) and `version_policy_blocks_enter` (the
  fail-open conjunction `enabled && !override && valid && fresh && verified &&
  !inGrace && versionBelow`). Action codes match the Lean contract: 1 ENTER,
  2 EXIT, 3 REBALANCE, 4 HOLD, 5 SETTLEMENT, 6 CLAIM, 7 RECONCILE, 8 CLOSE.
- **Fixtures** `native/blood/fixtures/version-policy-cases.json` (150 rows: 22
  action-code × halt-state rows including unknown codes 0/9/255, and all 128
  state combinations evaluated by the live `evaluateVersionPolicy` over a
  constructed policy input) generated by
  `scripts/blood/gen-version-policy-fixtures.ts`; parity in
  `scripts/blood/parity-version-policy.ts` re-derives every row from
  `versionPolicyBlocksAction` / `evaluateVersionPolicy` on each gate run.
- **What stays in TS.** Correctness of the state evaluation — version parsing and
  comparison, JSON/schema validation, Ed25519 signature verification, cache
  freshness, observation-clock and grace-deadline arithmetic, force-update halt
  handling, and the `status`/`reason` strings — stays in `engine/version-policy.ts`;
  the kernels cover the ENTER-only action gate and the fail-open state
  conjunction the host projects into.
- Negative control: dropping the ENTER-only restriction (blocking every action
  whenever `blocks_enter` is true) turned `verify:blood` red on 10 of 150 rows;
  reverting returns green.

After the W19 addition (2026-12-27): **35,357 fixture rows across thirty-five kernel
families** (35,207 + 150) plus the eight frame families; `blood test` 276 tests pass,
`blood lint` 0 findings, and `blood check` is clean.

### W20 — copy-signal follower policy kernels

The copy-signal family ports the three integer/boolean-exact marketplace policy
kernels around copy-signal v2 (Lean twins `blizz_verdict_disqualifies`,
`blizz_boost_included` and `copy_signal_v2_follower_action` already existed in
`Kernels.lean`):

- **`copy-signal`** (`native/blood/copy_signal_kernels.blood`) —
  `blizz_verdict_disqualifies` (only code 4 = `do_not_copy` disqualifies; every
  unknown/other code fails open), `blizz_boost_included` (allowlisted AND not
  disqualified), and `copy_signal_v2_follower_action` (local EXIT is sovereign =
  code 4; an invalid signal fails open to code 0 unless local EXIT; valid
  creator actions 1..4 map through; every other creator action is 0). Blizz
  codes: 0 unknown, 1 `copy_small`, 2 `copy_buys_set_stops`, 3 `watch`,
  4 `do_not_copy`, 5 `no_data`.
- **Fixtures** `native/blood/fixtures/copy-signal-cases.json` (39 rows: 7
  Blizz verdict codes including an unknown future code, 14 allowlisted × verdict
  boost rows, and 18 follower rows over valid/invalid signals × local EXIT ×
  creator actions 1..4 plus an unknown action on the invalid path) generated
  from the frozen fixture-authoring copy `scripts/blood/oracle-copy-signal.ts`
  (the production mirrors were retired when the family became Blood primary in
  Phase 4 batch 21) by `scripts/blood/gen-copy-signal-fixtures.ts`; parity in
  `scripts/blood/parity-copy-signal.ts` re-derives every row from that frozen
  copy on each gate run.
- **What stays in TS.** Envelope parsing/signature verification, feed health,
  expiry/replay guards, confidence, weight clamping and the float
  `effectiveCapUsd` sizing computation stay in `engine/copy-signal-v2.ts`;
  Blizz response parsing and wallet lookup stay in
  `engine/blizz-wallet-service.ts`. `copy_signal_v2_effective_cap` is
  deliberately not ported: the live TS sizing multiplies a floating-point
  `weight` in `[0,1]` by the local cap, so its integer basis-point Lean twin
  has no exact production projection. `config_pack_install_ok` is also left out
  because `preparePackInstallToml` force-overrides `PAPER_TRADING=false`
  instead of rejecting it, unlike the Lean pair's rejection mask.
- Negative control: dropping the unknown-code fail-open branch (treating every
  code except `copy_small` as disqualifying) turned `verify:blood` red on 10 of
  39 rows; reverting returns green.

After the W20 addition (2026-12-27): **35,396 fixture rows across thirty-six kernel
families** (35,357 + 39) plus the eight frame families; `blood test` 280 tests pass,
`blood lint` 0 findings, and `blood check` is clean.

### W21 — CLMM paper lane policy kernels

The CLMM paper lane (`engine/venues/clmm-paper-kernel.ts`, consumed by the
Raydium CLMM and Orca Whirlpool paper services) has cent/bps-exact policy
kernels with existing Lean twins (`raydium_*` / `orca_*` in `Kernels.lean` and
the matching `bench/lean-parity.test.ts` vectors). The host projects the float
lane configuration to the same cents/bps inputs production uses (USD → cents,
fee APR/age → hundredths, exit fractions → bps, and the TS finite-positive /
usable guards to booleans).

- **`clmm-paper`** (`native/blood/clmm_paper_kernels.blood`) — venue-parameterized
  single kernel bodies shared by Raydium CLMM and Orca Whirlpool, with a
  Raydium/Orca venue selector (`clmm_paper_kernels::VENUE_RAYDIUM` /
  `clmm_paper_kernels::VENUE_ORCA` are the Blood constants) for the genuine venue differences
  (the Whirlpool tick-known/decimals/liquidity/safety admission guards). The
  family covers the lane gate (`clmm_paper_runs`), candidate admission
  (`clmm_candidate_admitted` — venue, price, tick/fee guards, Whirlpool
  guards under the Orca selector, positive volume, known fee APR/age, and
  inclusive TVL/APR/age floors), exit precedence and cent thresholds
  (`clmm_exit_reason`, `clmm_sl_hit`, `clmm_exit_c`: closed or zero-deposit
  holds, stop-loss 1 beats take-profit 2 beats timebox 3, both thresholds
  inclusive), modeled close costs (`clmm_close_costs_c`: round-trip swaps on
  size + two txs + harvest over age + conversion on gross fees, zero size
  costs 0), and saturating realized gain/loss (`clmm_realized_gain_c` /
  `clmm_realized_loss_c`). The legacy `raydium_*` / `orca_*` entry points
  remain thin wrappers over the unified bodies so existing callers and
  fixtures keep their argument shapes.
- **Fixtures** `native/blood/fixtures/clmm-paper-cases.json` (112 rows: 8 lane
  gates, 21 Raydium + 17 Orca admission vectors, 12 exits + 12 close-cost rows
  - realized rows per venue) generated by
    `scripts/blood/gen-clmm-paper-fixtures.ts`; the candidate admission
    expectations are the frozen kernel spec (the TS admission twins
    `isRaydiumPaperCandidate` / `isOrcaPaperCandidate` were retired when the
    admission gates became Blood primary), while exit/close-cost/realized rows
    still cross-check the live TS oracles. Parity in
    `scripts/blood/parity-clmm-paper.ts` re-derives the exit/close-cost/realized
    rows from those production functions and checks the venue projection
    fields against the committed admission rows on each gate run.
- **What stays in TS.** Observation normalization, lane config resolution,
  band geometry/tick alignment, position lifecycle persistence, fee accrual
  and mark/IL valuation stay in `engine/venues/clmm-paper-kernel.ts` and the
  venue services. The live lane gate has no exported predicate and mirrors the
  `enabled && paperTrading` guard in the refresh schedulers.
- Negative control: moving the timebox check ahead of stop-loss/take-profit
  turned `verify:blood` red on 4 of 112 rows; reverting returns green. The
  unified admission has its own venue-routing kernel test (both selectors hit
  the one body and the Raydium selector ignores the Whirlpool-only guards,
  while the Orca selector requires each one): dropping the Orca `safe` guard
  from the unified branch failed 2 kernel tests and turned `verify:blood` red
  on 2 of 112 rows; reverting returns green.

After the W21 addition (2026-12-27): **35,508 fixture rows across thirty-seven kernel
families** (35,396 + 112) plus the eight frame families; `blood test` 286 tests pass,
`blood lint` 0 findings, and `blood check` is clean.

### W22 — SOL deep-bid paper lane guard kernels

The SOL deep-bid research lane (`engine/sol-bid-research.ts`) exposes exact
boolean/integer guards with Lean twins (`sol_bid_research_active`,
`sol_bid_width_ok`, `sol_bid_entry_admitted`, `sol_bid_fill_evidence`). The
close-cost kernel `sol_bid_close_cost_c` stays TS-only because
`solBidPaperCloseCostsUsd` carries floating-point USD intermediates (W17 float
rejection).

- **`sol-bid`** (`native/blood/sol_bid_kernels.blood`) —
  `sol_bid_research_active` (enabled AND paper), `sol_bid_width_ok` (positive
  required bin count within the max width), `sol_bid_entry_admitted` (research
  active blocks an infeasible band; inactive lane leaves admission unchanged),
  and `sol_bid_fill_evidence` (active bin at or below the band's upper edge —
  including a gap-down below the lower edge — OR positive booked fees OR a
  recorded in-range snapshot).
- **Fixtures** `native/blood/fixtures/sol-bid-cases.json` (31 rows: 4 lane
  gates, 12 width boundaries, 7 entry projections, 8 fill-flag combinations)
  generated by `scripts/blood/gen-sol-bid-fixtures.ts` from the frozen
  fixture-authoring copies in `scripts/blood/oracle-sol-bid.ts`
  (`frozenSolBidResearchActive`, `frozenSolBidWidthFeasible`,
  `frozenSolBidObservationIsFilled`); parity in
  `scripts/blood/parity-sol-bid.ts` compares Blood against the committed
  fixture expectations. The family is Blood primary since Phase 4 batch 3.
- **What stays in TS.** Band geometry, the depth/bin-count math, position
  persistence, and the float close-cost calculation stay in
  `engine/sol-bid-research.ts`; the kernels cover the projected boolean gates.
- Negative control: weakening the fill-evidence disjunction to a conjunction
  turned `verify:blood` red on 6 of 31 rows; reverting returns green.

After the W22 addition (2026-12-27): **35,539 fixture rows across thirty-eight kernel
families** (35,508 + 31) plus the eight frame families; `blood test` 291 tests pass,
`blood lint` 0 findings, and `blood check` is clean.

### W23 — System One promotion gate kernels

The System One promotion gate exposes two exact integer/boolean kernels with
Lean twins (`systemone_cohort_floor` and `systemone_promotion_ready`). The
TypeScript helper module was retired when both kernels became Blood primary in
Phase 4 batch 15.

- **`systemone`** (`native/blood/systemone_kernels.blood`) —
  `systemone_cohort_floor` (`max(10, ceil(minSamples / 2))`) and
  `systemone_promotion_ready` (total ≥ minSamples, both cohorts clear the
  per-cohort floor, and every promotion check holds: avg-PnL lift, positive
  high-cohort avg PnL, non-negative win-rate delta, profit-factor lift,
  calibration available, Brier beats base rate, single provider/model).
- **Fixtures** `native/blood/fixtures/systemone-cases.json` (23 rows: 11 floor
  boundaries and 12 promotion vectors including the 1-vs-29 split and each
  failing check) generated by `scripts/blood/gen-systemone-fixtures.ts` from
  frozen fixture-authoring copies of the retired gates; parity in
  `scripts/blood/parity-systemone.ts` compares every Blood row against those
  committed expectations on each gate run.
- **What stays in TS.** Report cohort assembly, sample counting, metric
  arithmetic, threshold comparisons and per-check booleans stay in
  `engine/systemone-report.ts`; the kernels cover the floor and conjunction.
- Negative control: raising the floor threshold (`half > 10` → `half > 20`)
  turned `verify:blood` red on 12 of 23 rows; reverting returns green.

After the W23 addition (2026-12-27): **35,562 fixture rows across thirty-nine kernel
families** (35,539 + 23) plus the eight frame families; `blood test` 295 tests pass,
`blood lint` 0 findings, and `blood check` is clean.

### W24 — prismd strategy guard kernels (drift, fee-known, paper accrual)

The first group of `prismd` shadow-oracle gaps closes three boolean/integer
kernels that the retired Rust host called through its `lean::*` bridge
(`drift_rejects`, `fee_known`, `accrual_allowed`). Their Lean twins already
exist in `Kernels.lean`.

- **`strategy-guards`** (`native/blood/strategy_guard_kernels.blood`) —
  `drift_rejects` (sign/magnitude form of TS `driftGateRejected`:
  `neg && floor_mag < mag`, strict below-floor boundary so an at-floor drift
  still enters), `fee_known` (datapi-only measured-fee flag, matching
  `hasMeasuredFees`), and `accrual_allowed` (paper AND not on-chain AND datapi,
  matching the `accruePaperPositionFees` guard).
- **Fixtures** `native/blood/fixtures/strategy-guard-cases.json` (120 rows: 108
  drift sign/magnitude/floor combinations, 4 provenance fee-known rows, 8
  paper/on-chain/datapi accrual combinations) generated by
  `scripts/blood/gen-strategy-guard-fixtures.ts` from live
  `driftGateRejected` / `hasMeasuredFees`; parity in
  `scripts/blood/parity-strategy-guard.ts`.
- **What stays in TS.** Drift-ring assembly, `statsSource` reads, position
  fields, and the actual paper fee accrual write stay in the engine; the
  kernels cover the three pure predicates.
- Negative control: relaxing the drift boundary to inclusive (`floor_mag < mag`
  → `floor_mag <= mag`) turned `verify:blood` red on 4 of 120 rows; reverting
  returns green.

After the W24 addition (2026-12-27): **35,682 fixture rows across forty kernel
families** (35,539 + 23 + 120) plus the eight frame families; `blood test` 299 tests pass,
`blood lint` 0 findings, and `blood check` is clean.

After the status and pnl-audit renderers (2026-12-27): **35,682 fixture rows across forty kernel families** (35,539 + 23 + 120) plus the ten frame families; `blood test` 306 tests pass,
`blood lint` 0 findings, and `blood check` is clean. `native/blood/status_frame.blood`
renders both the `prism status` human text and its `--message` markdown summary from the
status frame document (`mode`, effective-wallet error, settlement buckets and the
`--json` payload), with goldens `native/blood/golden/status/frame-{full,minimal,message-full,message-minimal}.txt`;
`native/blood/pnl_audit_frame.blood` renders the `prism audit-pnl` text report from the
audit frame document, with goldens `native/blood/golden/pnl-audit/frame-{full,minimal}.txt`.
Both were captured from the retired TypeScript formatters, which are deleted;
`cli/status.ts` and `cli/pnl-audit.ts` call `requireBloodFrame` and their `--json` paths
stay untouched and binary-free.

### Phase 4 batch 23 — ops-market-guards + normal-bidask primary

Both families moved from fixture-covered to Blood primary through the shared
primary batch path (`runBloodKernelBatchPrimary`), with no TypeScript twin on
the live paths and the committed fixtures/parity/tests preserved.

- **`ops-market-guards`** — all ten integer kernels are wired:
  `halt_blocks_enter` and `pool_count_blocks_enter` back the live risk gates
  2a/3a through `RiskOpsGuardOverrides` (the online path dispatches the kernel
  before `evaluateRisk`; the pure synchronous `decidePool` replay keeps the
  frozen `scripts/blood/oracle-replay-ops-market-guards.ts` fallback),
  `halt_armed_since` backs the once-per-cycle rolling realized-PnL halt
  signal, `rwa_market_hours_blocks_enter` / `rwa_market_hours_exits` back the
  RWA market-hours ENTER/EXIT gate helpers,
  `volume_auth_fee_rate_ceiling_bps` / `volume_auth_fee_rate_outlier` back the
  volume-authenticity fee-rate band (precomputed at the live/screener
  hydration edge and passed into `computeMetrics`/`checkVolumeAuthenticity`),
  `resolve_probe_aux` backs the settlement dyadic-probe selection fold, and
  `settlement_retry_state` backs `retryableJob`.
  **Skipped (float/string-dependent TS projections, documented as skipped):**
  the baseline/null-filtered trailing realized-PnL window sum (USD and SOL,
  projected to integer magnitudes), the NYSE calendar / DST / pre-close
  buffer / holiday computation (`isUsEquityMarketOpen`), the float fee-rate
  bps quantization from pool fee metadata, atomic `bigint` chunk-to-safe-int
  projection, and the settlement transient error-string regex
  classification (`isTransientSettlementError`). The retired TS twins are
  deleted from `engine/risk-service.ts`, `engine/pnl-halt.ts`,
  `engine/market-hours.ts`, `engine/strategy-service.ts`, and
  `engine/autonomous/settlement-execution.ts` / `settlement-retry.ts`; the
  frozen synchronous replay oracle lives in
  `scripts/blood/oracle-replay-ops-market-guards.ts` for the pure replay core, fixture
  generator and parity gate.
  **Failure policy per gate:** rolling-PnL halt risk gate fails CLOSED
  (block new capital); per-pool cap risk gate fails CLOSED (refuse ENTER);
  rolling halt signal fails SAFE (no halt armed, matching the DB-read
  fail-open policy); RWA ENTER block fails CLOSED (block ENTER); RWA EXIT
  fails SAFE (never force-liquidate); volume-auth fee-rate band fails CLOSED
  (apply the outlier penalty); settlement probe selection fails CLOSED (no
  chunk selected, sale fails retryably); settlement retry state fails SAFE
  (retryable within expiry, prepared-no-signature never re-quoted, expired
  terminalizes).
- **`normal-bidask`** — the four integer kernels
  (`normal_bidask_eligible`, `normal_bidask_band_bins`,
  `normal_bidask_upper_bin`, `normal_bidask_lower_bin`) back the live
  normal-lane below-spot BidAsk planner
  (`resolveNormalBelowSpotBidAskPlanKernel`). **Skipped float projection:**
  `dipOffsetBinsForPct` (float log/round step, host-projected to
  `dip_offset_bins = max(1, |dipOffsetBinsForPct|)`), plus the integer
  quantization of `binStep` to milli-bins and `dipOffsetPct` to
  micro-fractions. The mirrored TS resolver is deleted from
  `engine/normal-bidask-entry.ts`; the frozen synchronous replay oracle
  lives in `scripts/blood/oracle-replay-normal-bidask.ts` for the fixture generator,
  parity gate, deterministic tear simulation and pure unit tests.
  **Failure policy:** fail SAFE to centered planning (null) when the kernel
  is unavailable or the inputs are out of the integer grid — never fabricate
  a below-spot bid shape.

### Phase 4 batch 25 — launch-exit family (fixture-covered, unwired)

New `launch-exit` kernel family (`native/blood/launch_exit_kernels.blood`,
`launch-exit` subcommand) ports the five-rule launch exit predicate from
`engine/launch-position.ts` (`launchPositionExit`) with integer cents/bps/ms
inputs and reason codes, plus the full Lean twin (`launch_exit_reason` and its
subpredicates in `Kernels.lean`, laws in `Laws.lean`), a 352-row generated
fixture (`scripts/blood/gen-launch-exit-fixtures.ts`,
`scripts/blood/oracle-launch-exit.ts`, `scripts/blood/parity-launch-exit.ts`)
and Lean parity replay in `bench/lean-parity.test.ts`. The family stays
unwired: the live call site (`launchExitEvaluation`) computes float USD
values and percentages and is not integer-exact, so `launchPositionExit`
remains the production predicate; the kernel row projection is documented in
the family header. `native/blood/kernel_tests.blood` adds the law/priority
replays and a seeded first-hit-wins check.

**Phase 4 batch 27 — `launch-exit` Blood primary (2026-12-29).** The
launch-mode exit family now dispatches through the shared primary batch path
(`runBloodKernelBatchPrimary`), regardless of `PRISM_BLOOD_KERNEL_WORKER` /
`PRISM_BLOOD_KERNEL_SHADOW`, with no TypeScript twin.
`engine/blood-launch-exit-kernels.ts` quantizes the float projection at the
edge — USD to integer cents, `volumeDecayExitPct`/`drawdownPct` to basis
points, timestamps and durations to integer milliseconds (`timeboxHours`
rounded up with a float epsilon; fractional `staleExitMinutes` out of grid) —
and dispatches the complete five-rule chain with its reason codes. The
existing async seam at `launchExitEvaluation` awaits the dispatcher through
`failOpenPromise`; the dusty-fee freshness gate and the `[launch-...]`
reasoning string stay TypeScript host projections. The five mirrored
TypeScript predicates and `launchPositionExit` are deleted from
`engine/launch-position.ts`. Failure policy: fail SAFE (no EXIT, gate inert)
on worker absence, crash/timeout, malformed response or an out-of-grid
projection; the next cycle retries. The frozen fixtures and oracle
(`native/blood/fixtures/launch-exit-cases.json`,
`scripts/blood/oracle-launch-exit.ts`) are unchanged and the test serve shim
answers the family.

**Phase 4 batch 26 — `trailing-tp` Blood primary (2026-12-28).** The
positive-PnL-floored trailing take-profit family now dispatches through the
shared primary batch path (`runBloodKernelBatchPrimary`), regardless of
`PRISM_BLOOD_KERNEL_WORKER` / `PRISM_BLOOD_KERNEL_SHADOW`, with no TypeScript
twin. `engine/blood-trailing-tp-kernels.ts` quantizes the float projection at
the edge — USD to integer micro-USD and `activationPct`/`dropPct` to basis
points (activation rounds up, drop rounds down; sub-bp activation bands are
unrepresentable and fail safe) — and dispatches `trailing_tp_armed` +
`trailing_tp_fires` with the hard 10 bps profit floor. The two synchronous
call sites were given an async seam: `checkTrailingTpExit` in
`engine/cycle/live-exit-evaluation.ts` and `evaluateWatchdogTrailingTp` in
`engine/cycle/position-risk-watchdog.ts` now yield/await through
`failOpenPromise`. The mirrored TypeScript predicate is deleted; display P&L
fields and the `[trailing-tp]` reasoning string stay TypeScript host
projections. Failure policy: fail SAFE (no EXIT, gate inert) on worker
absence, crash/timeout, malformed response, an invalid trail band or an
out-of-grid projection; a 60 s shared cooldown after a worker timeout skips
trailing-TP dispatch so repeated hangs cannot delay later positions'
protective checks. The frozen fixtures and oracle
(`native/blood/fixtures/trailing-tp-cases.json`,
`scripts/blood/oracle-trailing-tp.ts`) are unchanged and the test serve shim
answers the family.

**Phase 4 batch 27 — `exit-ta-guards` remaining subkernels wired (2026-12-28).**
All 21 remaining fixture-covered `exit-ta-guards` subkernels now dispatch
through the shared primary batch path (`runBloodKernelBatchPrimary`) from
`engine/blood-exit-ta-guard-kernels.ts`, regardless of
`PRISM_BLOOD_KERNEL_WORKER` / `PRISM_BLOOD_KERNEL_SHADOW`, with no production
TypeScript twin (`exit_order` remains the documented pure precedence spec, not
wired into `checkDeterministicExits`). Quantization contract at the host
edge: money in integer micro-USD (cash-flow accounting and gates), RSI in
micro-points (RSI rounds up, threshold down so the strict compare keeps every
float overbought), hold times in microseconds, maturity in whole seconds with
money in whole cents. The host keeps the float indicator projection
(RSI(2)/Bollinger/MACD) and the float close-cost model only.

- **Wired call sites and per-gate failure policy (fail SAFE unless noted):**
  - TA vote (`ta_exhausted`/`ta_hold_ok`/`ta_rsi_trips`/`ta_vote`) and
    projected P&L (`ta_known`/`ta_income`/`ta_outgo`/`ta_pnl`): live exit
    preflight and `maybeTaExhaustionExitKernel`, plus the P&L gate
    (`ta_label`/`ta_nonnegative`/`ta_pnl_gate`/`ta_pnl_gate_min`/
    `ta_signed_loss`) in `engine/cycle/ta-profit-floor-kernels.ts`. Failure
    returns no EXIT.
  - TA maturity floor (`ta_maturity_rt`/`_dynamic`/`_ge`/`_h`): live
    `taPolicy` in `engine/cycle/live-exit-evaluation.ts` and the generic
    economic-EXIT maturity (`ta_maturity_dynamic_h`) on the same live path;
    a disabled floor passes the static hold through without dispatch. Failure
    marks the gate immature/unavailable → no TA/economic EXIT.
  - Loss-magnitude floor (`loss_magnitude_fires`): live exit loss cap,
    watchdog loss cap and the rebalance ordering guard / maker-unwind input.
    Failure is fail CLOSED (breached) — capital protection is never disabled.
  - Dust cleanup (`dust_exit_fires`): live exit dust gate. Failure is fail
    SAFE (no dust exit).
  - Capital EXIT precedence (`capital_exit`): `live-decision-risk.ts`
    precomputes the verdict into `RiskCapitalExitOverrides.exitPriorityApproved`
    (`evaluateRisk` gate 1); sync callers without an override keep the action
    check. Failure is fail OPEN toward EXIT approval.
- **Retired production twins:** `isTaExhausted`, `taExhaustionNetPnlUsd`,
  `taExhaustionVote` (moved to `engine/ta-exhaustion-replay.ts`),
  `resolveExitMaturityMs`/`resolveTaMaturityFloorMs`/`breakEvenHoldMs`/
  `economicExitMatureAt` (moved to `engine/hold-policy-replay.ts`),
  `isPositionLossCapBreached`/`capExitBeforeVolatility` (moved to
  `engine/position-loss-cap-replay.ts`) and `isDustExit` (moved to
  `scripts/blood/oracle-exit-ta-guards.ts`). The frozen synchronous replay
  copies serve offline `decide-pool`/backtest and parity only.
- **Frozen fixtures/parity unchanged:** `native/blood/fixtures/exit-ta-guard-cases.json`
  and `scripts/blood/parity-exit-ta-guards.ts` still validate every family
  row; the test serve shim answers all 22 sections;
  `bench/blood-exit-ta-guards-primary.test.ts` pins flags-off dispatch,
  quantization boundaries and each failure policy.
- **Skipped:** `exit_order` (spec-only kernel by design); the float RSI/
  Bollinger/MACD indicator math and the modeled close-cost formulas stay
  TypeScript host projections; synchronous offline replay keeps the frozen
  replay modules above.

### The gate and its shape

- `native/blood/prism_kernels.blood` — one binary, one subcommand per family
  (100 subcommands, plus `serve` for the persistent worker mode and the additive `orchestrate` scheduler protocol:
  `pool-score`, `cooldown`, `cooldown-win`, `low-yield`, `probe`, `provenance`,
  `shortfall`, `volume-auth`, `bin-utilization`, `tvl-threshold`, `ticket-sizing`,
  `wallet-reserve`, `bin-array-rent`, `market-gate`, `capital`, `epoch`, `exit-impact`, `fee-il`, `fee-decay`, `dev-blocklist`,
  `entry-band`, `policy-guards`, `runner-guards`, `exit-ta-guards`,
  `ops-market-guards`, `rebalance-force`, `config-units`, `market-stage`,
  `falling-knife`, `normal-bidask`, `ta-profit-floor`, `downtrend-guard`,
  `tremor-exit`, `maker-unwind`, `companion-guard`, `companion-card`, `token2022`, `tx-priority`, `version-policy`, `copy-signal`, `clmm-paper`, `sol-bid`, `systemone`, `strategy-guards`, `tui`,
  `scan-diag`, `backtest-summary`, `forensics`, `audit-replay`, `venue-paper`,
  `report`, `portfolio`, `doctor`, `proposals`, `watch`, `status`, `pnl-audit`,
  `robinhood`, `robinhood-permissions`, `trailing-tp`, `launch-exit`,
  `small-predicates`, `decide-guards`, `scoring`, `range-stats`, `analytics`, `config-layers`, `capital-policy`, `net-ev`, `bin-array-rent`, `quote-allowlist`, `candidate-gate`, `exit-ladder`, `exit-ordering`, `enter-quality`, `enter-skip`, `rebalance-lane`, `launch-lane`, `weighted-score`, `ata-reclaim`, `venue-allocation-router`, `ledger-parity`, `ledger-audit`, `forensics-ledger`, `report-ledger`, `audit-replay-ledger`, `paper-drift-ledger`, `jupiter-v2-evidence`, `calibration-holdout-ledger`, `promotion-readiness-ledger`, `tax-export-ledger`, `strategy-scorecard`, `strategy-scorecard-ledger`, `harness-ledger-snapshot`, `venue-scorecard`, `venue-scorecard-ledger`, `venue-scorecard-damm-ledger`, `epoch-attribution`, `epoch-attribution-ledger`, `mcp`, `orchestrate`), each a pure `str -> str` transform except the orchestrator-v1 scheduler over its fixture except the read-only origins `ledger-parity DB.sqlite OUT.json`, `ledger-audit DB.sqlite OUT.json`, `forensics-ledger DB.sqlite OUT.json`, `report-ledger DB.sqlite OUT.json ...`, `audit-replay-ledger DB.sqlite OUT.json`, `paper-drift-ledger DB.sqlite OUT.json`, `jupiter-v2-evidence DB.sqlite OUT.json KEY`, `calibration-holdout-ledger DB.sqlite OUT.json`, `promotion-readiness-ledger DB.sqlite OUT.json` and `tax-export-ledger DB.sqlite OUT.json`, `strategy-scorecard-ledger DB.sqlite OUT.json`, `harness-ledger-snapshot DB.sqlite OUT.json`, `venue-scorecard-ledger DB.sqlite OUT.json`, `venue-scorecard-damm-ledger DB.sqlite OUT.json` and `epoch-attribution-ledger DB.sqlite OUT.json`, which open a SQLite ledger database through `bsqlite` and write the aggregate / closed-position audit / forensics / report ledger / audit-replay ledger / paper-drift ledger / Jupiter evidence / calibration holdout / promotion readiness / tax export / strategy-scorecard ledger / harness snapshot / venue scorecard / venue scorecard DAMM recorder / epoch attribution documents. The read-only `mcp DB.sqlite` stdio server (`native/blood/readonly_mcp.blood`) serves the seven read-only MCP tools directly over `pkg/mcp` / `pkg/mcp/stdio` without writing.
- `native/blood/kernel_tests.blood` — 435 named tests: the Lean laws for every ported kernel
  family replayed as Blood tests, the frame laws, plus property tests for the total bounds.
  The `ata-reclaim` family replays the `ata_dust_burn_*` laws: disabled, unknown
  valuation, major, frozen, Token-2022-unsafe, open-position, active-settlement,
  pending-fee-conversion, non-bot and both dust ceilings never allow; only the
  all-guards-hold case returns the allow code.
- `scripts/blood/parity.ts` (`bun run verify:blood`) — the gate: per family it fails on a stale
  fixture as well as on a disagreeing row, skips with one warning when no toolchain is present,
  and fails closed when `BLOOD_PARITY_REQUIRED=1`. Negative controls pass: mutating one tier
  constant, one breaker comparison, one chunk divisor, the shortfall cap constant, the epoch
  window boundary, the config-start sort, the low-yield band edge, the exit-impact cap
  constant, the capital remainder comparison, the capital bps split divisor, the fee/IL
  floor/veto, the bin-utilization strict candidate boundary, the tvl-threshold candidate
  boundary, the ticket-sizing fixed-floor boundary, the wallet-reserve inclusive boundary /
  floored-lamport / dropped-wrap controls, the market-gate inclusive fee-APR floor compare, the
  entry-band margin control, the policy-guards inclusive lane-cap boundary, the runner-guards
  inclusive falling-knife floor boundary, the exit-ta-guards inclusive RSI threshold boundary or
  the ops-market-guards inclusive halt threshold boundary each turns the gate red (40, 9, 160, 3,
  1, 4, 8, 12, 4, 97, 3, 21, 75, 15, 134, 858, 278, 1,012, 8, 1,977, 8, 5, 13 and 9 field
  mismatches respectively); the volume-auth floor control turns every measured at-floor row red.
  W13 controls add 268 (falling-knife recovery boundary `>` → `>=`), 1,732 (normal-bidask
  upper edge off-by-one) and 338 (ta-profit-floor floor-vs-nearest rounding) mismatches.
  W14 controls add 218 (tremor bounce boundary `>=` → `>`), 35 (mcap floor inclusive
  boundary) and 2,550 (tremor in-dip double-count guard removed) mismatches.
  W15 controls add 75 (loss-cap comparison relaxed to strict), 30 (Ask upper edge
  off-by-one) and 33 (gas ceiling floored instead of ceilinged) mismatches.
  W16 controls add 8 (approval TTL boundary `<=` → `<`), 11 (sensitive-key gate
  dropped from `config-set`), 2 (win-rate half-up boundary) and 18 (card footer
  renamed) mismatches.
  The W17 control adds 6 (transfer-fee opt-in exemption dropped) mismatches.
  The W18 control adds 640 (priority-fee requested-price clamp dropped) field
  mismatches.
  The W19 control adds 10 (ENTER-only action restriction dropped) mismatches.
- `.github/workflows/blood-parity.yml` — the optional CI job. Non-blocking by construction:
  every step is `continue-on-error`, the job is not a required check, and it runs weekly as an
  upstream-drift canary. It cannot turn `main` red.
- **Static analysis (`bun run blood:bandage`).** The
  [`anveld-dev/bandage`](https://github.com/anveld-dev/bandage) analyzer (dead code, duplication,
  architecture, complexity) runs over `native/blood/` as an ADVISORY lane beside the parity
  gate. `scripts/blood/bandage.ts` pins release **0.2.0** with its reviewed SHA-256 per asset
  (linux-x86_64 `43d508a6…`, linux-arm64 `54ad7697…`, macos-arm64 `f8d305d0…`; never `latest`),
  resolves `PRISM_BANDAGE_BIN` → `~/.cache/prism-bandage/v0.2.0/bandage` → `bandage` on `PATH`,
  and forwards bandage's own subcommands and flags (`dead-code`, `duplication`, `architecture`,
  `complexity`, `explain`, `trace`, `--format json|sarif|github`). `--install` (or
  `PRISM_BANDAGE_DOWNLOAD=1`) downloads the pinned asset and refuses to extract unless the
  digest matches; with no binary and no download request the command prints a SKIP and exits 0.
  The CI job installs the same pinned artifact, verifies the linux-x86_64 digest and runs it with
  `continue-on-error: true`, so it is information, never a gate. On 2026-12-27 the run agreed
  with `blood lint --dead` exactly: three dead definitions (`maker_unwind_kernels.push_bool`,
  `report.int_text`, `tui_frame.COLUMNS`), since deleted with parity re-verified; the remaining
  findings are duplication (7.6% of lines: the number-format/fixture-decode boilerplate every
  kernel file carries and three copies of the frame `pad_start`/`pad_end` helpers), two dispatch
  functions over the complexity limit (`prism_kernels.run_family` 41, `policy_guard_kernels.run`
  30), and duplicate-function reports for deliberately per-namespace kernels
  (`stop_loss_breached` vs `trailing_drawdown_breached`, exit-impact vs settlement-shortfall,
  `pct_capped_micro` vs `entry_cap_micro`). Nothing under `engine/` or `native/lean/` changed.

The TS seams this gates are the live functions, exported rather than duplicated:
`poolScorePenaltyBps` / `poolScoreFinalCenti` in `engine/pool-score.ts` (renamed from the
module-private `penaltyTiers` and extracted from `finalScoreOf`, same code the score path
calls), the already-exported `engine/cooldown.ts`, `engine/pool-pnl-kill-switch.ts` and
`engine/autonomous/settlement-execution.ts` helpers, plus `settlementLegsFixedUsd` (the
1e-12 USD quantization the retired `settlementShortfallBlocks` predicate compared),
the capital-exit guards (`engine/capital-exit-guards.ts`), the volume-auth floor
projection `volumeAuthFloorMilli` in `engine/volume-auth-floor.ts` (its predicate helpers
were later retired to the Blood kernel in phase 4 batch 2), and the
epoch comparator helpers `epochWindowContains` / `configEpochBucket` / `epochCandidatePrecedes` /
`epochLookbackStart` / `epochSampleComparable` that production now calls directly, and the
fee/IL fixed-point model + predicates (now the frozen `scripts/blood/oracle-fee-il.ts`;
the Blood `fee-il` family became primary in Phase 4 batch 18), the USD quantizer and TVL threshold helpers
`usdToMicroUsd` / `usdBelowUsdThreshold` / `usdAboveScaledThreshold` /
`compareUsdMicroTimes` in `engine/fixed-usd.ts`, the bin-utilization
threshold projection `binUtilizationThresholdBps` in `engine/bin-utilization.ts` (its
predicate helpers were later retired to the Blood kernel in phase 4 batch 2), and the ticket/sizing helpers `belowEffectiveMinTicket` /
`dynamicMinEntrySizeUsd` / `dynamicMaxEntrySizeUsd` / `dynamicLaneMaxUsd` in
`engine/entry-sizing.ts`, `applyEntryPercentageCeiling` in
`engine/cycle/program-policy.ts`, the wallet/reserve helpers
`portfolioDrawdownExceeded` / `allocationCapUsd` / `allocationHeadroomUsd` /
`withinAllocationCap` in `engine/risk-service.ts` plus `usdToLamports` /
`estimateEntrySolLamports` in `engine/entry-sol-budget.ts`, the market-gate
fee-APR/turnover helpers `feeAprBelowFloorMicro` / `turnoverBelowFloorMicro` /
`turnoverAboveCeilingMicro` / `feeAprThresholdPpm` / `turnoverThresholdPpm` in
`engine/market-gate.ts`, the entry-band guard helpers `minDipOffsetBins` /
`fitsBelowMarketBand` / `resolveEntryRangeSupport` in `engine/entry-range-guard.ts`, and the
W8 policy/runner guard helpers `applyMinReentryFloor` (`engine/cooldown.ts`),
`activeBandDepthCapUsd` (`engine/entry-sizing.ts`), the retired
`laneCapAllows` (`engine/strategy-service.ts`),
`shouldHoldForSupervisedApproval` (`engine/cycle/proposal-dispatch.ts`) and
`rebalanceDirectionOk` (both retired in Phase 4 batch 10), `redistributionDue`
(`engine/rebalance-policy.ts`), `isRunnerLaunchEntry` (`engine/cycle/entry-geometry.ts`),
`scaleInBandLeg` / `scaleInTopUpLegUsd` (`engine/launch-position.ts`), `isNetBleedInRange`
(`engine/cycle/launch-helpers.ts`) and `isKnownFallingKnife` (`engine/scan-set.ts`), with
their parity families split into `scripts/blood/parity-policy-guards.ts` and
`scripts/blood/parity-runner-guards.ts` to keep the gate file under the 2,000-line cap.
The W9 families add the live exit/TA/halt/market-hours/retry oracles
(`isPositionLossCapBreached`, `isDustExit`, `evaluateRisk`,
`rollingRealizedPnlHaltedFromCloses`/`trailingRealizedPnlSumUsd`,
`evaluateRwaMarketHoursGate`, `isTaExhausted` (the `ta_enter_blocked` TS
predicate was retired in Phase 4 batch 1),
`taExhaustionNetPnlUsd`/`taExhaustionReasoning`/`taExhaustionPnlGateSatisfied`/
`taExhaustionVote`/`taExhaustionSignals`/`maybeTaExhaustionExit`,
`resolveExitMaturityMs`/`resolveTaMaturityFloorMs`, `retryableJob`/
`isTransientSettlementError`) plus two new exported pure helpers —
`volumeAuthFeeRateCeilingBps`/`volumeAuthFeeRateOutlier` in
`engine/strategy-service.ts` (production `DLMMStrategy.checkVolumeAuthenticity`
calls the same helpers) and `resolveDyadicSaleProbe` in
`engine/autonomous/settlement-execution.ts` (production `dyadicSaleProbe`
consumes the same outcome fold) — with parity in
`scripts/blood/parity-exit-ta-guards.ts` and `scripts/blood/parity-ops-market-guards.ts`.
The W13 families add `evaluateFallingKnifeHysteresis` (`engine/falling-knife.ts`),
`resolveNormalBelowSpotBidAskPlan` (`engine/normal-bidask-entry.ts`) and
`taExhaustionEffectiveMinNetUsd` (`engine/ta-exhaustion.ts`), with parity in
`scripts/blood/parity-falling-knife.ts`, `scripts/blood/parity-normal-bidask.ts`
and `scripts/blood/parity-ta-profit-floor.ts`.
The W14 families add `downtrendGuardVerdictBps` / `mcapFloorVerdictMicro` /
`evaluateDowntrendAndMcapGuard` (`engine/downtrend-entry-guard.ts`) and
`evaluateTremorStep` (`engine/tremor-exit.ts`, retired in Phase 4 batch 7:
Blood primary, committed fixture frozen oracle), with parity in
`scripts/blood/parity-downtrend-guard.ts` and
`scripts/blood/parity-tremor-exit.ts` (shared fixture projection in
`scripts/blood/tremor-exit-projection.ts`).

Run it: `bun run verify:blood` (needs `blood` on `PATH`, or `BLOOD_BIN` pointing at a build).

### Measured after stage 1

Same box (Ubuntu 24.04, 2 vCPU, 6.6 GiB cap, Clang 18.1.3), warm store:

|                                                        |                            |
| ------------------------------------------------------ | -------------------------- |
| `blood build` of the four-file package                 | 1.6–2.9 s, 264 KB binary   |
| `blood check` / `blood test` (34 tests) / `blood lint` | 1.4 s / 1.9 s / 0 findings |
| Parity run, 510 rows across four families              | 9 ms total (≈55k rows/s)   |

Stage-1 friction beyond stage 0: there is no string-literal `match` (dispatch is `if`/`==`
chains), a family function that decodes a fixture cannot `fail` from a catch arm (so it returns
`Option<str>` and `main` reports the failure), and `str` has no `+` (append to an owned copy
with `.push`). None of these are blockers; each cost one compile round-trip.

### tla-blood canary (non-blocking)

`native/tla/` is also cross-checked by tla-blood, a second TLA+ model checker written in
Blood. `.github/workflows/tla-blood-canary.yml` runs 14 money-path configurations
(SettlementPrefixProbe, SettlementLedger, and the Cooldown negative controls) on the pinned
tla-blood release binary and compares verdict, first-violated invariant and state counts
against the everystate table. It is optional and non-blocking; `bun run verify:tla` stays the
blocking gate. Local instructions and the expected table: [tla-blood-canary.md](tla-blood-canary.md).

## Persistent kernel worker (`prism-blood-kernels serve`)

The kernel binary can stay resident instead of spawning one process per pool:
`prism-blood-kernels serve` reads newline-delimited JSON requests from stdin and
writes one NDJSON response per line to stdout. It reuses the existing
`run_family` dispatch unchanged — no kernel math is re-ported here — and exits
cleanly on EOF.

Request line:

```json
{ "id": "1", "family": "pool-score", "args": "{\"cases\":[...]}" }
```

- `id` is an opaque request id echoed in the response (string).
- `family` is any existing subcommand family name.
- `args` is the family's input document as a JSON string (the same text the
  file-based subcommand reads from `CASES.json`).

Success response:

```json
{ "id": "1", "family": "pool-score", "ok": true, "result": "[{...}]" }
```

`result` carries the family's raw output text (the JSON document for the integer
kernel families). Typed error responses use
`{"id":...,"family":...,"ok":false,"error":{"code":"...","message":"..."}}`
with `malformed_json`, `unknown_family`, or `malformed_args`. Malformed lines
get an error response with `"id":null` and the worker keeps serving.

Batch request line (one stdio round-trip for the whole batch):

```json
{
  "id": "b1",
  "batch": [
    { "family": "pool-score", "args": "{\"cases\":[...]}" },
    { "family": "no-such-family", "args": "{}" }
  ]
}
```

Batch response line (one line, `results` in request order):

```json
{
  "id": "b1",
  "ok": true,
  "count": 2,
  "results": [
    { "family": "pool-score", "ok": true, "result": "[{...}]" },
    {
      "family": "no-such-family",
      "ok": false,
      "error": { "code": "unknown_family", "message": "unknown kernel family" }
    }
  ]
}
```

Each item carries the same `ok`/`result`/`error` shape as a single response and
the same typed error codes (`unknown_family`, `malformed_args`). A bad item is
isolated: its typed error is returned in place without failing the other items
or the batch line. Single requests and batches share one stdin/stdout stream and
the response order always matches the request order. `bun run
scripts/blood/bench-batch.ts [--items N] [--rounds N]` measures the batch
round-trip latency (p50/p95/p99 and per-item cost).

The clients (`engine/blood-kernels-worker.ts` and the opt-in
`engine/blood-sidecar-supervisor.ts`) enforce that contract strictly: a batch
response must declare and carry exactly one result per request item, in request
order, with the matching family and exactly one of `result`/`error` per item.
Unknown or duplicate request ids, omitted, extra or reordered items, a `count`
that disagrees with `results`, a failed (`ok:false`) batch that carries results
or a nonzero count, truncated frames and frames above the 4 MiB cap all fail
closed as `protocol_error`; the client rejects every pending request and
restarts the worker on the next call. Additive top-level response metadata is
tolerated so a newer Blood release cannot cause a fail-closed outage, while the
required correlation fields are still validated exactly. The stream handlers
are scoped to the live child, so buffered output from a retired child can never
settle or fail a replacement's requests.

**Opt-in client (default off).** `engine/blood-kernels-worker.ts` starts one
`serve` worker lazily when `PRISM_BLOOD_KERNEL_WORKER=1` (or `true`/`on`),
dispatches requests with ids and a per-request timeout, fails pending requests
and restarts the worker after a crash, and rejects with a typed
`BloodKernelWorkerError`. `runBloodKernelWithFallback` calls the existing
in-process TypeScript kernel whenever the flag is off, the binary is missing,
or the worker errors/times out, so production behavior is unchanged until the
flag is enabled. Guardrail: this client is for pure integer decision kernels
only; private keys, tx signing, settlement, RPC auth/TLS and SQLite ledger
writes stay in TypeScript.

**Phase 4 batch 1 — TA-ENTER Blood primary.** The `[ta-gate]` ENTER damper in
`engine/cycle/live-entry-gates.ts` (`checkTaEnterGate`) now evaluates the
`exit-ta-guards` family's `ta_enter_blocked` kernel as the PRIMARY computation.
`evaluateTaEnterBlocked` in `engine/cycle/blood-ta-enter-guard.ts` calls
`runBloodKernelPrimary` (`engine/blood-kernels-worker.ts`): the persistent
worker is always used (it no longer depends on `PRISM_BLOOD_KERNEL_WORKER`) and
there is no TypeScript twin. The duplicated TypeScript predicate
(`isTaEnterBlocked` in `engine/ta-signals.ts` and the fallback closures at the
cycle call site and in the guard) is deleted. The committed fixture
`native/blood/fixtures/exit-ta-guard-cases.json` plus
`scripts/blood/parity-exit-ta-guards.ts` (which compares Blood against the
fixture's committed `expected_blocks`) and the Lean twin are the frozen oracle;
TA signal computation (`assessTaSignal`, SuperTrend, Fib, entry-dip) stays TS.

**Failure policy (worker-absent) — fail open.** When the gate is enabled and
the kernel cannot answer — missing Blood binary, worker crash, request timeout,
malformed JSON, a schema-invalid response, or a typed kernel error —
`evaluateTaEnterBlocked` logs a warning naming the family, error code and
repair path and returns `false`, allowing the normal-lane ENTER to proceed
through the remaining gates. `[ta-gate]` is a soft normal-lane damper layered
over the hard capital-protection gates and already fails open on cold/junk TA
history; a Blood outage must not become a global normal-lane entry freeze (nor
break paper/test environments without the compiled binary). With
`TA_GATE_ENABLED=false` (`enabled=false`) the guard returns `false` without
dispatching to Blood. Primary evaluations increment the same per-family
counters as the soak path (failures count as `fallbacks`), so
`GET /v1/capabilities` → `bloodKernel` and `bun run blood:probe` keep reporting
the retired family and surface a broken worker. The binary resolves like the
renderers (`bun run verify:blood` builds
`native/blood/.out/prism-blood-kernels`, or point `PRISM_BLOOD_BIN` at an
existing build). `bench/blood-ta-enter-guard.test.ts` covers the kernel
verdicts and each failure path (missing binary, crash, timeout, malformed JSON,
wrong shape).

**Phase 2A — entry / screening / sizing pipeline (batched).** The next slice
wires the integer-exact engine-facing families into the scan/decision cycle
through the persistent worker, still behind the same default-off flags and
with the TypeScript oracle kept in place as the fallback:

- `volume-auth` and `bin-utilization` — `preFilterFailures` /
  `evaluateCandidateGates` in `engine/strategy-service.ts` (pre-filter batch in
  `live-pool-screening.ts`, candidate-gate batch in `live-entry-gates.ts`).
- `market-gate` and `downtrend-guard` — the market-scan admission compares and
  non-major leg guard in `engine/market-gate.ts`, batched once per discovery
  snapshot by `engine/cycle/market-gate-kernel-batch.ts`.
- `entry-band`, `runner-guard` (runner provenance) and `sol-bid`
  (research-lane active) — the ENTER geometry helpers in
  `engine/cycle/entry-geometry.ts`; decisions are fetched alongside the
  candidate gates and threaded as optional `BloodEntryKernelDecisions`.
- `ticket-sizing` — the effective min-ticket gate in
  `engine/cycle/entry-min-ticket.ts` (`belowEnterMinTicketEffect`), used by the
  ENTER risk tail; off-ppm-grid percentage inputs stay on the TypeScript path.

`engine/blood-entry-kernels.ts` builds each family's integer document at the
production call site and `runBloodKernelBatchWithFallback` in
`engine/blood-kernels-worker.ts` sends all requests of a stage in ONE batched
NDJSON round-trip (`requestBatch`). Per-item errors, timeouts, unparseable
results and shadow mismatches fall back to the TypeScript oracle; with both
flags off the worker is never spawned. `bench/blood-entry-kernels.test.ts`
covers flag-off identity, flag-on parity over representative fixtures, the
single batch call shape, the shadow-mismatch path, and worker-failure
fallback.

**Skipped in phase 2A (production input not integer-exact).**

- `pool-score` — production `PenaltyInput` carries float `depthUsd` /
  `volume24hUsd` and a float-derived weighted score; the kernel's integer
  projection exists only in the fixture generator, and the module is
  diagnostic-only.
- `fee-il` — the production fee/IL gate was float at the time; since Phase 4
  batch 18 the Blood `fee-il` kernel is primary and the model quantizes the
  float ingestion values at the edge (`engine/fee-il-model.ts`).
- `falling-knife` — projection is float-dependent (the live gate reads float
  percentages from the snapshot anchor/config); since Phase 4 batch 20 the
  host quantizes them to integer bps at the edge and the Blood kernel is
  primary (no TS twin).
- `market-stage` — `resolveMarketStageEntryPolicy` receives float config
  multipliers (`feeFloorMult`, `sizeMult`) and returns floats; the kernel's
  integer-bps multipliers are not the production representation.

**Phase 4 batch 2 — `volume-auth` and `bin-utilization` are Blood primary.** These two
families no longer use an opt-in flag or a TypeScript oracle. `volumeAuthRequest` and
`binUtilizationRequest` (`engine/blood-entry-kernels.ts`) mark their batch tasks
`primary: true`; `runBloodKernelBatchWithFallback` dispatches primary tasks even with both
flags unset, counts them under `bloodKernel.families`, and never shadow-compares them (their
`fallback` is the policy decision, not an oracle). Callers: pre-filter
(`engine/cycle/live-pool-screening.ts`), candidate gate
(`engine/cycle/live-entry-gates.ts`), the screener lane (`engine/screener-service.ts`), and
the live volume-authenticity exit (`engine/cycle/live-exit-evaluation.ts` via
`evaluateVolumeAuthExit`). The duplicated TypeScript predicates `volumeAuthMeetsFloor` /
`volumeAuthBelowFloor` (`engine/volume-auth-floor.ts`) and `binUtilizationBelowBps` /
`binUtilizationAboveBps` (`engine/bin-utilization.ts`) are deleted; `volumeAuthFloorMilli`,
`volumeAuthMilliOf` and `binUtilizationThresholdBps` remain as input projections. The
committed fixtures (`volume-auth-cases.json`, `bin-utilization-cases.json`),
`scripts/blood/parity.ts` (frozen expected columns) and the retargeted unit/formal suites
are the oracle.

**Worker-absent / kernel-failure policy (these two families).**

- ENTER/admission gates fail **closed**: when the Blood binary or worker is absent, errors,
  times out, or returns a malformed result, `volume-auth` returns `{ passes: false,
  fires: true }` and `bin-utilization` returns `{ below: true, above: false }`. The
  pre-filter rejects the pool, the candidate gate denies candidacy, and the screener filters
  the candidate.
- The volume-authenticity EXIT predicate fails **safe** (`fires: false`):
  `engine/cycle/live-exit-evaluation.ts` requests the `unavailableFires: false` variant so a
  missing kernel can never liquidate a position; `evaluateVolumeAuthExit` keeps an exact
  milli-rate fallback for the synchronous replay core.
- Live call sites always hand `preFilterFailures` / `evaluateCandidateGates` explicit
  fail-closed decisions when the primary batch returns null; the replay/backtest fallback
  compares the projected floor/threshold without the retired predicates.

`bench/blood-entry-kernels.test.ts` explicitly tests primary dispatch with flags off, the
fail-closed gate decision, the `fires: false` exit variant, and per-family fallback counters
with no worker/binary.

**Shadow comparison mode (`PRISM_BLOOD_KERNEL_SHADOW=1`).** Independent of
`PRISM_BLOOD_KERNEL_WORKER` (either one alone works, and both can be combined).
With the shadow flag on, every kernel call runs Blood beside the in-process
TypeScript oracle, compares the parsed results, and returns the TypeScript
value on any mismatch, worker error, timeout, or unparseable response — the
shadow mode therefore never changes the returned decision when the worker flag
is off. Mismatch warnings are structured JSON lines
(`event: "blood_kernel_shadow_mismatch"`) that carry only the family, an opaque
pool label, counters and short fingerprints of each value (never raw args or
results), and are rate-limited per family/pool (one line per 60 s by default).
The worker/shadow soak counters are exposed on `GET /v1/capabilities` under
`bloodKernel`: `workerEnabled`, `shadowEnabled`, `calls`, `mismatches`,
`fallbacks`, `restarts`, `lastMismatchFamily`, `lastMismatchAt`,
`p95LatencyMs`, `latencySamples`, `loggedMismatches`, `suppressedMismatches`,
and `families` — a map keyed by native kernel family name with per-family
`calls`, `mismatches`, `fallbacks`, `lastMismatchAt` and `p95LatencyMs`. A
family missing from `families` has not executed since the counters last reset.
A 4-hour canary watch audits a 24-hour soak programmatically by reading that
object: `calls > 0`, `mismatches == 0`, `fallbacks == 0` (no unexpected fallback
on worker error/timeout), `restarts == 0` (one persistent worker, no
crash-restart churn), `lastMismatchFamily == null`, and a bounded
`p95LatencyMs`. Any non-zero `mismatches` or unexpected `fallbacks` fails the
soak; the counter can be polled at any time without restarting the engine.
The aggregate counters alone can look green while a rare family never ran, so
every family slated for TS-oracle deletion must ALSO show `calls > 0`,
`mismatches == 0` and `fallbacks == 0` in `families[<family>]`.

**On-demand per-family soak probe.** `bun run blood:probe` dispatches one
representative fixture per wired family (all 45, or the subset selected with
`--family <name>`, comma-separated or repeated) through the same production
wiring functions with both worker and shadow flags forced on, then reports the
per-family `calls`/`mismatches`/`fallbacks`/`p95LatencyMs` and `OK`/`FAIL`
from the soak counters. `--json` prints the machine-readable report. It exits
non-zero unless every requested family executed (`calls > 0`) with zero
mismatches and zero fallbacks, and it makes no production call-site change.
Run it against the canary binary (`PRISM_BLOOD_BIN=<path>` or the built
`native/blood/.out/prism-blood-kernels`) before deleting a rare family's TS
oracle: `bun run blood:probe --json`.

**Deleting duplicated TS math requires a canary soak.** Even with the worker
mode available, the TypeScript kernel implementations stay in place. A family's
duplicated TS math is only removed after the worker has run enabled in a canary
soak with matching results (the parity tests plus the canary's own logs), not
on the strength of this protocol alone.

## Next stage: what the Rust host retirement leaves open

**Rust host (`native/rust/`) — retired (#890).** The frozen shadow host is deleted. Two Lean
kernels it called still have no Blood family (`clamp_thr`, `evolve_thr`); both stay TS/Lean as
float-dependent production logic. The reasons a replacement Blood host would not have been
viable remain documented policy:

1. _RPC credentials._ `pkg/http/tls` is unaudited and the ownership checker has known gaps:
   keys, signing and RPC auth stay in TS, and a credential-holding sidecar would be a different
   architecture, not a port.
2. _The SQLite position ledger._ `pkg/bsqlite` exists, but two writers with two transactional
   models on one money ledger is the migration risk, not the driver.
3. _The float boundary._ Most host decision kernels take money as cents from a float projection
   (`engine/` computes USD in `number`), so a native host cannot switch until those projections
   are integer-exact in production — a money-path change with its own justification.

**TUI (`cli/tui.ts`) — done.** The screen was a SolidJS component tree over a live poll, so there
was no pure text-formatting function to diff. The harness that made the parity seam
(scripts/blood/tui-frame.tsx) rendered the real component tree headlessly at a **fixed 100x30
viewport** with the poll pinned to a fixture `WatchStatus`; Stage 5 deleted it along with the
Solid tree, leaving the goldens as the frozen contract.

The contract a Blood renderer (`pkg/tui`) must meet:

- **Input**: a `WatchStatus` payload, exactly the `prism status --json` shape, and nothing else.
  No clock, no filesystem, no engine DB: the fixtures under `native/blood/golden/tui/` are the
  only inputs, and the frame is a pure function of them.
- **Viewport**: 100 columns x 30 rows, fixed.
- **Output**: the text of the cell grid, one character per cell, trailing padding trimmed per
  line, `\n` between lines. Colour and terminal style are not part of the contract.
- **Goldens**: `native/blood/golden/tui/frame-<fixture>-100x30.txt`, two fixtures today —
  `full` (two positions, three decisions, safety pause + pending-proposal banners) and `empty`
  (stopped engine, live mode, no positions or decisions).

That prerequisite is now spent: the Blood renderer (`native/blood/tui_frame.blood`) reproduces
both goldens cell for cell — see "Stage 2" above — and `prism tui` renders with Blood only
(Stage 5 deleted the Solid component tree, its harness and its golden test).

**What is not blocked:** more integer kernels, as long as the TypeScript production path is
already integer-exact for them. That is why the lane keeps widening here rather than jumping
to a host whose numbers are still floating point.

## Recommendation

Blood's first real takeovers were **the integer kernel surface, the TUI, and the retirement of
the frozen Rust host** — the kernel surface remains the proven viable lane. Two families
came across in one sitting with exact parity, and the exercise already found the boundary that
matters: nothing that depends on a floating-point intermediate moves without changing the
production computation first. The TUI is the largest body of code with no crypto and no ledger
writes, so it is the biggest safe win once the pre-alpha stabilizes. The Rust host is closer in
risk only because its surface is smaller — but it touches the config and the RPC boundary, so
it moves after the kernel lane has run clean through a release. Keys, signing, settlement, RPC
auth and the SQLite ledger stay in TypeScript, and that is not a temporary judgement: the audit
gap is the reason.

**Wired call sites — phase 2B exit pipeline (`PRISM_BLOOD_KERNEL_WORKER=1`, shadow `PRISM_BLOOD_KERNEL_SHADOW=1`).** The exit/risk/cooldown/rebalance path now dispatches the already-ported integer kernel families through one batched NDJSON request per cooldown arm / per exit evaluation, with the in-process TypeScript computation kept as fallback and shadow oracle (`engine/cycle/blood-exit-pipeline.ts`):

- `tremor-exit` — `evaluateTremorStep` in `engine/cycle/live-exit-evaluation.ts` and `engine/cycle/position-risk-watchdog.ts` (integer-bps PnL, ms timestamps, normalized integer config). Flipped to Blood primary in Phase 4 batch 7 below; the TS predicate and the `evaluateTremorExitTs` / `evaluateTremorVerdictTs` fallbacks are deleted.
- `low-yield` — the fee-density cooldown branch of `computeCooldownForExit` in `engine/cycle/live-pool-signals.ts` and `engine/cycle/position-risk-watchdog.ts` (integer ppm density, integer ms).
- `risk` — the OOR cooldown ladder, escalation counter (`nextOorExitCount`), cooldown horizon/count merge, and consecutive-loss streak inputs shared by the live arm (`engine/cycle/live-pool-signals.ts`, `engine/cycle/position-risk-watchdog.ts`).
- `cooldown-win` — win-aware re-entry cooldown (`resolveReentryCooldownMs`) for the generic post-exit throttle in the same two arm sites.
- `shortfall` — settlement sale-impact guard in `engine/autonomous/settlement-execution.ts` (1e-12 USD BigInt legs + integer bps cap). The Blood kernel became the primary computation in Phase 4 batch 9 (see below); settlement submission itself stays in TypeScript.
- `maker-unwind` — `evaluateMakerUnwindWiring` in `engine/cycle/live-exit-evaluation.ts` and `engine/cycle/live-rebalance-evaluation.ts` (micro-USD gas quantization identical to the TS kernel, integer bps/bins/ms). Flipped to Blood primary in Phase 4 batch 8 below; the TS policy oracle and its fallbacks are deleted.

Skipped in phase 2B because their production inputs are not integer-exact:

- `ta-profit-floor` — since Phase 4 batch 20 the host quantizes USD to cents and `minNetPct` to bps at the edge and the Blood kernel (`ta_pnl_gate_relative` state conjunction) is primary; the float P&L projection stays TypeScript.
- `rebalance-force` — `adjustedRebalanceBenefitUsd` / `phase2RebalanceVerdict` (`engine/rebalance-policy.ts`) compared float USD values; since Phase 4 batch 21 the Blood `rebalance-force` kernels are primary over the quantized cent/bps projection and the float mirrors are deleted (the float probability compare and effective minimum-benefit floor stay TS host projections).
- ~~`exit-impact`~~ — resolved in Phase 4 batch 19: the fractional-basis-point ceiling now runs through the Blood `exit_impact_blocks_units` kernel variant (1e-7 fraction units) and the ENTER skip gate is Blood primary.

Every Blood-primary family now has no TypeScript twin: the duplicated TS math was retired batch by batch (Phase 4 batches 1–27) and the frozen fixtures plus parity scripts are the only oracle. No fixture-covered unwired family remains.

**Phase 4 batch 7 — `tremor-exit` Blood primary.** `evaluateTremorExitKernel` in
`engine/cycle/blood-exit-pipeline.ts` is now the only tremor computation at both
production call sites (`maybeTremorExit` in `engine/cycle/live-exit-evaluation.ts`
and `evaluateTremorVerdict` in `engine/cycle/position-risk-watchdog.ts`). It uses
`runBloodKernelPrimary` (`engine/blood-kernels-worker.ts`): the persistent worker
is always dispatched regardless of `PRISM_BLOOD_KERNEL_WORKER`, and there is no
TypeScript twin. The duplicated `evaluateTremorStep` state machine
(`engine/tremor-exit.ts`), `evaluateTremorExitTs`
(`engine/cycle/blood-exit-pipeline.ts`), `maybeTremorExitTs` /
`evaluateTremorVerdictTs` and the second tracker `evaluate` entry point are
deleted. The module keeps the `normalizeTremorExitConfig` input projection,
`tremorReasoning` formatter and the bounded `TremorTracker` state container. The
committed `native/blood/fixtures/tremor-exit-cases.json` (570 deduplicated rows)
plus `scripts/blood/parity-tremor-exit.ts` are the frozen oracle; the projection
in `scripts/blood/tremor-exit-projection.ts` now only validates the normalized
integer config, and `scripts/blood/gen-tremor-exit-fixtures.ts` no longer
recomputes expectations. The Lean twin tests in `bench/lean-parity.test.ts` read
the same frozen fixture. Disabled configs and non-finite inputs still fail
closed without dispatching.

**Failure policy (worker-absent) — fail-safe hold.** When tremor-exit cannot
answer — missing Blood binary, worker crash, request timeout, malformed JSON, a
schema-invalid response, or a typed kernel error — `evaluateTremorExitKernel`
logs a warning naming the family/error and returns a `valid: false` verdict with
`exit: false` and the prior tremor state unchanged. An exit is an irreversible
market action that cannot be synthesized from a missing verdict, and mutating
the tracker from partial data would corrupt later arming; holding keeps the
deterministic protective exits (position loss cap, stop-loss, watchdog exits)
active while the unavailable gate is retried on the next poll. Primary
evaluations increment the same per-family counters as the soak path (failures
count as `fallbacks`), so `GET /v1/capabilities` → `bloodKernel` and
`bun run blood:probe` keep reporting the family. `bench/tremor-exit.test.ts`
and `bench/blood-exit-pipeline.test.ts` cover the kernel verdicts and each
failure path.

**Phase 4 batch 9 — settlement shortfall guard Blood primary.** The settlement sale-impact guard (`evaluateShortfallBlocksKernel` in `engine/cycle/blood-exit-pipeline.ts`, called from `resolveSettlementSaleChunk` in `engine/autonomous/settlement-execution.ts`) now evaluates the `shortfall` family's `settlement_shortfall_blocks` kernel as the PRIMARY computation through `runBloodKernelPrimary` (`engine/blood-kernels-worker.ts`): the persistent worker is always used (it no longer depends on `PRISM_BLOOD_KERNEL_WORKER`) and there is no TypeScript twin. The duplicated TypeScript BigInt predicate (`settlementShortfallBlocks`) and the `autonomous-runtime` re-export are deleted; `settlementLegsFixedUsd` stays as the input projection, and the committed fixture `native/blood/fixtures/settlement-shortfall-cases.json` plus `scripts/blood/parity.ts` (`shortfall`) and the Lean twin are the frozen oracle. Quote probing, dyadic chunking, job persistence and settlement submission stay TypeScript by rule.

**Failure policy (worker-absent) — fail closed.** When the kernel cannot answer — missing Blood binary, worker crash, request timeout, malformed JSON, a schema-invalid response, a typed kernel error, or legs outside the kernel's u64 domain (`spot_fixed * 10000` overflow) — the guard logs a warning naming the family and error code and returns `true` (blocks the quoted sale). A blocked quote steps the settlement down the dyadic probe ladder (½, ¼, ⅛) and re-queues the remainder; even when every chunk breaches, the ⅛ dust-floor quote is still sold, so settlement keeps progressing in smaller lower-impact pieces instead of dumping the full position at an unverifiable price. An unpriceable leg stays the kernel's documented blind domain (zero sentinel, never blocks). Primary evaluations increment the same per-family counters as the soak path (failures count as `fallbacks`), so `GET /v1/capabilities` → `bloodKernel` and `bun run blood:probe` keep reporting the retired family. `bench/blood-shortfall-guard.test.ts` covers the kernel verdicts and each fail-closed path (missing binary, crash, timeout, malformed JSON, wrong shape, out-of-domain legs).

**Wired call sites — phase 2C policy / ops / companion guards (`PRISM_BLOOD_KERNEL_WORKER=1`, shadow `PRISM_BLOOD_KERNEL_SHADOW=1`).** The policy, companion, wallet-reserve, priority-fee, strategy, systemone, version-policy and Token-2022 guard surface now dispatches its already-ported integer kernel families through one batched NDJSON request per evaluation, with the TypeScript computation kept as fallback and shadow oracle (`engine/blood-policy-kernels.ts`). Native family names are verified against `native/blood/prism_kernels.blood` (`FAMILIES`): `policy-guards`, `companion-guard`, `wallet-reserve`, `tx-priority`, `strategy-guards`, `systemone`, `version-policy` and `token2022`.

- `policy-guards` — `lane_cap_allows` at the normal-lane cap (`engine/cycle/live-entry-lanes.ts` + the `live-entry-gates.ts` cap-full fetch skip), `should_hold_for_supervised_approval` at the supervised hold (`engine/cycle/live-decision-risk.ts`), and `rebalance_direction_ok` at the directional rebalance gate (`engine/cycle/live-rebalance-evaluation.ts`), all integer-exact counts/bins/booleans. Flipped to Blood primary in Phase 4 batch 10 below; the TS twins are deleted.
- `companion-guard` — `authorizeCompanionCommandKernel` in the companion bot router (`engine/companion-bot-router.ts`) projects the frozen command code/key class/confirmation fields to integer/boolean inputs; missing or non-integer confirmation timings project to the fail-closed expired state. Flipped to Blood primary in Phase 4 batch 13 below; the TS twin is deleted and the projection data stays.
- `wallet-reserve` — the portfolio drawdown, per-pool allocation fit/headroom and size-gate decisions (`engine/cycle/live-decision-risk.ts` via `evaluateRisk` overrides), the per-pool allocation gate in both ENTER lanes (`engine/cycle/live-entry-lanes.ts`, `engine/cycle/live-entry-gates.ts`), and the SOL-entry lamport estimate (`checkEnterSolReserve`) dispatch on the shared micro-USD / lamport grid.
- `tx-priority` — the async dynamic priority-fee estimator clamp (`resolveDynamicPriorityFeeEstimate` → `clampEstimate` in `engine/tx-priority.ts`) and the static instruction builder (`selectedPriorityFeeInstruction`, now async) both dispatch `priority_fee_micro_lamports`/`priority_fee_lamports` on integer lamports/CU through the primary kernel with no TS twin (Phase 4 batch 12); worker-absent fails safe to a zero priority fee.
- `strategy-guards` — `drift_rejects` at the proposal ENTER hard floor (`engine/cycle/live-decision-risk.ts` + `driftHardFloorReason` override) and `accrual_allowed` at paper fee accrual (`engine/cycle/live-pool-valuation.ts`).
- `systemone` — `systemone_cohort_floor` and `systemone_promotion_ready` through `buildSystemOneReportKernel` (`cli/systemone.ts`), which captures the promotion inputs in one report pass and feeds the kernel decisions into the report. Flipped to Blood primary in Phase 4 batch 15 below; the TS twins are deleted.
- `version-policy` — `version_policy_blocks_action` at the shared enter-only version gate (`engine/cycle/live-decision-risk.ts`).
- `token2022` — `token2022_screen_safe` at the adapter raw-mint screen (`engine/adapter/live/market-and-pool.ts`, both the per-mint fetch and the batch prefetch path) over the exact integer extension-kind/config-unsafe projection.

Skipped subkernels (production input is not integer-exact or the production decision is synchronous pure provenance):

- `policy-guards` `active_depth_cap_cents` — production `activeBandDepthCapUsd` multiplies float USD by a float fraction; the kernel's whole-cent/bps grid is a fixture projection, not the production value.
- `policy-guards` `entry_range_compatible` — the production `resolveEntryRangeSupport` also owns deposit-leg orientation, the empty-bin margin and slippage semantics; the kernel only models the side-orientation predicate.
- `policy-guards` `cooldown_min_reentry_floor` / `reshape_due` — integer-exact fixture kernels that were never wired into the pre-entry guard path; this batch leaves them behind the existing TypeScript helpers (`applyMinReentryFloor`, `redistributionDue`).
- `strategy-guards` `fee_known` — production `hasMeasuredFees` is a synchronous provenance predicate consumed across the metrics pipeline; it stays TypeScript.
- `version-policy` `blocks_enter` state conjunction — `evaluateVersionPolicy` computes the fail-open state from signed policy bytes/cache verification; only the action gate dispatches through the kernel.
- `companion-guard` non-integer timing inputs — projected to the fail-closed expired state rather than passed as invalid u64/i64 values.
- `systemone` report metric arithmetic — the per-check promotion booleans (float PnL/win-rate/profit-factor comparisons, Brier scores, calibration availability) and the observed-event label ratios in `engine/systemone-calibration.ts` stay TypeScript; the kernels cover only the exact integer cohort floor and the boolean promotion conjunction. The System One API gate/rate-limit/breaker/budget state, shadow stress-halve arithmetic and SQLite verdict persistence stay TypeScript by rule.

All eight policy/ops/companion families above are now Blood-primary with no TypeScript twin (Phase 4 batches 10–15): the duplicated TS math is deleted and the committed fixtures plus parity scripts remain as the contract. Remaining TS helpers are input projections and provenance predicates, such as the `policy-guards`, `strategy-guards`, and `version-policy` subkernels called out above.

**Phase 4 batch 9 — settlement shortfall guard Blood primary.** The settlement sale-impact guard (`evaluateShortfallBlocksKernel` in `engine/cycle/blood-exit-pipeline.ts`, called from `resolveSettlementSaleChunk` in `engine/autonomous/settlement-execution.ts`) now evaluates the `shortfall` family's `settlement_shortfall_blocks` kernel as the PRIMARY computation through `runBloodKernelPrimary` (`engine/blood-kernels-worker.ts`): the persistent worker is always used (it no longer depends on `PRISM_BLOOD_KERNEL_WORKER`) and there is no TypeScript twin. The duplicated TypeScript BigInt predicate (`settlementShortfallBlocks`) and the `autonomous-runtime` re-export are deleted; `settlementLegsFixedUsd` stays as the input projection, and the committed fixture `native/blood/fixtures/settlement-shortfall-cases.json` plus `scripts/blood/parity.ts` (`shortfall`) and the Lean twin are the frozen oracle. Quote probing, dyadic chunking, job persistence and settlement submission stay TypeScript by rule.

**Failure policy (worker-absent) — fail closed.** When the kernel cannot answer — missing Blood binary, worker crash, request timeout, malformed JSON, a schema-invalid response, a typed kernel error, or legs outside the kernel's u64 domain (`spot_fixed * 10000` overflow) — the guard logs a warning naming the family and error code and returns `true` (blocks the quoted sale). A blocked quote steps the settlement down the dyadic probe ladder (½, ¼, ⅛) and re-queues the remainder; even when every chunk breaches, the ⅛ dust-floor quote is still sold, so settlement keeps progressing in smaller lower-impact pieces instead of dumping the full position at an unverifiable price. An unpriceable leg stays the kernel's documented blind domain (zero sentinel, never blocks). Primary evaluations increment the same per-family counters as the soak path (failures count as `fallbacks`), so `GET /v1/capabilities` → `bloodKernel` and `bun run blood:probe` keep reporting the retired family. `bench/blood-shortfall-guard.test.ts` covers the kernel verdicts and each fail-closed path (missing binary, crash, timeout, malformed JSON, wrong shape, out-of-domain legs).

**Phase 4 batch 10 — `policy-guards` Blood primary.** The three wired pre-entry policy guards in `engine/blood-policy-kernels.ts` (`laneCapAllowsKernel`, `shouldHoldForSupervisedApprovalKernel`, `rebalanceDirectionOkKernel`) now dispatch through `runBloodKernelPrimary`: the persistent worker is always called regardless of `PRISM_BLOOD_KERNEL_WORKER`/`PRISM_BLOOD_KERNEL_SHADOW`, and there is no TypeScript twin. The duplicated predicates are deleted: `laneCapAllows` (`engine/strategy-service.ts`), `shouldHoldForSupervisedApproval` (`engine/cycle/proposal-dispatch.ts`) and `rebalanceDirectionOk` (`engine/rebalance-policy.ts`), plus the `program.ts` re-export. Every caller moved to the primary kernel: the normal-lane cap gate (`checkNormalLaneCap` in `engine/cycle/live-entry-lanes.ts`) and the cap-full TA-fetch skip (`normalEntryCapBlocked` / `skipTaSignalFetch` in `engine/cycle/live-entry-gates.ts`, now Effect lanes), the supervised hold (`engine/cycle/live-decision-risk.ts`) and the directional rebalance gate (`engine/cycle/live-rebalance-evaluation.ts`); each host seam keeps `failOpenPromise` with the gate's constant failure value instead of a TS fallback. A finite half-bin rebalance delta (odd-width bin centers) is projected to its exact sign before dispatch; the kernel decision depends only on sign.

**Failure policy (worker-absent) — fail open per gate.** Missing Blood binary, worker crash, request timeout, malformed JSON, a schema-invalid response, a typed kernel error, or an out-of-domain host input logs a warning naming the family/error and returns the permissive value: `lane_cap_allows` → `true` (ENTER allowed; global `MAX_OPEN_POSITIONS` and risk gates still apply), `should_hold_for_supervised_approval` → `false` (decision not held; deterministic EXIT/HOLD are never held), `rebalance_direction_ok` → `true` (rebalance allowed; exits keep their protective gates). These gates block entry/reshaping rather than liquidating, so the established entry-gate convention (same as the TA ENTER damper) is fail-open: a Blood outage must not freeze the normal lane or recovery rebalances. Primary evaluations increment the same per-family soak counters (failures count as `fallbacks`), so `GET /v1/capabilities` → `bloodKernel` and `bun run blood:probe` keep reporting `policy-guards`.

Skipped float/semantics subkernels stay TS: `active_depth_cap_cents` (production `activeBandDepthCapUsd` multiplies float USD by a float fraction) and `entry_range_compatible` (production `resolveEntryRangeSupport` owns leg orientation, empty-bin margin and slippage). Frozen oracle kept: `native/blood/fixtures/policy-guard-cases.json` (312 rows) is unchanged; `scripts/blood/parity-policy-guards.ts` compares Blood output against the committed expectations for the three primary kernels (and still cross-checks the remaining TS helpers); `scripts/blood/gen-policy-guard-fixtures.ts` computes the frozen spec locally without the retired imports, and `bench/lean-parity.test.ts` reads the same fixture. Test shards without the Blood toolchain use the shared test-only `bench/fixtures/blood-ta-enter-shim.ts` stand-in (extended to answer the three policy-guard gates); real binaries win when present.

**Phase 4 batch 11 — `wallet-reserve` Blood-primary.** The wallet-reserve integer decision math is now Blood primary: `engine/blood-policy-kernels.ts` dispatches the `wallet-reserve` family unconditionally (regardless of `PRISM_BLOOD_KERNEL_WORKER` / `PRISM_BLOOD_KERNEL_SHADOW`) with no TypeScript fallback for the portfolio drawdown gate (`drawdown_blocks`), the per-pool size-cap/headroom compares (`within_allocation_cap`, `allocation_headroom_micro`), the per-pool allocation gate (`alloc_approved` / `alloc_adjusted`), the SOL entry estimate (`entry_sol_lamports`), and the proposal sizing caps (`allocation_cap_micro`). The mirrored TypeScript helpers (`portfolioDrawdownExceeded`, `allocationCapUsd`, `allocationHeadroomUsd`, `withinAllocationCap`, `evaluatePerPoolAllocation`, `sizeGateVerdict` in `engine/risk-service.ts`; `estimateEntrySolLamports`, `usdToLamports` in `engine/entry-sol-budget.ts`) are deleted from the production modules. Callers migrated: `engine/cycle/live-decision-risk.ts` (risk overrides now computed for every fresh-capital decision, SOL reserve estimate, and agent-proposal sizing), `engine/cycle/live-entry-lanes.ts` / `live-entry-gates.ts` (per-pool allocation), `engine/cycle/sol-budget.ts` (`resizeEnterToFreeSol` now an Effect), `engine/cycle/launch-helpers.ts` (`resolveScaleInSolCost` now an Effect), and `engine/entry-sol-budget.ts` (fit search uses kernel `entry_fits` checks; the closed-form max-size bound and float-dollar search stay TS).

Failure policy (worker/absent) — **fail closed per gate**: missing binary, worker crash/timeout, malformed/wrong-schema response, typed kernel error, or an input the integer grid cannot represent applies the gate's policy with a rate-limited `blood_kernel_primary_fallback` warning. Drawdown/allocation/size overrides return `{ drawdownExceeded: true, withinAllocationCap: false, allocationHeadroomUsd: 0 }` (block fresh capital); the per-pool allocation gate returns `{ approved: false, adjustedDepositUsd: 0 }` (refuse the ENTER); the SOL entry estimate returns a fail-closed lamports sentinel above any plausible budget so the entry is skipped and the resize returns `null`; proposal sizing returns `unavailable: true` and refuses the proposal. These gates cap fresh capital, so an unavailable kernel must never admit a larger entry than the exact integer decision would.

Skipped parts (documented, stay TS): host projections (`usdToMicroUsd` rounding to integer micro-USD, percent rounding to integer ppm, counts/booleans); human-readable rejection reason strings; the float-dependent SOL-budget resize search bounds (`maxAffordableEntryUsd`, whole-dollar search, micro-USD size compares); and the pure synchronous offline replay core (`decidePool` / offline backtest and synchronous `evaluateAgentProposal` fallback) which cannot await the worker and reads the frozen synchronous compare copy in `scripts/blood/oracle-replay-wallet-reserve.ts` (the live path never calls it). Frozen oracle kept: `native/blood/fixtures/wallet-reserve-cases.json`, `scripts/blood/gen-wallet-reserve-fixtures.ts`, `scripts/blood/parity-wallet-reserve.ts`, `bench/wallet-reserve-exact.test.ts`, and the new `bench/blood-wallet-reserve-primary.test.ts` (primary dispatch with flags off, kernel verdicts, and each fail-closed path).

**Phase 4 batch 4 — `ticket-sizing` Blood-primary.** The effective min-ticket skip (`belowEnterMinTicketEffect` in `engine/cycle/entry-min-ticket.ts`) now dispatches the `ticket-sizing` kernel as the primary implementation: the persistent worker is used regardless of `PRISM_BLOOD_KERNEL_WORKER`/`PRISM_BLOOD_KERNEL_SHADOW`, and `minTicketRequest` carries no TypeScript oracle. The duplicated TypeScript predicate (`belowEffectiveMinTicket` in `engine/entry-sizing.ts`) is deleted; an off-ppm-grid `MIN_ENTRY_SIZE_PCT` (a production input the integer kernel cannot represent exactly) stays on the exact TypeScript cross-multiply path. Remaining callers migrated before the deletion: the runner/normal rotation ticket checks in `engine/cycle/live-entry-lanes.ts` (now awaited as Effect lanes), replay `engine/cycle/decide-pool.ts`, and the offline `engine/book-economics-experiment.ts` now use the integer effective-min threshold helpers instead of the deleted predicate. Worker-absent failure policy: keep the gate alive through the existing integer effective-min helpers (`effectiveEntryMinTicketUsd` + `usdBelowUsdThreshold`, including the extra capital-policy floor) and fail OPEN when the size/floor is absent or non-finite, with a rate-limited `blood_kernel_primary_fallback` warning; off-ppm-grid percentage inputs still decide on the exact TypeScript path. The frozen oracle stays: `native/blood/fixtures/ticket-sizing-cases.json`, the `ticket-sizing` leg of `scripts/blood/parity.ts` (now compares Blood against the committed expected values rather than a deleted TS predicate), `scripts/blood/gen-ticket-sizing-fixtures.ts` and `bench/ticket-sizing-exact.test.ts`; `bench/blood-entry-kernels.test.ts` covers primary dispatch with both flags off, the worker-absent fail-closed policy, and the off-grid TS path.

**Phase 4 TS-oracle retirement — batch 3: entry-band, runner-guards provenance and sol-bid primary (2026-12-28).** These three entry-geometry families are now Blood primary at their wired call sites. `loadBloodEntryGeometryKernelDecisions` in `engine/cycle/live-entry-gates.ts` dispatches them once per pool-cycle before Phase 2 (rebalance/chase/relist geometry) and the ENTER candidate evaluation reuses the same decisions. `runnerProvenanceRequest`, `solBidLaneRequest` and `entryBandRequest` in `engine/blood-entry-kernels.ts` carry `primary: true`, so the persistent worker is invoked even when `PRISM_BLOOD_KERNEL_WORKER` / `PRISM_BLOOD_KERNEL_SHADOW` are unset; the remaining entry requests stay behind the default-off flags with their TypeScript oracle fallback.

- **Retired TypeScript:** `fitsBelowMarketBand` in `engine/entry-range-guard.ts` (`minDipOffsetBins` stays as the shared floor), the inline runner-provenance truth table in `isRunnerLaunchEntry` (`engine/cycle/entry-geometry.ts`, which now takes only the Blood provenance decision), and the two `solBidResearchActive(...)` fallback calls inside `entry-geometry.ts`. The `solBidResearchActive` helper itself stays in `engine/sol-bid-research.ts` for its other production callers (`live-exit-evaluation`, `live-decision-risk`, `live-decision-execution`, `live-pool-screening`, `live-pool-support`, `position-risk-watchdog`, `scan-universe`, `paper-ledger`).
- **Worker-absent failure policy (fail closed):** `entry-band` reports `fits: false` for every row, `runner-guards` provenance reports `false`, and the `sol-bid` lane reports inactive (`false`). Consumption is explicit: an absent `solBidResearchActive` or `entryBand` decision makes `resolveRunnerEntryGeometry` / `resolveRunnerBandGeometry` refuse the runner band (`[sol-bid-range] ... unavailable` / `[runner-band] ... unavailable`) rather than funding an unverified geometry, and `isRunnerLaunchEntry(undefined)` is `false`.
- **Oracle kept:** `native/blood/fixtures/entry-band-cases.json`, `runner-guard-cases.json` and `sol-bid-cases.json`, the parity scripts (`scripts/blood/parity-entry-band.ts`, `parity-runner-guards.ts`, `parity-sol-bid.ts`), fixture generators, Lean parity and property tests. In Phase 4 batch 16 the remaining live-oracle imports in those scripts were replaced by frozen fixture-authoring copies in `scripts/blood/oracle-entry-band.ts`, `scripts/blood/oracle-runner-guards.ts` and `scripts/blood/oracle-sol-bid.ts`; the committed fixture tables are the frozen contract. `bench/blood-entry-kernels.test.ts` covers primary dispatch with flags off and the fail-closed worker-absent policy.

**Phase 4 batch 14 — `token2022` Blood primary.** The raw-mint Token-2022 safety
screen (`engine/token2022-screen.ts`) now dispatches the `token2022` kernel family
as the PRIMARY computation through the shared persistent worker: the screen rows
are sent regardless of `PRISM_BLOOD_KERNEL_WORKER`/`PRISM_BLOOD_KERNEL_SHADOW`,
and there is no TypeScript twin. The mirrored TypeScript screen (`screenToken2022Mint`
and its per-extension reject decision) and the duplicated raw-byte parser
(`parseToken2022Entries` / `token2022ConfigUnsafe` in `engine/blood-policy-kernels.ts`)
are deleted. `engine/token2022-screen.ts` keeps only the decode-only
`decodeToken2022Mint` projection: `unpackMint` + strict TLV parsing, authorities,
extension names, the integer-exact per-entry `(kind, config_unsafe)` inputs and the
human-readable reject-reason diagnostics (the reason text is attached only to the
entries the Blood kernel reports as rejected). Legacy SPL mints, undecodable
accounts and uninitialized mints keep their structural terminal verdict without a
kernel row. Every TS caller migrated: the adapter per-mint read and the cycle-top
batch prefetch in `engine/adapter/live/market-and-pool.ts` now consume only the
async `screenToken2022MintKernel` / `screenToken2022MintsKernel`.

**Failure policy (worker-absent) — fail closed.** When the kernel cannot answer —
missing Blood binary, worker crash, request timeout, malformed JSON, a schema-invalid
response, a missing screen row, or a partial entry-verdict set — no mint is declared
safe: the result is `decodable: false, safe: false` with a reason naming the failure.
That rides the existing "screen unavailable/decode failed" channel, so a live ENTER
fails closed while paper keeps its documented read-failure resilience and nothing is
persisted to the universe safety-exclusion ledger; a transient Blood outage never
permanently excludes a healthy mint and never admits an unvetted one. Primary
evaluations increment the same per-family counters as the soak path (failures count
as `fallbacks`), so `GET /v1/capabilities` → `bloodKernel` and `bun run blood:probe`
keep reporting the family. The committed `native/blood/fixtures/token2022-cases.json`
plus `scripts/blood/parity-token2022.ts` (frozen-law re-validation and Blood
comparison), `scripts/blood/gen-token2022-fixtures.ts` (frozen fixture validator) and
the Lean parity vectors stay as the frozen oracle. Skipped subkernel: none — the
`entry`, `tlv` and `screen` kernels already existed; `transferFeeEnabled` stays a
TypeScript decode projection of the decoded config (not a screen decision).

**Phase 4 batch 15 — `systemone` promotion gate Blood primary.** The System One promotion gate (`buildSystemOneReportKernel` in `engine/blood-policy-kernels.ts`) now evaluates the `systemone` family's `systemone_cohort_floor` and `systemone_promotion_ready` kernels as the PRIMARY computation through `runBloodKernelPrimary`: the persistent worker is always invoked regardless of `PRISM_BLOOD_KERNEL_WORKER`/`PRISM_BLOOD_KERNEL_SHADOW` and there is no TypeScript twin. The mirrored TypeScript helpers (`systemOneCohortFloor` and `systemOnePromotionReady`) and their module are deleted; `buildSystemOneReport` now takes the kernel decisions as a required argument, and every caller (CLI report, probe, System One report tests) migrated to the kernel. The committed fixture `native/blood/fixtures/systemone-cases.json`, `scripts/blood/gen-systemone-fixtures.ts` (frozen fixture-authoring copies), `scripts/blood/parity-systemone.ts` and the Lean twins remain as the frozen oracle.

Failure policy per gate (missing binary, worker crash/timeout, malformed response, schema-invalid result, or inputs outside the integer domain): worker-absent `systemone_promotion_ready` fails CLOSED (`false` — an unverified gate never promotes System One), and `systemone_cohort_floor` fails CONSERVATIVE to an unattainable floor (`Number.MAX_SAFE_INTEGER` — `perCohortMinSamples` stays false, never lowering the per-cohort bar). Skipped float-dependent parts stay TypeScript: the report's per-check metric arithmetic (PnL, win-rate, profit-factor, Brier/calibration comparisons), `deriveObservedEventLabels` ratios, shadow stress-halve sizing, the API gate/rate-limit/budget state and SQLite persistence.

**Phase 4 batch 16 — parity-harness freeze and cleanup (2026-12-28).** The remaining live-TS oracle imports in the Blood-primary families' fixture generators and parity scripts were replaced with frozen fixture-authoring copies, so no Blood-primary family's parity gate recomputes its expected columns from the live TypeScript implementation. New frozen oracle modules: `scripts/blood/oracle-entry-band.ts`, `scripts/blood/oracle-runner-guards.ts`, and `scripts/blood/oracle-sol-bid.ts`. `parity-entry-band.ts`, `parity-runner-guards.ts`, and `parity-sol-bid.ts` now compare every Blood row against the committed fixture expected columns, while their generators reproduce the fixtures byte-for-byte from the frozen copies. All fixtures were left untouched; `verify:blood`, `blood check/test/lint`, and the generator sync run stay green. The open batch 6 family (`cooldown`, `low-yield`, `cooldown-win`, PR #1188 / branch `capy/blood-takeover-phase-4-5`) was deliberately not touched; its parity/generator freeze lands after that PR merges.

**Phase 4 batch 17 — `capital-exit` and `tvl-threshold` Blood primary (2026-12-28).** Both
fixture-backed families are now Blood primary through the shared primary entry batch
(`primary: true` in `engine/blood-entry-kernels.ts`, dispatching the persistent worker
regardless of `PRISM_BLOOD_KERNEL_WORKER` / `PRISM_BLOOD_KERNEL_SHADOW`), with no TypeScript
twin on the live paths.

- **`capital-exit` (native family `capital`).** `capitalExitRequest` projects the stop-loss
  and trailing-drawdown legs onto the frozen `capital` kernel and replaces the deleted
  `stopLossBreached` / `trailingDrawdownBreached` predicates (only the projection helpers
  stay in `engine/capital-exit-guards.ts`). Live stop-loss dispatch is
  `resolveStopLossOverride` in `engine/cycle/capital-exit-kernels.ts`, called by
  `resolveDecisionRiskResult` in `engine/cycle/live-decision-risk.ts` and threaded through
  `RiskCapitalExitOverrides` into `evaluateRisk`. Live trailing-drawdown dispatch is
  `evaluateLiveTrailingStopExit` (same module), called by `checkTrailingStopExit` in
  `engine/cycle/live-exit-evaluation.ts`. The synchronous offline replay core
  (`decidePool` / `evaluate-pool.ts` / direct `evaluateRisk` tests) keeps the exact BigInt
  comparison copy in `scripts/blood/oracle-replay-capital-exit.ts`; the live path never calls it.
- **Failure policy, `capital-exit`:** stop-loss risk gate **fail CLOSED** — a worker/crash/
  malformed response or an out-of-domain leg (negative/non-finite mark, >u64 1e-12-USD
  value, >10000 bps) treats the position as breached, so the protective HOLD/REBALANCE
  rejection still fires; trailing-drawdown EXIT **fail SAFE** — the same failures return
  `breached: false` and leave the breach counter untouched, so an unavailable kernel can
  never liquidate a position.
- **`tvl-threshold`.** `tvlThresholdRequest` (family `tvl-threshold`) is primary at the
  four gate sites: the entry pre-filter floor (`engine/cycle/live-pool-screening.ts` →
  `PreFilterKernelDecisions.tvlRejected`), the candidate `2×`/lane floor
  (`engine/cycle/live-entry-gates.ts` → `CandidateGateKernelDecisions.tvlPasses`), the
  hot-window depth band / empty-band check (`engine/cycle/live-pool-support.ts` via
  `hotWindowTvlThresholdRow` → `evaluateHotWindowEnter`), and the market-gate min/max TVL
  checks (`engine/market-gate.ts` batch `tvlThreshold` decisions). The retired TS max-TVL
  helper `usdAboveUsdThreshold` is deleted from `engine/fixed-usd.ts`.
- **Failure policy, `tvl-threshold`:** **fail CLOSED** on every gate (missing binary,
  worker crash/timeout, malformed response, missing row, or an out-of-domain micro-USD/ppm
  operand): the conservative decision is `belowFloor: true`, `aboveTwoX: false`,
  `belowMinShare: true`, `aboveMaxShare: true`, `insideDepthBand: false`, `emptyBand: true`,
  so the pool/candidate/hot entry is rejected and the market gate reports the missing
  decision as `[blood-kernel-unavailable]`; an unavailable kernel never admits an entry.
- **Kept as frozen oracle:** `native/blood/fixtures/capital-exit-cases.json` (324 rows) and
  `native/blood/fixtures/tvl-threshold-cases.json` (368 rows) are unchanged;
  `scripts/blood/parity.ts`, `scripts/blood/gen-capital-fixtures.ts` and
  `scripts/blood/gen-tvl-threshold-fixtures.ts` reproduce them byte-for-byte; new
  `scripts/blood/oracle-capital-exit.ts` and `scripts/blood/oracle-tvl-threshold.ts` back the
  primary oracle helper / test serve shim. Host projections and human-readable reason strings
  stay TypeScript, as does the synchronous offline replay path described above.

**Phase 4 batch 18 — `fee-decay` Blood family and primary wiring (2026-12-28).** New
`fee-decay` kernel family (`native/blood/fee_decay_kernels.blood`) ports the existing
Lean twins `fee_decay_peak` and `fee_decay_fires` with integer cents/bps inputs,
295 fixture rows, `scripts/blood/gen-fee-decay-fixtures.ts`,
`scripts/blood/parity-fee-decay.ts`, `scripts/blood/oracle-fee-decay.ts`, Lean parity
row checks and four `native/blood/kernel_tests.blood` law replays. The live normal-lane
1h fee-decay EXIT (`checkFeeDecayExit` in `engine/cycle/live-exit-evaluation.ts`) now
dispatches `feeDecayRequest` (`engine/blood-entry-kernels.ts`, `primary: true`) through
`evaluateFeeDecayKernel` (`engine/cycle/fee-decay-kernels.ts`), the shared primary
entry batch, regardless of the opt-in worker/shadow flags and with no TypeScript twin
on the live path. The per-position peak map now stores integer cents
(`feeDecayPeakCents`); a measured observation advances the peak even when the age gate
suppresses the exit. Failure policy: fail SAFE — worker absence/crash/malformed
response or an out-of-domain row returns `fires: false` with the previous peak
preserved (never liquidate a position on an unavailable kernel, never lower the
observed peak). The retired TS predicates (`feeDecayExitFires`,
`updateFeeDecayPeak`, `trackFeeDecayPeak`) moved to the synchronous replay copy
`scripts/blood/oracle-replay-fee-decay.ts` / were deleted from production; `decidePool` and the
offline backtest simulator read the replay copy. Host projections (measured USD
conversion, normal-lane predicate, reasoning string) stay TypeScript. Note: the
`[fee-decay]` reasoning now reports the peak from the kernel's cent state.

**Phase 4 batch 18 — `fee-il` and `config-units` Blood primary (2026-12-28).** Both
fixture-backed families are now Blood primary through the shared primary batch path
(`runBloodKernelBatchPrimary`), dispatching the persistent worker regardless of
`PRISM_BLOOD_KERNEL_WORKER` / `PRISM_BLOOD_KERNEL_SHADOW`, with no TypeScript twin on the
live paths.

- **`fee-il`.** `engine/blood-fee-il-kernels.ts` dispatches the three integer gate predicates
  (`exit_fires`, `enter_blocked`, `candidate_passes`) over the fixed-point model quantized at
  the ingestion edge by `engine/fee-il-model.ts` (`PoolMetrics.feeIlModel` → quantized
  `QuantizedPoolFacts.feeIlModel`). The float `feeIlRatio` stays TypeScript for
  ranking/display (weighted score, confidence, audit rows). The retired TS mirrors are
  the integer oracle (`fee-il-exact`) and the float predicate (`fee-il-exit`), both retired.
  Live call sites: the `[fee-il]` capital-protection EXIT
  (`checkFeeIlExit` in `engine/cycle/live-exit-evaluation.ts`, including the launch lane),
  the `[fee-il-gate]` ENTER floor and the candidate ×1.5 leg
  (`engine/cycle/live-entry-gates.ts`, with the kernel verdict threaded into
  `evaluateCandidateGates` via `CandidateGateKernelDecisions.feeIlPasses`). The synchronous
  offline replay core keeps the exact integer copy in `scripts/blood/oracle-replay-fee-il.ts` (the live
  path never calls it), matching the `capital-exit-replay.ts` pattern.
- **Failure policy, `fee-il`:** the EXIT gate fails **SAFE** (`fires: false` — an unavailable
  kernel or a missing legacy model never liquidates a position); the `[fee-il-gate]` ENTER floor fails **CLOSED**
  (blocked) but only when IL protection is on and fees are measured (unknown/modeled ratios
  still get no vote and never block); the candidate ×1.5 leg fails **CLOSED** (deny
  candidacy) when measured, and passes when the ratio is unknown (no vote). A model **present
  but outside the integer grid** is a deterministic domain rejection, not a worker failure:
  the EXIT gate fires to preserve exit sovereignty, the ENTER/candidate legs fail closed, and
  the rejection is counted in `bloodKernel.families["fee-il"].domainRejections` with an
  explicit warning (the 2027-01 F10 fix; the model is now micro-USD so the grid reaches
  $9,007,199,254.74 instead of ~$9.007M).
- **`config-units`.** `engine/blood-config-units-kernels.ts` dispatches
  `volatility_price_bps_milli`, `is_high_volatility_price_bps` and
  `effective_cycles_for_duration`. Both families' float projections stay TypeScript at the
  ingestion edge (`engine/volatility-units.ts` quantizes bin stddev to milli-bins and divides
  the kernel result back to float bps; the retired raw-bin `VOLATILITY_EXIT_STDDEV` override
  keeps its verbatim float comparison). The retired TS integer twins are
  `volatilityPriceBpsMilli` / `isHighVolatilityPriceBpsMilli`
  (`engine/volatility-units.ts`) and `effectiveCyclesForDuration`
  (`engine/config/cycle-units.ts`). Callers migrated: `isHighVolatilityForPool` /
  `isHighVolatilityPriceBps` / `binVolatilityPriceBps` (now async; live evaluation, TA
  strategy pick, System One shadow heuristic, rebalance `[vol-gate]` labels), and
  `resolveCycleKnobResolution` (now async; config sections `strategy`/`market-scan` and the
  CLI `prism config show` derivation). Non-finite/non-positive inputs keep their documented
  guard values without dispatching; fractional milliseconds are rounded at the boundary.
- **Failure policy, `config-units`:** `volatility_price_bps_milli` and
  `is_high_volatility_price_bps` fail **CLOSED** (null / false — an unavailable kernel never
  fabricates a price-bps reading or fires the high-vol gate); `effective_cycles_for_duration`
  fails **SAFE** to the shared 2-cycle floor (the documented invalid-cadence fallback, never
  extending an exit-confirmation window).
- **Kept as frozen oracle:** `native/blood/fixtures/fee-il-cases.json` (253 rows, including
  the micro-USD cutoff rows) and `native/blood/fixtures/config-units-cases.json` (881 rows)
  stay generator-owned; `scripts/blood/parity.ts`, `scripts/blood/parity-config-units.ts` and the two generators
  reproduce them byte-for-byte from the frozen `scripts/blood/oracle-fee-il.ts` and
  `scripts/blood/oracle-config-units.ts`; the test-only serve shim answers both families.

**Phase 4 batch 19 — `exit-impact` Blood primary (2026-12-28).** The AX-X exit-impact
ENTER skip gate is now Blood primary through the shared primary batch path
(`runBloodKernelBatchPrimary`), dispatching the persistent worker regardless of
`PRISM_BLOOD_KERNEL_WORKER` / `PRISM_BLOOD_KERNEL_SHADOW`, with no TypeScript twin.
`engine/blood-exit-impact-kernels.ts` evaluates the `exit-impact` family over the
quantized 1e-12 USD legs and the fractional-basis-point ceiling (1e-7 fraction units):
the kernel gains `exit_impact_blocks_units`, the overflow-free unit-scale form of the
frozen `exit_impact_blocks` inequality, and a `live` request shape so the committed
`exit-impact-cases.json` fixture and parity path stay byte-identical. `engine/exit-impact.ts`
accepts the `VenueQuote` from the venue seam (`venue.quoteExit`, #1178), keeps the
`exitImpactLegsFixedUsd` quantization and the `resolveExitImpactProbe` lane/leg selection,
and deletes the mirrored TS comparison (`exceedsExitImpactFixedUsd` / `blocksAtFixedUsd`);
the frozen copy lives in `scripts/blood/oracle-exit-impact.ts` and the test serve shim
answers the live shape. Skipped as float-dependent (stays TS): `computeExitImpactPct` /
`exceedsExitImpactPct` (display + Lean parity), `atomicAmountToUsd` (display figures) and
`effectiveEntrySwapCostPct` (float projection into the entry economic gates).
Failure policy: the kernel comparison fails **CLOSED** — a missing binary, worker
failure, malformed response, or legs outside the JSON-safe integer domain skip the ENTER
audited under `[exit-impact]` (a capacity-style skip, never admitting a ticket the
illiquid-exit guard could not clear); the separate quote-probe path keeps its documented
**fail-OPEN** policy (Jupiter transport/timeout/unpriceable legs proceed with an
`[exit-impact unavailable]` note), while a confirmed price-impact-cap refusal still
resolves to `exceeds` and a disabled/non-finite cap or premium/unpriceable leg stays the
kernel's blind domain (no dispatch, no block). The committed fixture, parity check, Lean
twin and kernel boundary tests remain the frozen oracle; `bench/blood-exit-impact-primary.test.ts`
covers the primary dispatch, blind domain and fail-closed policy.

**Phase 4 batch 20 — `falling-knife` and `ta-profit-floor` Blood primary (2026-12-28).**
Both fixture-backed families are now Blood primary through the shared primary entry
batch (`fallingKnifeRequest` / `taProfitFloorRequest` in
`engine/blood-entry-kernels.ts`, `primary: true`), dispatching the persistent worker
regardless of `PRISM_BLOOD_KERNEL_WORKER` / `PRISM_BLOOD_KERNEL_SHADOW`, with no
TypeScript twin on the live paths.

- **`falling-knife`.** `evaluateFallingKnifeHysteresisKernel`
  (`engine/cycle/falling-knife-kernels.ts`), called from `checkNormalFallingKnifeGate`
  in `engine/cycle/live-entry-gates.ts`, dispatches the integer-bps/ms hysteresis kernel.
  The retired TS twin is `evaluateFallingKnifeHysteresis`
  (`engine/falling-knife.ts`); the module keeps only the defaults, the reason formatter
  and the bounded `FallingKnifeHysteresisTracker`. The host projects float percentages
  to integer bps at the edge (the projection and the human-readable message stay TS).
  Failure policy: **fail CLOSED** — worker absence, crash/timeout, malformed response or
  an out-of-domain ms/bps operand returns a blocked verdict with `available: false`, so the
  pool is rejected and the trip memory is left untouched.
- **`ta-profit-floor`.** `evaluateTaProfitFloorKernel` and
  `maybeTaExhaustionExitKernel` (`engine/cycle/ta-profit-floor-kernels.ts`) dispatch both
  the relative floor (`ta_min_net_pct_cents` / `ta_effective_min_net_cents`) and the
  `ta_pnl_gate_relative` state-conjunction gate from the live matching-TA path
  (`checkTaExhaustionExit` in `engine/cycle/live-exit-evaluation.ts`). The retired TS twins
  are `taExhaustionEffectiveMinNetUsd`, `taExhaustionPnlGateSatisfied` and
  `maybeTaExhaustionExit` (`engine/ta-exhaustion.ts`); the synchronous offline replay core
  keeps exact copies in `scripts/blood/oracle-replay-ta-profit-floor.ts` (`decidePool` only). Failure
  policy: **fail SAFE** — worker absence, crash/timeout, malformed response or an
  out-of-domain cents/bps operand returns no exit, so an unavailable kernel never
  liquidates a position. USD-to-cents and `minNetPct`-to-bps quantization and the TA
  indicator/float P&L projection stay TypeScript; the gate decision itself is
  integer-exact (`netMagCents`, `deployedCents`, `minNetUsdCents`, `minNetBps`).
- **Frozen oracle kept:** `native/blood/fixtures/falling-knife-cases.json` (84 rows) and
  `native/blood/fixtures/ta-profit-floor-cases.json` (262 rows) are unchanged;
  `scripts/blood/gen-falling-knife-fixtures.ts`, `scripts/blood/gen-ta-profit-floor-fixtures.ts`,
  `scripts/blood/parity-falling-knife.ts` and `scripts/blood/parity-ta-profit-floor.ts` use
  the new frozen fixture-authoring copies `scripts/blood/oracle-falling-knife.ts` and
  `scripts/blood/oracle-ta-profit-floor.ts`; the other fixture/parity scripts and
  `bench/lean-parity.test.ts` import the frozen copies too, and the test serve shim answers
  both families.

**Phase 4 batch 21 — `copy-signal` and `rebalance-force` Blood primary (2026-12-28).** Both
fixture-covered families now dispatch through the shared primary batch path
(`runBloodKernelBatchPrimary`), regardless of `PRISM_BLOOD_KERNEL_WORKER` /
`PRISM_BLOOD_KERNEL_SHADOW`, with no TypeScript twin on the live paths.

- **`copy-signal`.** `engine/blood-copy-signal-kernels.ts` dispatches the three integer
  policy predicates: `blizz_verdict_disqualifies` (replaces `isBlizzDisqualified` in
  `engine/blizz-wallet-service.ts`), `blizz_boost_included` (replaces `blizzBoostIncluded`),
  and `copy_signal_v2_follower_action` (replaces the inline action map in
  `compileFollowerCopySignalV2`). The Blizz verdict string projects to the kernel's integer
  code at the boundary (unknown = 0); creator actions project ENTER/HOLD/REBALANCE/EXIT to
  codes 1..4. Callers migrated: `cli/blizz.ts` (`walletView` is now async),
  `engine/copy-trading-signals.ts` (`buildCopyBoostResult` is now async and awaits the
  inclusion kernel per wallet), and `engine/copy-signal-v2.ts`
  (`compileFollowerCopySignalV2` is now async; local EXIT is still returned sovereign in the
  host before dispatch). Envelope parsing, Ed25519 signature verification, expiry/future
  skew/replay guards, feed health, confidence, weight clamping and the float
  `effectiveCapUsd` sizing stay TypeScript. Failure policy: `blizz_verdict_disqualifies`
  and `blizz_boost_included` fail **OPEN** (never disqualify / include the allowlisted
  wallet — the overlay's unknown-verdict baseline); `copy_signal_v2_follower_action` fails
  **OPEN** to `action: null` (the local engine continues unimpeded) while local EXIT stays
  sovereign in the host.
- **`rebalance-force`.** `engine/blood-rebalance-force-kernels.ts` dispatches
  `adjusted_rebalance_benefit_cents`, `rebalance_benefit_ok` and `rebalance_force_ok`.
  Live call site: the Phase-2 REBALANCE verdict in
  `engine/cycle/live-rebalance-evaluation.ts` (the adjusted benefit is computed by the
  kernel; the force gate bypasses the minimum floor only when `forceThreshold > 0 AND
  recoveryProb <= forceThreshold` and the carry is strictly positive). Host projections stay
  TypeScript at the ingestion edge: USD money is quantized to whole cents (`Math.round`),
  the crystallization factor to bps (clamped to the config bound [0, 2]), the float
  probability comparison produces `force_eligible`, and the effective minimum-benefit floor
  (`effectiveMinRebalanceNetBenefitUsd`, a float ticket-percentage scaling) stays
  TypeScript before cent quantization. Float-dependent parts skipped from the kernel: the
  signed float display of `adjustedRebalanceBenefitUsd` (the kernel saturates negative
  carry at 0 cents), the float `phase2RebalanceVerdict` probability comparison, and the
  effective floor. The retired TS mirrors (`adjustedRebalanceBenefitUsd`,
  `phase2RebalanceVerdict` from `engine/rebalance-policy.ts`) are deleted. Failure policy
  per gate: all three gates fail **SAFE** — an unavailable/unquantizable adjusted benefit
  is treated as zero carry, and `rebalance_benefit_ok` / `rebalance_force_ok` return false,
  so the verdict is `none` and no range move crystallizes IL without the kernel decision.
- **Kept as frozen oracle:** `native/blood/fixtures/copy-signal-cases.json` (39 rows) and
  `native/blood/fixtures/rebalance-force-cases.json` (2,297 rows) are unchanged; their
  generators and parity scripts use the frozen fixture-authoring copies
  `scripts/blood/oracle-copy-signal.ts` and `scripts/blood/oracle-rebalance-force.ts`, and
  the test serve shim (`scripts/blood/oracle-primary-kernels.ts`) answers both families.

**Phase 4 batch 22 — `market-stage` and `pool-score` Blood primary (2026-12-28).**
Both fixture-backed families are now Blood primary through the shared primary batch
path (`runBloodKernelBatchPrimary`), dispatching the persistent worker regardless of
`PRISM_BLOOD_KERNEL_WORKER` / `PRISM_BLOOD_KERNEL_SHADOW`, with no TypeScript twin on the
live paths.

- **`market-stage`.** `engine/blood-market-stage-kernels.ts` dispatches the ENTER posture
  kernels (`market_stage_entry_action`, `market_stage_blocks_enter`,
  `market_stage_fee_floor_mult_bps`, `market_stage_size_mult_bps`) over the stage code
  (0 unknown, 1 growth, 2 reversal, 3 thin, 4 crash) and integer-bps multipliers projected
  at the ingestion edge from the configured multipliers. The retired TS twin is
  `resolveMarketStageEntryPolicy` (and its private clamp helpers) in
  `engine/market-stage-policy.ts`; the shared policy types/constants and the float
  `applyMarketStageSizeMult` stay TypeScript. Caller migrated: `engine/cycle/live-decision-risk.ts`
  (`currentMarketStagePolicy` is now async; the crash block, thin fee-floor and thin size
  throttle gates await it). Skipped parts that stay TypeScript: the pure float stage
  classifier (`classifyMarketStage` in `engine/market-stage.ts` — SOL SMA spread, fee
  altitude, herding, crash drawdown), the config-bound validation, and the float ENTER-size
  multiplication.
- **`pool-score`.** `engine/blood-pool-score-kernels.ts` dispatches the integer penalty
  ladder (`pool_score_penalty_bps`) and final centi clamp (`pool_score_final`) for one
  projected row. `engine/pool-score.ts` now exposes `computePoolScore` as async dispatching
  that kernel; the retired TS twins are `poolScorePenaltyBps` (the tier/bps ladder) and
  `poolScoreFinalCenti` (the integer clamp). Callers migrated: `engine/cycle/scan-universe.ts`
  rebuilds the active scan set by scoring each discovered universe row through the kernel
  (`rebuildPoolsToScan` / `refreshPoolsToScan` are async and the program lifecycle awaits
  them); `engine/scan-set.ts` keeps the pure ordering (`buildActiveScanSet` takes the
  precomputed `poolScoresByAddress`); `cli/scan-diag.ts` awaits `computePoolScore` for the
  diagnostic table. Skipped parts that stay TypeScript: every float component curve
  (trading activity, LP-activity TVL trend, LP daily fee stability, log-depth liquidity),
  the renormalized weighted average, the unknown-input projections, the penalty label flags
  (display-only strings), and the triage ordering.
- **Failure policy per gate.** `market-stage` fails **OPEN** to the documented no-opinion
  posture (`action: "none"`, `blockEnter: false`, multipliers 1): the posture is an opt-in,
  ENTER-only overlay whose classifier already fails open to `unknown` on missing inputs, so
  an unavailable kernel never blocks or shrinks an ENTER it cannot classify and never touches
  EXIT/REBALANCE. `pool-score` fails **CLOSED** to an unscored result (`score: null`,
  `status: "insufficient_data"`, neutral `penaltyBps: 10000`): the score is diagnostic and
  ordering-only, so a missing kernel never fabricates a numeric score and ordering falls
  back to the measured-APR order. Out-of-grid projections (non-integer/bps overflow) apply
  the same per-family policy.
- **Kept as frozen oracle:** `native/blood/fixtures/market-stage-cases.json` (62 rows) and
  `native/blood/fixtures/pool-score-cases.json` (312 rows) are unchanged; their generators
  and parity checks (`scripts/blood/gen-market-stage-fixtures.ts`, `parity-market-stage.ts`,
  `gen-pool-score-fixtures.ts`, `parity.ts`) reproduce them byte-for-byte from the frozen
  fixture-authoring oracles `scripts/blood/oracle-market-stage.ts` and
  `scripts/blood/oracle-pool-score.ts`; the test-only serve shim answers both families
  (`scripts/blood/oracle-primary-kernels.ts`) and `bench/blood-market-stage-pool-score-primary.test.ts`
  covers primary dispatch with both flags off and both failure policies.

Frozen oracle map (Blood-primary families; the committed fixture table is the contract):

| Family | Fixture | Frozen oracle / parity | Generator |
| --- | --- | --- | --- |
| `entry-band` | `entry-band-cases.json` | `oracle-entry-band.ts` + `parity-entry-band.ts` | `gen-entry-band-fixtures.ts` |
| `runner-guards` | `runner-guard-cases.json` | `oracle-runner-guards.ts` + `parity-runner-guards.ts` | `gen-runner-guard-fixtures.ts` |
| `sol-bid` | `sol-bid-cases.json` | `oracle-sol-bid.ts` + `parity-sol-bid.ts` | `gen-sol-bid-fixtures.ts` |
| `volume-auth` | `volume-auth-cases.json` | `parity.ts` frozen expected columns | `gen-volume-auth-fixtures.ts` |
| `bin-utilization` | `bin-utilization-cases.json` | `parity.ts` frozen expected columns | `gen-bin-utilization-fixtures.ts` |
| `ticket-sizing` | `ticket-sizing-cases.json` | `parity.ts` frozen expected columns | `gen-ticket-sizing-fixtures.ts` |
| `market-gate` | `market-gate-cases.json` | `oracle-market-gate.ts` + `parity.ts` | `gen-market-gate-fixtures.ts` |
| `downtrend-guard` | `downtrend-guard-cases.json` | `oracle-downtrend-guard.ts` + `parity-downtrend-guard.ts` | `gen-downtrend-guard-fixtures.ts` |
| `falling-knife` | `falling-knife-cases.json` | `oracle-falling-knife.ts` + `parity-falling-knife.ts` | `gen-falling-knife-fixtures.ts` |
| `ta-profit-floor` | `ta-profit-floor-cases.json` | `oracle-ta-profit-floor.ts` + `parity-ta-profit-floor.ts` | `gen-ta-profit-floor-fixtures.ts` |
| `exit-ta-guards` (`ta_enter_blocked`) | `exit-ta-guard-cases.json` | `parity-exit-ta-guards.ts` frozen expected | `gen-exit-ta-guard-fixtures.ts` |
| `policy-guards` (3 primary gates) | `policy-guard-cases.json` | `parity-policy-guards.ts` frozen expected | `gen-policy-guard-fixtures.ts` |
| `wallet-reserve` | `wallet-reserve-cases.json` | `parity-wallet-reserve.ts` (frozen replay copy) | `gen-wallet-reserve-fixtures.ts` |
| `strategy-guards` | `strategy-guard-cases.json` | `parity-strategy-guard.ts` frozen expected | `gen-strategy-guard-fixtures.ts` |
| `tx-priority` | `tx-priority-cases.json` | `parity-tx-priority.ts` frozen expected | `gen-tx-priority-fixtures.ts` |
| `version-policy` (`blocks_action`) | `version-policy-cases.json` | `parity-version-policy.ts` frozen expected | `gen-version-policy-fixtures.ts` |
| `companion-guard` | `companion-guard-cases.json` | `oracle-companion-guard.ts` + `parity-companion-guard.ts` | `gen-companion-guard-fixtures.ts` |
| `token2022` | `token2022-cases.json` | `token2022-projection.ts` frozen laws + `parity-token2022.ts` | `gen-token2022-fixtures.ts` |
| `systemone` | `systemone-cases.json` | frozen fixture-authoring copies + `parity-systemone.ts` | `gen-systemone-fixtures.ts` |
| `tremor-exit` | `tremor-exit-cases.json` | `tremor-exit-projection.ts` + `parity-tremor-exit.ts` | `gen-tremor-exit-fixtures.ts` |
| `maker-unwind` | `maker-unwind-cases.json` | `maker-unwind-projection.ts` + `parity-maker-unwind.ts` | `gen-maker-unwind-fixtures.ts` |
| `shortfall` | `settlement-shortfall-cases.json` | `parity.ts` frozen expected | `gen-shortfall-fixtures.ts` |
| `capital` (stop-loss + trailing drawdown) | `capital-exit-cases.json` | `capital-exit-replay.ts` (frozen replay copy) + `oracle-capital-exit.ts` | `gen-capital-fixtures.ts` |
| `tvl-threshold` | `tvl-threshold-cases.json` | `parity.ts` frozen expected columns + `oracle-tvl-threshold.ts` | `gen-tvl-threshold-fixtures.ts` |
| `fee-decay` | `fee-decay-cases.json` | `fee-decay-replay.ts` (frozen replay copy) + `oracle-fee-decay.ts` + `parity-fee-decay.ts` | `gen-fee-decay-fixtures.ts` |
| `trailing-tp` | `trailing-tp-cases.json` | `oracle-trailing-tp.ts` + `parity-trailing-tp.ts` | `gen-trailing-tp-fixtures.ts` |
| `launch-exit` | `launch-exit-cases.json` | `oracle-launch-exit.ts` + `parity-launch-exit.ts` | `gen-launch-exit-fixtures.ts` |
| `fee-il` | `fee-il-cases.json` | `fee-il-replay.ts` (frozen replay copy) + `oracle-fee-il.ts` + `parity.ts` | `gen-fee-il-fixtures.ts` |
| `config-units` | `config-units-cases.json` | `oracle-config-units.ts` + `parity-config-units.ts` | `gen-config-units-fixtures.ts` |
| `copy-signal` | `copy-signal-cases.json` | `oracle-copy-signal.ts` + `parity-copy-signal.ts` | `gen-copy-signal-fixtures.ts` |
| `rebalance-force` | `rebalance-force-cases.json` | `oracle-rebalance-force.ts` + `parity-rebalance-force.ts` | `gen-rebalance-force-fixtures.ts` |
| `exit-impact` | `exit-impact-cases.json` | `oracle-exit-impact.ts` + `parity.ts` | `gen-exit-impact-fixtures.ts` |
| `market-stage` | `market-stage-cases.json` | `oracle-market-stage.ts` + `parity-market-stage.ts` | `gen-market-stage-fixtures.ts` |
| `pool-score` | `pool-score-cases.json` | `oracle-pool-score.ts` + `parity.ts` | `gen-pool-score-fixtures.ts` |

| `cooldown` / `low-yield` / `cooldown-win` | cooldown fixtures | pending #1188 (left untouched) | pending #1188 |

**Phase 4 batch 22 — `epoch` and `provenance` Blood primary (2026-12-28).** Both remaining
fixture-covered comparator/provenance families are now Blood primary with no TypeScript twin.

- **`epoch`** (`engine/blood-epoch-kernels.ts`): half-open epoch window membership, the config
  epoch bucket, candidate precedence, lookback start and priced-close sample comparability all
  dispatch through `runBloodKernelBatchPrimary` regardless of `PRISM_BLOOD_KERNEL_WORKER` /
  `PRISM_BLOOD_KERNEL_SHADOW`. The retired TypeScript helpers are `epochWindowContains`,
  `configEpochBucket`, `epochCandidatePrecedes` and `epochLookbackStart` in
  `engine/epoch-regression.ts` plus `epochSampleComparable` in `engine/deploy-epochs.ts`.
  Callers migrated: `deployCandidate` / `configCandidate` / `selectCandidate` / `loadState` /
  `readEpochRegressionDetail` in `epoch-regression.ts` (batch dispatch for window filters, bucket
  assignment and candidate ordering), and `evaluateEpochRegression` / `summarizeDeployEpochs` in
  `deploy-epochs.ts` are now async (awaited by `engine/report-analytics.ts` and the tests).
- **`provenance`** (`engine/blood-provenance-kernels.ts`): `stats_source_measured` /
  `stats_source_comparable` dispatch through the shared primary path. The retired TypeScript
  helpers are `isMeasuredStatsSource` and `hasCompatibleMeasuredStatsSource` in
  `engine/types.ts`. Callers migrated: `engine/strategy-service.ts` `computeMetrics` takes the
  Blood comparability verdict (`previousStatsComparable`) computed in
  `engine/cycle/live-pool-valuation.ts` (skipped when no reference snapshot exists), and
  `detectDepegAndLiquidityDrain` (`engine/depeg-liquidity-detector.ts`) is now async and
  awaited by `engine/cycle/live-pool-screening.ts`.
- **Skipped (stay TS):** epoch-regression metric arithmetic (float win-rate / PnL deltas and
  relative drop caps) stays TypeScript — only the integer sample-comparability leg is a kernel;
  the `provenance` source-tag→integer encoding and the `statsProvider` string-equality check stay
  TypeScript projection (the kernel compares source ids only). `hasMeasuredVolume`/`hasMeasuredFees`
  stay synchronous metrics-provenance projections consumed across the pipeline. The offline
  backtest simulator keeps the frozen synchronous copy `scripts/blood/oracle-replay-provenance.ts` because the
  simulator loop is synchronous by design; no live path imports it.
- **Failure policy per gate:** `epoch` is advisory diagnostics and fails SAFE to the no-signal
  value (window false, bucket -1, precedence false preserving input order, lookback null,
  comparable false — never fabricates a regression alert); `provenance` fails CLOSED to
  not-comparable / not-measured (no TVL velocity, no W15 drain signal from unverified provenance).
- **Frozen oracle:** committed fixtures unchanged (`native/blood/fixtures/{epoch,provenance}-cases.json`);
  new frozen fixture-authoring copies `scripts/blood/oracle-epoch.ts` and
  `scripts/blood/oracle-provenance.ts` replace the live imports in the generators, parity and the
  Lean parity test; the test-only serve shim answers both families via
  `scripts/blood/oracle-primary-kernels.ts`. `bench/blood-epoch-provenance-primary.test.ts` covers
  flags-off dispatch, the fail-safe/fail-closed policies and out-of-domain operands.

**Phase 4 batch 12 — `strategy-guards` / `tx-priority` / `version-policy` Blood-primary.** The integer decision math of the strategy guards, the transaction priority/tip selection input, and the version-policy action check now dispatches the Blood kernels as the primary implementation: `clampedPriorityFeeKernel`, `driftGateRejectedKernel`, `paperFeeAccrualAllowedKernel` and `versionPolicyBlocksActionKernel` in `engine/blood-policy-kernels.ts` always dispatch through the persistent worker regardless of `PRISM_BLOOD_KERNEL_WORKER`/`PRISM_BLOOD_KERNEL_SHADOW`, with no TypeScript twin. The retired duplicated TypeScript predicates are `cappedPriorityFeeMicroLamports` (plus its private `effectiveMicroLamports`/`boundedPositiveInteger` helpers) in `engine/tx-priority.ts`, the `txPriorityTsOracle` mirror in `engine/blood-policy-kernels.ts`, `driftGateRejected` in `engine/strategy-service.ts`, `paperFeeAccrualAllowed` in `engine/cycle/live-pool-valuation.ts`, and `versionPolicyBlocksAction` in `engine/version-policy.ts`. Callers migrated before deletion: the static priority-fee instruction selector is now async (`selectedPriorityFeeInstruction`, `applyVersionedTransactionGuards`, `applyLegacyTransactionGuards` and every adapter/legacy/compiled guard site); the proposal hard floor receives the kernel's drift verdict (`driftHardFloorReason` requires it), the System One shadow heuristic takes the precomputed verdict, paper fee accrual calls the kernel directly, and the CLI policy preview (`prism update --check-policy --json`) uses a short-lived worker it closes before returning.

Failure policy per gate (worker unavailable, worker crash/timeout, malformed response, or an input outside the kernel's integer domain): `strategy-guards` `drift_rejects` fails CLOSED (reject the ENTER — irreversible spend must not be admitted by an unavailable momentum-floor check; the deterministic facts-based drift gate stays active independently); `strategy-guards` `accrual_allowed` fails CLOSED to no accrual (never fabricate paper fee income); `tx-priority` fails SAFE to a zero priority fee (the optional fee is omitted or replaced by an explicit zero price, so the hard lamport cap can never be exceeded and the transaction still submits); `version-policy` fails OPEN (do not block ENTER), matching the module's documented trust model that a verification outage never halts trading, and only ENTER can ever be blocked. Skipped subkernels are unchanged: `strategy-guards` `fee_known` (`hasMeasuredFees` is a synchronous provenance predicate consumed across the metrics pipeline) and `version-policy` `blocks_enter` (the fail-open state conjunction is computed from signed policy bytes, semver and the observation clock; only the action gate moves). The committed fixtures, parity checks and tests remain as the frozen oracle (`scripts/blood/gen-*-fixtures.ts` keep fixture-authoring copies of the retired predicates, `parity-strategy-guard.ts`/`parity-tx-priority.ts`/`parity-version-policy.ts` compare Blood and fixture expectations without the deleted TS twins, and the test serve shim answers the four primary families in single and batch form).

**Phase 4 batch 13 — `companion-guard` Blood primary.** The companion chat command
guard (`authorizeCompanionCommandKernel` in `engine/blood-policy-kernels.ts`,
called by the companion bot router in `engine/companion-bot-router.ts`) now
dispatches the `companion-guard` family as the PRIMARY computation through the
shared primary batch path (`primary: true` on the task in `runPolicyKernelBatch`,
which calls the persistent worker regardless of `PRISM_BLOOD_KERNEL_WORKER` /
`PRISM_BLOOD_KERNEL_SHADOW`) and there is no TypeScript twin. The duplicated
TypeScript evaluation oracle is deleted from `engine/companion-guard.ts`:
`evaluateCompanionCommandGuard` (with `mutationVerdict`, `commandClassOfCode`,
`isApprovalCommandCode`, `confirmationExpired`, `decisionOf`, `CompanionGuardKernelInput`)
and `authorizeCompanionCommand`. The module keeps the projection data: the
frozen command-code and verdict-code tables, `COMPANION_COMMANDS`,
`COMPANION_APPROVAL_COMMANDS`, the hard-blocked config-key set,
`classifyCompanionConfigKey`, `companionCommandCode`, `companionCommandName`
and the new `projectCompanionCommandRequest` (allowlist membership, command
code, key class, confirmation-timing normalization). Every caller migrated: the
router and `blood:probe` already call `authorizeCompanionCommandKernel`; the
fixture/parity/Lean-test oracle lives on in
`scripts/blood/oracle-companion-guard.ts`, and `bench/companion-guard.test.ts`
pins the kernel path while `bench/blood-policy-kernels.test.ts` covers primary
dispatch with both flags off. Frozen oracle kept:
`native/blood/fixtures/companion-guard-cases.json` (782 rows),
`scripts/blood/companion-guard-projection.ts`,
`scripts/blood/parity-companion-guard.ts`, `scripts/blood/gen-companion-guard-fixtures.ts`
and the Lean twins.

Failure policy (worker-absent) — fail CLOSED. When the kernel cannot answer —
missing Blood binary, worker crash, request timeout, malformed JSON, a
schema-invalid response, a typed kernel error, or a non-integer command code —
the guard logs the primary fallback and returns verdict `unknown-command`
(code 7) with `allowed: false`, `requiresConfirmation: false` and a null
`commandClass`. Chat is untrusted input and reads are authorization-gated too,
so an unavailable guard never admits a read, a mutation, or opens a
confirmation prompt; the bot replies with the unknown-command denial. Primary
evaluations increment the same per-family counters as the soak path (failures
count as `fallbacks`), so `GET /v1/capabilities` → `bloodKernel` and
`bun run blood:probe` keep reporting the family. Skipped parts (stay TS, not
float math): the string comparisons for chat allowlist membership and config-key
classification, command-code lookup and the confirmation-timing projection
(missing or non-integer timings project to the fail-closed expired state rather
than invalid u64/i64 values). The family has no float-dependent decision math.

## Phase 4 batch 5 — market-gate and downtrend-guard primary

The `market-gate` and `downtrend-guard` families are now **primary**: the market-scan admission compares and the non-major leg guard mark their batch tasks `primary: true` in `engine/blood-entry-kernels.ts`, so they dispatch through the shared `runBloodKernelBatchWithFallback` primary path regardless of the `PRISM_BLOOD_KERNEL_WORKER` / `PRISM_BLOOD_KERNEL_SHADOW` flags (those flags still gate the remaining not-yet-primary families).

- **Deleted production TS math:** `feeAprBelowFloorMicro`, `turnoverBelowFloorMicro`, and `turnoverAboveCeilingMicro` plus the float/quantized fallback branches (`feeAprBelowMin` / `turnoverBelowMin` / `turnoverAboveMax`) left `engine/market-gate.ts`; `downtrendGuardVerdictBps`, `mcapFloorVerdictMicro`, and `evaluateDowntrendAndMcapGuard` left `engine/downtrend-entry-guard.ts` (which now keeps only the frozen constants, the `fractionToBps` projection, and the `downtrendGuardRejectReason` verdict→reason formatter). The eager fallback closures in `blood-entry-kernels.ts` are gone.
- **Callers migrated:** `engine/cycle/scan-universe.ts` (through `gateAndRankMarketPoolsWithKernels`) and `cli/scan-diag.ts` now both use the primary Blood admission path; `gateAndRankMarketPools` requires the kernel decision maps (no optional fallback). Bench tests drive the same production batch builder through a frozen oracle helper (`bench/market-gate-oracle-decisions.ts`).
- **Parity oracle kept:** the retired TS compares live on as the frozen parity/test oracle in `scripts/blood/oracle-market-gate.ts` and `scripts/blood/oracle-downtrend-guard.ts` for fixture generation (`scripts/blood/gen-*-fixtures.ts`), `scripts/blood/parity.ts` / `parity-downtrend-guard.ts`, and the boundary/exactness test suites. The committed fixture tables are unchanged.
- **Worker-absent failure policy (fail closed):** Blood is the sole implementation for these families, so an absent binary, a worker transport error/timeout, a typed item error, an unparseable result, or a missing per-pool/kernel decision rejects the admission instead of falling back to floating point. At the snapshot level the primary tasks fall back to an empty decision map (the shared dispatch logs the unavailable fallback), so `gateAndRankMarketPoolsWithKernels` admits nothing and records every pool as `[blood-kernel-unavailable] ... — admission failed closed`; a pool missing only a fee/turnover/downtrend decision gets the same fail-closed rejection. `bench/market-gate-blood-primary.test.ts` pins the policy, including reason formatting by verdict code.

**Phase 4 batch 8 — `maker-unwind` Blood primary.** `evaluateMakerUnwindKernel`
in `engine/cycle/blood-exit-pipeline.ts` is now the only maker-unwind policy
computation. It dispatches the `maker-unwind` kernel through
`runBloodKernelPrimary` (`engine/blood-kernels-worker.ts`): the persistent
worker is always used regardless of `PRISM_BLOOD_KERNEL_WORKER` /
`PRISM_BLOOD_KERNEL_SHADOW`, and there is no TypeScript twin. The duplicated
`evaluateMakerUnwind` / `makerUnwindGasCostBps` policy oracle in
`engine/maker-unwind.ts` is deleted (the module keeps the config, defaults and
verdict types), along with the `evaluateMakerUnwindWiringKernel` /
`makerUnwindActiveStopExitTs` fallback paths and the old worker-flag condition
in `engine/cycle/live-exit-evaluation.ts`. All remaining callers were migrated
to the kernel before the deletion: the maker-unwind exit/rebalance wiring
(`engine/cycle/live-rebalance-evaluation.ts`, `engine/cycle/live-exit-evaluation.ts`),
the DLMM Pro limit-order planner (`engine/venues/dlmm-pro-limit-orders.ts`,
now async and awaited in `engine/dlmm-pro-live-cycle.ts` with a
fallback-market-exit fail-safe), and the offline A/B benchmark
(`ops/maker-unwind-ab.ts`, now async). The committed
`native/blood/fixtures/maker-unwind-cases.json` (89 gas + 687 verdict rows) and
`scripts/blood/parity-maker-unwind.ts` are the frozen oracle; the projection in
`scripts/blood/maker-unwind-projection.ts` now only re-derives the raw-USD →
micro-USD host operands, and `scripts/blood/gen-maker-unwind-fixtures.ts` no
longer recomputes expectations. The Lean twin tests in
`bench/lean-parity.test.ts` read the same frozen fixture.

**Failure policy (worker-absent) — fail-safe force-taker-exit.** When
maker-unwind cannot answer — missing Blood binary, worker crash, request
timeout, malformed JSON, a schema-invalid response, or non-integer /
non-quantizable inputs — `evaluateMakerUnwindKernel` logs a warning naming the
family/error and returns `{ action: "force-taker-exit", reason: "invalid-input" }`.
A maker unwind is an optional relist that must never be synthesized from a
missing verdict: no placement and no active-window hold is emitted without a
kernel answer, and the wiring treats the lost premise by clearing the tracked
window so normal-lane exit logic resumes (the DLMM Pro planner cancels an open
order or falls back to market exit). Primary evaluations increment the same
per-family counters as the soak path (failures count as `fallbacks`), so
`GET /v1/capabilities` → `bloodKernel` and `bun run blood:probe` keep reporting
the family. Float-dependent host inputs stay in TypeScript: the raw USD →
micro-USD quantization (`usdToMicroUsdScaledFloor` / `usdToMicroUsdScaledCeil`)
and the DLMM Pro tick-band geometry are not part of the integer kernel.
`bench/maker-unwind.test.ts`, `bench/blood-exit-pipeline.test.ts`,
`bench/live-maker-unwind.test.ts`, `bench/dlmm-pro-limit-orders.test.ts` and
`bench/lean-parity.test.ts` cover the kernel verdicts, frozen fixtures and each
failure path.

**Phase 4 batch 6 — cooldown cluster Blood-primary (`cooldown`, `low-yield`, `cooldown-win`).** The three exit-cooldown families wired in phase 2B are now the ONLY implementation of the live post-exit cooldown arm (`computeCooldownArmKernel` in `engine/cycle/blood-exit-pipeline.ts`):

- The arm always dispatches through the persistent worker (`runBloodKernelBatchPrimary`) regardless of `PRISM_BLOOD_KERNEL_WORKER`/`PRISM_BLOOD_KERNEL_SHADOW`; the opt-in flags still govern the remaining not-yet-primary families. Every primary execution records per-family soak counters.
- Retired TS mirror: `computeCooldownArmTs` and its planning helpers (`triggerDurationOf`, `hasActiveTriggerArm`, `tsArmDurationOf`, `candidateCountOf`, `tsGenericDurationOf`, `tsWinMsOf`, `tsNewCountOf`, `cooldownItemFlags`, `buildRiskFallback`, the risk/low-yield/cooldown-win fallback closures) in `blood-exit-pipeline.ts`, plus `resolveReentryCooldownMs` in `engine/cooldown.ts`; both live call sites (`live-pool-signals.ts`, `position-risk-watchdog.ts`) no longer derive a generic duration in TS. `winEligible` and `feeDensityPpmPerDay` stay TS as the float-PnL / measured-density input projection; the loss-cap trigger duration stays config-derived TS (`lossCapCooldownForConfig`).
- Kept shared helpers (still used by heavy-loss arms, the replay model and parity): `computeCooldownForExit` (backtest/replay), `mergePoolCooldown` (heavy-loss merge), `applyMinReentryFloor` (replay/policy parity), `nextOorExitCount` (parity), `feeDensityPpmPerDay` (density projection). `ops/backtest/cooldowns.ts` is unchanged.
- Fixtures are the frozen oracle: `native/blood/fixtures/{cooldown,low-yield-cooldown,cooldown-win}-cases.json`; `scripts/blood/parity-cooldown-win.ts` now compares Blood to the committed `expectedWinReentryMs` (the TS `resolveReentryCooldownMs` import is gone) and `parity.ts` keeps the `cooldown`/`low-yield` families over the retained helpers.
- **Worker-absent failure policy (fail-closed).** A missing `prism-blood-kernels` binary, worker crash/timeout, typed per-item error, or unparseable response makes `computeCooldownArmKernel` reject with `BloodKernelWorkerError`. Both live callers (`resolveExitCooldown` in `live-pool-signals.ts`, `armWatchdogExitCooldown` in `position-risk-watchdog.ts`) catch it, latch the pool in `poolCooldownWriteFailures` (the existing ENTER-block gate), log a warning, and persist no arm — a pool whose exit cooldown cannot be computed is never re-entered until a merged arm persists, and no TS duration is guessed. Tests cover the kernel rejection (`bench/blood-exit-pipeline.test.ts`) and the full-cycle fail-closed ENTER block (`bench/cooldown-read-failure.test.ts`).
- Test harness: program-loop tests exercise the real NDJSON worker protocol against the shared test-only serve shim (`bench/fixtures/blood-ta-enter-shim.ts`) covering the Blood-primary families, since the TS mirror is gone.

## Robinhood Chain family (new chain scope, no wiring)

**Robinhood Chain scope and first kernel family (2026-12-28).** A new EVM chain
has no legacy TypeScript decision oracle, so the Blood kernels are the primary
implementation and their golden fixtures are the spec; the full ownership line,
kernel candidates, integer-width policy and TS adapter seams are in
[`docs/robinhood-chain.md`](robinhood-chain.md).

- New family `robinhood` (`native/blood/robinhood_kernels.blood`), subcommand
  `prism-blood-kernels robinhood CASES.json OUT.json`, 38 golden rows (14
  EIP-1559 fee rows, 13 stock-token lot/decimal rows, 11 UTC session rows).
- Kernel families now 41, subcommands 55; `native/blood/package.blood` adds the
  pinned `uint` dependency for `U256` fee/amount domains (u64 stays for
  timestamps, gas limits, decimals and chain IDs).
- Parity: `scripts/blood/gen-robinhood-fixtures.ts` +
  `scripts/blood/robinhood-spec.ts` + `scripts/blood/parity-robinhood.ts`
  (registered in `scripts/blood/parity.ts` and the Blood parity workflow).
- Boundary and negative-control tests live in `native/blood/kernel_tests.blood`.
  No engine, CLI, adapter or Solana path changed.

## Blood type de-duplication audit (2026-12-28)

Structurally duplicated declarations in the Blood lane and its TypeScript
projections were consolidated without changing any kernel behaviour or fixture
rows.

Shared structs live in `native/blood/shared_types.blood` (the `prism status
--json` watch view `WatchPosition`/`WatchDecision`/`WatchStatus` shared by
`tui_frame` and `watch_frame`, and the ledger `QuarantineCounts` shared by
`report_frame`, `forensics_frame` and `pnl_audit_frame`). The shared one-million
unit `units.PPM` lives in `native/blood/units.blood` instead of five kernel
files. Within single families the exact duplicates are gone: the CLMM paper
kernel's `OrcaAdmissionFlags` alias is now `ClmmAdmissionFlags`, the exit/TA
maturity fixture row is one `TaMaturityCase` for the static and dynamic sweeps,
the report's `FabriqDimensions` is the single `LpDimensions` struct (both mirror
the TS `LpScoreDimensions` contract), and `venue_paper_frame` uses `Dec` for
`RoundedSig`.

Kept separate because the shape is coincidental and the concepts differ:
`LaneFlags`/`LaneCase` in `clmm_paper_kernels` vs `sol_bid_kernels`,
`TaPnlGateMinFlags` vs `TaRelativeGateFlags`, `Candidate` vs `Operation` in
`status_frame`, the action/reason code sets of the copy-signal, policy, market-stage,
maker-unwind and tremor-exit state machines,
`FallingKnifeFlags`/`FallingKnifeCase` across the falling-knife and runner-guard
families, `EntryFlags`/`EntryCase` across sol-bid and token2022, and every
family's `CaseFile` fixture envelope.

The TypeScript projections share one `Diff` type
(`scripts/blood/parity-types.ts`), the probe-outcome mapping
(`scripts/blood/ops-market-guard-projection.ts`), and the TA cash-flow
projection (`scripts/blood/exit-ta-guard-projection.ts`); the clock-guard
generator reuses one `TaMaturityRow` interface for both maturity sweeps.

## `clmm-paper` paper admission Blood primary across Raydium, Orca and DLMM Pro

The `clmm-paper` family's candidate admission gates are now the sole admission
implementation for all three paper venues. `engine/blood-clmm-paper-kernels.ts`
is the shared primary path: every venue batches its projected rows in ONE
`runBloodKernelBatchPrimary` request to the `clmm-paper` family (persistent
worker, regardless of `PRISM_BLOOD_KERNEL_WORKER` / `PRISM_BLOOD_KERNEL_SHADOW`)
and carries no TypeScript twin. The family bodies (`raydium_candidate_admitted`,
`orca_candidate_admitted`, `dlmm_pro_candidate_admitted` and the DLMM Pro
`clmm_timebox_hit` max-hold) are unchanged; the host projections
(`projectRaydiumPaperCandidateKernel`, `projectOrcaPaperCandidateKernel`,
`projectDlmmProCandidateKernel`) quantize conservatively (values floored,
floors/ceilings rounded inward, ±1e-6 tolerance for two-decimal binary noise)
so an off-grid input can only fail admission closed.

- **Retired TS twins:** `isRaydiumPaperCandidate` (`engine/raydium-paper-service.ts`),
  `isOrcaPaperCandidate` (`engine/orca-paper-service.ts`),
  `isDlmmProPaperCandidate` plus its exactness/fallback helper and admission
  guards (`engine/dlmm-pro-paper-service.ts`), and the shared
  `meetsClmmPaperMarketFloors` helper (`engine/venues/clmm-paper-kernel.ts`).
- **Callers migrated:** `evaluateRaydiumPaperLane`, `evaluateOrcaPaperLane` and
  `evaluateDlmmProPaperLane` are async kernel-backed entry points and every
  caller awaits them: the scan refresh (`engine/cycle/scan-universe.ts`) uses
  the Effect bridges `evaluateRaydiumPaperLaneWithKernelsEffect` /
  `evaluateOrcaPaperLaneWithKernelsEffect` /
  `evaluateDlmmProPaperLaneWithKernelsEffect`; the paper-lane services, tests,
  fixture generator and parity script were updated.
- **Failure policy per gate — admission fails CLOSED.** A missing Blood
  binary, worker crash/timeout, malformed result, typed kernel error or
  out-of-domain input logs a warning naming the row group and admits no new
  candidate for that venue; open positions still mark, accrue fees, and exit
  locally, so an outage never freezes exits or fabricates an entry.
- **Max-hold timebox:** still dispatches `dlmm_pro_max_holds` through the
  shared primary path; its documented worker-absent fallback remains the exact
  host `now − openedAt ≥ maxHoldMs` comparison (timebox does not block entry,
  and the host comparison is exact integer arithmetic).
- **Skipped (stay TS):** exit precedence/thresholds (`evaluateClmmPaperExit`),
  modeled close costs (`paperCloseCostsUsd`), saturating realized P&L
  (`computeRealizedPnlUsd`), observation normalization, band/tick geometry, fee
  accrual and mark/IL valuation remain TypeScript as before (not paper
  admission).
- **Frozen oracle:** `native/blood/fixtures/clmm-paper-cases.json` (51 DLMM Pro
  + 21 Raydium + 17 Orca admission rows + 5 max-hold rows) is unchanged and is
  the frozen admission oracle; `scripts/blood/gen-clmm-paper-fixtures.ts`
  computes its expectations from local frozen kernel-spec conjunctions and
  `scripts/blood/parity-clmm-paper.ts` checks the live venue projections
  against the committed rows while still cross-checking the TS exit/close-cost/
  realized oracles. `bench/lean-parity.test.ts` compares the Lean twins against
  the frozen expectations instead of the retired predicates. The test-only
  serve shim (`bench/fixtures/blood-ta-enter-shim.ts`) answers the
  `clmm-paper` row groups for test shards without a Blood toolchain.
- **Effective config unchanged:** no new env keys or defaults.

## Phase 4 batch 24 — `probe`, `robinhood` and `robinhood-permissions` Blood primary

**`probe` (settlement dyadic chunking).** `engine/blood-probe-kernels.ts` is
the shared primary dispatch (`runBloodKernelBatchPrimary`, persistent worker
regardless of `PRISM_BLOOD_KERNEL_WORKER` / `PRISM_BLOOD_KERNEL_SHADOW`) and
carries no TypeScript twin. The retired engine mirror
(`SETTLEMENT_IMPACT_PROBE_DIVISORS`, `settlementProbeChunk`,
`settlementProbeRemainder`, `isUsableProbeChunk`) and its `autonomous-runtime`
re-exports are deleted; the frozen copy in `scripts/blood/probe-spec.ts` serves
the fixture generator, parity fixture-staleness check and Lean parity test.

- **Callers migrated:** `engine/autonomous/settlement-execution.ts` resolves one
  probe plan per settlement sale (chunks + remainders) and carries the chosen
  chunk's remainder into the re-queued job and fallback marker;
  `engine/cycle/live-claim-fees.ts` and `engine/db/fee-conversion-queue.ts`
  use the async `feeConversionProbeChunks` primary helper.
- **Failure policy (fail CLOSED):** a missing binary, worker crash/timeout,
  malformed response, typed kernel error or an amount outside the JSON-safe
  integer grid makes the plan null. Settlement fails the
  sale attempt retryably (no guessed chunk, amounts untouched at the quote
  stage) and fee conversion backs off without slicing.
- **Frozen oracle:** `native/blood/fixtures/probe-cases.json` (76 rows) stays
  unchanged; `scripts/blood/gen-probe-fixtures.ts` and
  `scripts/blood/parity.ts` use the frozen spec.
- **Skipped (stay TS):** quote calls, shortfall comparison projection,
  settlement job persistence, submission and the SQLite ledger. Float USD
  shortfall (`settlementQuoteShortfallPct`) stays TS; the integer guard is the
  separate `shortfall` family.

**`robinhood` and `robinhood-permissions` (Robinhood Chain).**
`engine/blood-robinhood-kernels.ts` is the primary client for both families
(no TS twin): EIP-1559 fee-cap/effective-priority/budget checks, stock-token
decimals/whole-scale/lot rounding, UTC market sessions, the chain descriptor
guard and the token transfer-restriction screen. The read-only EVM adapter
(`engine/venues/robinhood-evm-readonly.ts`) evaluates the descriptor guard
before every pool read and fails closed to null when it is unavailable or
false. The new `robinhood-permissions` family lives in
`native/blood/robinhood_permissions_kernels.blood` with 10 descriptor + 12
permission golden rows, an independent BigInt spec in
`scripts/blood/robinhood-spec.ts`, generator/parity modules and Blood kernel
tests.

- **Failure policy (fail CLOSED):** fee, stock and session evaluators return
  null and descriptor/permission guards return false on a missing worker,
  crash/timeout, malformed response, typed kernel error or out-of-u64/u256
  input; no transaction or transfer is accepted without a kernel verdict.
- **Skipped (stay TS):** RPC/HTTP/TLS, provider auth and pacing, chain-id
  verification, nonce/gas estimation, transaction construction, secp256k1
  signing and key handling, submission, receipt tracking and the SQLite
  ledger. Token permission flag decoding is not yet in the read-only adapter,
  so `safety` metadata remains null and gates fail closed; the fee source and
  transaction construction that will call the `robinhood` fee/stock/session
  kernels are future work. Stock-token address lists and explorer/venue
  metadata remain unset until a vetted source lands.


## Phase 4 batch 25 — `small-predicates` Blood primary

A new `small-predicates` family covers five small decision predicates that were
still TypeScript-only. `native/blood/small_predicates_kernels.blood` exposes
`max_position_age_breached`, `fee_starved`, `single_sided_oor_above_shape`,
`single_sided_oor_above_exit`, `per_token_cap_allows` /
`per_token_cap_blocked_id` / `per_token_cap_blocked_open_count` (plus internal
count helpers), `utc_session_window_contains`, `consec_loss_streak` and
`consec_loss_trip`. They dispatch through `runBloodKernelPrimary` (the shared
primary path) with no TypeScript twin; the mirrored implementations
(`isMaxPositionAgeBreached`, `isFeeStarved`,
`evaluateSingleSidedOorAboveExit` / `isSingleSidedOorAbove`,
`checkPerTokenPositionCap`, `isWithinUtcSessionWindow`,
`findConsecutiveLossTrips`, `consecutiveLossStreaksByPool`) are deleted from
production and replaced by async promise wrappers. The existing `cooldown` family `consec_streak`/`consec_trip`
and `risk` cooldown ladder stay untouched.

- **Fixtures and oracles:** `native/blood/fixtures/small-predicates-cases.json`
  (77 rows across the six kernel groups), generated by
  `scripts/blood/gen-small-predicates-fixtures.ts` from the frozen integer
  oracle `scripts/blood/oracle-small-predicates.ts`; parity in
  `scripts/blood/parity-small-predicates.ts`; Lean twins
  (`max_position_age_breached`, `fee_starved`,
  `single_sided_oor_above_shape`, `single_sided_oor_above_exit`,
  `per_token_cap_allows`, `per_token_cap_blocked_id`,
  `utc_session_window_contains`, `consec_loss_streak`, `consec_loss_trip`)
  and laws in `native/lean/PrismFormal/Kernels.lean` / `Laws.lean`, probe
  dispatch in `native/lean/Main.lean`, Lean parity rows in
  `bench/lean-parity.test.ts`, and Blood law replays in
  `native/blood/kernel_tests.blood`. `bench/blood-small-predicates-primary.test.ts`
  covers flags-off dispatch and every worker-absent failure policy.
- **Wired call sites:** `engine/cycle/live-exit-evaluation.ts` (age backstop
  and fee-starvation checks, plus the above-range lifecycle composite),
  `engine/cycle/live-rebalance-evaluation.ts` (single-sided OOR-above chase
  guard), `engine/cycle/live-decision-risk.ts` +
  `engine/risk-service.ts` (per-token ENTER cap precomputed into the risk
  context), `engine/dlmm-pro-live-cycle.ts` (live DLMM Pro per-token cap),
  `engine/cycle/live-entry-gates.ts` (UTC session ENTER gate),
  `engine/cycle/program-policy.ts` (consecutive-loss cooldown arm) and
  `engine/cycle/post-cycle-maintenance.ts` (System One loss streaks).
- **Failure policy per gate:** max-position-age and fee-starvation EXITs fail
  SAFE (no exit fabricated); the single-sided OOR-above profit lock and chase
  guard fail SAFE (no lock / no chase withhold); the per-token cap fails CLOSED
  (refuse ENTER while the cap cannot be verified); the enabled UTC session gate
  fails CLOSED (treat the timeout as in-window and block ENTER); the
  consecutive-loss streak/trip breaker fails SAFE (no cooldown arm, no
  fabricated streak). Missing binary, worker crash, timeout, malformed JSON or
  a schema-invalid row all take the same per-gate policy.
- **Skipped (float/string-dependent pieces that stay TypeScript):** the USD ->
  micro-USD quantization for fee/reward/loss/deposit amounts and the
  percentage floor -> ppm projection; the single-sided-Y shape classifier
  (`entryDepositModeFromLegs`), the 5-minute grace config normalization and
  reason strings; the mint -> dense integer id projection and major-mint
  provenance filter (`SOL` / `STABLECOIN_MINTS`); UTC window config
  normalization and clock/window labels; pool grouping by address and
  reason/cooldown strings. The kernel itself receives only integer-exact
  bins, ms, micro-USD, ppm, hours, counts and ids.

**Post-wave slice 7 — production replay fallbacks removed (2026-12-29).** The
frozen synchronous TypeScript replay copies no longer live in `engine/*-replay.ts`
and production modules no longer fall back to them on omitted kernel verdicts.
- **Required overrides (fail loudly):** `evaluateRisk` and `evaluateAgentProposal`
  (`engine/risk-service.ts`) require their Blood verdict parameters/decisions
  (`RiskWalletReserveOverrides`, `RiskCapitalExitOverrides`,
  `RiskOpsGuardOverrides`, and `ProposalWalletReserveDecisions`) instead of
  falling back to `?? replay*` math; `RiskApi.evaluate` and `RiskLive` /
  `RiskLiveFromConfig` carry the same required signature. `evaluateAgentProposal`
  fails closed with `[wallet-reserve]` reasons when the decisions or per-pool
  allocation verdict are missing. `DLMMStrategy.checkVolumeAuthenticity` and
  `computeMetrics` (`engine/strategy-service.ts`) require the Blood fee-rate band
  when measured fees and positive volume make it applicable and throw an explicit
  error otherwise. The shared quantized gates in `engine/cycle/decide-pool.ts`
  (`feeIlEnterFloorRejected`, `evaluateEnterCandidateVerdict`,
  `evaluateVolumeAuthExit`, `evaluateFeeIlExit`, `evaluateTrailingStopExit`)
  require their kernel verdict arguments; live callers pass the `failOpenPromise`
  verdicts directly (trailing-stop early exits pass `{ breached: false }`
  explicitly because the gate returns before reading it).
- **Offline-only math relocated:** the eight frozen replay modules plus the
  synchronous `decidePool` / `evaluateReplayPool` core and replay risk/proposal
  helpers now live under `ops/backtest/replay/` (`capital-exit.ts`, `fee-decay.ts`,
  `fee-il.ts`, `normal-bidask.ts`, `ops-market-guards.ts`, `provenance.ts`,
  `ta-profit-floor.ts`, `wallet-reserve.ts`, `decide-pool.ts`, `evaluate-pool.ts`,
  `risk.ts`). The offline backtest simulator, fixture generators, parity scripts
  and deterministic unit tests import them from that path and pass replay verdicts
  explicitly (`evaluateRiskReplay`, `evaluateAgentProposalReplay`). No engine
  production module imports them.
- **Kept frozen:** committed Blood fixtures, Lean parity vectors, parity gates and
  the Blood primary dispatch paths are untouched; live behavior is unchanged
  because every live caller already supplied the Blood verdicts or fails closed.

## Phase 4 batch 28 — `decide-guards` family + live quantized guards Blood primary

A new `decide-guards` family (`native/blood/decide_guard_kernels.blood`) covers the
integer-exact guards of the shared quantized decision core
(`engine/cycle/decide-pool.ts`) and the frozen offline replay mirror:
hold-bias suppression, the yield-regression code, the trailing breach counter
transition and confirm predicate, the hot-window exit code, the micro-USD loss-cap
breach, the micro-USD/ppm IL-dominance gate, the ordered exit-reason ladder and
the pre-candidate reject precedence.

- **Fixtures and oracle:** `native/blood/fixtures/decide-guard-cases.json`
  (83 rows) is generated by `scripts/blood/gen-decide-guard-fixtures.ts` from the
  frozen replay guards — since retired to `scripts/blood/oracle-decide-guards.ts` (extracted
  verbatim from the shared gates and the replay decide core); parity lives in
  `scripts/blood/parity-decide-guards.ts` and the test serve shim answers the
  family from the same oracle.
- **Blood-primary wiring:** `engine/cycle/decide-guards-kernels.ts` dispatches
  through `runBloodKernelPrimary` (persistent worker regardless of the opt-in
  worker/shadow flags, no TypeScript twin). `[yield-regression]` EXIT now takes
  the Blood decision (`evaluateYieldRegressionDecisionKernel`) and the trailing
  breach counter transition dispatches `nextTrailingBreachCountKernel` inside
  `evaluateLiveTrailingStopExit`. The shared gates in
  `engine/cycle/decide-pool.ts` take the required kernel decisions and keep only
  formatting/host projections; `nextTrailingBreachCount` moved out of the
  shared module into the frozen replay guards.
- **Failure policy:** fail SAFE for both live gates — a kernel outage returns no
  yield-regression EXIT and leaves the trailing breach counter untouched (never a
  fabricated exit or stop trigger).
- **Lean twins:** `native/lean/PrismFormal/Kernels.lean` adds
  `hold_bias_in_range_non_underwater`, `yield_regression_code`,
  `trailing_confirm_fires`, `hot_window_exit_code`, `loss_cap_breached`,
  `il_dominance_fires`, `exit_ladder_code`, `exit_ladder_confidence_ppm` and
  `pre_candidate_reject_code`; `Laws.lean` adds boundary laws and `Main.lean`
  the parity probes, with `bench/lean-parity.test.ts` covering them.
- **Skipped (stay TS):** float maturity/cost projections (`economicExitMature`),
  APR/fee formatting and reasoning strings, float-PnL host inputs for
  `isIlDominant`, and the synchronous offline replay driver (it still consumes
  the frozen replay guards until it can dispatch Blood asynchronously; the new
  family pins that mirror row for row).

## Scoring / calibration / models slice — new `scoring` family (2026-12-30)

The offline scoring/calibration/models pure-math slice adds one parity-proven
Blood family (`native/blood/scoring_kernels.blood`) for the integer/fixed-point
parts of `engine/lp-score.ts`, `engine/systemone-calibration.ts` and
`engine/promotion-readiness.ts`. **Wired 2026-12-30** through
`engine/blood-scoring-kernels.ts` with async seams (`buildReportLpScorePrimary`,
`evaluatePromotionReadinessPrimary`); the TypeScript twins stay alive as parity
oracles and fail-safe fallbacks. The LP score primary dispatches
win-class/coverage/profit-source and the weighted centi score in two requests
per window (`report-analytics`); the promotion-readiness threshold checks
dispatch in `scripts/promote-readiness.ts`. Kernel failure or an off-grid input
(pico/nano/centi projection) falls back to the retained oracle with a debug log.
The `labels` subkernel (System One observed-event drain/wash/spike) stays
unwired: its only production caller is the synchronous db close stamp
(`stampSystemOneObservedLabelsForPosition`), whose db Effect methods are executed
synchronously (`Effect.runSync`) by callers and tests, so an awaited kernel
dispatch there would break the synchronous db contract.

- **LP-score diagnostic kernels** (`engine/lp-score.ts`): neutral-band
  win/neutral/loss classification over pico-USD (`lp_win_class`), weighted
  five-dimension centi score 30/20/20/15/15 half-up (`lp_weighted_centi`),
  cohort-bias coverage guard ≤25% (`lp_coverage_complete`), sample-aware
  evidence level (`lp_evidence_level`) and profit-source share classification
  ≥60% (`lp_profit_source`).
- **System One observed-event labels** (`engine/systemone-calibration.ts`):
  drain / wash / spike label derivation over an already-windowed in-order
  snapshot series (`drain_label`, `wash_label`, `spike_label`), exact rational
  cross-multiplies over nano-USD (no division). Label code: 0 unknown, 1 true,
  2 false.
- **Promotion-readiness threshold checks** (`engine/promotion-readiness.ts`):
  `promotion_live_days_pass`, `promotion_priced_closes_pass`,
  `promotion_profit_factor_pass`, `promotion_mean_net_pnl_pass` and
  `promotion_max_drawdown_pass` over nano-USD sums and integer ppm thresholds.
- **Fixtures and oracles:** `native/blood/fixtures/scoring-cases.json` (183
  rows: 26 win-class, 26 weighted, 70 coverage, 18 profit-source, 17 promotion,
  26 labels), generated by `scripts/blood/gen-scoring-fixtures.ts` from
  `scripts/blood/oracle-scoring.ts`; parity in
  `scripts/blood/parity-scoring.ts`; Lean twins and laws in
  `native/lean/PrismFormal/Kernels.lean` / `Laws.lean`;
  `native/blood/kernel_tests.blood` carries the named boundary pins.
- **Quantization band:** `bench/scoring-exact.test.ts` runs seeded
  integer-vs-float sweeps over the pico-USD (LP) and nano-USD (labels /
  promotion) grids and asserts every mismatch sits inside the documented
  ≤1e-7 relative boundary band around its threshold. LP amounts quantize at
  pico-USD (documented domain up to $18.4M); labels and promotion at nano-USD.
- **Stays in TypeScript (float-heavy):** the transcendental LP-score curves
  and lever inverses (`exp`/`log`/`pow`), capital-at-work time-weighting and
  metric percentage ratios, the snapshot import schema/rounding, calibration
  holdout Brier/ECE/pf-lift/Brier-bucket math, fidelity-calibration bootstrap,
  median and stress-grid floats, the seeded autoresearch grid and config
  validator, the LVR and fee-volatility `sqrt`/`pow` models, the System One
  model-catalog token parsing, the continuous paper hedge simulation, and
  fee-disposition report sums. None of these are integer/fixed-point-exact
  decisions without a larger contract change.

### W25 — TA indicator fixed-point decisions and System One advisory math (slice 4)

Two modules previously left to TypeScript now have fixed-point parity kernels on
the 0.0.26 pin, with the TS implementations kept as the live oracle (no caller
switch in this slice):

- **`exit-ta-guards` extensions** (`native/blood/exit_ta_guard_kernels.blood`,
  414 new rows): `ta_fib_support_state` (Fibonacci support selection, broken
  support, 2% at-fib tolerance and `atSupport` over micro-USD swing extremes),
  `ta_ath_bidask_proximity` (`athProximity >= 0.95` as `20·current >= 19·ath`),
  `ta_exhaustion_policy` (`resolveTaExhaustionPolicy` clamps over presence-flagged
  integer overrides), `ta_entry_dip_plan` (`resolveTaEntryDip` limit-proxy vs
  support-spot selection with the host-projected log/round bins) and
  `ta_profit_lock` (`isTaProfitLock`). Oracles: `engine/ta-signals.ts`
  (`fibonacciSupportPrice`, `isAtFibSupport`, `athProximityOf`,
  `resolveTaEntryDip`, `isTaProfitLock`) and `engine/ta-exhaustion.ts`
  (`resolveTaExhaustionPolicy`); Lean twins `ta_fib_support_bps` /
  `ta_fib_broken` / `ta_fib_at_fib` / `ta_fib_at_support` /
  `ta_ath_bidask_proximity` in `Kernels.lean` with pins in `Laws.lean` and
  `Main.lean` probes; fixtures built by `scripts/blood/exit-ta-indicator-fixtures.ts`
  via `scripts/blood/gen-exit-ta-guard-fixtures.ts`; parity in
  `scripts/blood/parity-exit-ta-guards.ts`.
- **`range-stats` new family** (`native/blood/range_stats_kernels.blood`,
  382 rows): `range_stats_min_tracked_ms` (mirrors the existing Lean
  `realized_tir_min_tracked_ms`), `range_stats_advance` (integer ms lifetime
  in-range/tracked counters with clock-skew handling) and `range_stats_trusted`
  (`timeInRangeFractionFromStats` guards). Oracles: `engine/range-stats.ts`;
  generator `scripts/blood/gen-range-stats-fixtures.ts`; parity
  `scripts/blood/parity-range-stats.ts`; Lean twins `range_stats_advance` /
  `range_stats_trusted` with pins. **Wired 2026-12-30** through
  `engine/blood-range-stats-kernels.ts` with async seams: `trackPositionRange`
  (`engine/cycle/live-pool-valuation.ts`) awaits `advancePositionRangeStatsPrimary`;
  the runtime `resolvePositionRealizedTimeInRangePct`
  (`engine/cycle/startup-and-hydration.ts`) now returns a Promise and dispatches
  `range_stats_min_tracked_ms` + `range_stats_trusted` through
  `resolvePositionRealizedTimeInRangePrimary`, awaited at its three Effect call
  sites (launch lane, normal lane, rebalance evaluation). Kernel failure or an
  off-grid input falls back to the retained TypeScript oracle.
- **`systemone` extensions** (`native/blood/systemone_kernels.blood`, 80 new
  rows): `systemone_drain_label` / `systemone_wash_label` /
  `systemone_spike_label` (`deriveObservedEventLabels` tri-state thresholds over
  micro-USD TVL, ppm turnover and bps APR), `systemone_cohort_pair` (expectancy
  lift, win-rate and profit-factor flags over micro-USD PnL cohorts via
  `evaluateSystemOneExpectancyLift`), `systemone_stress_halve`
  (`resolveSystemOneStressHalve` micro-USD halving with floor), plus
  `systemone_within_daily_budget`, `systemone_chunk_count`,
  `systemone_volatility_bucket` and `systemone_drift_bucket`. Generator
  `scripts/blood/gen-systemone-fixtures.ts`; parity
  `scripts/blood/parity-systemone.ts`; Lean twins for the label/halve/budget/
  chunk/bucket kernels with pins and `Main.lean` probes.
- **Float-heavy paths kept in TS (by rule):** RSI(2) Wilder smoothing, Bollinger
  bands `%B`/upper (`sqrt`), MACD EMA histogram (`2/(period+1)`), Supertrend
  Wilder ATR + ratcheting bands, the geometric width `pow`/`log` helpers, the
  rolling-origin empirical time-in-range average and the `timeInRangeFractionFromStats`
  ratio itself, System One Brier/base-rate scores, model-profile string parsing
  and the HTTP/DB gate wiring. Those remain the TS oracle; the new kernels own
  only the integer/fixed-point decisions behind them.
- Negative controls (reverted to green): mutating the ATH proximity boundary
  (`19·ath <= 20·current` → `18·ath <= 20·current`) flipped the
  `ath100000000-cur94999999-known1` row (1 mismatch); mutating
  `range_stats_advance` to add elapsed on out-of-range observations flipped the
  `in0` advance rows; mutating `systemone_drain_label`'s strict collapse
  boundary to inclusive flipped `drain_4_n3` (1 mismatch).
- After W25 (with the `scoring` and `decide-guards` slices merged): **18,525 fixture rows across 49 kernel
  families** (plus the 14 frame families); `blood test` 363 tests pass, `blood lint`
  clean, `verify:blood` green.

## Analytics / report / PNL decision family (`analytics`, 2026-12-30)

The offline analytics slice — report, forensics and PNL pure computation — ports
its integer-exact decisions to a new 47th kernel family
(`native/blood/analytics_kernels.blood`, fixture
`native/blood/fixtures/analytics-cases.json`, 96 rows across four row groups).
Float-heavy report/PNL arithmetic (USD sums, win rates, markouts, tolerance
bands, fee-efficiency ratios, tax cost-basis proceeds, IDP/IL valuation) stays
TypeScript; only the integer decisions cross into Blood.

- `hold_bucket` — `bucketForHoldMs` (`engine/hold-buckets.ts`): `<1h` / `1-6h` /
  `6-48h` / `>48h` / `unknown` (code 4 when the duration is unmeasurable).
- `ledger_classify` — `classifyLedgerRow` (`engine/ledger-classification.ts`):
  economic vs `empty_reap` / `tx_history_backfill` / `zero_fill_unverified` /
  `zero_deposit`, most specific provenance first.
- `attribution_enter` — `pickAttributionEnterIndex` (`engine/rule-attribution.ts`):
  newest-first legacy ENTER pick within `[openedAt − lookback, openedAt + skew]`.
- `win_streak` — `winStreakCounts` (`engine/report-quote-cohorts.ts`): longest
  and trailing consecutive winning priced closes.

Host wiring is `engine/blood-analytics-kernels.ts`
(`runBloodKernelBatchPrimary`, no TypeScript fallback). The TypeScript twins are
kept alive as the parity oracles, and the production report paths dispatch the
kernel:

- `buildHoldBucketReportKernelPrimary` (`engine/hold-buckets.ts`) is called by
  `readHoldBucketReport` in `cli/forensics.ts` (now async);
- `buildRuleAttributionKernelPrimary` (`engine/rule-attribution.ts`) is called
  by `readForensicsReport` in `cli/forensics.ts` (now async) and also dispatches
  the `ledger_classify` rows for the attribution report;
- `summarizeReportTradeExtrasKernelPrimary` (`engine/report-quote-cohorts.ts`)
  supplies the streaks for `buildReportAnalytics`'s performance summary.

Failure policy: the low-level kernel helpers throw on an unavailable kernel
(missing binary, worker error/timeout, malformed result); the report-level
builders (`buildHoldBucketReportKernelPrimary`, `buildRuleAttributionKernelPrimary`,
`summarizeReportTradeExtrasKernelPrimary`) catch that and fall back to the
retained TypeScript oracle with a debug log, so `prism report --json` still works
without the Blood binary and a failed classification is never misreported as an
economic trade. Inputs outside the integer grid still fail safe per operand
(hold bucket → `unknown`, attribution pick → -1) without dispatch.

Parity: `scripts/blood/gen-analytics-fixtures.ts` +
`scripts/blood/parity-analytics.ts` (registered in `scripts/blood/parity.ts`,
`oracle-primary-kernels.ts` test shim handler `oracle-analytics.ts`).
`bench/blood-analytics-primary.test.ts` covers the dispatch, fail-safe and
out-of-domain paths; `native/blood/kernel_tests.blood` pins the boundaries.

## Phase 4 batch 29 — wire remaining `decide-guards` subkernels

Completed the live wiring of the `decide-guards` family (`native/blood/decide_guard_kernels.blood`)
started in batch 28. Every subkernel is now either live-primary or explicitly listed
as a TS-only parity/replay oracle:

- **`hold_bias` — live-primary** for `[fee-il]` EXIT suppression:
  `evaluateHoldBiasSuppressionKernel` (`engine/cycle/decide-guards-kernels.ts`) is
  dispatched in `checkFeeIlExit`, and `evaluateFeeIlExit` consumes the required
  kernel decision. Fail SAFE: an unavailable kernel suppresses the economic EXIT
  rather than fabricating one.
- **`trailing_confirm_fires` — live-primary** for the trailing-stop EXIT:
  `trailingConfirmFiresKernel` is dispatched in `evaluateLiveTrailingStopExit`
  after the breach counter transition, and `evaluateTrailingStopExit` consumes the
  required confirm decision. Fail SAFE: an unavailable kernel never confirms a
  trailing EXIT.
- **`hot_window` — live-primary** for the hot-window exit code:
  `hotWindowExitCodeKernel` is dispatched in `hotWindowPositionExit`
  (`engine/cycle/live-pool-support.ts`) and returns the ordered halt > oor >
  timebox code. Fail SAFE: an unavailable kernel yields no EXIT. The below-market
  SOL bid geometric OOR/runaway predicate stays in TS (`evaluateHotWindowSolBidExit`).
- **`yield_regression` and `trailing_breach_next`** remain live-primary from
  batch 28.
- **TS-only (explicit reasons):**
  - `loss_cap` — live loss-cap EXIT already dispatches Blood `exit-ta-guards`
    `loss_magnitude` over the float-USD projection (`evaluateLossMagnitudeKernel`);
    the micro-USD decide-guards kernel pins the offline quantized replay mirror.
  - `il_dominance` — live IL dominance uses the float HODL/PnL projection
    (`isIlDominant` in `engine/cycle/launch-helpers.ts`); the micro/ppm kernel is
    the replay mirror only.
  - `exit_ladder` — live exit precedence is the imperative early-return gate
    chain in `live-exit-evaluation.ts`; the ordered code/confidence ladder is
    replay-only.
  - `pre_candidate_reject` — live ENTER precedence is the sequenced
    side-effecting gate chain in `live-entry-gates.ts`; the combined code is
    replay-only.

The frozen replay guards moved to `scripts/blood/oracle-decide-guards.ts` (the
fixture/parity oracle) and were retired from the replay driver in batch 30 below;
the replay `decide-pool.ts` now dispatches the Blood family through the batched
`ReplayKernelSession`. `bench/blood-decide-guards-primary.test.ts` adds an
oracle-parity and fail-safe regression test for each switched call site.


## Phase 4 batch 30 — Batched Blood dispatch for the offline replay driver (2026-12-30)

The offline replay driver is synchronous by design, while Blood-primary dispatch
needs the async persistent worker. A batched evaluation seam now bridges the two
and retires the first frozen replay mirror:

- **`ops/backtest/replay/kernel-batch.ts` — `ReplayKernelSession`.** Evaluation
  runs through a synchronous `ReplayKernelResolver`: each kernel query either hits
  the resolved cache or records a request and returns the family's documented
  fail-safe verdict for the pass. After the pass, every recorded request is sent
  through the persistent worker in ONE batched round trip
  (`runBloodKernelBatchWithFallback` with `primary: true` tasks, so dispatch is
  unconditional), the results merge into the cache, and the pure evaluation runs
  again until a pass records no new requests. The session is reusable across a
  whole backtest run so identical kernel inputs answer from cache with no round
  trip.
- **`ops/backtest/replay/decide-guards-blood.ts`.** Request builders and schemas
  for the `decide-guards` family mirror the live edge projection and the committed
  fixture schema (`hold_bias`, `yield_regression`, `trailing_breach_next`,
  `trailing_confirm_fires`, `loss_cap`, `il_dominance`, `exit_ladder`,
  `pre_candidate_reject`). Worker-absent verdicts follow the documented fail-safe
  policies (hold-bias suppresses, loss-cap breaches, no fabricated exits, reject
  ENTER on an unavailable precedence kernel).
- **Replay core switched.** `ops/backtest/replay/decide-pool.ts` takes a
  `ReplayDecideGuards` surface instead of importing frozen guards;
  `evaluateReplayPool` and `runBacktestFromTicks` are async and share one
  `ReplayKernelSession` per run (the reporting helpers `runStressGrid`,
  `runWalkForwardBacktest` and the CLI path await them accordingly).
- **Deleted mirror:** the frozen replay `decide-guards` mirror (242 LOC) is deleted.
  The frozen fixture-authoring/parity oracle now lives in
  `scripts/blood/oracle-decide-guards.ts` (imported by the fixture generator,
  parity gate, lean-parity tests and the test serve shim only).
- **Remaining frozen replay mirrors:** none — batch 31 retired them all (below).
- **Parity:** a deterministic 3-seed synthetic backtest strip produced
  byte-identical JSON before and after the switch (with the test serve shim
  resolving Blood). The replay/backtest suites were converted to await the async
  driver; new `bench/replay-blood-batch.test.ts` covers single-batch collection,
  cache reuse, oracle parity and the worker-absent fail-safe verdicts.

### Phase 4 batch 30 continuation — remaining replay mirrors retired (2026-12-30)

All remaining frozen replay mirrors moved onto the same batched seam:

- **`ops/backtest/replay/replay-kernels.ts`.** Built on the `decide-guards`
  builders, it adds the remaining families the synchronous replay core and the
  backtest simulator used to read from frozen TypeScript copies: `fee-il`
  (exit floor, ENTER floor, candidate ×1.5 leg), `fee-decay` (fires + peak
  update), `capital` (stop-loss + trailing drawdown), `ta-profit-floor` (floor +
  P&L gate), `ops-market-guards` (rolling halt / per-pool cap / fee-rate band),
  `wallet-reserve` (drawdown / within-cap / headroom), and `provenance`
  (stats-source comparability). Every query is a `primary: true` task resolved
  through the shared `ReplayKernelSession`; worker uncertainty keeps each
  family's documented fail-safe verdict.
- **Replay core + simulator switched.** `decidePool` now takes the wider
  `ReplayKernels` surface; `evaluateReplayPool` builds it from the resolver.
  `ops/backtest/replay/risk-replay.ts` composes the replay risk overrides from
  the `wallet-reserve`, `capital` and `ops-market-guards` kernels and calls the
  production `evaluateRisk`. The simulator resolves its fee-decay peak update,
  provenance comparability and fee-rate band through the same session.
- **Deleted mirrors (frozen copies moved to `scripts/blood/oracle-replay-*.ts`
  for fixture generators, parity gates and unit tests only):** `fee-il.ts` (126
  LOC), `fee-decay.ts` (95), `capital-exit.ts` (46), `ta-profit-floor.ts` (29),
  `ops-market-guards.ts` (218), `wallet-reserve.ts` (296), `provenance.ts` (31),
  `normal-bidask.ts` (90), `risk.ts` (183) — 1,114 LOC deleted from
  `ops/backtest/replay/`.
- **`normal-bidask`** has a Blood kernel but is not on the replay driver path
  (fixture/parity, tear simulation and unit tests only), so it was moved to
  `scripts/blood/oracle-replay-normal-bidask.ts` with no session call site.
  **`risk.ts`** had no kernel of its own; it retired together with the families
  it projects, and its test-only proposal helper moved to
  `scripts/blood/oracle-replay-risk.ts`.
- **Parity:** the seeded backtest golden (`prism backtest`, seed 42) and the
  replay/backtest suites produce identical output through the Blood seam (test
  serve shim resolving the families).

## DI sidecar spike — capability-injected kernel server (2026-12-30)

The kernel binary boots through the 0.0.27 DI entrypoint without changing the NDJSON
protocol: `prism_kernels.main` selects the fail-closed `tls.Disabled` layer once with
`provide { tls.Disabled }` and hands off to `prism_main` (`needs { std.sys.Host, tls.Tls }`).
`tls` is a direct package dependency (`caps: [.Fs]`), and no TLS operation runs in the
kernel sidecar. Binary size grew 256 bytes (`10,095,328` → `10,095,584`), and the `serve`
output is byte-identical to the pre-DI build.

A bench-only TypeScript supervisor (`bench/blood-di-sidecar.test.ts`) starts, frames,
restarts and measures the sidecar; it is not imported by production code. Measured on
this device with 200 sequential `pool-score` requests after 20 warmups:

- Blood sidecar RSS: ~4.0 MiB (the production `BloodKernelWorker` child measures the same
  binary at ~4.0 MiB); supervisor host process RSS: ~65 MiB in the vitest runner.
- p95 latency: ~0.4 ms through the tiny supervisor vs ~0.18 ms through the existing
  `BloodKernelWorker` (both sub-millisecond; the delta is supervisor framing overhead).

What a future host supervisor owns: secrets (custody, injection via env/fd, never argv
or logs), process lifecycle (spawn, readiness handshake, bounded restart/backoff, orphan
reaping, clean EOF shutdown), health checks and crash recovery (reject pending requests,
replay or fail closed), structured logging (lifecycle events, bounded stderr tail,
redaction), binary resolution/update, config validation, and the capability decision —
`tls.Disabled` for plaintext-only sidecars until Blood TLS/crypto is audited.

## DI sidecar supervisor — opt-in production path (default-off)

`engine/blood-sidecar-supervisor.ts` turns the #1298 spike into an opt-in
supervisor wired through `BloodKernelWorker`. It stays default-off behind
`PRISM_BLOOD_SIDECAR_SUPERVISOR` (`1`/`true`/`on`): with the flag unset the
existing worker spawn path is untouched, and the NDJSON protocol is unchanged.
When enabled the supervisor owns secret custody (only allowlisted env keys are
injected — `PATH`, locale, loader paths plus `PRISM_BLOOD_SIDECAR_PASS_ENV`
names — secrets never go through argv and their values are redacted from stderr
tails/log lines), process lifecycle (spawn with a bounded readiness wait,
EOF-driven close, parent-exit orphan reaping, binary fingerprint re-resolution),
bounded restart with exponential backoff plus a circuit breaker, pending-request
rejection on crash/timeout/protocol error, structured JSON lifecycle logs with a
supervisor correlation id, config validation, and fail-closed capability
selection (`tls.Disabled` only until Blood TLS/crypto is audited).

Every runtime Blood child (the kernel `serve` worker, frame/query `execFile`
calls, the sidecar supervisor and the orchestrator supervisor) builds its
environment through `engine/blood-custody.ts` `bloodChildEnv`: a fixed allowlist
(`PATH`, `HOME`, `TMPDIR`, locale, `LD_LIBRARY_PATH`) plus strictly non-secret
`PRISM_BLOOD_*` operational/test vars (e.g. `PRISM_BLOOD_SHIM_REQUEST_LOG`).
`*_PASS_ENV` passthrough entries whose names look credential-bearing
(`PRIVATE_KEY`, `SECRET`, `TOKEN`, `API_KEY`, `PASSWORD`, `WALLET`, `AUTH`,
`WEBHOOK`, `*_RPC_URL`, …), whose values look like key material, or which nest
another `*_PASS_ENV` control are refused with a redacted config issue; the
spawn-time builder re-checks every entry as defense in depth. The pre-alpha
Blood `config-layers` kernel additionally never receives `.env` secrets: the
kernel client strips secret/credential-bearing dotenv assignments and
value-redacts or removes secret TOML leaves before writing the payload, then
merges the TypeScript-parsed authoritative values back into the document, so
the kernel's output stays byte-identical to the TS oracle while the child sees
only non-secret layers (an unprovable rewrite falls back to the TS path
instead of leaking).

Tuning keys: `PRISM_BLOOD_SIDECAR_REQUEST_TIMEOUT_MS` (2000),
`PRISM_BLOOD_SIDECAR_RESTART_BACKOFF_MS` (100),
`PRISM_BLOOD_SIDECAR_MAX_RESTART_BACKOFF_MS` (5000),
`PRISM_BLOOD_SIDECAR_MAX_RESTARTS` (5), `PRISM_BLOOD_SIDECAR_CIRCUIT_RESET_MS`
(30000), `PRISM_BLOOD_SIDECAR_MAX_STDERR_BYTES` (2048),
`PRISM_BLOOD_SIDECAR_MAX_PENDING_REQUESTS` (64),
`PRISM_BLOOD_SIDECAR_SHUTDOWN_GRACE_MS` (500),
`PRISM_BLOOD_SIDECAR_PASS_ENV` (empty) and `PRISM_BLOOD_SIDECAR_TLS` (only
`disabled` is accepted). Invalid values are reported as redacted config issues
and fall back to the defaults.

Canary A/B plan (not run in this slice): on one paper canary box flip
`PRISM_BLOOD_KERNEL_WORKER=1 PRISM_BLOOD_SIDECAR_SUPERVISOR=1`, run the shadow
comparison against the TypeScript oracles for a 3–4h paper soak, and assert
`/v1/capabilities` shows zero mismatches plus the supervisor's
`blood_sidecar_spawn`/`blood_sidecar_exit`/`blood_sidecar_restart_scheduled`
events with a stable correlation id. Compare p95 kernel latency and sidecar RSS
against the same box with only `PRISM_BLOOD_KERNEL_WORKER=1`. Rollback is
unsetting the supervisor flag (no protocol or binary change is required).

Supervisor telemetry in `/v1/capabilities` (read-only, `bloodKernel` object):
`supervisorEnabled` (flag state), `correlationId` (supervisor correlation id, or
null until a supervisor worker exists), `circuitOpen` (restart circuit breaker
open right now), `restarts` (existing counter; under the supervisor it reports
the supervisor's restarts), `rejectedPending` (pending requests rejected on
crash, timeout, protocol error, kernel error reply, write failure, or close), and
`sidecarRssKb` (live sidecar VmRSS read from `/proc/<pid>/status`, null when
unreadable or not running). With the supervisor flag off the five new
supervisor-specific fields report inert defaults and reading telemetry never
spawns a supervisor; the legacy `PRISM_BLOOD_KERNEL_WORKER` spawn path and its
`restarts` counter are unaffected.

## Read-only MCP stdio prototype (`mcp DB.sqlite`, opt-in)

`native/blood/readonly_mcp.blood` adds the `mcp` subcommand to the Blood binary:
a read-only MCP stdio server built on `pkg/mcp` + `pkg/mcp/stdio`, backed
directly by read-only `bsqlite` ledger queries. It boots inside the existing DI
entrypoint's fail-closed `tls.Disabled` layer (`native/blood/prism_kernels.blood`)
and reads no wallet keys, secrets or environment configuration.

Tools exposed (all annotated `readOnlyHint: true`, no approve/propose/write tool):

- `prism_status` — DB counts, realized PnL and recent audit activity.
- `prism_audit_pnl` — closed-position audit rows (same `ledger-audit` read).
- `prism_forensics` — audit and closed-position ledger rows (`forensics-ledger`).
- `prism_report` — report ledger tables (`report-ledger` base read).
- `prism_paper_drift` — paper-vs-live drift summary over two reader-only ledgers
  (matched-pool deltas + bounded verdict; advisory only, the TypeScript
  `prism_paper_drift` report remains authoritative).
- `venue_scorecard` — paper-book venue ledger rows (classic paper closes and the
  isolated DLMM Pro / Raydium / Orca books; same `venue-scorecard-ledger` read).
- `epoch_attribution` — deploy/config epoch attribution ledger inputs
  (`deploy_epoch:` / `config_history:` metadata, closed positions, EXIT audit
  rows; same `epoch-attribution-ledger` read).

All write and proposal tools stay in the TypeScript `prism mcp`, and approval remains CLI-only.
Nothing in the production or canary path selects this server; it is an opt-in
bench-first prototype. `bench/blood-readonly-mcp.test.ts` pins protocol
conformance (only the seven read-only tools, oracle-identical audit/forensics/
report/venue-scorecard/epoch-attribution documents, byte-identical SQLite file
after calls) and benchmarks RSS
and call latency against the TypeScript `prism mcp` over the synthetic ledger
fixture. Measured on this device with 20 sequential `prism_status` calls after
5 warmups: Blood RSS ~10.1 MiB vs TypeScript ~105.5 MiB; Blood p95 ~5.8 ms
vs TypeScript ~18.7 ms (median ~5.2 ms vs ~11.8 ms).


## Blood-hosted shadow tick scheduler (`orchestrate`, default-off S1)

`native/blood/orchestrate.blood` adds the `orchestrate` subcommand: an additive
`orchestrator-v1` NDJSON state machine hosted inside the same DI entrypoint
(`main` → `provide { tls.Disabled }`). It holds no clock, timers, DB handle,
RPC client, secrets or config-file reader — the TypeScript supervisor owns
every wake-up and reads the clock. `PRISM_BLOOD_ORCHESTRATOR` is default-off and
slice 1 accepts only `shadow` (`primary` is reserved for slice 5 and refused);
with the flag unset no child spawns and the TS loop is byte-identical.

- Wire contract (`engine/blood-orchestrator-protocol.ts`, zod-validated v1):
  Blood emits `orchestrator_ready` (`mode:"shadow"`, `capabilities.tls:
  "disabled"`, `stateVersion:1`); TS sends `scheduler_config` once, then one
  `tick_inputs` per wake-up (with an optional market-gate `batch.items`); Blood
  answers `tick_decisions` with `nextStartAtMs = tickStartedAtMs +
  scanIntervalMs` (start-to-start) and the in-process batch results, TS
  acknowledges with `tick_applied` (or `tick_rejected`). Malformed input,
  unknown families and kernel errors fail closed with `tick_aborted`
  (`invalid_input`/`kernel_error`); stale seqs are ignored; `shutdown` exits
  cleanly.
- Supervisor (`engine/blood-orchestrator-supervisor.ts`): one
  `prism-blood-kernels orchestrate` child with the same allowlisted env,
  readiness wait, restart backoff/circuit breaker, request timeout, stderr
  redaction and orphan reaping as the DI sidecar supervisor; validates cadence
  on every tick and rejects pending work on crash/timeout/protocol error.
- Shadow glue (`engine/cycle/blood-orchestrator-shadow.ts`): the TS scheduler
  loop anchors `tickStartedAtMs` before the cycle, the market-gate batch
  dispatch (`engine/cycle/market-gate-kernel-batch.ts`) attaches the exact
  same request batch it sends to the Blood worker, and the Blood decisions are
  compared against the TS result. Non-refresh ticks complete the schedule
  round-trip with no kernel batch. Every failure or mismatch is logged and
  discarded; the TS loop stays authoritative.
- Telemetry: `/v1/capabilities` exposes a read-only `bloodOrchestrator` block
  (`enabled`, `mode`, `ticks`, `mismatches`, `aborts`, `p95TickMs`,
  `sidecarRssKb`, `circuitOpen`, `restarts`, `rejectedPending`); reading it
  never spawns a child. Primary mode adds `primaryDecisions`, `fallbacks` and
  `primaryByLabel` (per-label `decisions`/`mismatches`/`fallbacks` for the eight
  S4a–S4h assemblies plus `schedule`).
- Parity fixture: `native/blood/fixtures/orchestrator-ticks.json`, generated
  by `scripts/blood/gen-orchestrator-fixtures.ts` (the market-gate batch items
  are built from the real TS batch builder), and checked by
  `scripts/blood/parity-orchestrator.ts` inside `bun run verify:blood`
  (`orchestrator` family): readiness/capabilities, cadence, non-refresh
  round-trip, byte-identical batch decisions versus `runBloodEntryBatch` over
  the existing `serve` path, malformed-input fail-closed and clean shutdown.
  `bench/blood-orchestrator.test.ts` pins the protocol/supervisor/shadow
  behaviours with a fake child; the real binary path skips cleanly when the
  Blood toolchain is absent.

Rollback: remove `PRISM_BLOOD_ORCHESTRATOR` from the engine's launch environment
and restart the engine (no protocol, binary or config change is required; no
live behaviour changes).


## Blood-hosted scheduler state machine (`orchestrate`, default-off S2)

Slice S2 moves the scheduler state machine itself into the same Blood child
(`native/blood/orchestrate.blood`, still default-off behind
`PRISM_BLOOD_ORCHESTRATOR=shadow`): for every `tick_inputs` carrying a
`scheduler` state snapshot (`nextStartAtMs`, `cycleInFlight`,
`trackedPositions`, `lastHeartbeatAtMs`, `cycleElapsedMs`, `shuttingDown`),
Blood answers with a `schedule` plan in `tick_decisions`:

- `kind`: `stop` (shutdown), `run_interval` (wait elapsed — start now),
  `sleep_to_interval` (`riskSubTickMs` disabled or the remaining wait is one
  slice or shorter) or `risk_subtick` (sleep one slice, then optionally run the
  held-position risk watchdog).
- `wakeAtMs` and `runRiskSubTick` — the exact guard the TS wait loop uses
  (`!cycleInFlight && trackedPositions > 0 && nextStartAtMs - wakeAtMs > 1000`).
- `heartbeatStale` / `heartbeatAgeMs` — the 3× scan-interval heartbeat
  threshold (`isHeartbeatStale`, shared with `engine/cycle/heartbeat-watch.ts`).
- `overrun` — `cycleElapsedMs > scanIntervalMs`.
- `cyclesPerDayMicro` — integer `86_400_000_000_000 / scanIntervalMs`
  (cycles/day cadence parity without floats).

Start-to-start pacing is unchanged for interval ticks (`nextStartAtMs =
tickStartedAtMs + scanIntervalMs`); `risk_subtick` ticks take the supervisor's
anchor (`scheduler.nextStartAtMs`), require `tickStartedAtMs < anchor`, and
never advance the interval anchor. `nextState` now also carries `cycles`
(interval/startup ticks only). Time is still the injected `tickStartedAtMs`
only — no clock reads, timers, DB, RPC, secrets or config-file reads in Blood,
and `tls.Disabled` stays mandatory.

- TS oracle: `engine/blood-orchestrator-scheduler.ts`
  (`planOrchestratorSchedule`, `isHeartbeatStale`, `heartbeatStaleAfterMs`);
  `heartbeat-watch.ts` now shares the threshold helper (behaviour identical).
- Shadow glue (`engine/cycle/blood-orchestrator-shadow.ts`): every scheduled
  cycle sends the post-cycle state snapshot; each TS wait-loop step
  (`sleep_to_interval` / `risk_subtick` with the predicted guard) and each
  heartbeat check (`observeBloodOrchestratorHeartbeat`) is dispatched as a
  `risk_subtick` observation and compared with both the TS oracle plan and the
  observed TS decision. Any divergence is logged and discarded; the TS loop
  remains authoritative and the flag-off path is unchanged.
- Supervisor: accepts the scheduler snapshot and a caller-supplied
  `expectedNextStartAtMs` (the anchor for risk sub-ticks) and keeps validating
  every cadence reply.
- Parity fixture: `native/blood/fixtures/orchestrator-ticks.json` regenerated
  by `scripts/blood/gen-orchestrator-fixtures.ts` (7 ticks: startup, three
  risk sub-ticks covering the guard, in-flight and last-slice cases, a refresh
  interval tick with the market-gate batch and overrun, a stale-heartbeat
  sub-tick and a shutdown interval tick), expectations computed by the TS
  oracle; `scripts/blood/parity-orchestrator.ts` diffs every `schedule` field,
  the start-to-start cadence and the fail-closed missing-scheduler risk tick.
  Cadence parity check: 600 000 ms → 144 000 000 micro cycles/day.

## Read-only ledger inputs for the orchestrator (`orchestrate`, default-off S3)

Slice S3 gives the same Blood child a reader-only SQLite input path
(`native/blood/orchestrator_ledger.blood`). The supervisor now sends the
resolved non-secret `ledgerPath` in `scheduler_config`; on every
`tick_inputs` Blood opens the ledger through bsqlite's reader constructor
(`Database.open`, closed after the read), runs one `PRAGMA user_version`, one
counts query and one `cycle_health` metadata read, and echoes the result in
`tick_decisions.decisions.ledgerInputs`:

- `schemaVersion` — `PRAGMA user_version` of the ledger;
- `activePositions` / `pendingClosePositions` / `closedPositions` — the
  same predicates the existing ledger reads use
  (`paper_exited_at IS NULL AND closed_at IS NULL AND
  close_pending_verification_at IS NULL`, pending-close, closed);
- `realizedPnlUsdMicro` — the closed realized USD total, integer
  micro-dollars, the same `printf`/`ROUND`-style projection the ledger parity
  family uses;
- `lastHeartbeatAtMs` — `json_extract(value, '$.timestamp')` of the
  `cycle_health` metadata row only when the value passes the same record
  validation as `parseCycleHealth` (valid JSON, numeric `timestamp`,
  `budgetSkipped` and `rpc429s`, timestamp in `[0, 1e15)`), else `null`.

The document keeps the orchestrator-v1 camelCase convention (the protocol is
one casing); the wire schema bounds the counts non-negative and the heartbeat
timestamp non-negative, so an out-of-range value fails the protocol loudly
instead of comparing a rounded number.

No write handle exists on this path: `bsqlite.Database.open` is the reader
constructor (writers need `open_rw`/`open_writer`, which the module never
calls) and the handle is closed at the end of every read. The connection-level
`PRAGMA query_only` pin is not settable through the bsqlite 0.0.29 query
surface — recorded as the S3 gap in `docs/blood-orchestration-design.md` §6.2.
Single-writer duty, migrations and backups stay in TypeScript; a missing or
unreadable ledger simply omits `ledgerInputs` (fail open, TS authoritative),
and `tls.Disabled` stays mandatory.

- TS oracle: `engine/blood-orchestrator-ledger.ts`
  (`readOrchestratorLedgerInputs`, `orchestratorLedgerInputsEqual`) over a
  `{ readonly: true }` bun:sqlite connection with the same SQL.
- Shadow glue (`engine/cycle/blood-orchestrator-shadow.ts`): the supervisor is
  started with the runtime's resolved `rt.config.sqliteDbPath` and compares
  every Blood `ledgerInputs` document with the oracle read of the same ledger;
  any divergence is logged and discarded, the TS inputs stay authoritative. A
  Blood read the oracle cannot repeat is logged as a distinct
  `oracle_unavailable` warning and counted in the `bloodOrchestrator` telemetry
  (`oracleUnavailable`), never as a mismatch.
- Parity fixture: `bench/fixtures/orchestrator-ledger-inputs.sqlite` (complete
  heartbeat) and `bench/fixtures/orchestrator-ledger-inputs-degraded.sqlite`
  (timestamp-only `cycle_health`, both readers must report a null heartbeat) and
`bench/fixtures/orchestrator-ledger-inputs-overflow.sqlite` (a $1e10 realized
close whose micro-dollar total is beyond the JSON safe-integer range, both
readers report the document unavailable so the tick still answers),
  built from the real migrations, plus
  `native/blood/fixtures/orchestrator-ledger.json` (tick cadence + expected
  oracle documents), all generated by
  `scripts/blood/gen-orchestrator-ledger-fixture.ts`;
  `scripts/blood/parity-orchestrator.ts` adds an
  `orchestrator ledger read-only inputs` run that diffs the real binary's
  `ledgerInputs` against the oracle for both ledgers, proves the ledger file
  hashes are unchanged after the run, and proves a missing ledger fails open
  (tick decisions still answer, no `ledgerInputs`).

## Blood-hosted candidate-gate decision assembly (`candidate-gate`, default-off S4a)

Slice S4a is the first decision-assembly move of the orchestration plan
(`docs/blood-orchestration-design.md` S4). The `candidate-gate` family
(`native/blood/candidate_gate_kernels.blood`) hosts the assembly half of
`evaluateCandidateGates` (`engine/strategy-service.ts`, quantized branch) over
the integer operands the decision core already carries on
`QuantizedPoolContext`:

- fee/IL candidate leg: `ratio_ppm * 2 > min_ratio_ppm * 3` (x1.5,
  provenance-conditional — an unmeasured/modeled ratio gets no vote);
- volume-authenticity leg: measured AND `auth_milli >= floor_milli` (inclusive,
  fail-closed on unknown provenance);
- bin-utilization leg: known AND `active * 10000 > threshold_bps * total`
  (strict, fail-closed);
- TVL leg: `tvl_micro > candidate_tvl_floor_micro` (strict, fail-closed);
- the ordered failure list the `[candidate-gate]` audit row renders
  (`feeIlRatio`, `volumeAuthenticity`, `binUtilization`, `tvlUsd`) and the
  `passed` verdict.

Orchestrator-v1 gains the stateless `candidate_gate_inputs` /
`candidate_gate_verdicts` request-response pair next to `tick_inputs`
(`seq` echoed verbatim, no scheduler state touched; malformed items or a
missing `items` array abort fail-closed with `tick_aborted`).

- TS oracle: `engine/blood-candidate-gates.ts` (`evaluateCandidateGateOracle`,
  `candidateGateInputFromContext`, `candidateGateWireInput`).
- Shadow glue (`engine/cycle/blood-orchestrator-shadow.ts`): every live
  `evaluateEnterCandidateVerdict` call in `engine/cycle/live-entry-gates.ts`
  queues one `candidate_gate_inputs` round-trip and diffs the Blood verdict
  against the observed TS verdict; a mismatch is logged and discarded, the TS
  verdict stays authoritative and the flag-off path is unchanged (no child, no
  round-trip).
- Parity fixture: `native/blood/fixtures/candidate-gate-cases.json` (102 cases:
  per-leg boundary sweeps, unknown-provenance cases, multi-leg combinations and
  48 seeded samples) generated by `scripts/blood/gen-candidate-gate-fixtures.ts`,
  which cross-checks every case against the production `evaluateCandidateGates`
  assembly. `scripts/blood/parity-candidate-gate.ts` diffs the fixture rows and
  `scripts/blood/parity-orchestrator.ts` replays the whole fixture through the
  `orchestrate` process (`bun run verify:blood`).
- No live behaviour change: the flag stays `PRISM_BLOOD_ORCHESTRATOR=shadow`
  (default off), Blood gains no write handle, no clock, no TLS and no secret
  access, and the family is shadow-parity (not primary).

## Blood-hosted exit-ladder decision assembly (`exit-ladder`, default-off S4b)

Slice S4b is the next decision-assembly move (`docs/blood-orchestration-design.md`
S4): the normal-lane economic exit ladder. The `exit-ladder` family
(`native/blood/exit_ladder_kernels.blood`) hosts the precedence half of
`firstEconomicExit` (`engine/cycle/live-exit-evaluation.ts`): the live chain
evaluates eight gates in order and the first firing one wins, so the assembly
takes the per-gate firing verdicts (each gate stays its own Blood kernel plus
the TypeScript host float projection) and decides:

- the winning gate tag, in live precedence order — `wave-riding`,
  `volume-authenticity`, `fee-decay`, `fee-death`, `fee-il`,
  `yield-regression`, `trailing-tp`, `trailing-stop` (none fired = HOLD);
- the `EXIT` / `HOLD` action and the confidence the live EXIT carries for the
  winner (1.0 / 0.8 / 0.8 / 0.7 / 0.75 / 1.0 / 1.0 / 0.8, in ppm);
- the ordered list of firing gates (the winner first) the audit trail renders.

Orchestrator-v1 gains the stateless `exit_ladder_inputs` /
`exit_ladder_verdicts` request-response pair next to `candidate_gate_inputs`
(`seq` echoed verbatim, no scheduler state touched; a missing `ladderItems`
array aborts fail-closed with `tick_aborted`).

- TS oracle: `engine/blood-exit-ladder.ts` (`evaluateExitLadderOracle`,
  `emptyExitLadderGates`, `exitLadderWireInput`); `EXIT_LADDER_GATES` is the one
  precedence list the live chain iterates, so the ladder order cannot drift.
- Live call site: `firstEconomicExit` builds the gate map as it walks the live
  chain (same order, same short-circuit) and queues one shadow observation per
  evaluation. The observation is a no-op unless `PRISM_BLOOD_ORCHESTRATOR=shadow`;
  a mismatch is logged and discarded, the TS decision stays authoritative.
- Parity fixture: `native/blood/fixtures/exit-ladder-cases.json` (256 cases:
  every one of the 2^8 gate combinations) generated by
  `scripts/blood/gen-exit-ladder-fixtures.ts`, which cross-checks every case
  against the live chain's first-firing-gate rule.
  `scripts/blood/parity-exit-ladder.ts` diffs the fixture rows and
  `scripts/blood/parity-orchestrator.ts` replays the whole fixture through the
  `orchestrate` process (`bun run verify:blood`).
- No live behaviour change: the flag stays `PRISM_BLOOD_ORCHESTRATOR=shadow`
  (default off), Blood gains no write handle, no clock, no TLS and no secret
  access, and the family is shadow-parity (not primary).

## Blood-hosted exit-ordering decision assembly (`exit-ordering`, default-off S4c)

Slice S4c is the next decision-assembly move (`docs/blood-orchestration-design.md`
S4): the deterministic capital-protection ladder and `decidePositionExit`'s
ordering. The `exit-ordering` family (`native/blood/exit_ordering_kernels.blood`)
hosts the precedence half of `checkDeterministicExits` plus the branch order of
`decidePositionExit` (`engine/cycle/live-exit-evaluation.ts`): the live chain
evaluates the deterministic gates in order, then the economic ladder (or the
trailing-only tail on a cached pool state) and the scale-in fallback, so the
assembly takes the per-gate firing verdicts (each gate stays its own Blood
kernel plus the TypeScript host float projection) and the decide flags
(`bonus-forced`/`bonus-active`, `maker-unwind`, pool-state freshness, scale-in)
and decides:

- the winning outcome tag, in live precedence order — `bonus-stage` (forced
  bonus-stage stop) → the deterministic capital-protection ladder `lifecycle`,
  `ta-exhaustion`, `ta-profit-lock`, `w15`, `il-dominance`, `loss-cap`,
  `tremor`, `thesis-break`, `dust`, `tvl-drop`, `age` → (bonus-active and
  maker-unwind suppression) → the economic ladder `wave-riding`,
  `volume-authenticity`, `fee-decay`, `fee-death`, `fee-il`,
  `yield-regression`, `trailing-tp`, `trailing-stop` → `scale-in` (none fired
  = HOLD);
- the `EXIT` / `REBALANCE` / `HOLD` action and the confidence the live decision
  carries for the winner (1.0 for every deterministic gate except `tvl-drop`
  0.85, the S4b economic ladder confidences, 1.0 for `bonus-stage` and
  `scale-in`, in ppm);
- both ordered firing-gate lists (`deterministic_fired`, `economic_fired`) the
  audit trail renders.

Orchestrator-v1 gains the stateless `exit_ordering_inputs` /
`exit_ordering_verdicts` request-response pair next to `exit_ladder_inputs`
(`seq` echoed verbatim, no scheduler state touched; a missing `orderingItems`
array aborts fail-closed with `tick_aborted`).

- TS oracle: `engine/blood-exit-ordering.ts` (`evaluateExitOrderingOracle`,
  `emptyDeterministicExitGates`, `exitOrderingWireInput`);
  `DETERMINISTIC_EXIT_GATE_TAGS` is the one precedence list the oracle and the
  live chain mirror, and the economic leg reuses the S4b `EXIT_LADDER_GATES`
  list and confidence map so the two ladders cannot drift.
- Live call site: `checkDeterministicExits` records the firing deterministic
  gate as it walks the chain (same order, same short-circuit) and
  `decidePositionExit` records the economic gate map plus the decide flags, then
  queues one shadow observation per position decision. The observation is a
  no-op unless `PRISM_BLOOD_ORCHESTRATOR=shadow`; a mismatch is logged and
  discarded, the TS decision stays authoritative.
- Parity fixture: `native/blood/fixtures/exit-ordering-cases.json` (2,201 cases:
  every one of the 2^11 deterministic gate combinations, the economic ladder on
  a fresh pool state, the trailing-only tail on a cached pool state and all 32
  decide-flag combinations over four ladder shapes) generated by
  `scripts/blood/gen-exit-ordering-fixtures.ts`, which cross-checks every case
  against the live chain's ordering rule.
  `scripts/blood/parity-exit-ordering.ts` diffs the fixture rows and
  `scripts/blood/parity-orchestrator.ts` replays the whole fixture through the
  `orchestrate` process (`bun run verify:blood`).
- No live behaviour change: the flag stays `PRISM_BLOOD_ORCHESTRATOR=shadow`
  (default off), Blood gains no write handle, no clock, no TLS and no secret
  access, and the family is shadow-parity (not primary).

## Blood-hosted enter-quality decision assembly (`enter-quality`, default-off S4d)

Slice S4d is the next decision-assembly move (`docs/blood-orchestration-design.md`
S4): the shared ENTER quality gate ladder. The `enter-quality` family
(`native/blood/enter_quality_kernels.blood`) hosts the precedence half of
`checkEnterQualityGates` (`engine/cycle/live-entry-gates.ts`): the live chain
evaluates the gates in order and the first firing gate rejects the ENTER, so
the assembly takes the per-gate firing verdicts (each gate stays its own Blood
kernel plus the TypeScript host float projection and audit row) and decides:

- the winning gate tag, in live precedence order — `runner-drift-gate`,
  `regime-gate`, `ta-gate`, `drift-gate`, `falling-knife-gate`,
  `overextension-gate`, `fee-il-gate`, `fee-volatility-gate`, `lvr-gate`
  (none fired = PASS);
- the `REJECT` / `PASS` action and the ordered list of firing gates the audit
  trail renders.

Orchestrator-v1 gains the stateless `enter_quality_inputs` /
`enter_quality_verdicts` request-response pair next to `exit_ordering_inputs`
(`seq` echoed verbatim, no scheduler state touched; a missing `qualityItems`
array aborts fail-closed with `tick_aborted`).

- TS oracle: `engine/blood-enter-quality.ts` (`evaluateEnterQualityOracle`,
  `emptyEnterQualityGates`, `enterQualityWireInput`);
  the oracle's `ENTER_QUALITY_GATES` precedence list is the one list the
  oracle and the live chain mirror (the vocabulary is owned by the wire
  contract).
- Live call site: `checkEnterQualityGates` records the firing gate as it walks
  the chain (same order, same short-circuit) and queues one shadow observation
  per ENTER quality-gate evaluation (the PASS path queues the empty gate map).
  The observation is a no-op unless `PRISM_BLOOD_ORCHESTRATOR=shadow`; a
  mismatch is logged and discarded, the TS decision stays authoritative.
- Parity fixture: `native/blood/fixtures/enter-quality-cases.json` (512 cases:
  every one of the 2^9 gate combinations) generated by
  `scripts/blood/gen-enter-quality-fixtures.ts`, which cross-checks every case
  against the live chain's first-firing-gate rule.
  `scripts/blood/parity-enter-quality.ts` diffs the fixture rows and
  `scripts/blood/parity-orchestrator.ts` replays the whole fixture through the
  `orchestrate` process (`bun run verify:blood`).
- No live behaviour change: the flag stays `PRISM_BLOOD_ORCHESTRATOR=shadow`
  (default off), Blood gains no write handle, no clock, no TLS and no secret
  access, and the family is shadow-parity (not primary).

Remaining S4 gap: the launch (`live-exit-launch.ts`) and settlement
(`live-exit-settlement.ts`) lanes beyond their existing kernels, the rebalance
lane, the capacity-style ENTER skip ladder (`runEnterQualityGates` in
`engine/cycle/live-enter-quality-gates.ts`: sol-bid band, sibling route,
dynamic-fee regime, paper entry quality, paper fee-vs-IL memory, bin crowding)
and the weighted-score ordering still assembled in TypeScript.

## Blood-hosted enter-skip decision assembly (`enter-skip`, default-off S4e)

Slice S4e is the next decision-assembly move (`docs/blood-orchestration-design.md`
S4): the capacity-style ENTER skip ladder. The `enter-skip` family
(`native/blood/enter_skip_kernels.blood`) hosts the precedence half of
`runEnterQualityGates` (`engine/cycle/live-enter-quality-gates.ts`): every gate
there is a capacity-style skip (audited + warning memory, no entry-failure
backoff, applied proposals retained for retry) and the first firing gate skips
the ENTER, so the assembly takes the per-gate firing verdicts (each gate stays
its own live check plus the TypeScript host float projection and audit row) and
decides:

- the winning skip gate, in live precedence order — `sol-bid-band` (infeasible
  below-market bid band), `sibling-route` (a cheaper-fee sibling dominates the
  pair route), `dynamic-fee` (transient fee spike / dead fee regime),
  `paper-quality` (default-off paper-only entry quality gate),
  `paper-fee-il-memory` (default-off paper-only pool fee-vs-IL memory gate) and
  `bin-crowding` (incumbents already hold the bins the range would occupy;
  none fired = PROCEED);
- the `SKIP` / `PROCEED` action and the ordered list of firing gates the audit
  trail renders.

Orchestrator-v1 gains the stateless `enter_skip_inputs` /
`enter_skip_verdicts` request-response pair next to `enter_quality_inputs`
(`seq` echoed verbatim, no scheduler state touched; a missing `skipItems`
array aborts fail-closed with `tick_aborted`).

- TS oracle: `engine/blood-enter-skip.ts` (`evaluateEnterSkipOracle`,
  `emptyEnterSkipGates`, `enterSkipWireInput`);
  the oracle's `ENTER_SKIP_GATES` precedence list is the one list the oracle and
  the live chain mirror (the vocabulary is owned by the wire contract).
- Live call site: `runEnterQualityGates` marks the firing gate as it walks the
  ladder (same order, same short-circuit) and queues one shadow observation per
  ladder evaluation (the PROCEED path queues the empty gate map). The
  observation is a no-op unless `PRISM_BLOOD_ORCHESTRATOR=shadow`; a mismatch is
  logged and discarded, the TS decision stays authoritative.
- Parity fixture: `native/blood/fixtures/enter-skip-cases.json` (64 cases: every
  one of the 2^6 gate combinations) generated by
  `scripts/blood/gen-enter-skip-fixtures.ts`, which cross-checks every case
  against the live ladder's first-firing-gate rule.
  `scripts/blood/parity-enter-skip.ts` diffs the fixture rows and
  `scripts/blood/parity-orchestrator.ts` replays the whole fixture through the
  `orchestrate` process (`bun run verify:blood`).
- No live behaviour change: the flag stays `PRISM_BLOOD_ORCHESTRATOR=shadow`
  (default off), Blood gains no write handle, no clock, no TLS and no secret
  access, and the family is shadow-parity (not primary).

Remaining S4 gap at that point: the launch (`live-exit-launch.ts`) and
settlement (`live-exit-settlement.ts`) lanes beyond their existing kernels and
the weighted-score ordering still assembled in TypeScript.

## Blood-hosted rebalance-lane decision assembly (`rebalance-lane`, default-off S4f)

Slice S4f is the next decision-assembly move (`docs/blood-orchestration-design.md`
S4): the rebalance lane. The `rebalance-lane` family
(`native/blood/rebalance_lane_kernels.blood`) hosts the ordered branch chain of
`decidePhase2Position` (`engine/cycle/live-rebalance-evaluation.ts`): the lane
evaluates one branch after another for a position and the first branch that
returns a decision ends the lane, so the assembly takes the per-branch firing
verdicts (each branch stays its own live check plus the TypeScript host float
projection and audit row) and decides:

- the winning branch tag, in live precedence order — `bonus-stage-hold` (bonus
  stage HOLD) → `exit` (phase-2 net-bleed / volatility EXIT) →
  `runner-reposition` (runner chase-up / relist-above REBALANCE) →
  `redistribution` (in-range redistribution REBALANCE) →
  `maker-unwind-place` / `maker-unwind-hold` / `maker-unwind-force-exit` (the
  three maker-unwind wiring outcomes) → `rebalance` (generic phase-2 recenter
  REBALANCE) → `hold` (phase-2 HOLD decision; none fired = the lane produced no
  decision);
- the `EXIT` / `REBALANCE` / `HOLD` / `NONE` action the live branch decision
  carries;
- the ordered list of firing branches the audit trail renders.

Orchestrator-v1 gains the stateless `rebalance_lane_inputs` /
`rebalance_lane_verdicts` request-response pair next to `enter_skip_inputs`
(`seq` echoed verbatim, no scheduler state touched; a missing `laneItems`
array aborts fail-closed with `tick_aborted`).

- TS oracle: `engine/blood-rebalance-lane.ts` (`evaluateRebalanceLaneOracle`,
  `emptyRebalanceLaneBranches`, `rebalanceLaneWireInput`,
  `makerUnwindLaneBranch`); the oracle's branch precedence list is the one list the oracle
  and the live chain mirror (the vocabulary is
  owned by the wire contract).
- Live call site: `decidePhase2Position` marks the firing branch as it walks
  the lane (same order, same short-circuit) and queues one shadow observation
  per position decision (the no-decision path queues the empty branch map). The
  observation is a no-op unless `PRISM_BLOOD_ORCHESTRATOR=shadow`; a mismatch is
  logged and discarded, the TS decision stays authoritative.
- Parity fixture: `native/blood/fixtures/rebalance-lane-cases.json` (512 cases:
  every one of the 2^9 branch combinations) generated by
  `scripts/blood/gen-rebalance-lane-fixtures.ts`, which cross-checks every case
  against the live lane's first-firing-branch rule.
  `scripts/blood/parity-rebalance-lane.ts` diffs the fixture rows and
  `scripts/blood/parity-orchestrator.ts` replays the whole fixture through the
  `orchestrate` process (`bun run verify:blood`).
- No live behaviour change: the flag stays `PRISM_BLOOD_ORCHESTRATOR=shadow`
  (default off), Blood gains no write handle, no clock, no TLS and no secret
  access, and the family is shadow-parity (not primary).

## Blood-hosted launch-lane decision assembly (`launch-lane`, default-off S4g)

Slice S4g takes the next decision-assembly piece of the S4 gap: the launch
lane. The `launch-lane` family (`native/blood/launch_lane_kernels.blood`) hosts
the ordered branch chain of `evaluateLaunchExit` and `maybeScaleInRunner`
(`engine/cycle/live-exit-launch.ts`): the launch exit chain runs first —
equity take-profit (`launch-tp`), then the launch-position exit reason chain
the `launch-exit` kernel already decides (timebox → volume-decay → drawdown →
fee-il → stale-no-fee) — and the runner scale-in branches (runner dip band,
then the winner top-up) are only considered when the launch exit did not fire,
so the assembly takes the per-branch firing verdicts (each branch stays its own
live check plus the TypeScript host float projection and audit row) and
decides:

- the winning branch tag, in live precedence order — `launch-tp` (launch
  equity take-profit EXIT) → `timebox` → `volume-decay` → `drawdown` →
  `fee-il` → `stale-no-fee` (the five `launch-exit` kernel reasons) →
  `scale-in-runner` (runner dip-band scale-in REBALANCE) →
  `scale-in-winner` (winner top-up scale-in REBALANCE; none fired = the lane
  produced no decision);
- the `EXIT` / `REBALANCE` / `NONE` action the live branch decision carries;
- the ordered list of firing branches, surfaced in the shadow mismatch
  diagnostic (the live path's own audit rows are unchanged).

The settlement lane (`engine/cycle/live-exit-settlement.ts`) is deliberately
not in this slice: its body is swap/signing/tx-submission evidence, settlement
attribution and SQLite ledger writes, which stay TypeScript by the boundary
rules (keys, signing, tx submission, RPC/TLS, SQLite writes).

Orchestrator-v1 gains the stateless `launch_lane_inputs` /
`launch_lane_verdicts` request-response pair next to `rebalance_lane_inputs`
(`seq` echoed verbatim, no scheduler state touched; a missing `launchItems`
array aborts fail-closed with `tick_aborted`).

- TS oracle: `engine/blood-launch-lane.ts` (`evaluateLaunchLaneOracle`,
  `emptyLaunchLaneBranches`, `launchLaneExitBranch`, `launchLaneWireInput`);
  the oracle's branch precedence list is the one list the oracle and the live
  chain mirror (the vocabulary is owned by the wire contract).
- Live call sites: `evaluateLaunchExit` marks the winning exit branch as it
  walks the chain (the launch-tp path, the kernel-reason path and the
  no-decision path each queue one shadow observation), and the scale-in stage
  of `maybeScaleInRunner` marks the runner/winner branch verdict after the
  runner/winner pick. The observations are no-ops unless
  `PRISM_BLOOD_ORCHESTRATOR=shadow`; a mismatch is logged and discarded, the
  TS decision stays authoritative.
- Parity fixture: `native/blood/fixtures/launch-lane-cases.json` (256 cases:
  every one of the 2^8 branch combinations) generated by
  `scripts/blood/gen-launch-lane-fixtures.ts`, which cross-checks every case
  against the live lane's first-firing-branch rule.
  `scripts/blood/parity-launch-lane.ts` diffs the fixture rows and
  `scripts/blood/parity-orchestrator.ts` replays the whole fixture through the
  `orchestrate` process (`bun run verify:blood`).
- No live behaviour change: the flag stays `PRISM_BLOOD_ORCHESTRATOR=shadow`
  (default off), Blood gains no write handle, no clock, no TLS and no secret
  access, and the family is shadow-parity (not primary).

Remaining S4 gap: only the settlement lane
(`live-exit-settlement.ts`) beyond its existing kernels still assembles in
TypeScript (signing, tx submission, settlement attribution and SQLite writes
stay TS by the boundary rules).

## Blood-hosted weighted-score ordering decision assembly (`weighted-score`, default-off S4h)

Slice S4h closes the last named S4 decision-assembly gap (the settlement lane
stays TypeScript: signing, tx submission, settlement attribution and SQLite
writes are boundary-reserved). The weighted-score ordering is the composite
tail of `evaluateEnterCandidateVerdict` (`engine/cycle/decide-pool.ts`): the
candidate-gate assembly (S4a) decides the four hard ENTER legs, and only when
they pass is the weighted entry score computed and compared with the policy
threshold. The float weighted sum (`weightedEntryScore` in
`engine/strategy-service.ts`) and its ppm projection (`quantizePpm`) stay in
TypeScript per the float-boundary rule; the integer ordering over the
host-quantized operands is hosted in Blood. The `weighted-score` family
(`native/blood/weighted_score_kernels.blood`) takes the candidate-gate `passed`
verdict, the host-quantized score ppm and the quantized threshold ppm and
decides:

- `candidate-gate` (precedence first): the candidate-gate assembly failed, so
  the score leg is never reached and the ordering REJECTs. The winner is
  `candidate-gate` and the firing list names it.
- `weighted-score`: the candidate gates passed but the quantized score is null,
  the threshold is null, or `score_ppm <= threshold_ppm` (a strictly greater
  score admits) — fail-closed. The winner is `weighted-score` and the ordering
  REJECTs.
- No gate fired: the ordering PASSes (winner null, empty firing list).

- TS oracle: `engine/blood-weighted-score.ts` (`evaluateWeightedScoreOracle`,
  `weightedScoreWireInput`); the gate vocabulary and tag → action table are
  owned by the wire contract (`WEIGHTED_SCORE_GATES`,
  `WEIGHTED_SCORE_GATE_ACTIONS` in `engine/blood-orchestrator-protocol.ts`).
- Live call site: `evaluateEnterCandidate` in
  `engine/cycle/live-entry-gates.ts` queues one shadow observation right after
  the shared `evaluateEnterCandidateVerdict` (same verdict, same quantized
  operands, `entryScorePpm` null when the candidate gates failed). The
  observation is a no-op unless `PRISM_BLOOD_ORCHESTRATOR=shadow`; a mismatch
  is logged and discarded, the TS decision stays authoritative.
- Parity fixture: `native/blood/fixtures/weighted-score-cases.json` (42 cases:
  every combination of candidate-gate status (2) × quantized score (7,
  including null, zero and negative) × quantized threshold (3, including null
  and zero)) generated by `scripts/blood/gen-weighted-score-fixtures.ts`,
  which cross-checks every case against the live ordering rule restated
  independently.
  `scripts/blood/parity-weighted-score.ts` diffs the fixture rows and
  `scripts/blood/parity-orchestrator.ts` replays the whole fixture through the
  `orchestrate` process (`bun run verify:blood`).
- No live behaviour change: the flag stays `PRISM_BLOOD_ORCHESTRATOR=shadow`
  (default off), Blood gains no write handle, no clock, no TLS and no secret
  access, and the family is shadow-parity (not primary).

Remaining S4 gap: only the settlement lane (`live-exit-settlement.ts`) beyond
its existing kernels still assembles in TypeScript.
