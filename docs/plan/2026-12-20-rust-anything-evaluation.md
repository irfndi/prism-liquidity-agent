# rust-anything evaluation for Rust migration + parity

**Date:** 2026-12-20
**Tool:** [erkamyaman/rust-anything](https://github.com/erkamyaman/rust-anything) v6.3.0 (MIT, free CLI; optional paid Pro)
**Scope:** research spike only — no production/CI wiring, no live DB/keys/box access. All experiments ran in `/tmp/opencode` against synthetic fixtures and copies of pure `engine/*.ts` modules.
**Tracking issues:** [#565](https://github.com/irfndi/prism-liquidity-agent/issues/565) (TA-indicator pilot), [#566](https://github.com/irfndi/prism-liquidity-agent/issues/566) (PnL/mark/fee-capture pilot), [#567](https://github.com/irfndi/prism-liquidity-agent/issues/567) (dev tooling/workload fixtures).

## Verdict

`rust-anything` is a **behavior-recording differential verifier**, not a proof system and not a whole-app rewrite tool. Its free CLI is useful to this repo in two narrow ways:

1. **Prioritization:** `analyze` maps per-module portability/risks; `profile` + `worth-it` measure a real workload and give a CPU speedup **ceiling** plus hot functions/callers/batching advice.
2. **Parity hardening (the real value):** `bridge` → `record` → `diff` → `gate` records TS behavior (generated edge cases + traps + our realistic inputs), then replays a Rust port against it with fresh **held-out** inputs, mutation testing, anti-cheat checks (hard-coded literals, spawning, escaping the crate), and recording-staleness fingerprints. That fills a concrete gap in our current hand-written `bench/lean-parity.test.ts` + `native/rust` golden tests: it finds behavioral drift outside the hand-picked cases.

It does **not** replace Lean/TLA+ proofs, `bench/lean-parity.test.ts`, `bench/prismd-parity-compare.ts`, or `scripts/test-prismd-paper-enter.ts`. Its own docs state: "This is a test result, not a proof." It is not a runtime hot-path bridge for Prism (bridging tiny functions via napi is slower than keeping them in JS), and whole-app front-door/lift is the wrong shape for a shadow host. Use it to generate and gate **unit-level behavioral evidence** for pure TS→Rust twins in `prismd`, one module at a time.

## What the tool actually does (observed v6.3.0)

- Local Rust CLI (single binary; npm package ships prebuilt binaries) + local stdio MCP server (doctor reported 38 tools) + a bundled agent skill. No telemetry/account required; `analyze`/`worth-it`/`profile` run without a model; `go --agent ...` can drive a coding agent but is optional. Pro is a separate paid hosted add-on (realistic speedup range/token cost/recipes); the free CLI was enough for every experiment here.
- Unit pipeline: `analyze` (units/port order/risks/deps) → `bridge` (napi-rs or wasm-bindgen crate + `port.rs` stub + `rust-anything.json`) → `record` (node runs the original; writes `cases.jsonl`, `recorded-from.json` with source fingerprint/coverage/runtime; supports `--inputs`, `--from-tests`, `--float-tolerance`, `--messages`, `--pin-clock`, `--explore-states`) → implement `src/port.rs` → `build` → `diff` (replays recording, groups mismatches by cause/path) → `fuzz` (fresh seed inputs, optional custom `--generator`) → `bench` (original vs port with bridge crossing split out) → `mutate` (deliberate source mutations, reports detected/surviving) → `gate` (fmt, clippy `-D warnings`, cargo test, unsafe audit, lockfile, unimplemented/ported check, size ratio, hard-coded literals, runtime/spawns, tests-baseline, error-path coverage, panics, build, recording integrity, coverage, API, behavior, held-out fresh+perturbed inputs; prints explicit "unknown" lines for what it did not check).
- Also has `drift`/`map --check` (detect original changed after recording), `equiv` (compare two Rust ports), `shadow`/`enable` (drop-in TS/JS switching to napi/wasm port), `app record/front-door/lift` (whole CLI/server front door + obligations), `selftest` (plants wrong ports and expects refusal), `explain` (offline docs lookup).
- `gate` is strict about build hygiene but **does not require Rust tests** — a crate with 0 tests can pass (`tests: 0 tests, 0 assertions; saved as the baseline once gate passes`). Keep Lean laws + repo unit tests alongside it.

## Experiments on this repo

Environment: 12-core Linux, Node v26.13.1, Bun 1.5.0, rustc/cargo 1.100.1, Python 3.14.10. Installed locally in `/tmp/opencode/ra` (`npm install rust-anything@6.3.0`), never globally or in the repo.

### 1. `analyze`

- Default `analyze .` planned only published packages → found only `cloudflare/workers/shared` (root `prism-liquidity-agent` is `"private": true`, so the engine was left out). Use `--include` for this repo.
- `analyze . --include 'engine/**/*.ts'`: 313 source files / 115,065 LOC, but merged into **2 units** (`engine/` caution, readiness 0, priority 21; `engine/contracts/` caution, readiness 27) because of runtime import cycles and duplicate exports (`getRaydiumPool` defined twice in `engine/raydium-market-service.ts` + `engine/venues/raydium-readonly.ts`), unknown deps (`@solana/web3.js`, `@meteora-ag/dlmm`, `effect`, `sqlite-vec`, etc.), and 584/1554 exports not bridgeable as declared. The whole-engine unit is not an actionable port unit.
- Per-file `analyze . --include <file>` gives usable readiness/risk cards (heuristics, not proof):

| File | Lines | Status | Priority | Readiness | Main flags |
| --- | ---: | --- | ---: | ---: | --- |
| `engine/ta-signals.ts` | 257 | ready | 78 | 100 | 7 direct test files; dynamic typing ×1; number semantics ×4 |
| `engine/ta-exhaustion.ts` | 300 | ready | 77 | 97 | 2 direct test files; string offsets ×1; number semantics ×5 |
| `engine/pnl.ts` | 608 | ready | 63 | 85 | 12 direct test files; dynamic typing ×17; number semantics ×2 |
| `engine/fee-capture.ts` | 826 | ready | 60 | 79 | 19 direct test files; dynamic typing ×17; insertion-order ×1 |
| `engine/market-gate.ts` | 694 | ready | 60 | 77 | insertion-order ×7; dynamic typing ×6; number semantics ×15; clock ×1 |
| `engine/risk-service.ts` | 871 | ready | 59 | 77 | `effect` dep; 28 test files; generators ×2; number semantics ×33; 2/12 exports unbridgeable |

Takeaway: pass an explicit file to `analyze`/`bridge`; ignore the whole-engine grouping.

### 2. `profile` + `worth-it` (real engine TS, synthetic CPU workloads)

Node 26 cannot import `engine/*.ts` directly because Bun/TS uses `.js` specifiers for `.ts` files. A 10-line Node resolve hook (mapping relative `.js` → existing `.ts`) was loaded with `--import`; no engine source was modified. The repo uses Bun, but `profile` only supports Node/Python/Go/Java/Ruby for live runs (`bun` is not accepted; `rust-anything profile . -- bun ...` errors: "no CPU profile was written").

| Workload (synthetic, deterministic) | Run | Own-code share | Ceiling if all own code vanished | Top function | Best single-function ceiling | Verdict |
| --- | ---: | ---: | ---: | --- | ---: | --- |
| TA indicators: 300 synthetic close series × 299 points, 1,200 rounds of `taExhaustionSignals` | 11.1 s | 46% | 1.85x | `taExhaustionSignals` `engine/ta-exhaustion.ts:227` (45.9% incl. calls) | 1.85x | worth a closer look |
| Mixed PnL/mark + TA: 120k position analytics/CLMM marks + 800k realized-SOL + 20k TA calls | 2.0–2.4 s | 31–34% | 1.45–1.51x | `taExhaustionSignals` (26.6–28%) | 1.36–1.39x | worth a closer look |
| Fee-capture: 80k iterations of share/net velocity/runner APR/expected profit/close costs | 0.44–0.50 s | 15–21% | 1.26x (below 1.30 target) | `runnerSignedNetVelocityUsd` (7–10%) | 1.08–1.11x | keep the original |

The tool reports callers and batching advice too (e.g. `computeMacdHistogram` 34.5% / ceiling 1.53x, `emaSeries` 17.6% inside it, `computeRsi2` 9.8% — port `taExhaustionSignals` together with its callees, not individually). Caveats: these are synthetic CPU-only workloads; the box's real cost is dominated by RPC/HTTP/SQLite/Effect/Bun/GC and runtime process count, which `worth-it` does not measure. CPU ceilings are a prioritization input, not a migration rationale. Timings vary by load.

### 3. `bridge` → `record` → `diff` → `gate` spike (`engine/ta-exhaustion.ts` indicators)

Spike in `/tmp/opencode/ra/spike/repo` (copies of `engine/ta-exhaustion.ts`, `engine/fee-capture.ts`, `engine/types.ts`; imports rewritten `.js`→`.ts` for Node). Bridged with `--kind napi` and kept 6 non-indicator exports in TS (`resolveTaExhaustionPolicy`, `taExhaustionNetPnlUsd`, `taExhaustionReasoning`, `taExhaustionPnlGateSatisfied`, `taExhaustionVote`, `maybeTaExhaustionExit`); 6 bridged: `computeRsi2`, `computeBollingerUpper`, `computeBollingerPercentB`, `computeMacdHistogram`, `taExhaustionSignals`, `isTaExhausted`.

- `bridge`: generated `rust/ta-exhaustion-rs` (napi-rs crate: `Cargo.toml`, `src/{lib,port,wire,js,utf16}.rs`, `index.cjs`, `rust-anything.json`, etc.), 172-line Rust port written for the 6 functions. First `build` 18.3 s on 12 cores (debug, warm cargo registry).
- `record --count 40 --float-tolerance 1e-9 --inputs ...`: 46 synthetic close series (engine's exact `TRIGGER_CLOSES` from `bench/ta-exhaustion.test.ts`, flat/up/down/sine/random-walk lengths 0–400, NaN/Inf, custom/NaN thresholds, exhaustive bool legs) + generated cases → **464 cases, 0 threw**, coverage 55% (939/1694 lines; closure includes `engine/fee-capture.ts` and kept exports).
- Failure-found-then-fixed: an extreme `[1e308]*36` input (sum overflows to Infinity/NaN in JS) exposed a bridge limitation: JS returns `{"$num":"NaN"}` inside object fields, while the generated `serde_json::Value` Rust return cannot encode non-finite numbers and emits `null` (2/464 mismatches). Realistic finite series matched. Workaround: typed Rust return/struct if non-finite object fields are in-domain, or document the domain; not a reason to avoid finite numeric parity.
- `diff`: **464/464 match** (saved tolerance 1e-9; tool reported 0 cases matched only within tolerance). `gate`: initially failed only `fmt`; after `cargo fmt`, **all checks pass** — clippy `-D warnings`, cargo test, 5 generated unsafe uses with SAFETY comments, lockfile, ported, size 0.2x, no hard-coded literals, runtime/spawns clean, 0 tests baseline, error cases, no panics, build, recording unchanged, coverage, API, behavior 464/464, **held-out 206 fresh + 250 perturbed inputs in 0.3 s** (total gate ~19 s).
- `mutate . --limit 4`: 2 detected (e.g. `<`→`<=` caught by 11/464 calls; operator inversion by 110/464), 0 survived, 2 inconclusive (mutant threw/panicked). `confidence` still says "review required" (no unit tests/mutation inconclusives), matching the report's own warnings.
- `bench`: per-function timings noisy across runs (load ~2.9): `taExhaustionSignals` 1.6–2.3x faster, `computeMacdHistogram` 1.7–1.9x faster, `computeRsi2` ~1.1x, `computeBollingerUpper`/`PercentB` ~0.9–1.0x (slower/no gain), `isTaExhausted` ~0.14–0.21x (7x slower). Overall tool verdict: **"Do not ship this unit for speed: calling across costs more than the work these functions do. Port a bigger unit ... so one call does more work."** `port alone` was 0.7–1211 ns vs 142–3716 ns crossing. This confirms napi bridging is the wrong runtime path for Prism; the per-function Rust math itself is still useful inside `prismd` (no JS crossing).
- `selftest --lang ts --only hard-coded-table --only good-port`: 19.5 s; hard-coded table caught (35 recorded values via `gate: literals`), correct port passed. Sandbox (`bwrap`) detected available; `record --sandbox` not exercised (docs note Linux path untested).

## How it compares to existing verification

| Existing layer | What it proves/checks | Gap rust-anything fills | What rust-anything cannot replace |
| --- | --- | --- | --- |
| Lean `native/lean/PrismFormal/{Kernels,Laws}.lean` + `verify:lean` | Universal properties of kernel math/decision laws | Nothing — rust-anything is empirical unit replay | Proofs, invariants over all inputs, decision-law guarantees; keep Lean as source of truth for laws |
| TLA+ `native/tla/*.tla` + fixed/buggy configs | Temporal/state-machine invariants incl. negative controls | Nothing | State-space invariants, adversarial buggy controls |
| `bench/lean-parity.test.ts` + `bench/lean-parity-harness.ts` | TS ↔ Lean kernel vectors (hand-written) | Generated traps, held-out fresh/perturbed inputs, recording staleness, mutation checks | Proofs; broad domain coverage beyond manual vectors |
| `native/rust` unit tests + fixtures (`screener-page.json`, `lbpair_8eyb.bin`, etc.) | Hand-picked Rust behavior/golden arms | Large auto-generated TS-derived case corpus for pure twins, fuzz pressure on boundaries/NaN/formatting, anti-cheat gate | Integration/DB/RPC behavior; hand-maintained invariants |
| `bench/prismd-parity-compare.ts` + `scripts/test-prismd-paper-enter.ts` | Book-level shadow verdict vs TS audit trail + paper-enter E2E artifact | Unit-level TS↔Rust behavior contracts feeding the shadow host's pure functions | Whole-pipeline parity, SQLite/reconcile/RPC lifecycle |

Recording fingerprints make `gate` fail when the recorded TS source (or closure, e.g. `fee-capture.ts`) changes, forcing intentional re-record + diff: useful drift detection, but noisy if a shared file changes often.

## Recommended integration + priority

1. **P0 — Pilot: record the TA-exhaustion indicator slice and test `prismd`'s native `ta_rsi2` / `ta_bb_upper` / `ta_macd_hist` / TA-exhaustion assembly against it.**
   Why: top of both `worth-it` profiles, pure numeric arrays, no Effect/IO, already native in `native/rust/src/main.rs`, small closure (only `engine/ta-exhaustion.ts` + `engine/fee-capture.ts`), and the spike already proved 464 recorded + 456 held-out cases in 19 s. Convert order (TS oldest-first closes vs prismd newest-first) explicitly, keep it as a dev/test harness (no napi/wasm in production path), add a negative-control mutation to prove the check bites. See issue filed for this pilot.
2. **P1 — Second module: pure accounting/mark math in `engine/pnl.ts` + `engine/fee-capture.ts`.**
   Target functions (specific, pure, testable): `computeRealizedPnlSol`, `computeNetRealizedPnlUsd`, `computeRealizedPnlUsd`, `computePositionAnalytics`, `applyCompoundToCostBasis`, `advanceEquityPeak`, `computePortfolioEquity`, `paperClmmMarkDetailsUsd`, `paperClmmMarkUsd`, `clmmPositionValue`, `quoteAdjustedUsdValue`, `scaleEntryLegsToAnchor`; and fee/cost formulas `paperCloseCostsUsd`, `liveCloseCostsUsd`, `liveCloseSwapComponentUsd`, `activeShareEstimate`, `measuredActiveShare`, `expectedNetProfitUsd`, `expectedOorExitsPerDay`, `churnCostDailyUsd`, `stableDailyFeesUsd`, `feeMomentumFactor`, `expectedEnterProfitUsd`. Record synthetic position/pool rows (never live DB rows/PII), use `--float-tolerance` consciously for float rounding (review the saved loosening), and check `prismd`'s existing twins (`loss_cap_danger`, `compute_fee_il_ratio`, gas/interval/vol/IL dominance helpers) where they overlap. Higher product value for ledger parity than TA, larger surface.
3. **P2 — Workflow helper (only if pilots land):** add a tiny Node `.js`→`.ts` resolve hook and deterministic synthetic workload script under `bench/`/`scripts/` (or documented `/tmp` recipe) so `profile`/`worth-it`/`record` work against Bun-written engine TS without copying/rewriting source; pin rust-anything version in any CI job; keep recording artifacts out of the production build tree and avoid adding napi/wasm deps to `package.json`/`native/rust/Cargo.toml`.
4. **Not worth doing now:**
   - `app front-door` / `app lift` / whole-app obligations: Prism is a TS engine + shadow Rust host + Lean kernels, not a Node CLI/server to replace with a Rust front door.
   - `enable`/`shadow` napi hot-switch in the TS engine (and wasm bridges): bench shows small functions are slower across the bridge; adds dependencies and risk; production `prism` stays TS until parity/cutover decisions.
   - Rust-anything Pro / hosted features: free CLI covers analysis + recording + gate; no need for paid realistic-range/token-cost estimates.
   - Running `record` against live config/DB/box or `--from-tests` over suites with side effects/network: use pure functions + synthetic fixtures only (`record --sandbox` is available but not yet proven on Linux per upstream STATUS).
   - Adding `rust-anything setup` MCP/skill config to the repo or global agent config now: premature tooling config before a pilot lands.
   - Replacing or weakening Lean/TLA+/existing tests with recordings: recordings are empirical, not proof; keep all formal gates.

## Reproduction recipe (spike)

Install outside the repo:

```sh
mkdir -p /tmp/opencode/ra && cd /tmp/opencode/ra
npm init -y >/dev/null && npm install rust-anything@6.3.0
export PATH="$HOME/.cargo/bin:/tmp/opencode/ra/node_modules/.bin:$PATH"   # cargo (if in ~/.cargo/bin) + local CLI
rust-anything --version   # 6.3.0
```

Node loader for Bun `.js`→`.ts` imports (for `profile`/`worth-it`/`record` against engine TS without copying):

```js
// /tmp/opencode/ra/ts-js-loader.mjs
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
export async function resolve(specifier, context, nextResolve) {
  if ((specifier.startsWith("./") || specifier.startsWith("../")) && specifier.endsWith(".js")) {
    const candidate = new URL(specifier.replace(/\.js$/, ".ts"), context.parentURL);
    if (existsSync(fileURLToPath(candidate))) return nextResolve(candidate.href, context);
  }
  return nextResolve(specifier, context);
}
```

Register that loader with Node 20+ via a tiny entry module:

```js
// /tmp/opencode/ra/register-loader.mjs
import { register } from "node:module";
register("./ts-js-loader.mjs", import.meta.url);
```

Then run repository-targeted commands from this repository's root, e.g.:

```sh
cd /path/to/prism-liquidity-agent
rust-anything analyze . --include 'engine/ta-exhaustion.ts'
# worth-it / profile:
rust-anything worth-it . -- node --import /tmp/opencode/ra/register-loader.mjs <workload.mjs>
# bridge in a temp copy:
rust-anything bridge <root> engine/ta-exhaustion.ts --kind napi -o <root>/rust/ta-exhaustion-rs --keep "<export>: reason"
rust-anything record . --count 40 --inputs inputs.jsonl --float-tolerance 1e-9
# implement src/port.rs, then build, diff, gate
```

For this repo, pass an explicit file path (whole-engine analyze merges into one cyclic unit), supply realistic array inputs with `--inputs` (generated arrays are only 0–3 items), and never point it at live env/DB/keys.

## Caveats

- Version drift: v6.3.0, active development; pin any CI use and re-evaluate commands/flags before wiring.
- Tool is verification-by-examples: passing never proves all inputs; `gate` prints "unknown" lines (error paths/conditions/side effects not reached); held-out generator is type-driven (for arrays still small) — add real-shape inputs/fuzz generator for domain-critical code.
- Float tolerance is saved into the recording and loosens later diffs; choose deliberately for financial math (exact or tight tolerance vs rounding tolerance) and review `known-diffs`/`known-failures` if ever used.
- Bridge limitation observed: `serde_json::Value` returns lose nested NaN/Infinity (`$num` in JS → `null` in Rust); use typed returns/structs or explicit domain constraints.
- Recording closure/fingerprint includes imported files (in this spike `engine/fee-capture.ts` too), so unrelated edits there mark the recording stale and require `record --again`/re-record + diff.
- `gate` does not require Rust tests; keep existing Rust/Lean tests and add the new differential check as an additional layer.
- `record` runs the original's real code (Node); only pure functions/synthetic inputs were used here. `setup`/MCP registration was not run (no global agent config changes).
