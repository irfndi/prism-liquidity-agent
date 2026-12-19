# Multi-venue expansion ADR (2026-12-15)

**Status:** Partially implemented — read-only Raydium market data + paper-only
Raydium CLMM / Orca Whirlpool lanes shipped; live venue execution remains
DISABLED (`RAYDIUM_LIVE_ENABLED=false`, nothing wired into the scan loop). The
assessment below is the design record; the current implementation is:
`engine/raydium-market-service.ts` (read-only provider, `prism raydium`),
`engine/raydium-paper-service.ts` (+ `raydium_paper_positions`, `prism
raydium-paper`), `engine/orca-market-service.ts` + `engine/orca-paper-service.ts`
(+ `orca_paper_positions`), and the fail-closed live seam in
`engine/venue-execution.ts` / `engine/raydium-clmm-live.ts` (formal coverage:
`native/tla/RaydiumPaper.tla`, `native/tla/OrcaPaper.tla`,
`native/tla/RaydiumLive.tla`). See `docs/raydium-market-data.md`,
`docs/raydium-paper-lane.md`, `docs/orca-paper-lane.md`, and
`docs/raydium-live-clmm.md`. Meteora DLMM remains the only traded venue.

**Baseline:** `main` v0.4.8 (`ebd17b5`).

**Scope:** Assess and phase support for non-Meteora trading venues beside
Meteora DLMM: Raydium AMM v4, Raydium CPMM, Raydium CLMM, Orca Whirlpool, and
Meteora DAMM v2. Motivation: the operator saw a Raydium RBLX-SOL LP and wants
to expand the opportunity set beyond Meteora DLMM without regressing the
existing safety, accounting, or determinism invariants.

**Research inputs:** code audit at the baseline above; official Raydium docs
(TypeScript SDK v2 pin, program addresses, AMM v4 / CPMM / CLMM accounts and
instructions, API v3), Orca docs (Whirlpools protocol constants, position
lifecycle, SDK packages, API v2), Meteora docs (`@meteora-ag/cp-amm-sdk` /
DAMM v2 Data API). External docs are listed in [References](#references).

## Implementation progress (still no live execution)

Shipped so far, all offline/read-only with no SDK dependency added and no live
execution path wired:

- **M0 contract:** `engine/venue.ts` capability/program-ID registry +
  `bench/venue.test.ts` (including lock/vesting capability for DLMM timelocks,
  Whirlpool `lock_position`, and DAMM v2 vesting).
- **M1 read-only inspector:** `engine/venue-model.ts` normalized read models;
  `engine/venues/{raydium,orca,damm-v2}-readonly.ts` fail-closed official-API
  clients (live-verified payload shapes, provenance tags separate from
  `datapi`); `engine/venue-triage.ts` plain-language mechanics/safety/unknown
  warnings; `engine/venue-inspect.ts` + `cli/venue.ts` (`prism venue inspect
  <pool> [--venue] [--json]`, read-only, no wallet/DB/tx; DLMM remains on
  `prism pool`). Tests: `bench/venue-readonly.test.ts`,
  `bench/venue-inspect.test.ts`, `bench/venue-cli.test.ts`.
- **M1/M3 pure math & guards:** `engine/venue-math.ts` (constant-product LP
  share/valuation, tick price/range math, Q64.64 conversion, capability range
  guards), `engine/venue-guards.ts` (fail-closed rebalance/claim/position-ref
  guards), `engine/venue-paper.ts` (in-range, constant-product paper mark,
  fee-accounting mode). Tests: `bench/venue-math.test.ts`,
  `bench/venue-guards.test.ts`, `bench/venue-paper.test.ts`.
- **M2 persistence seam:** migration v42 (positions/pool_snapshots `venue`
  default `meteora-dlmm` + venue-neutral descriptor columns) in `engine/db.ts`
  / `engine/db-service.ts`, `PoolSnapshot.venue` optional field in
  `engine/types.ts`; `bench/venue-schema.test.ts` + migration test version
  bumps.
- **M4 live seam (disabled):** `engine/venue-execution.ts` venue-agnostic
  live contract (fail-closed gate, both-legs-or-NULL realized, direct-leg
  composition) + `engine/raydium-clmm-live.ts` Raydium CLMM adapter behind
  an injected official-SDK-shaped port (production port fails closed until
  the SDK is pinned; `RAYDIUM_LIVE_ENABLED` default false; not wired into
  the scan loop). Lean `raydium_live_*`/`raydium_close_*` + TLA
  `RaydiumLive.tla` (2 pass + 3 negative controls). See
  `docs/raydium-live-clmm.md` for the approval-required enable checklist.
- **Formal:** Lean kernels/laws for capability fail-closed, embedded-fee
  no-double-count, locked/partial-exit-not-closed, unknown-metric gating in
  `native/lean/PrismFormal/{Kernels,Laws}.lean`; `native/tla/Venue.tla` with
  `VenueFixed` / `VenueClaimableFixed` (pass) and
  `VenueEmbeddedFeeBuggy` / `VenuePartialCloseBuggy` (fail), wired into
  `scripts/tla-verify.sh`.

Still open: engine runtime wiring (venue router into `program.ts`, paper loop
for first ranged venue, live SDK adapters/transaction builders, discovery
ingestion, settlement/reconcile per venue). Those remain gated by the
milestone criteria below and are not enabled by this work.

---

## 1. Recommendation

1. **Make venue identity and capabilities explicit first**, then add venues
   one at a time. Do not squeeze non-DLMM pools into `BinArray`, `binStep`, or
   `activeBinId`. A capability registry (`engine/venue.ts`) and its tests
   (`bench/venue.test.ts`) ship in this PR as the milestone-0 contract; they
   are not wired into the runtime yet.
2. **First end-to-end trading wedge: Orca Whirlpool** behind opt-in config,
   progressing through read-only → paper → tiny live. It is the closest
   semantic match to DLMM (concentrated range, position-NFT identity, separate
   claimable fees/rewards, OOR concept) and has a web3.js-v1 SDK path
   (`@orca-so/whirlpools-sdk`), which fits the repo's existing Solana stack.
3. **Run a read-only Raydium CPMM inspector in parallel** (no wallet key, no
   tx construction). A RBLX-SOL standard LP is most likely CPMM or AMM v4,
   i.e. a fungible LP token with embedded fees — a different accounting model
   from a ranged position. Read-only classification and valuation answers the
   operator question early without putting that accounting divergence on the
   live path.
4. **Second ranged venue: Raydium CLMM** (reuses the ranged/NFT seam; watch
   its collect-via-`DecreaseLiquidity(0)` quirk, position-NFT freeze cases, and
   pre-1.0 SDK).
5. **Passive LP-token lane: Raydium CPMM live first, then Meteora DAMM v2**
   (DAMM v2 adds lock/vesting exit risk), **then Raydium AMM v4 last** (legacy
   pool creation; retained for existing pools; farm staking out of scope).
6. **Do not loosen any existing safety or economic gate** — TVL, volume
   authenticity, fee/IL, token-risk, mint/freeze authority, blacklist, holder/
   age/market-cap, min-ticket, wallet reserve, exit-impact, drawdown, rolling
   halt — to chase Raydium launch spikes. New venues inherit the current
   floors; missing data fails closed (skip/block, never auto-pass or pass a
   fabricated value).
7. **No SDK dependencies are added in this PR.** Add one venue SDK at a time,
   pinned, when its read-only milestone starts; see
   [Dependencies and SDK/API check](#6-dependencies-and-sdkapi-check).

This PR contains only:

- this ADR;
- `engine/venue.ts` — pure venue capability/program-ID registry (no imports,
  no network, unknown program ID → `null`);
- `bench/venue.test.ts` — locks the capability matrix, program-ID uniqueness,
  and fail-closed resolution.

---

## 2. What Prism assumes today (DLMM coupling inventory)

Everything below is Meteora-DLMM-shaped at the baseline. These are the seams
that must become venue-aware.

| Layer | DLMM assumption | Where |
| --- | --- | --- |
| Adapter API | `getBinArray`, `activeBinId/binStep`, `positionPubKey`, `simulateRebalance`, atomic `rebalancePosition`, DLMM `claimFees`/`claimRewards` | `engine/services.ts` (`AdapterApi`), `engine/adapter-service.ts` (`@meteora-ag/dlmm`), `engine/position-layout.ts` (raw `PositionV2` layout) |
| Pool / metrics types | `PoolState.activeBinId/binStep`, `BinData`, `BinArray`, `PoolSnapshot.binArray`, `PoolMetrics.binUtilization/ binUtilizationKnown/ netDriftBins`, `Position.lowerBinId/upperBinId` | `engine/types.ts` |
| Discovery & market gate | Universe is Meteora Data API (`METEORA_POOLS_URL`, `discoverPoolsTopPages`); `binStep` band 2–200 (runner preset min bin step); pair + `binStep` dedupe; token-safety fields come from the Meteora Data API list payload | `engine/adapter-service.ts`, `engine/market-gate.ts`, `engine/runner-preset.ts`, `engine/meteora-datapi-service.ts` |
| Strategy / metrics | IL = full-range constant-product fraction × bin concentration; unknown-drift fallback uses `binStep` as a daily drift proxy; `computeBinUtilization`; range width in bins; dip offset in bins; fee-capture `activeShareEstimate` takes `rangeHalfWidthBins`/`binStep`; expected-profit gate takes bins/binStep | `engine/strategy-service.ts` (`DLMMStrategy`), `engine/fee-capture.ts` |
| Decision loop | Reconcile matches by `positionPubKey` and range-syncs lower/upper bins; live mark falls back to HODL on null; paper mark `paperClmmMarkUsd` uses bin step/bins; paper fee accrual uses per-bin reserves/share; OOR tracked from `activeBinId`; stale-read guard, trailing stop, loss cap, IL dominance, claims, runner rotation | `engine/program.ts`, `engine/stale-position-read.ts`, `engine/position-loss-cap.ts`, `engine/cycle/evaluate-pool.ts`, `engine/risk-service.ts` |
| Persistence | `positions` carries `lower_bin_id`, `upper_bin_id`, `active_bin_id`, `valuation_anchor_bin_id`, `redistribution_anchor_bin_id`; `position_id` is live pubkey or `paper-*`; `settlement_jobs` sells token mints to SOL | `engine/db.ts`, `engine/db-service.ts` (`PositionRecord`) |
| PnL / settlement | Entry overhead measured from wallet delta; exit measures withdrawn mint atomics + USD; direct-leg proceeds = native SOL delta + stablecoin legs; both-legs-or-NULL; settlement actualization; `prism audit-pnl` identity | `engine/pnl.ts`, `engine/adapter-service.ts`, `engine/autonomous-runtime.ts`, `engine/pnl-audit.ts` |
| History / explorer | TX-history decoder only understands DLMM program instructions; explorer and Data API portfolio fallback are DLMM-only | `engine/tx-history-reconcile.ts`, `engine/explorer-service.ts`, `engine/datapi-position-service.ts` |
| Formal | Ledger/overhead/settlement composition, policy, staleness, reshape, tx-history, TA, resilience models; Lean kernels/laws | `native/tla/*.tla`, `native/lean/PrismFormal/*.lean` |

The current safety/accounting rules are hard-won (rent-overhead fix, both-legs-
or-NULL, measured-vs-modeled fees, stale-read guard, pending-close resolution).
The design below preserves those rules per venue rather than parallelizing a
looser path.

---

## 3. How each venue differs from DLMM

### 3.1 Comparison

| Venue | Program ID (mainnet) | Pool / pricing / position | Fees & rewards | Exit shape | SDK / data sources |
| --- | --- | --- | --- | --- | --- |
| **Meteora DLMM** (baseline) | `LBUZKhRxPF3XUpBCjp4YzTKgLccjZhTSDM9YuVaPwxo` | Bin arrays; non-fungible position account (`positionPubKey`); range in bin IDs | Swap fees accrue per position, claimed separately; LM farm rewards separately | Atomic rebalance exists (`rebalancePosition`); close+claim + rent refund | `@meteora-ag/dlmm`; Meteora Data API (`is_blacklisted`, verified/freeze, measured fees, fee windows, farm); secondary Gecko/DexScreener |
| **Raydium AMM v4** | `675kPX9MHTjS2zt1qfr1NYHuzeLXfQM9H24wFSUt1Mp8` | Classic constant-product (hybrid with OpenBook market); **fungible LP token**; no range, no position account | Fees accrue inside pool reserves → LP redemption value; no per-position claim; farm rewards only via separate Farm v3/v5 staking | Burn LP via `liquidity.removeLiquidity` → both tokens; any amount | `@raydium-io/raydium-sdk-v2` (docs pin `0.2.64-alpha`); Raydium API v3 (`/pools/info/ids`, cached 60 s, data 1–5 min stale) |
| **Raydium CPMM** | `CPMMoo8L3F4NbTegBCKVNunggL7H1ZpdTHKxQB5qKP1C` | Constant-product (`PoolState`, two token vaults, `lpMint`, observation ring, `AmmConfig` fee tier); **fungible LP token**; no range | Fees embedded in reserves / LP redemption; protocol/fund/creator fees tracked in `PoolState`; no per-position claim | Burn LP via `cpmm.withdrawLiquidity` → both tokens; pool `status` bitmask can disable withdraw | Same SDK / API v3; pool ID may be a random keypair pool state, not necessarily canonical PDA |
| **Raydium CLMM** | `CAMMCzo5YL8w4VFF8KVHrK22GGUsp5VTaW7grrKgrWqK` | Concentrated ticks (`sqrt_price_x64`, chunked tick arrays of 60 ticks, bitmap, tick spacing); **position NFT** + `personal_position` PDA | Fees/rewards accrue as `token_fees_owed_{0,1}` / `reward_amount_owed`; **no standalone collect** — collect via `DecreaseLiquidityV2` with `liquidity = 0` | `decreaseLiquidity` then `closePosition` (burn NFT, rent back); restricted-issuer pools can have a frozen position-NFT ATA (V2 path; close must include pool account) | Same SDK / API v3; no atomic rebalance |
| **Orca Whirlpool** | `whirLbMiicVdio4qvUfM5KAg6Ct8VwpYzGff3uctyCc` | Concentrated ticks (`sqrtPrice` Q64.64, tick spacing, 0.01%–2% fee tiers + adaptive fee, Splash full-range tick spacing 32896); **position NFT** (position PDA keyed by position mint) | Fees (`feeOwedA/B`) + up to 3 reward mints; `harvestPosition` / `harvestAllPositionFees` collects fees/rewards | `closePosition` (collect + remove + burn NFT, rent back) | New SDK `@orca-so/whirlpools` (requires `@solana/kit`) **or legacy** `@orca-so/whirlpools-sdk` (web3.js v1 — recommended for this repo); Orca API v2 `/solana/pools` (has warning/blocked flags) |
| **Meteora DAMM v2** | `cpamdpZCGKUy5JxQXB4dcpGPiikHawvSWAd6mEn1sGG` | Dynamic constant-product with `sqrtPrice` + liquidity (`L`), base/dynamic fee, collect-fee mode; **position NFT** (Token-2022 NFT + position PDA) | `claimPositionFee` separately; reward slots via `claimReward`; fees not embedded as a fungible LP token | `removeAllLiquidity` (unlocked only; leaves position open) or `removeAllLiquidityAndClosePosition`; **locked/vesting/permanent-locked liquidity can block full exit**; `closePosition` requires zero liquidity | `@meteora-ag/cp-amm-sdk` (Anchor + web3.js v1); DAMM v2 Data API (`damm-v2.datapi.meteora.ag/pools`); vesting accounts |
 
### 3.2 Venue-specific notes and traps

#### Meteora DLMM (reference)

- Position identity is the position account pubkey; several positions per pool
  are normal. `getPositionValueUsd` marks principal only
  (`totalXAmount`/`totalYAmount` priced by mints); pending fees are separate
  and claimed/swept on exit.
- Only DLMM has atomic same-position rebalance today. Meteora Data API is the
  only source that currently supplies measured fees AND safety fields
  (`is_blacklisted`, token verified/freeze flags) — see `hasMeasuredFees` and
  safety screening in `engine/program.ts`.

#### Raydium AMM v4

- Classic constant-product LP. The position is an SPL LP-token balance (LP ATA
  for `lpMint`); there is no position account, NFT, tick, or range.
- **No separate fee claim**: swap fees accrue in the vaults, so LP token
  redemption value includes accrued fees. Crediting `cumulativeFeesClaimedUsd`
  on top of an LP-token mark that already includes fees double-counts PnL and
  breaks the audit identity.
- Adding/removing liquidity is `raydium.liquidity.addLiquidity` /
  `removeLiquidity` (read pool via `getPoolInfoFromRpc` / `getRpcPoolInfo`).
  Raydium's docs state the UI no longer creates AMM v4 pools; existing pools
  remain live. Farm rewards require a separate Farm v3/v5 stake (out of scope
  for the first wedge; staked LP tokens leave the wallet LP balance, so
  passive-LP reconciliation would have to account for farms or explicitly
  reject farm-staked pools).
- Slippage parameter conventions differ by module (`computeAmountOut` takes a
  plain number; CPMM/CLMM use `Percent` in the SDK). Do not share a single
  ad-hoc slippage argument shape across SDK calls.

#### Raydium CPMM

- Six accounts per pool: `authority`, `poolState`, `lpMint`, `vault0`,
  `vault1`, `observation`, plus `AmmConfig`. Pool state is a single account
  owned by the CPMM program; reserves are the vault balances (or internal
  reserve fields), and LP share math divides by the pool's **internal
  `lp_supply`**, which is exactly 100 base units higher than the mint supply
  because 100 locked units are never minted (per Raydium docs). Using mint
  supply inflates share slightly and breaks reconciliation/accounting.
- Pool IDs can be arbitrary signer keypairs, not canonical PDAs — discover via
  accounts/API, never derive the canonical PDA and assume it exists.
- `PoolState.status` bitmask gates swap/deposit/withdraw; the SDK checks it,
  but direct instruction code must too. `protocol_fees_token{0,1}` and
  `fund_fees_token{0,1}` are swept separately and sit in vaults; treat fee
  accounting carefully (fee tier + creator share config; 2026-09 creator-fee
  share upgrade).
- Token-2022 is supported; output-side transfer fee reduces actual received
  tokens relative to nominal burn amounts — measure wallet deltas and use
  slippage minima, never nominal math for PnL.

#### Raydium CLMM

- Concentrated liquidity in ticks; position state is an NFT + `PersonalPosition`
  PDA. Fees and rewards are owed counters on the position; **collecting fees
  happens only through `DecreaseLiquidity` (liquidity = 0 for collect-only)**,
  and `IncreaseLiquidity` merely credits owed amounts. Any claim implementation
  must read pending atomics before the instruction and must not disturb
  principal.
- Close is two-step (`decreaseLiquidity` to zero then `closePosition`); NFT
  rent returns on close and must be part of measured entry overhead / exit
  delta just like DLMM position/bin-array rent.
- Restricted-issuer pools (a hardcoded freeze-authority match list in the CLMM
  program) can have the position NFT token account frozen; those positions are
  still manageable by the owner through Raydium paths, and a close must include
  the pool account to thaw and burn. An adapter must never assume an NFT is
  freely transferable.
- No atomic rebalance. Close+reopen changes the position identity (new NFT),
  incurs rent/tx overhead, and creates an exposure gap — model as a new
  lifecycle (EXIT then ENTER next cycle) or keep REBALANCE unsupported.

#### Orca Whirlpool

- Concentrated ticks (`sqrtPrice` Q64.64); position identity is the position
  NFT mint/account; `fetchPositionsForOwner` scans token accounts across both
  Token and Token-2022 programs and fetches position accounts.
- Fees (`feeOwedA/B`) and up to three reward tokens are claimed with
  `harvestPosition` / `harvestAllPositionFees`; close (`closePosition`)
  collects, removes liquidity, burns the NFT and returns rent.
- Splash pools are full-range with tick spacing 32896 and 1% fee; adaptive-fee
  pools charge more in volatility — fee-tier comparisons must read the actual
  fee/adaptive state, not a constant.
- **SDK compatibility decision:** the new `@orca-so/whirlpools` SDK is built
  on `@solana/kit` (web3.js v2 primitives), while this repo uses
  `@solana/web3.js` v1 throughout. The legacy `@orca-so/whirlpools-sdk` is the
  supported web3.js-v1 option per Orca docs and is the lower-risk first
  integration. Do not introduce a second Solana client stack in the adapter
  core for one venue.
- Orca's REST API exposes pool stats and `hasWarning`/blocked flags; these are
  not equivalent to Meteora's safety fields. Missing verification/freeze data
  is unknown, not clean.

#### Meteora DAMM v2

- Dynamic constant-product with `sqrtPrice`/liquidity math and a base +
  dynamic fee config; positions are Token-2022 NFTs with a position PDA. Fees
  are claimed via `claimPositionFee` and rewards via `claimReward` — separate
  from principal (unlike CPMM's fungible LP token).
- **Lock/vesting is the defining exit risk:** `PositionState` tracks
  `unlockedLiquidity`, `vestedLiquidity`, `permanentLockedLiquidity`, and
  `VestingState` accounts; `removeAllLiquidityAndClosePosition` throws for
  permanently locked positions or incomplete vesting; `removeAllLiquidity`
  removes only unlocked liquidity and leaves the position open; `closePosition`
  requires zero liquidity. A forced EXIT must discover this and cannot
  pretend a position closed or book realized PnL when liquidity is trapped.
- Position valuation requires liquidity→token amount math or the SDK withdraw
  quote (`getDepositQuote` exists for deposits; use the SDK's withdraw quote
  or exact math) — you cannot read `totalXAmount/totalYAmount` like DLMM.
- SDK is Anchor-based (`@meteora-ag/cp-amm-sdk`, npm 1.5.1 at research time)
  on web3.js v1; pin it and verify compatibility with the repo's
  `@coral-xyz/anchor` 0.31.0 / `bn.js` before adding.

### 3.3 What stays identical across venues

- Safety screening (blacklist fail-closed, freeze authority + stablecoin
  allowlist, token-risk overlay, renounced mint authority) is venue-agnostic
  input: mints, holders, authorities, token metadata. Venue discovery metadata
  is only a pre-filter; the per-pool screen remains the authority.
- Risk gates: EXIT always approved first; confidence, drawdown, stop-loss,
  position size, allocation, min-ticket, wallet reserve, exit-impact probe,
  rolling realized-PnL halt; paper-first execution order.
- PnL invariants: entry overhead measured from wallet delta (or NULL),
  exit-withdrawal mint pricing, prior-fees/rewards accounting, both-legs-or-
  NULL, direct-leg composition (native SOL + allowlisted stables), settlement
  actualization at the $0.05 audit epsilon, `prism audit-pnl` identity.
- Stale position-read guard semantics, pending-close verification, reconcile
  chain-authority rule (chain can remove; third-party feeds add-only).

---

## 4. Engine seams to make venue-agnostic

### 4.1 Venue identity and capabilities (shipped in this PR)

`engine/venue.ts` introduces the pure registry:

- `VenueId`: `meteora-dlmm`, `meteora-damm-v2`, `raydium-amm-v4`,
  `raydium-cpmm`, `raydium-clmm`, `orca-whirlpool`.
- `VenueCapabilities`: `programId`, `pricingModel` (`bins` /
  `concentrated-ticks` / `constant-product`), `positionModel`
  (`position-account` / `position-nft` / `fungible-lp`), `feeAccounting`
  (`claimable-fees` / `embedded-in-lp`), `ranged`, `atomicRebalance`,
  `supportsLockOrVesting`, `hasClaimableRewards`, `hasBinUtilization`,
  `safetySource` (`meteora-datapi` / `onchain-and-token-risk-only`).
- `venueById(id)` and `venueByProgramId(programId)`; unknown program IDs
  return `null` and must fail closed (never default to DLMM).

Tests (`bench/venue.test.ts`) pin six venues, unique program IDs, fail-closed
unknown resolution, DLMM-only capabilities, embedded-fee LP-token venues, and
DAMM v2 lock exposure. Nothing imports the registry in runtime code yet.

### 4.2 Adapter and service interfaces

Split the current `AdapterApi` into:

1. **Wallet/execution layer (venue-agnostic, existing):** wallet balance,
   holdings, SOL balance, token prices/decimals, mint authorities, swaps
   (quote/prepare/simulate/submit), swap status/output, blacklist/token-risk
   reads, tx submission/confirmation, budget and reserve checks.
2. **Venue router:** resolves a pool address (and persisted `venue`) to a
   `VenueAdapter`; unknown venue → fail closed, no fallback to DLMM.
3. **`VenueAdapter` (per venue, proposed):**

```ts
interface VenueReads {
  getPool(poolAddress: string): Effect<VenuePool, Error>;
  getPoolLiquidityState(poolAddress: string): Effect<LiquidityState, Error>;
  listWalletPositions(wallet: string): Effect<ReadonlyArray<WalletPositionRef>, Error>;
  readPosition(ref: WalletPositionRef): Effect<PositionRead, Error>;
  getPositionValueUsd(ref: WalletPositionRef): Effect<number | null, never>;
  getClaimableFeesUsd?(ref: WalletPositionRef): Effect<number | null, Error>;
  getClaimableRewardsUsd?(ref: WalletPositionRef): Effect<number | null, Error>;
}
interface VenueActions {
  enterPosition(req: EnterPositionRequest): Effect<EnterResult, Error>;
  exitPosition(req: ExitPositionRequest): Effect<ExitResult, Error>;
  rebalancePosition?(req: RebalanceRequest): Effect<RebalanceResult, Error>;
  claimFees?(ref: WalletPositionRef): Effect<ClaimResult, Error>;
  claimRewards?(ref: WalletPositionRef): Effect<ClaimResult, Error>;
  convertClaimedFees?(...): ...;
}
```

Key shapes (proposed, not implemented):

```ts
type LiquidityState =
  | { kind: "bins"; binArray: BinArray; activeBinId: number; binStep: number }
  | { kind: "ticks"; currentTick: number; sqrtPriceX64: bigint; tickSpacing: number;
      activeLiquidity: bigint; feeTierPpm: number; adaptiveFee: boolean }
  | { kind: "constant-product"; reserveXAtomic: bigint; reserveYAtomic: bigint;
      lpSupplyAtomic: bigint; feeConfig: { ... }; status?: number; locked?: boolean }
  | { kind: "unknown"; reason: string };

type WalletPositionRef =
  | { kind: "position-account"; venue: VenueId; poolAddress: string; positionPubKey: string }
  | { kind: "position-nft"; venue: VenueId; poolAddress: string;
      positionPubKey: string; nftMint: string; nftTokenAccount: string }
  | { kind: "fungible-lp"; venue: VenueId; poolAddress: string;
      lpMint: string; tokenAccount: string; positionId: string };
```

- `VenuePool` must carry explicit `venue`, token mints/decimals/symbols, real
  TVL/volume/fees with provenance, per-token prices when available, and real
  fee rate. It must not fabricate `binStep`/`activeBinId` for non-bin venues.
- `PositionRead` returns principal atomics per mint, pending fees/rewards per
  mint, `inRange | null` (null for constant-product where "range" is
  meaningless), lock/vesting state, and whether the read is complete/priced.
- Optional methods encode capability: absence is a hard "unsupported" (e.g.
  no `rebalancePosition` for non-DLMM until designed), never a silent no-op.
- Transaction builders live in per-venue adapters wrapping official SDKs;
  shared execution code owns signing, simulation/preflight, program-ID
  allowlist checks against the registry, compute budget, slippage bounds, and
  post-tx wallet-delta measurement. Never sign an instruction whose program ID
  is not the canonical registry value.
- `AdapterApi.enterPosition` currently takes `lowerBinId`/`upperBinId` and
  `RebalanceParams` is bin-ID typed; generalise the request to a venue-shaped
  range (`{ kind: "bins", lowerBinId, upperBinId }` vs
  `{ kind: "ticks", lowerTick, upperTick }` vs `{ kind: "none" }`). Keep
  `positionMode`, strategy shape, and single-sided options but have venues
  reject unsupported shapes fail-closed.

### 4.3 Pool and scan model, discovery, market gate

- Persist `venue` on pools/snapshots/positions. Existing rows default to
  `meteora-dlmm`; the router must require an explicit/derived venue, never
  infer it from shape.
- Replace `getBinArray` usage in the decision loop with a discriminated
  `LiquidityState` read. Preserve the current fail-closed rule: unknown
  reserves/metrics set `known = false` and skip their gates; never substitute
  defaults (no `binStep = 0`, no utilization `1.0`).
- **Discovery:** introduce venue-specific universe providers normalised to one
  `DiscoveredPool` with `venue`, fee-rate metadata, and provenance:
  - Meteora DLMM Data API (existing) + DAMM v2 Data API;
  - Raydium API v3 (`/pools/info/list-v2` cursor pagination, `/pools/info/ids`
    for exact pool lookups; check the `success` envelope; data is 1–5 min
    stale);
  - Orca API v2 pools (`minTvl`, `hasWarning`, `stats=24h,7d`, blocked flag).
  Discovery safety metadata is optional and venue-dependent: missing
  `verified`/`freezeDisabled`/holders/blacklist fields must mark the pool
  unknown and force the full per-pool safety screen before scan/entry, not
  fail open into admission. Better: new venues begin **watchlist-only**;
  auto-discovery admission per venue requires a separate gate review.
- **Market gate:** config becomes venue-aware:
  - `binStep` bounds apply only to `pricingModel === "bins"`. Other venues
    must not receive synthetic `binStep` values to pass/fail. Raydium/Orca
    fee tiers, Orca tick spacing/adaptive fee, and DAMM v2 dynamic fee
    parameters are separate admission criteria.
  - `fee APR` uses the venue API's measured fees when trustworthy, with
    provenance recorded per source (see §4.5). Do not relabel Raydium/Orca
    API stats as `"datapi"`: `hasMeasuredFees` is currently datapi-only and
    drives real fee gates. New provenance tags need their own verification and
    tests before they can gate ENTER.
  - Pair dedupe keys must include venue and the venue's fee/range variant (fee
    tier / tick spacing / bin step), not assume bin step covers it.
  - Runner preset (`MARKET_SCAN_RUNNER_*`, 30m fee/TVL, min bin step) is
    DLMM-specific; keep it off for non-DLMM venues until an equivalent
    measured rule is designed and tested.

### 4.4 Position record and persistence

- Migration adds `venue` (default `meteora-dlmm` for legacy rows) and a
  venue-neutral position descriptor while keeping existing bin columns for
  DLMM. Proposed fields: `position_kind`, `nft_mint`, `nft_token_account`,
  `lp_mint`, `lower_tick`, `upper_tick`, `tick_spacing`, `liquidity_atomic`
  (string), `locked_liquidity_atomic`/`vesting_json` (DAMM v2), and
  venue-range anchors in price/tick domain rather than fake bin IDs.
- Position identity rules per venue:
  - DLMM: unchanged (`positionPubKey`; paper `paper-<pool>-<uuid>`).
  - NFT venues (Raydium CLMM, Orca Whirlpool, DAMM v2): key on the position
    NFT mint or position account pubkey, whichever is stable across
    increase/decrease/claim; keep the other in columns/metadata. Two positions
    in one pool remain distinct rows.
  - Fungible LP venues (Raydium AMM v4/CPMM): no per-position on-chain key.
    Key one aggregate row per `(venue, pool, wallet)` with deterministic id
    (e.g. `lp-<venue>-<pool>`), storing LP amount in atomic units. Multiple
    lots cannot be separated on-chain — define cost-basis policy explicitly
    (one aggregate basis; external-adoption rows keep basis unknown / NULL
    realized until operator-attributed policy exists). Do not silently merge
    an adopted LP balance with a Prism-entered row's basis.
- `reconcilePositions` must iterate venue adapters and match by venue-scoped
  identity (`venue + positionPubKey` or LP deterministic id). The Data API
  fallback stays add-only and venue-specific. A chain failure on one venue
  must not close/replace rows of another venue; per-venue reconcile failure
  handling needs to be explicit (currently a global on-chain failure returns
  unresolved).
- `position_events` metadata carries `venue` and venue reference; `settlement_jobs`
  is already token-mint based and can remain venue-agnostic, with optional
  `venue` provenance.
- `tx-history-reconcile` decodes DLMM instructions only: gate it to DLMM rows
  and add per-venue decoders later (or mark venue rows unsupported). Never
  run a DLMM decoder over other programs' transactions.
- Explorer / `datapi-position-service` are DLMM-specific; keep them scoped to
  DLMM until per-venue readers exist.

### 4.5 Metrics and strategy gates

`StrategyApi` must dispatch on `LiquidityState`/venue capabilities:

- **Fee/IL ratio and IL model:** the full-range constant-product IL fraction
  is already mathematically applicable to constant-product venues with
  concentration = 1. For DLMM the bin concentration multiplier applies; for
  tick CLMM/Whirlpool compute concentration from in-range active liquidity /
  position width in price domain (or mark the ratio unknown until implemented).
  The unknown-drift fallback `binStep` proxy is DLMM-only; for other venues,
  use measured price drift only when the snapshot window spans enough time
  (`snapshotPriceDrift` already enforces a 1h minimum; `windowPriceChangePct`
  also exists). If drift is unknown, fail closed (mark fee/IL unknown and
  skip the gate) rather than inventing a drift proxy from a fake binStep.
- **Bin utilization:** meaningful only for `hasBinUtilization`. For
  non-bin venues set `binUtilizationKnown = false` and skip the pre-filter
  utilization gate; never set `binUtilization = 1` (fabricated pass) or `0`
  (fabricated fail). For tick venues, if a utilization-like concentration
  metric is added later, it gets its own typed field and test coverage.
- **Drift/momentum gates:** `netDriftBins`, `dipOffsetBinsForPct`,
  `maxNegativeDriftBins` (-8 bins runner floor), falling-knife `windowPriceChangePct`
  and reshape anchor drift are bin/price-domain specific. Make the canonical
  cross-venue drift unit percent price change over a window; convert tick/bin
  drift where exact; keep runner/launch lanes DLMM-only (or opt-in per venue
  only after separate evidence) so their bin semantics are never applied to
  non-bin pools.
- **Range/rebalance/strategy shape:** `ranged` venues only for range
  selection (`recommendBinRange` vs tick lower/upper computation in tick
  spacing multiples); constant-product venues have no range, no OOR, no
  rebalance. `EntryStrategySpec` (`spot`/`curve`/`bidask`) is a DLMM deposit
  distribution; tick venues use range bounds only, constant-product ignores
  shape. `REBALANCE` must be rejected fail-closed when the venue lacks
  `atomicRebalance` (or when no safe close+reopen lifecycle is defined).
- **Fee capture / expected profit:** `activeShareEstimate`,
  `expectedNetProfitUsd`, `runnerNetAprPct` take `rangeHalfWidthBins`/
  `binStep`. Generalise to a venue input (range width as fraction of price /
  tick range for ranged venues; share = size/TVL for constant-product; for
  tick venues use active liquidity shares when available). Unknown →
  unmeasurable (fail closed as today's gate does on null inputs).
- **Paper fee accrual & marks:**
  - Constant-product: LP share = LP amount / pool `lp_supply` (or vault-share
    math consistent with withdrawal quote); mark = share × (reserveX ×
    priceX + reserveY × priceY) using on-chain reserves and live mint prices.
    **Fees are already inside that mark** — paper accrual must not also book
    `cumulativeFeesClaimedUsd` (or the mark must be computed ex-fee, which is
    generally not possible on-chain). Pick one fee-accounting mode and encode
    it; see §4.7.
  - Tick venues: mark = principal token amounts from current sqrt price +
    range liquidity, priced by mints (pending fees separate, as DLMM); paper
    fee accrual = in-range liquidity share × measured pool fees, fail-closed
    when tick liquidity or fees are unmeasured.
  - `paperClmmMarkUsd` and `resolvePaperAccrualShare` are bin-based; add
    venue-specific mark/accrual functions rather than passing synthetic bins.

### 4.6 Risk gates, stale-read, loss cap, exits

- `evaluateRisk` gates are mostly venue-agnostic, but gate 7 (REBALANCE range)
  must accept the venue range type and reject unsupported venues; agent
  proposals must use the same venue range validation.
- **Stale-read guard:** keep `StalePositionReadTracker` keyed by position id.
  Every venue's `getPositionValueUsd` must return `null` on any failed/unpriced
  read (never 0/last mark) and version its cache/invalidation per venue.
  `refreshPositionValue` currently requires `pos.positionPubKey != null` to
  read the live mark and record chain outcomes; LP-token positions have no
  pubkey, so the stale tracker must key off a generic position reference or
  `positionId` for LP-token rows too — otherwise a broken LP read would silently
  fall back to a blind HODL mark without stale tracking.
- For LP-token reads, the chain read combines pool reserves/supply and token
  prices; failure of either must count as a failed read for staleness and
  suppress mark-dependent exits/adds exactly like DLMM.
- **Loss cap / trailing stop / IL dominance:** formulas use
  `currentValueUsd + cumulativeFeesClaimedUsd + cumulativeRewardsClaimedUsd −
  depositedUsd`. They are valid across venues only if fee accounting is
  consistent (embedded fees never also booked as claims). Ensure
  `valueMarkKnown` semantics hold per venue.
- **Exit/close safety:** pending-close verification and phantom-row guard stay
  mandatory. For DAMM v2 locked/vesting positions, an EXIT can be blocked by
  chain state: surface `exit_blocked`/locked reason, keep the row open (do not
  book realized), do not loop failing transactions, and do not enter such
  positions by default. For Raydium CLMM close (two tx) or Whirlpool close,
  partial failure leaves a live position; reconcile must resolve from chain.
- **Lanes:** launch/hot-window/fallen-angel/runner lanes carry DLMM-specific
  bin drift, dip ladder, single-sided below-market, reshape and TP-ladder
  assumptions. Keep them DLMM-only initially; non-DLMM venues enter through
  the normal lane only (or a new capability-gated lane designed later).
- **Entry single-sided:** `forceSingleSided` below-market band is
  DLMM-specific; constant-product deposits follow pool ratio and tick venues
  need token amounts per range. Reject unsupported shapes fail-closed; keep
  `EXIT_IMPACT` probe and wallet reserve gates venue-agnostic.
- **Token safety:** non-Meteora venues lack Data API blacklist/verified/freeze
  metadata. Per-pool safety screening must use on-chain mint/freeze
  authorities + `blacklist.checkPool` + Jupiter/GoPlus token-risk overlay;
  unknown stays fail-closed (same policy as existing `FREEZE_SMART_SCREENING`
  / token-risk gates), and discovery pre-filter never replaces per-pool screen.

### 4.7 PnL, settlement, direct-leg proceeds, formal invariants

- **Entry overhead:** every venue's `enterPosition` measures the wallet delta
  beyond the deposit (token account/NFT/position/ATA rent, wrap rent, tx fee,
  prep swap costs). For NFT venues include NFT mint account/metadata rent if
  paid; return `null` if unmeasured. Never fabricate 0.
- **Exit withdrawal:** `exitPosition` returns authoritative on-chain pool
  mints (`tokenXMint`/`tokenYMint`), withdrawn principal + swept pending fees
  atomics, mint-based USD priced all-or-nothing (`null` if any leg
  unpriceable), gross and net-of-overhead USD, `directLegProceedsUsd` composed
  of native SOL delta (unwrap + rent refund − tx fee) and allowlisted
  stablecoin legs, and swept rewards. For CPMM/AMM v4, the LP burn returns
  principal + embedded fees in the same atomics: record them as withdrawn
  value only, with no separate fee claim credit (prior fees remain whatever
  was actually claimed — normally 0). For tick venues, collect fees at exit
  sweep semantics (`exit_sweep` credited after realized) like DLMM. For
  DAMM v2, close batch may claim fees/rewards + remove unlocked liquidity +
  close; if any liquidity remains locked, the batch is not a full close.
- **Settlement jobs / direct legs:** token-mint job creation already works for
  any withdrawn non-SOL/non-stable mint. Verify per venue:
  - NATIVE SOL vs wSOL: an unwrapped native SOL delta is direct leg; a wSOL
    token withdrawal left as wSOL is an SPL leg (wallet holdings count wSOL
    separately; decide explicitly whether to unwrap in close tx or sell/keep
    as wSOL via settlement). Do not double count native SOL delta and wSOL
    token balance.
  - Stablecoin legs are direct proceeds; non-stable legs become Jupiter
    settlement jobs into SOL; both-legs-or-NULL still requires every
    positive-intent job to confirm with positive output and each direct
    component priced.
  - LP-token venue close returns both tokens in one tx (no NFT close); the
    same direct-leg composition applies.
- **Audit identity:** `deriveRealizedUsd`, `auditRow`, and settlement
  actualization remain unchanged mathematically; add venue fixtures proving
  embedded-fee closes and tick/DAMM closes pass `prism audit-pnl` with zero
  drift and that an embedded-fee double-credit is flagged as drift.
- **Formal laws to add (with negative controls):**
  - Keep every existing `Ledger.tla` config and Lean law green unchanged.
  - Extend `Ledger.tla` (or add a focused `VenueLedger.tla`) with a
    fee-accounting mode: for embedded-fee positions, credited `priorFees`
    exclude embedded accrual; a defective config that adds embedded fees on top
    of withdrawal must fail (negative control).
  - Add a lock/vesting exit model (DAMM v2): a partially-removed or locked
    position is never marked closed/realized until full liquidity is removed
    and confirmed; a buggy config that books closed on partial exit must fail.
  - Lean kernels/laws: capability fail-closed (unknown venue cannot
    enter/rebalance; non-ranged cannot select range), embedded-fee no-claim-
    credit, locked-position not-closed, unknown-metric gates skipped, plus
    tick/LP share math bounds (floor/rounding never exceeds withdrawable
    principal; zero supply rejects). Add matching negative-control TLA configs
    for any new temporal model.
  - Add replay/decision parity tests for DLMM before/after seam refactor
    (golden decision outputs unchanged).

### 4.8 Testing, fuzzing, artifacts

- **Unit/property/fuzz (vitest, `fast-check` already a devDependency):**
  - Pure tick math (price↔tick, sqrtPriceX64, token amounts for range),
    liquidity↔token amounts, LP share math with bigint integer division
    (floor rounding, zero supply, dust, rounding never overstates
    withdrawable); property tests on random ranges/prices.
  - Decoders for RPC/API/SDK payloads: malformed/missing fields → explicit
    unknown/null (fail-closed), never NaN/0 fallback; fuzz JSON/account bytes.
  - Venue capability gating: unknown venue/unsupported method rejects;
    no synthetic `binStep`/utilization/drift.
  - Fee accounting: embedded-fee venue never credits claim fees; claimable-fee
    venue never folds pending fees into principal mark; both legs-or-NULL and
    direct-leg composition under missing/unpriceable legs.
- **E2E tests:** per repo convention, drive the real engine/CLI with fixture
  adapters or mocked SDK transports and produce a repeatable artifact under
  `bench/tmp-e2e/` (e.g., a JSON lifecycle transcript: enter → mark → claim →
  exit → settlement). Include `prism audit-pnl` output in the E2E artifact.
- **Live smoke (post-milestone, operator-gated):** read-only mainnet snapshots
  committed as fixtures (pool state, position accounts, tick arrays, API
  payloads); live tiny trades only after simulation and paper gates.
- **Formal gates:** `bun run verify` (includes Lean `lake build`, full vitest,
  every fixed TLA config passes and every buggy negative control fails).

---

## 5. Risky assumptions (explicit)

1. **"All venues have totalX/totalY or a position account."** False. Only DLMM
   exposes `totalXAmount`/`totalYAmount` on a position account. Raydium
   CLMM/Whirlpool need tick/liquidity math; CPMM/AMM v4 need LP share ×
   reserves; DAMM v2 needs liquidity math/withdraw quote. The mark read must be
   per venue and fail to null when inputs are missing.
2. **"Removing liquidity is always a full close."** False for DAMM v2 (locked,
   vesting, permanent-locked liquidity; partial `removeAllLiquidity` leaves the
   position open) and Raydium CLMM (two-step close; frozen restricted-issuer
   NFT; must include pool account to thaw/burn).
3. **"Fees are separate from principal everywhere."** False for Raydium
   AMM v4/CPMM: fees are embedded in LP token redemption value. Adding
   `cumulativeFeesClaimedUsd` or paper accrual on top of an embedded-fee mark
   double counts PnL/trailing equity and breaks the audit identity.
4. **"Bin fields can be synthesized."** Setting `binStep = 0`, utilization
   `1.0`, or bin drift from a non-bin venue would corrupt fee/IL, pre-filter,
   runner drift, and range gates. Unknown metrics must skip gates, and
   unsupported gates must be structurally absent for venues that lack the
   concept.
5. **"Meteora Data API provenance/safety covers other venues."** None of the
   Raydium/Orca/DAMM endpoints provide Meteora's measured-fee plus
   `is_blacklisted`/verified/freeze payload, and their APIs can be stale
   (Raydium docs: 1–5 min; 60 s cache). Do not tag their stats as `"datapi"`
   or treat absent safety fields as verified/freeze-disabled. Missing safety
   data must route through on-chain + token-risk screening, not pass silently.
6. **"A wallet LP balance equals one position with a known cost basis."** For
   fungible LP tokens there is no per-lot on-chain identity; balances merge
   across entries and external transfers. Adopted/external LP rows must keep
   basis unknown (realized NULL) and reconcile must not conflate an adopted
   balance with a Prism-entered row. `positionPubKey`-keyed code must not run
   on LP rows.
7. **"Price/decimals/ordering match DLMM."** Pool mints are ordered per venue
   (token0/token1, tokenA/tokenB, mintA/mintB vs DLMM tokenX/tokenY);
   `currentPrice` conventions and token decimals differ. Normalize explicitly
   to canonical X/Y per pool metadata; price scale/decimals bugs silently
   invent PnL. Token-2022 transfer fees reduce received output vs nominal burn
   amount — measure wallet deltas, never nominal arithmetic.
8. **"Rebalance is available/atomic everywhere."** Only DLMM preserves
   position identity with an atomic rebalance. Close+reopen changes identity,
   pays rent twice, creates an exposure gap, and needs entry accounting
   semantics (new position row / preserved basis policy). Fail closed until
   designed.
9. **"Entry overhead is the deposit."** Every venue adds rent/fees (NFT mint +
   token account/metadata, position account, ATA creation, wSOL wrap, prep
   swaps). Like-measured both sides remains mandatory; missing overhead must
   stay NULL / realized NULL, never fabricated 0.
10. **"wSOL and native SOL are interchangeable."** Close transactions may
    return wSOL or native SOL depending on SDK/venue. Native SOL delta and
    wSOL token withdrawals are distinct accounting legs; unwrap policy must be
    explicit so direct-leg proceeds and settlement jobs never double count or
    omit the SOL leg.
11. **"Quote math is exact at boundaries."** Tick rounding, integer sqrt, LP
    share floor division, slippage minima, and token decimals can leave dust.
    Bounds must fail closed (never overstate withdrawable/mark); slippage
    minima and simulation/preflight are mandatory.
12. **"Existing gates still mean the same thing on a new venue."** Bin
    utilization, negative bin drift, OOR cooldown, range width, dip ladder,
    single-sided below-market fills, and paper bin accrual are DLMM concepts.
    Applying them with fake inputs is worse than skipping/failing closed.

---

## 6. Dependencies and SDK/API check

Repo baseline (v0.4.8): `@solana/web3.js ^1.99.0`, `@solana/spl-token ^0.4.15`,
`@coral-xyz/anchor 0.31.0`, `@meteora-ag/dlmm ^1.9.14`, Effect 4, Zod, Bun
1.4.5; `bn.js` is already present transitively (`5.2.5`). None of the new venue
SDKs are installed, and this PR adds none.

| Venue | Official SDK / API (research as of 2026-12-15) | Compatibility notes / decision |
| --- | --- | --- |
| Raydium AMM v4 / CPMM / CLMM | `@raydium-io/raydium-sdk-v2` — docs pin `0.2.64-alpha` (pre-1.0; type surface evolves across releases); REST API v3 `https://api-v3.raydium.io`; program IDs from Raydium `reference/program-addresses` | Pre-1.0 alpha → pin exact version, wrap behind adapter, pin fixtures; uses web3.js v1/Anchor (matches repo); CLMM collect via `DecreaseLiquidityV2(liquidity=0)`, no standalone collect; CPMM `lp_supply` internal field; AMM v4 legacy pool creation; test `success` envelope + cached/stale data |
| Raydium REST API v3 | `/pools/info/ids`, `/pools/info/list-v2` (cursor pagination) | Responses are 1–5 min stale by design; cached 60–90 s; use for discovery/stats only, with provenance; on-chain reads are authoritative for positions/reserves/execution |
| Orca Whirlpool | `@orca-so/whirlpools` (new, `@solana/kit`) or legacy `@orca-so/whirlpools-sdk` (web3.js v1); REST API v2 `https://api.orca.so/v2/solana/pools` | Repo is web3.js v1 → legacy SDK first; avoid dual Solana stack; new SDK option only if a future migration is intentional; respect warning/blocked flags; program ID `whirLb...` |
| Meteora DAMM v2 | `@meteora-ag/cp-amm-sdk` (npm 1.5.1 at research time; Anchor + web3.js v1); DAMM v2 Data API `https://damm-v2.datapi.meteora.ag/pools` | Aligns with existing Anchor/web3.js v1, but verify peer/Anchor 0.31.0 compatibility and `bn.js` duplication before adding; lock/vesting accounts required for exit checks; program ID `cpamdp...` |

Guardrails for adding a dependency later:

- One venue SDK per milestone; add only when its read-only milestone starts.
  Keep SDK imports inside venue adapter modules (engine boundary rules:
  engine must not import cli/ops/bench).
- Pin exact versions in `package.json`; inspect license (MIT/Apache) and
  transitive native/telemetry behavior; confirm Bun compile/tsdown binary size
  and CI runtime; document program IDs from official source-of-truth pages and
  assert them in tests.
- Prefer SDK read/builders + on-chain verification over trusting SDK-provided
  USD/PnL numbers; do not let SDK convenience methods auto-sign or auto-send
  transactions.
- No dependency is added in this PR. Shipped code (`engine/venue.ts`) has zero
  imports and is fully covered by `bench/venue.test.ts`.

---

## 7. Phased milestones and go/no-go

Every milestone is opt-in and independently revertable; no milestone may
weaken existing DLMM behavior or safety floors. No live venue execution ships
until M4 criteria are met.

### M0 — Contract and triage (this PR)

- **Scope:** this ADR + `engine/venue.ts` capability/program-ID registry +
  `bench/venue.test.ts`. No runtime wiring, no dependency, no config/threshold
  change.
- **Verify:** `bun run lint`, `bun run format:check`, targeted/full vitest,
  `bun run docs:audit` (design-plan docs are inventoried); program IDs
  cross-checked against official docs (Raydium program-addresses, Orca
  protocol constants, Meteora DAMM v2 deployments).
- **Go/no-go:** tests and lint green; registry unknown program ID returns
  null; no runtime import; existing behavior byte-for-byte unchanged.

### M1 — Read-only multi-venue inspector (smallest end-to-end wedge)

- **Scope:** classify a pool by program ID (`venue.ts`) then read-only fetch
  and report pool state, mints/decimals, reserves/supply or tick/liquidity
  state, fee config, TVL/volume/fees with provenance, and a valuation/mark
  preview for **Raydium CPMM first** (answers the RBLX-SOL question and proves
  constant-product state math) and **Orca Whirlpool second** (proves tick math
  and position-NFT reads). No wallet key, no signing, no tx, no discovery
  admission, no DB writes to positions. Start as an internal module/script or
  read-only CLI proposal only after review.
- **Required before merge:** fixture-based tests from committed mainnet
  read-only snapshots for pool/account/API payloads; missing fields/hostile
  payload fuzz tests → explicit unknown, never fabricated zero/NaN; property
  tests for LP share and tick amounts (bigint floor, bounds); no signer/tx code
  in the diff.
- **Go/no-go:** read-only results on at least 3 live pools per venue reconcile
  with official API/on-chain quotes within a documented tolerance (or render
  unknown when inputs are missing); the RBLX-SOL pool is classified and its
  venue mechanics reported; zero transactions; no DLMM code path changed. If
  fee/safety data is missing for a pool, the report says unknown — not clean.

### M2 — Venue-aware domain seams (no new live execution)

- **Scope:** add venue tag + persisted venue columns; introduce
  `LiquidityState`/`WalletPositionRef` discriminated unions and a venue router
  with the DLMM adapter delegating to the existing implementation (behavior
  unchanged); refactor `DLMMStrategy`/gates behind capability checks with
  fail-closed defaults for unknown venues; add per-venue identity rules and
  migrations; keep new venues disabled/read-only.
- **Required before merge:** DLMM parity tests (existing vitest + golden
  replay/decision snapshots unchanged); tests that unknown venue rejects,
  non-DLMM cannot REBALANCE, bin metrics skipped (not fabricated), token
  safety fails closed without Meteora Data API fields; Lean laws and TLA
  models updated with new negative controls (embedded-fee double count,
  lock/partial close); full `bun run verify`.
- **Go/no-go:** `bun run verify` green including Lean and every TLA fixed-pass
  / buggy-fail config; no new live venue enabled by default; no drift in DLMM
  decisions/ledger on fixtures.

### M3 — Paper trading for first ranged venue (Orca Whirlpool)

- **Scope:** opt-in config admitting a small allowlist of Orca pools into the
  paper loop: tick-based pool marks, in-range/OOR evaluation, paper fee accrual
  from in-range liquidity share (or explicit unknown when unmeasured), paper
  enter/exit, stale-mark guard, loss cap/trailing stop behavior, audit and
  events. No tx construction/signing; no auto-discovery admission; no launch/
  runner/hot-window lanes.
- **Required before merge:** E2E paper lifecycle test + artifact
  (`bench/tmp-e2e/…json`) covering enter → mark → OOR → accrual → exit with
  `prism audit-pnl` clean; unit/property/fuzz tick math and payload decoders;
  replay/paper tests showing unknown gates skipped and no fabricated values;
  live read-only shadow run for at least 7 days across 3–5 whitelisted pools
  (operator-run, logged) with mark vs quote checks in in-range, near-edge, and
  OOR regimes.
- **Go/no-go:** zero audit drift on paper closes; marks reconcile to
  withdraw quotes within documented tolerance in all three regimes; unknown
  metrics never drive enters/exits; no gate regression; paper decisions make
  economic sense (no trading on fabricated fee/IL or utilization). If fee data
  is unmeasured most cycles or mark error is material, stop and fix before M4.

### M4 — Tiny live for first ranged venue (Orca Whirlpool)

- **Scope:** opt-in per-venue flag (proposed, not added in this PR),
  watchlist-only pools, tiny per-position and per-cycle caps (respect existing
  `MAX_ENTRY_SIZE_USD`, `MAX_OPEN_POSITIONS`, wallet reserve, exit-impact
  probe, min-ticket, drawdown/halt), normal lane only, no REBALANCE, no
  runner/launch, paper-first config flow. Live entry builds tx via official
  SDK with canonical program-ID assertion, simulation/preflight, slippage
  bounds; entry overhead measured; exit returns authoritative mints, both
  legs-or-NULL USD, direct-leg proceeds; close failure marks pending
  verification; reconcile reads position NFT ownership on-chain (third-party
  API add-only). Global per-venue kill/rollback switch.
- **Required before merge:** E2E tx-builder fixtures against SDK output with
  account/program assertions; simulated tx (devnet and/or mainnet
  simulation-only) artifacts; unit/integration tests for fee accounting,
  direct legs (SOL/wSOL/stable), stale-read, failed close/pending row,
  min-ticket/reserve/exit-impact gates; `bun run verify` green; Lean/TLA laws
  covering the new accounting paths.
- **Go/no-go:** first live round trips (at least 5 closed positions) show
  wallet-delta realized vs ledger within $0.05 audit epsilon with zero
  `prism audit-pnl` drift, measured overhead on every live close, no phantom/
  stale rows, bounded exit success, no safety-gate bypass; any replay/parity
  or ledger drift disables the venue immediately. Rollback = disable flag;
  positions remain trackable/closeable.

### M5 — Raydium CLMM as second ranged venue

- **Scope:** reuse M2–M4 seam; implement specific differences: collect via
  `DecreaseLiquidity(0)` reading pending atomics first; two-step close; NFT
  rent/overhead; restricted-issuer frozen NFT handling; SDK pre-1.0 pin;
  reward collect path separate from fee accounting.
- **Tests/gates:** same M1–M4 ladder; extra fixtures for collect-only,
  two-step close, frozen NFT close path (fixtures/simulation), failed second
  tx pending resolution, reward token accounting; paper shadow + tiny live
  criteria identical to M4.

### M6 — Passive LP-token lane: Raydium CPMM first, then Raydium AMM v4

- **Scope (fungible LP-token venues only):** add a `passive-lp` venue mode
  with explicit embedded-fee accounting (no claim credit; mark includes fees;
  fee APR display from pool fee history or clearly labeled NAV/fee estimate,
  never double counted), aggregate LP position identity/cost-basis policy, no
  range/OOR/rebalance/strategy shapes, paper accrual consistent with mark,
  safety screening from on-chain + token risk only. AMM v4 last (legacy pools,
  farm staking out of scope; verify LP supply semantics).
- **Go/no-go per venue:** separate paper shadow then tiny-live gates with the
  same ledger/mark/audit criteria; read-only triage includes pool status
  checks (`PoolState.status`, token transfer fees), `lp_supply` vs mint supply
  reconciliation.

### M7 — Meteora DAMM v2: NFT positions, claimable fees, lock/vesting exit risk

- **Scope (distinct from the passive LP-token lane):** DAMM v2 uses distinct
  position NFTs/position PDA identity (no aggregate LP-token identity), and
  fees/rewards are claimed separately via `claimPositionFee`/`claimReward`
  (claimable-fee accounting, not embedded-in-LP). Principal marks require
  `sqrtPrice`/liquidity math or the SDK withdraw quote. No range/OOR/rebalance/
  strategy shapes.
- **Lock/vesting semantics:** detect `unlockedLiquidity`, `vestedLiquidity`,
  `permanentLockedLiquidity`, and `VestingState`; `removeAllLiquidityAndClosePosition`
  throws for permanently locked positions or incomplete vesting;
  `removeAllLiquidity` removes only unlocked liquidity and leaves the position
  open; `closePosition` requires zero liquidity. A forced EXIT must discover
  this and must never pretend the position closed or book realized PnL when
  liquidity is trapped. Reject locked/vesting positions by default or require
  explicit operator opt-in (recommend reject).
- **Tests/gates:** separate paper shadow then tiny-live gates with the same
  ledger/mark/audit criteria as other venues; prove locked/partial-exit
  positions are never booked closed and never enterable by default. Safety
  screening comes from on-chain + token risk only.

---

## 8. Explicit safety warnings (do not chase launch spikes)

- **Do not loosen TVL, volume-authenticity, fee/IL, token-risk, mint/freeze
  authority, blacklist, holder/age/market-cap, min-ticket, wallet-reserve,
  exit-impact, drawdown, or rolling-halt floors** to admit newer/hotter
  Raydium/Orca/DAMM pools. The field record behind these gates (wash volume,
  freeze traps, rent-overhead ledger bug, stale-mark loss, hot-pool sell
  impact) is venue-independent; new venues inherit the same protection.
- **Missing data must fail closed.** If fee yield, volume authenticity,
  reserves, tick liquidity, token verification/freeze status, holder counts,
  or price legs are unavailable, the corresponding gate is skipped/blocked on
  the ENTER path and never synthesized (no invented `binStep`, `1.0`
  utilization, drift proxy, or `datapi` tag).
- **Do not widen `hasMeasuredFees`** to new API sources without proven
  measurement semantics and tests; modeled/derived fees must stay excluded
  from fee/IL, paper accrual, and rotation/runner EV math.
- **Do not bypass the stale-read guard, position loss cap, pending-close
  verification, or `prism audit-pnl`** for any new venue, and do not enable
  auto-discovery/live execution by default.
- **Do not auto-adopt external LP/NFT positions into trading without an
  explicit policy.** Wallet-held spam/dust LP tokens or NFTs are not Prism
  positions; adoption must respect the existing scan-set/policy and preserve
  unknown basis (realized NULL), never fabricate deposit/realized figures.
- **Stop-ship conditions:** any ledger drift, unmeasured entry overhead on a
  live close, unfilled `NULL` realized treated as zero, missing direct leg
  priced as $0, double-counted fee, locked/partial withdrawal booked as closed,
  or a safety screen accepting unknown as clean.

---

## 9. Open questions / decisions needed

1. **Passive full-range LP product decision:** Does the operator want Prism to
   hold passive CPMM/AMM v4 LP (RBLX-SOL style) at all, given the engine is
   built around active range management? If yes, a passive lane with embedded-
   fee accounting is required; if no, RBLX-SOL remains read-only context.
2. **RBLX-SOL venue triage:** confirm whether the observed pool is Raydium
   CPMM, AMM v4, or CLMM via the M1 classifier before prioritizing that exact
   pool.
3. **Fee accounting for embedded-fee venues:** confirm desired reporting of
   fee APR (NAV growth / pool fee history) without touching the audit identity
   or double counting.
4. **Orca SDK path:** legacy `@orca-so/whirlpools-sdk` (web3.js v1) first —
   confirm no appetite for a parallel `@solana/kit` stack.
5. **DAMM v2 lock policy:** reject locked/vesting positions on entry (safe
   default) vs allow with an explicit exit-block state.
6. **New-venue admission:** watchlist-only initially vs auto-discovery once a
   venue's stats/safety provenance is verified.
7. **Same safety floors:** confirm no per-venue threshold overrides; any future
   change is a separate evidence-backed config change, not bundled with venue
   enablement.

---

## References

Official docs consulted (2026-12-15):

- Raydium docs: TypeScript SDK (`@raydium-io/raydium-sdk-v2@0.2.64-alpha`
  pin), `https://docs.raydium.io/sdk-api/typescript-sdk`; Add/remove
  liquidity (`https://docs.raydium.io/user-flows/add-remove-liquidity`);
  CLMM instructions
  (`https://docs.raydium.io/products/clmm/instructions`); program addresses
  (`https://docs.raydium.io/reference/program-addresses`); CPMM accounts
  (`https://docs.raydium.io/products/cpmm/accounts`); API v3 overview and
  endpoints (`https://docs.raydium.io/api-reference/api-v3/overview`,
  `https://api-v3.raydium.io/docs/`).
- Orca docs: protocol constants/SDK packages/position lifecycle
  (`https://docs.orca.so/llms.txt`); monitor positions
  (`https://docs.orca.so/developers/sdks/positions/monitor-positions`);
  Whirlpools API (`https://docs.orca.so/api-reference/whirlpools`).
- Meteora docs: DAMM v2 TypeScript SDK getting started/reference/examples
  (`https://docs.meteora.ag/developer-guides/damm-v2/typescript-sdk/getting-started`,
  `https://docs.meteora.ag/developer-guides/damm-v2/typescript-sdk/reference`);
  npm `@meteora-ag/cp-amm-sdk`; DAMM v2 Data API
  (`https://damm-v2.datapi.meteora.ag/pools`).
- Repo files referenced in this ADR: `engine/venue.ts`, `bench/venue.test.ts`,
  `engine/services.ts`, `engine/types.ts`, `engine/adapter-service.ts`,
  `engine/strategy-service.ts`, `engine/fee-capture.ts`, `engine/market-gate.ts`,
  `engine/program.ts`, `engine/autonomous-runtime.ts`, `engine/pnl.ts`,
  `engine/pnl-audit.ts`, `engine/stale-position-read.ts`,
  `engine/position-loss-cap.ts`, `engine/db.ts`, `engine/db-service.ts`,
  `engine/tx-history-reconcile.ts`, `engine/explorer-service.ts`,
  `native/tla/Ledger.tla`, `native/lean/PrismFormal/Laws.lean`.
