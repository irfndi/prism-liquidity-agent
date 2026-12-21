# Phase 0 — God-file modularization, ratchets, and agent evals

Status: accepted (Phase 0), implementation in progress
Date: 2026-12-19
Base: `origin/main` @ `fffa185d` (includes #519 and #520)
Owners: engine + CLI maintainers

> Dated baseline note (2026-12-21): the line counts below are measured on the
> 2026-12-19 base named above and are kept as the historical Phase-0 baseline,
> not current sizes. The modularization since landed in large part —
> `engine/program.ts` is now a thin wiring/bootstrap module and the scan-loop
> helpers live under `engine/cycle/` — so do not cite the table as current
> file sizes; re-measure with `wc -l` before acting on it.

## Problem

Prism's correctness depends on a small number of very large modules. They work,
they are heavily tested, and they are the reason the engine is hard to change
safely:

- a one-line policy edit in `engine/program.ts` requires holding a 25k-line
  `Effect.gen` scan loop in your head;
- `engine/adapter-service.ts` mixes RPC transport, Meteora SDK calls, position
  valuation, settlement accounting, and price feeds in one closure;
- configuration parsing, validation, and warning policy are interleaved in
  `engine/config-service.ts`;
- the SQLite layer is one `DbLive` closure that every domain depends on;
- contracts (`services.ts` + `types.ts` + `errors.ts`) form a 17-module
  type-only strongly-connected component that the import-boundary checker has
  to allowlist;
- the CLI carries one 2,162-line `config.ts` and a 1,816-line `portfolio.ts`.

None of this is a bug today. It is a compounding risk: every parallel change
touches the same files (merge conflicts), every review asks the reader to
verify 25k lines of context, and every refactor is deferred because the blast
radius is unknown. Phase 0 stops the growth and makes the split mechanical;
Phases 1–6 perform it as move-only PRs with parity gates.

## Current size (measured on `origin/main` @ `fffa185d`)

Production `.ts`/`.tsx` only; tests excluded. Line counts use `wc -l`
semantics (a trailing newline does not add a line).

| File | Lines |
| --- | ---: |
| `engine/program.ts` | 25,590 |
| `engine/adapter-service.ts` | 11,574 |
| `engine/config-service.ts` | 4,887 |
| `engine/db-service.ts` | 4,227 |
| `ops/backtest.ts` | 3,284 |
| `engine/autonomous-runtime.ts` | 2,922 |
| `engine/services.ts` | 2,353 |
| `engine/tx-history-reconcile.ts` | 2,213 |
| `cli/config.ts` | 2,162 |

Next tier (below the 2,000-line default cap, but large enough to watch):
`cli/portfolio.ts` 1,816, `engine/db.ts` 1,777, `engine/entry-prep-service.ts`
1,412, `cli/doctor.ts` 1,409, `engine/strategy-service.ts` 1,320,
`scripts/docs-audit.ts` 1,272, `engine/fee-capture.ts` 1,244,
`engine/harness-read-model.ts` 1,234, `engine/systemone-service.ts` 1,221,
`engine/db-config.ts` 1,162, `cli/update.ts` 1,149,
`engine/risk-service.ts` 1,134, `engine/cycle/evaluate-pool.ts` 1,091.

Totals: `engine/` 117,379 lines across 184 production modules; `cli/` 17,018
lines across 50 modules; `ops/` 4,530 lines; `scripts/` 4,189 lines. The
unused-export baseline records 1,231 export seeds (618 runtime values + 613
type-only) with no production importer — mostly helpers exported for tests or
internal use that never left their module.

## Phase 0 deliverables (this change)

1. This ADR.
2. `scripts/check-file-size.ts` + `bun run check:file-size`:
   - default cap 2,000 lines for every production file under `engine/`,
     `cli/`, `ops/`, `scripts/`;
   - explicit allowlist for the nine files above, capped at their measured
     size (plus temporary +400 headroom on `program.ts`, `adapter-service.ts`,
     `config-service.ts`, `db-service.ts` so parallel CLI/engine work can land
     before Phases 1–6 tighten them);
   - a provisional 2,400-line cap for `cli/report.ts`, which a parallel change
     is expected to create — the cap applies once the file exists, a missing
     provisional file is not a stale entry, and an existing file at or below
     the 2,000-line default makes the entry stale (`stale-provisional`), so
     the exception cannot outlive the over-cap window that justified it;
   - stale-entry failure when an allowlisted file drops below 2,000 lines, so
     the allowlist can only shrink.
3. `scripts/check-unused-exports.ts` + `bun run check:unused-exports`:
   - static import graph over `engine/`, `cli/`, `ops/`, `scripts/`; tests and
     `bench/` never count as consumers;
   - entry points and barrels are explicit, reasoned exclusions;
   - `scripts/unused-exports-baseline.json` records the measured debt; a new
     dead export fails, and a baseline entry that becomes used (or disappears)
     is stale and also fails. Regenerate only with `--write-baseline` after
     deleting symbols;
   - the CI gate is the **value-export** audit: `--include-types` (with the
     separate `types` list in the baseline) is opt-in, so an unused type export
     or a stale type-baseline entry does not fail the default run. Run
     `bun run check:unused-exports --include-types` locally when touching type
     surfaces; phase exit criteria below only claim the value surface.
4. `bench/check-file-size-and-exports.test.ts`: negative controls for both
   gates (new god file, cap overflow, stale allowlist, stale provisional cap,
   test-only importer, namespace import, barrel re-export, stale
   baseline/exclusion, comment/string/template lookalikes that must not fool
   the export scanner).
5. CI `secret-scan` job (gitleaks 8.30.1) with a `.gitleaks.toml` allowlist for
   the confirmed synthetic fixtures (Helius-shaped test literals, public Solana
   mints, a config registry key name). It runs BOTH `gitleaks dir .` (working
   tree) and `gitleaks git` over the PR/push commit range, so a secret added in
   one commit and removed in a later one is still caught; literal exceptions are
   anchored (`^...$`) and path exceptions use a directory boundary.
6. `evals/` offline agent contract suite (`bun run test:evals`, ~40 ms, zero
   network): docs structure, Effect v4 / local-first direction, documented
   safety invariants mapped to exported guard symbols, advertised CLI/MCP
   parity (no MCP approve tool), fail-closed blacklist fixture, paper-default
   check, and feedback sanitizer fixture.
7. Safe dependency drift: `tsdown` 0.23.10 → 0.23.11. Deliberate holds are
   recorded below.

## Non-goals

- No behavior change in Phase 0. The ratchets and evals observe; they do not
  reorder decisions, gates, or accounting.
- No file under `engine/`, `cli/`, `docs/environment.md`, or `profiles/` is
  edited by this phase (parallel PR C owns those files).
- No Cloudflare deployment, no Cloudflare compute, no secret values.

## Move-only rules (apply to every phase)

1. **One phase per PR, move-only commits first.** A commit that moves code may
   change only import/export lines and file paths. Behavior edits land in a
   separate, smaller commit in the same PR.
2. **Prove the move.** Review with:
   - `git diff --stat` (expect adds/deletes paired by size);
   - `git diff --color-moved=dimmed-zebra --color-moved-ws=allow-indentation-change`
     (a move should render as moved, not rewritten);
   - `git log --follow -- <new file>` when a whole file moved.
3. **Parity gates are unchanged and must pass.** `bun run verify` (toolchain,
   boundaries, file-size, unused exports, lint, format, docs, Lean, tests, Rust,
   TLA+ fixed + buggy configs), plus the plan-specific parity below. A phase
   that cannot pass every gate is not done.
4. **The ratchets only tighten.** `check:file-size` caps may be lowered in a
   phase PR; raising one needs an explicit review of the cap table. The
   unused-export baseline may shrink; it may never grow to accommodate new
   dead exports.
5. **The boundary allowlist may not grow.** A move that creates a new import
   cycle is a design bug, not an allowlist entry. Phase 2 removes the 17-module
   type-only SCC allowlist entirely; until then, entries may only be deleted.
6. **Tests move with the code.** No test file is deleted. Pure-function tests
   move unchanged to the new module; integration tests keep importing the same
   public entry point.
7. **No new `any`, no behavior change hidden in a move.** Strict TypeScript,
   `noUncheckedIndexedAccess`, `exactOptionalPropertyTypes`, and the existing
   Effect v4 patterns stay as-is. Dead code found during a move is deleted, not
   parked behind a barrel.
8. **Live-vs-replay parity is a gate, not a suggestion.** Phase 3 extracts the
   live `evaluatePool` body; the replay kernel in `ops/backtest.ts` must keep
   producing the same decisions on the committed synthetic fixtures and the
   `bench/e2e-*` suites before and after.

## Phases

### Phase 0 — ADR + ratchets + audits (this change)

- Land the ADR, `check:file-size`, `check:unused-exports`, their negative
  controls, the gitleaks job, the offline evals suite, and the safe dependency
  bump.
- Existing sizes are measured and frozen; `engine/program.ts` and friends gain
  no new room beyond the documented +400 temporary headroom.
- Exit criteria: all gates green; new god files and new dead **value**
  exports fail CI (`--include-types` remains an on-demand local audit, so
  type-only dead code is not a Phase 0 gate).

### Phase 1 — Pure leaf extraction

Move pure, dependency-light functions out of the god files without changing
their bodies:

- `engine/cycle/*`: snapshot history, position marking, launch/PnL helpers,
  sol-budget helpers, and other pure decision helpers already staged under
  `engine/cycle/`.
- `engine/adapter/*`: parsing, formatting, cap/quote math, and value types that
  can be tested without an RPC connection.
- `engine/config/parse.ts` and `engine/config/warnings.ts`: pure parsing
  (numbers/booleans/lists/TOML leaves) and warning/clamp policy separated from
  service load order. `engine/config-service.ts` becomes orchestration.

Rules:

- one move per commit; imports update mechanically;
- pure functions keep their exact signatures, defaults, and warning text;
- property/table tests move alongside the function.

Ratchet at phase close (actual line counts, never higher). Phase 1 edits
`engine/program.ts`, `engine/adapter-service.ts`, and `engine/config-service.ts`
only:

| File | Phase 1 cap | Phase 1 close |
| --- | ---: | ---: |
| `engine/program.ts` | 24,000 | (declining) |
| `engine/adapter-service.ts` | 11,500 | 9,302 |
| `engine/config-service.ts` | 4,800 | 4,490 |

`engine/services.ts` moves to the Phase 2 ratchet, `engine/db-service.ts` to
Phase 5, and `engine/autonomous-runtime.ts` + `engine/tx-history-reconcile.ts`
to Phase 6 — no Phase 1 caps for files Phase 1 does not touch.

**D3 — effectful validators stay put.** `validatedNumber`,
`validatedBoolean`, `validatedEnum`, `parsePublicKeyList`,
`parseAutonomousTokenMode`, and `loadAgentProposalMode` stay in
`config-service.ts` until the Phase 6 section split: they read `Config.*` and
`Context.Reference`, so moving them now would make the extracted module import
`errors.ts` and re-enter the 17-module SCC allowlist. Only genuinely pure
parsing/warning policy moves to `engine/config/parse.ts` and
`engine/config/warnings.ts`.

### Phase 2 — Contract split, zero SCC allowlist

- `engine/contracts/*`: split the `services.ts` hub by domain (config, market
  data, adapter, database, risk, audit, memory, alerts, venues) while keeping
  the `Context.Service` classes exported from `engine/services.ts` as a thin
  barrel.
- Split the `DbApi` and `AdapterApi` shapes by domain in their own contract
  modules (`DbPositionsApi`, `DbProposalsApi`, `DbSnapshotsApi`,
  `AdapterMarketApi`, `AdapterExecutionApi`, `AdapterSettlementApi`, …) and
  compose them in the service interface. Type-only SCC edges disappear.
- Remove the 17-module allowlist entry in `scripts/check-import-boundaries.ts`
  and let `check:boundaries` fail any new cycle.
- `check:unused-exports` baseline: type seeds must start shrinking; no new
  value seeds.

Ratchet at phase close: `engine/program.ts ≤ 22,000`,
`engine/adapter-service.ts ≤ 11,000`, `engine/config-service.ts ≤ 4,500`,
`engine/db-service.ts ≤ 4,000`, `engine/services.ts ≤ 1,500`; SCC allowlist 0.

### Phase 3 — Live `evaluatePool` extraction + live-vs-replay parity

- Extract the live per-pool decision body from `engine/program.ts` into
  `engine/cycle/evaluate-live-pool.ts`. The replay kernel
  (`engine/cycle/evaluate-pool.ts`) and the live extract share the same pure
  inputs/outputs; the scan loop keeps orchestration (fetch, memory, audit,
  execute).
- Add a live-vs-replay parity harness over the committed synthetic fixtures:
  same pool snapshot + position state → same `EXIT`/`REBALANCE`/`HOLD`/`ENTER`
  decision and reason. Divergences are classified (lifecycle/W15 exits,
  evolved thresholds, per-lane thresholds, hot-window/rotation) and must not
  grow.
- `program.ts` target: **< 2,000 lines**. Once the file is under the default
  cap, its `FILE_CAPS` entry is deleted in the same change (a cap below 2,000
  is a stale allowlist entry and `check:file-size` rejects it); until then the
  entry only declines. If the phase splits into two PRs, the intermediate cap
  still declines.

### Phase 4 — Split `makeAdapterLive` by capability

- `engine/adapter/live/*`: connection/pool reads, position reads, entry
  execution, exit execution, claims/rewards, settlement proceeds, price feeds,
  and wallet/balance reads, each with its own types.
- `makeAdapterLive` becomes a composition function wiring capabilities into
  the `AdapterApi`; no capability reaches into another's closure.
- `adapter-service.ts` target: **< 1,000 lines**. Every extracted capability
  keeps its retry/breaker/fail-closed semantics and its existing tests.

### Phase 5 — Split `DbLive` by domain

- `engine/db/*`: positions, proposals, snapshots, audit/decisions, memories,
  settlements, candidates, metadata, and migrations, each owning its SQL and
  row mapping; a shared connection/migration module stays single-owner.
- `DbLive` composes the domain stores into `DbApi`. Migrations remain linear
  and idempotent; no schema change is allowed in this phase.
- `db-service.ts` target: **< 800 lines**. The per-cycle PnL audit and
  settlement tests are the parity gate.

### Phase 6 — Remaining large modules

- `engine/config/sections/*`: section-level loaders composed by
  `config-service.ts`; `config-service.ts` becomes the layer + validation
  order (this is also when the effectful validators named in D3 can move).
- `cli/commands/*` + `cli/lib/*`: command registration, formatting, and
  argument parsing split out of `cli/config.ts`, `cli/portfolio.ts`,
  `cli/doctor.ts`, `cli/update.ts`.
- `ops/backtest/*`: data loading, replay kernel, sweep/reporting, and CLI
  formatting split out of `ops/backtest.ts`.
- `engine/autonomous-runtime.ts` (2,922 lines) and
  `engine/tx-history-reconcile.ts` (2,213 lines): split settlement/orphan
  attribution from the runtime loop, and sweep/decoder/delta folding from the
  reconciler. Assigned here explicitly so every `FILE_CAPS` entry has an owner.
- `scripts/docs-audit.ts` splits by check family (paths/scripts, env, prism
  commands, Effect/local-first tokens) if it crosses 1,000 lines.

Ratchet at phase close: `cli/config.ts < 1,000`, `cli/portfolio.ts < 1,000`,
`ops/backtest.ts < 1,000`, `scripts/docs-audit.ts < 1,000`,
`engine/autonomous-runtime.ts < 2,000`, `engine/tx-history-reconcile.ts < 2,000`;
all remaining allowlist entries deleted.

## Ratchet schedule summary

| Phase | program.ts | adapter-service.ts | config-service.ts | db-service.ts | other |
| --- | ---: | ---: | ---: | ---: | --- |
| 0 (now) | 25,990 | 11,974 | 5,287 | 4,627 | measured caps + 2,000 default |
| 1 | 24,000 | 11,500 (9,302) | 4,800 (4,490) | — | adapter/config leaf modules; services→P2, db→P5 |
| 2 | 22,000 | 11,000 | 4,500 | 4,000 | services ≤ 1,500, SCC allowlist 0 |
| 3 | < 2,000 | 10,500 | 4,300 | 3,800 | live/replay parity harness green |
| 4 | < 2,000 | < 1,000 | 4,200 | 3,600 | adapter capabilities split |
| 5 | < 2,000 | < 1,000 | 4,100 | < 800 | db domains split |
| 6 | < 2,000 | < 1,000 | < 1,000 | < 800 | CLI/ops/config splits, autonomous-runtime + tx-history, allowlist empty |

Caps are maxima. Each phase PR sets them to the measured line count at close;
they never move up. The stated targets (`< 2,000`, `< 1,000`, `< 800`) are the
acceptance criteria, not estimates.

## Dependency holds (reviewed, deliberate)

| Dependency | Current | Latest | Decision | Reason |
| --- | --- | --- | --- | --- |
| `@solana/web3.js` | `^1.99.0` | 1.x | **hold** | `@meteora-ag/dlmm` v1 peer-depends on web3.js `^1`; a v2 migration breaks the adapter's SDK surface. Revisit only with a DLMM SDK major. |
| `typescript` | `7.0.2` | 7.0.x preview | **hold** | `@effect/tsgo` 0.78.0 publishes support for this pin (see `check:toolchain`); moving alone disables type-aware Effect lint. Track Effect-TS/tsgo#1230. |
| `oxlint` | `1.97.0` | 1.x | **hold** | Same `@effect/tsgo` support matrix as TypeScript; `effect-tsgo patch` must stay applied. |
| `vitest` (cloudflare) | `4.1.12` | 5.1.2 | **hold** | `@cloudflare/vitest-pool-workers@0.23.0` (latest) peers `vitest ^4.1.0`; a v5 bump fails peer resolution and the workers pool. Revisit when the pool publishes v5 support. |
| `tsdown` | `^0.23.10` | `0.23.11` | **bump** | Patch release; `bun run build` + `check:toolchain` remain green. |
| Rust crates | `native/rust/Cargo.toml` | semver-compatible | **bump lock only** | `cargo update` stays within declared ranges; no major bumps without a full Rust + Lean parity run. Resolved crate versions live in `native/rust/Cargo.lock` (e.g. `smallvec` at `native/rust/Cargo.lock:1104`); `scripts/check-toolchain.ts` pins toolchains, not a crate matrix. |

No Cloudflare deployment, D1/KV/R2/Vectorize migration, or npm publish is
involved in any decision above.

## Verification

Every phase must pass:

```bash
bun run check:toolchain
bun run check:boundaries
bun run check:file-size
bun run check:unused-exports
bun run test:evals
bun run docs:audit
bun run check:changeset
bun run lint
bun run format:check
bun run test
```

Phase 3+ additionally requires the live-vs-replay parity harness and the
existing `bench/e2e-*` suites. Phase 4+ requires the adapter capability tests;
Phase 5+ requires the PnL audit and settlement suites.

## Rollback

Every phase is an independent revert: moves are path/import-only, so reverting
a phase PR restores the previous file graph without a schema or behavior
migration. The ratchet caps in the reverted state must still pass (they are
monotonic), and the unused-export baseline may need the re-added symbols
restored from the phase PR's diff.
