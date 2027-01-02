# Config surface diet — classification and safe pruning list

Follow-up to `docs/config-audit.md` (last full audit: 2026-12-31, 520 keys)
after the Tier 2 lane retirement (`#1320`), the Pyth retirement (`#818`), and
the Tier 1 measured derivations T1-1…T1-16 (`engine/config/derived-policy.ts`,
`engine/config/derived-samples.ts`, `docs/config-layers.md` §3).

This document is the register for what can be pruned safely and what stays.
No key is removed by it; the code side of this PR only deletes stale
retired-lane references and adds a regression test for the compatibility
contract.

## Current surface (2027-01-01, phase 3)

| Measure | Count | Evidence |
| --- | ---: | --- |
| Known config keys (`KNOWN_CONFIG_KEYS`, `engine/config/fields.ts`) | 640 | `bun -e 'import {KNOWN_CONFIG_KEYS} from "./engine/config/fields.ts"; console.log(KNOWN_CONFIG_KEYS.length)'` |
| Direct-env-read keys (`DIRECT_ENV_READ_CONFIG_KEYS`) | 8 | `BASE_RPC_URL`, `BSC_RPC_URL`, `EVM_PRIVATE_KEY`, `PRISM_AUDIT_LOG_MAX_FILES`, `PRISM_AUDIT_LOG_MAX_MB`, `PRISM_CONFIG_DIR`, `PRISM_DATA_DIR`, `PRISM_VEC0_PATH` (no `AppConfig` field, read from `process.env`) |
| Retired keys (`RETIRED_CONFIG_KEYS`) | 21 | bidask-flip 6, support-range 7, idle-redeploy 4, Pyth 4 |
| Known ∩ retired | 0 | `bench/config-surface-diet.test.ts` |
| Shipped profiles (`profiles/*.toml`) | 5 | every key is in `KNOWN_CONFIG_KEYS`; 0 retired, 0 unknown |
| Known keys with zero non-config consumers | 0 | see "Dead keys" below |

The surface grew by 104 keys since the audit (mostly per-venue paper lanes and
EVM canary knobs) — it was never shrunk. The earlier audit's headline still
holds: the problem is **shape** (aliases and derivation-governed defaults),
not accumulated dead keys.

## Dead keys — none are provably dead right now

A fresh read-site → `AppConfig` field → consumer trace over the current tree
finds **no** key whose effective value reaches zero non-config code:

- `PRISM_VEC0_PATH` stays in `KNOWN_CONFIG_KEYS`/`ENV_ONLY_KEYS` and stays
  live: `engine/db.ts` reads `process.env.PRISM_VEC0_PATH` directly. The dead
  `prismVec0Path` `AppConfig` field was deleted (step 3 below); there is no
  layered duplicate of the env key left to read.
- `capitalTier`, `marketScanRunnerConfirmMs`, `oorRecoveryLookbackMs` have no
  external consumers because they are config-layer inputs:
  `applyCapitalTierDefaults` and `resolveCycleKnobResolution` derive other
  fields from them inside `engine/config-service.ts`.
- `BASE_RPC_URL`, `BSC_RPC_URL`, `EVM_PRIVATE_KEY` are in
  `KNOWN_CONFIG_KEYS` but have no loader read site: the EVM modules read them
  straight from `process.env`. They work, and since phase 3 the registry says
  so: `DIRECT_ENV_READ_CONFIG_KEYS` (`engine/config/fields.ts`) is the
  explicit env-only direct-read contract for these three, the log-rotation
  knobs `PRISM_AUDIT_LOG_MAX_FILES`/`PRISM_AUDIT_LOG_MAX_MB`, plus the
  boot-path selectors `PRISM_CONFIG_DIR`, `PRISM_DATA_DIR` and
  `PRISM_VEC0_PATH`. `DEAD_CAT_BOUNCE_GUARD_ENABLED` is the counter-example:
  it is a real layered `AppConfig` field (market-scan section), so a
  `config.toml` / profile / DB pin reaches the market gate instead of being
  dropped by an env-only classification.
  `docs/environment.md` names the same set, and `bun run docs:audit` gates
  that every direct-env-read key is documented as a `process.env` read — no
  layered `AppConfig` claim survives.

Reproduce:

```bash
rg -n '\bfieldName\b' engine cli ops scripts packages \
  --glob '!engine/config/**' --glob '!engine/config-service.ts' --glob '!bench/**'
```

Consequence: this diet does not propose deleting dead keys. It proposes
pruning **aliases** and **duplicated read paths**, then retiring keys whose
value is now fully derived.

## Alias and duplicate-read register

| Surface | Canonical | Status | Proposal |
| --- | --- | --- | --- |
| `MARKET_SCAN_MIN_TOKEN_MCAP_USD` | `MARKET_SCAN_MIN_TOKEN_MARKET_CAP_USD` | Deprecated live alias: loader still folds a positive alias into `marketScanMinTokenMarketCapUsd` and now warns when it is explicitly set (`DEPRECATED_CONFIG_KEYS`); `engine/market-gate.ts` still re-reads the raw env with the same precedence | **Deprecated** (warning shipped 2027-01-01). Drop the duplicate raw-env read in `market-gate.ts` after one release — needs the gate owner, it is a risk-gate file; retire after that |
| `JEV_ENABLED`, `JEV_TIMEOUT_MS`, `JEV_STRESS_HALVE_ENABLED`, `JEV_STRESS_HALVE_THRESHOLD` | `SYSTEMONE_*` | Migration-only alias (`LEGACY_CONFIG_KEY_MAP`): the engine loader never rewrites `JEV_*`, only `prism config migrate` does | **Keep** for migration; document that setting `JEV_*` at runtime is an unknown key |
| `OOR_GRACE_PERIOD_CYCLES`, `OOR_RECOVERY_LOOKBACK_CYCLES`, `TRAILING_STOP_CONFIRM_CYCLES`, `MARKET_SCAN_RUNNER_CONFIRM_CYCLES` | `*_MS` duration keys (`engine/config/cycle-units.ts`) | Deprecated live explicit legacy overrides: still honored verbatim and canonical `*_MS` still wins when both are set; the loader warns when one is explicitly set (`DEPRECATED_CONFIG_KEYS`) | **Deprecated** (warning shipped 2027-01-01). Retirement needs the lane owner's call (step 4); keep until then |
| `VOLATILITY_EXIT_STDDEV` | `VOLATILITY_EXIT_PRICE_BPS` | Deprecated raw-bin override; explicit-only verbatim comparison; the loader warns when it is explicitly set (`DEPRECATED_CONFIG_KEYS`) | **Deprecated** (warning shipped 2027-01-01); retire one window after `VOLATILITY_EXIT_PRICE_BPS` is universal |
| `AGENT_PROPOSAL_MODE` old literals `veto` / `suggest` / `full` | `autonomous` / `supervised` | Migration value map only | **Keep** in migration; runtime already rejects old literals |
| Per-venue paper lanes (`RAYDIUM_PAPER_*`, `ORCA_PAPER_*`, `DLMM_PRO_PAPER_*`) | — | Deliberate per-venue copies sharing one spec table (`engine/config/sections/venue-paper-shared.ts`) | **Keep** — one venue profile must be able to diverge without moving another |

## Tier 1 derived defaults — retirement candidates, not deletions

T1-1…T1-16 derive these keys when an explicit layer does not pin them
(Tier 0 `prism.toml` active). Pinned operator values still win. They are the
natural second pruning wave, but each retirement is a **behaviour-adjacent**
decision for the lane owner because hand-edited `config.toml` profiles that
pin a near-default value would start following the derivation.

| Rule | Governed keys | Proposal |
| --- | --- | --- |
| T1-1 | `MAX_ENTRY_SIZE_PCT`, `CAPITAL_PER_POSITION_PCT`, `CAPITAL_DEPLOYED_PCT`, `ENTRY_SIZE_TVL_FRACTION`, `ENTRY_SIZE_WALLET_FRACTION` | Keep — operator sizing envelope |
| T1-2 | `MIN_ENTRY_SIZE_USD`, `MIN_ENTRY_SIZE_PCT`, `ENTRY_SIZE_FLOOR_USD` | Keep — safety floor |
| T1-3 | `MIN_YIELD_EXIT_AGE_MS`, `TA_EXHAUSTION_MATURITY_FLOOR`, `TA_EXHAUSTION_MIN_HOLD_MS`, `FEE_DECAY_EXIT_MIN_AGE_MS` | Deprecate pins after measured defaults settle |
| T1-4 | `OOR_COOLDOWN_MS`, `REPEAT_OOR_COOLDOWN_MS`, `FEE_DENSITY_COOLDOWNS`, `FEE_DENSITY_COOLDOWN_MIN_MS`, `FEE_DENSITY_HIGH_PCT`, `FEE_DENSITY_LOW_PCT`, `MIN_REENTRY_COOLDOWN_MS`, `HOT_WINDOW_REENTRY_BLOCK_MS`, `REDISTRIBUTION_MIN_INTERVAL_MS`, `POOL_PNL_KILL_SWITCH_COOLDOWN_MS`, `POOL_PNL_KILL_SWITCH_CONSEC_COOLDOWN_MS`, `LOSS_CAP_COOLDOWN_MS`, `RUG_TOKEN_BLOCK_MS`, `TOKEN_FAILURE_BLOCK_MS` | Deprecate pins after measured defaults settle; `BIDASK_FLIP_COOLDOWN_MS` already retired |
| T1-5 | `MIN_REBALANCE_INTERVAL_MS`, `REBALANCE_GRACE_FLOOR_MS` | Deprecate pins after measured defaults settle |
| T1-6 | `MIN_FEE_IL_RATIO`, `MARKET_SCAN_MIN_FEE_APR`, `MARKET_SCAN_MAJOR_MIN_FEE_APR`, `MARKET_SCAN_RUNNER_MIN_FEE_APR`, `DISCOVERY_MIN_FEE_RATIO`, `FEE_DECAY_EXIT_PCT`, `YIELD_REGRESSION_EXIT_PCT`, `FEE_DEATH_RATIO_FLOOR`, `MIN_REBALANCE_NET_BENEFIT_PCT`, `EXPECTED_PROFIT_MIN_NET_USD`, `HARVEST_MIN_NET_USD`, `MIN_COMPOUND_FEES_USD`, `GAS_AWARE_MIN_DAYS_OF_FEES_PAID_AHEAD` | Keep floors; deprecate only the derived middle once measured costs are stable |
| T1-7 | `MAX_POSITIONS_PER_POOL` | Keep — safety cap (see `docs/config-audit.md` §10.1) |
| T1-8 | `MARKET_SCAN_MIN_TVL_USD`, `LAUNCH_SCAN_MIN_TVL_USD`, `FALLEN_ANGEL_MIN_TVL_USD`, `HOT_WINDOW_MIN_POOL_TVL_USD`, `DISCOVERY_MIN_TVL_USD` | Keep — per-lane safety floors |
| T1-9 | `MARKET_SCAN_TOP_K`, `MARKET_SCAN_UNIVERSE_PAGE_SIZE`, `SCAN_CYCLE_BUDGET_MS` | Deprecate pins after operator profiles settle |
| T1-10 | `RPC_MIN_INTERVAL_MS`, `RPC_REQUESTS_PER_DAY` | Keep — endpoint budget |
| T1-11 | `STOP_LOSS_PCT`, `TRAILING_STOP_PCT`, `MAX_POSITION_LOSS_PCT`, `RUG_EXIT_LOSS_PCT` | Keep as explicit overrides; the envelope `MAX_LOSS_PCT` is the one operator decision |
| T1-12 | `RUNNER_SWAP_COST_PCT`, `CAPITAL_PREP_SLIPPAGE_PCT`, `SOL_BID_RESEARCH_EXIT_SWAP_COST_PCT` | Keep as static fallback overrides while receipts are sparse |
| T1-13 | `EXIT_IMPACT_MAX_PCT` | Keep as static fallback |
| T1-14 | `TRAILING_STOP_PCT` (extends T1-11), reference `VOLATILITY_EXIT_PRICE_BPS` | Keep |
| T1-15 | `ENTRY_SIZE_ACTIVE_BIN_DEPTH_FRACTION` | Keep — input to the derivation |
| T1-16 | `SOL_MIN_ENTRY_LAMPORTS`, `SOL_GAS_RESERVE_LAMPORTS` | Keep as static fallback overrides |

## Safe pruning / deprecation order

1. **Done (already shipped):** bidask-flip (6 keys), support-range (7 keys),
   idle-redeploy (4 keys), Pyth (4 keys) are in `RETIRED_CONFIG_KEYS`.
2. **This PR (no behaviour change):** refresh the stale audit rows for the
   retired lanes, remove retired-lane comment references, and lock the
   compatibility contract with a regression test.
3. **Shipped (phase 2, no behaviour change):**
   - deleted the dead `prismVec0Path` `AppConfig` field (the env key stays;
     `engine/db.ts` reads it directly);
   - `DEPRECATED_CONFIG_KEYS` in `engine/config/warnings.ts` + a loader warning
     in `engine/config-service.ts` when an explicitly set deprecated key is
     present (`recordDeprecatedConfigKey` pushes a `ConfigWarning` with its
     `replacement`, surfaced by `prism doctor`): covers
     `MARKET_SCAN_MIN_TOKEN_MCAP_USD`, `VOLATILITY_EXIT_STDDEV`, and the four
     legacy `*_CYCLES` duals. The values are unchanged — nothing is retired.
   - left alone: the `MARKET_SCAN_MIN_TOKEN_MCAP_USD` raw-env alias read in
     `engine/market-gate.ts` (a documented positive-value alias, not a
     duplicate layered key) and every retirement in step 4. The dead-cat
     guard's own raw-env read was later folded into the layered
     `deadCatBounceGuardEnabled` field.
5. **Shipped (phase 3, no behaviour change):** the read path of the six
   direct-env-read env-only keys known at the time is stated in the registry
   (`DIRECT_ENV_READ_CONFIG_KEYS`, `engine/config/fields.ts`): `BASE_RPC_URL`,
   `BSC_RPC_URL`, `EVM_PRIVATE_KEY`, `PRISM_CONFIG_DIR`, `PRISM_DATA_DIR`,
   `PRISM_VEC0_PATH`. They stay in `KNOWN_CONFIG_KEYS`/`ENV_ONLY_KEYS` (typo
   detection, redaction, migration routing), are refused from
   `config.toml`/profiles/DB as before, and carry no `AppConfig` field.
   `scripts/docs-audit.ts` now rejects any doc that stops naming them as
   `process.env` reads, and `bench/config-surface-diet.test.ts` locks the set
   and the no-phantom-field property. The set has since grown to eight with
   the operational direct reads `PRISM_AUDIT_LOG_MAX_FILES` and
   `PRISM_AUDIT_LOG_MAX_MB` (surface table above); no key was retired in this
   phase: a fresh dead-key trace still finds zero provably inert keys, the six
   deprecated aliases are still honored by live read sites, and every T1 pin
   still overrides its derivation — so step 4 retirements stay gated on the
   lane owners' call and, when taken, move keys to `RETIRED_CONFIG_KEYS`
   (never delete them).
4. **Needs a lane owner's call:** retire the `*_CYCLES` legacy overrides and
   the T1-governed pins listed above, one cohort at a time, each moved to
   `RETIRED_CONFIG_KEYS` so old profiles still load. The `*_CYCLES` keys now
   emit a deprecation warning; retiring them still waits for that call.

## Compatibility contract (must not regress)

- A key removed from the surface moves to `RETIRED_CONFIG_KEYS`; it is never
  simply deleted. Old `.env`/`config.toml`/shipped profiles carrying it still
  load and get the retired-key diagnostic instead of a typo suggestion.
  The diagnostic's "safe to delete" wording does not apply to the retired
  `PYTH_API_KEY` / `PYTH_BASE_URL` environment variables: `cli/forensics.ts`
  and `cli/ledger-repair.ts` still read them directly for price repair, so
  keep them if those commands are in use.
- A genuinely unknown key keeps the existing warning-with-suggestion path
  (`findUnknownConfigTomlKeys`, `prism doctor`), and signed config packs keep
  tolerating retired keys that pass the pack's forbidden-name, secret, and URL
  checks (`forbiddenProfileKeyReason` applies those rules before
  `isRetiredConfigKey`, so a retired secret-shaped key such as `PYTH_API_KEY`
  or `PYTH_BASE_URL` is still rejected in a pack — it could never have been a
  pack entry while valid either). V2 pack overrides have a further gate:
  `validateV2Overrides` accepts only keys in the Tier 1 allowlist
  (`engine/config/tiers.ts`), so a Tier 1 retirement must keep its allowlist
  entry while signed packs carrying that key still need to verify.
- All five shipped profiles (`profiles/*.toml`) contain only known keys, so
  any retirement must leave them loading unchanged — asserted by
  `bench/config-surface-diet.test.ts`.
- The EVM lane PR #1352 merged, so `engine/config/fields.ts`,
  `engine/config/types-core.ts`, `engine/config/research-registry.ts` and
  `engine/config/sections/launch-venues.ts` are no longer contended; phase 3
  edits `engine/config/fields.ts` directly (alphabetical `KNOWN_CONFIG_KEYS`
  preserved). `engine/market-gate.ts` stays untouched until its owner drops
  the duplicate raw-env alias read.
