# Raydium CLMM live-execution seam (M4, disabled by default)

A venue-agnostic live execution contract plus a Raydium CLMM adapter
implementation behind an injected SDK port. **Nothing here is wired into
the scan loop and no live Raydium execution can happen in this build:**
`RAYDIUM_LIVE_ENABLED` defaults to `false`, the production SDK port fails
closed (the SDK is not yet pinned as a dependency), and every action is
refused by the gate until an operator completes the enable checklist at
the bottom of this doc. Meteora DLMM remains the only live venue.

## Architecture

- **`engine/venue-execution.ts`** — the venue-agnostic contract
  (`VenueExecutionAdapter`): reads (`getPool`, `listWalletPositions`,
  `readPosition`, `getPositionValueUsd`, `getClaimableFeesUsd`), actions
  (`openPosition`, `increasePosition`, `decreasePosition`, `claimFees`,
  `closePosition`), and pure accounting helpers shared by every venue:
  both-legs-or-NULL withdrawal pricing (`priceWithdrawnUsd`),
  deposit-basis netting (`netWithdrawnAfterOverheadUsd`), realized PnL
  (`computeVenueRealizedUsd`), entry-overhead measurement from wallet
  deltas (`measureEntryOverheadUsd`), direct-leg composition
  (`composeDirectLegProceedsUsd`), and the fail-closed live gate
  (`evaluateVenueLiveGate`). `rebalancePosition` is optional in the
  contract: absence means unsupported (only DLMM has atomic rebalance).
- **`engine/raydium-clmm-live.ts`** — the Raydium CLMM adapter against
  `RaydiumClmmSdkPort`, a structural port whose method names mirror the
  official `@raydium-io/raydium-sdk-v2` CLMM surface (verified via
  Context7 against the SDK docs on 2026-12-15): `getPoolInfoFromRpc`,
  `getRpcClmmPoolInfo`, `fetchOwnerPositions` (SDK
  `getOwnerPositionInfo`), `openPositionFromBase`,
  `increasePositionFromBase`, `decreaseLiquidity`, `closePosition`.
  Amounts derivation (`computePositionAmounts`) stays SDK-side: the
  adapter never reimplements tick/liquidity math, and missing amounts
  price to NULL.
- **Why no SDK dependency yet:** `@raydium-io/raydium-sdk-v2` is pre-1.0
  alpha with a fast-moving type surface. Per the ADR guardrails, the pin
  lands in its own change with simulation/preflight and signing-ownership
  review; until then `createUnavailableRaydiumClmmSdkPort()` throws on
  every call, so even a misconfigured gate cannot reach the chain.

## Raydium CLMM semantics (no DLMM bin concepts)

- **Identity:** the position NFT. `personalPosition` PDA is the stable
  key (`VenuePositionRef.positionPubKey`); `nftMint` +
  `positionNftAccount` (the NFT's token account) identify the NFT.
  Multiple positions per pool stay distinct refs.
- **Range:** ticks validated against the pool's on-chain tick spacing
  (`validateVenueRange`); bin ranges and `none` are refused.
- **Claim:** there is no standalone collect. `claimFees` reads pending
  `tokenFeeOwedA/B` + rewards, then calls `decreaseLiquidity` with
  liquidity 0 (principal untouched); nothing-owed is an idempotent no-op
  with no transaction.
- **Close:** two-step — decrease ALL liquidity, then `closePosition`
  burns the NFT and refunds rent. A zero-liquidity position with owed
  fees or rewards first runs `decreaseLiquidity(0)` to sweep them before
  the burn; a zero-liquidity position with nothing owed takes the
  burn-only path. An unreadable position-liquidity or owed-balance atomic
  fails closed before any decrease/close/claim transaction (never coerced to
  zero). If the decrease lands but the NFT close fails, the
  adapter throws a partial-close error naming the landed decrease tx; the
  position stays open at zero liquidity for reconcile.
- **Reconcile:** `listWalletPositions` returns the chain-authoritative
  NFT ref set for the wallet; callers match rows by
  `(venue, personalPosition)` and chain absence closes rows (same rule as
  DLMM reconcile). Third-party feeds remain add-only.
- **Exit accounting:** withdrawn atomics = principal amounts at the
  current sqrt price + swept pending fees, measured pre-close; both legs
  price all-or-nothing; net-of-overhead and realized stay NULL unless
  the entry overhead was like-measured. Direct-leg proceeds = native-SOL
  delta across the close plus each allowlisted-stablecoin withdrawn leg,
  counted once; any unpriceable component nulls the total (unknown pool
  metadata is an unknown component, never a native-SOL-only total).
  Pricing failures never block or discard a landed close/claim: the
  adapter catches rejected price/decimals lookups and still returns the
  landed tx signatures and atomic amounts with the affected USD fields
  null.

## Safety gates (unchanged, inherited)

Live actions require ALL of: `RAYDIUM_LIVE_ENABLED=true`,
`PAPER_TRADING=false`, a wallet key, and an injected execution port
(`raydiumLiveGateFromConfig`). The venue protocol registry
(`engine/venues/registry.ts`) marks `raydium-clmm` `paper-only` and fails
closed, so resolved config validation force-disables `RAYDIUM_LIVE_ENABLED`
even before the adapter gate runs. Reads are deliberately ungated (read-only
inspector surface). Wiring the adapter into the engine scan loop
(`engine/cycle/`, a follow-up, checklist below) must keep every existing gate in force for Raydium
pools: token safety (blacklist fail-closed, freeze + stablecoin
allowlist, Jupiter/GoPlus token-risk overlay, renounced mint authority —
Raydium carries no Meteora Data API safety payload, so missing metadata
is unknown, never clean), TVL/volume-authenticity floors, min-ticket,
wallet reserve, exit-impact probe, stale-read guard, drawdown/rolling
halt, and settlement actualization. No threshold is loosened by this
seam; unknown venue metrics fail closed (skip ENTER, never fabricate).

## Formal verification

- **Lean** (`native/lean/PrismFormal/Kernels.lean` / `Laws.lean` /
  `Main.lean`): `raydium_live_runs` (all-preconditions gate),
  `raydium_close_after_decrease` (close sequenced after decrease), 10
  `raydium_live_*` / `raydium_close_*` laws; parity vs the real TS gate
  and adapter sequencing in `bench/lean-parity.test.ts`.
- **TLA+** (`native/tla/RaydiumLive.tla`, registered in
  `scripts/tla-verify.sh`): `RaydiumLiveFixed` +
  `RaydiumLiveUnpricedFixed` pass (`NoActionWithoutGate`,
  `CloseOnlyAfterDecrease`, `RealizedOnlyWhenPriced`); negative controls
  `RaydiumLiveGateBuggy`, `RaydiumLiveCloseBuggy`,
  `RaydiumLiveUnpricedBuggy` each violate exactly their invariant.
- Project check skill: `.opencode/skills/verify-raydium-live/SKILL.md`.

## Tests

- `bench/raydium-clmm-live.test.ts` — gate matrix + fuzz, fail-before-port
  refusal per precondition, read mapping, enter validation (range/spacing/
  program/slippage), increase/decrease bounds, collect-at-zero claim,
  close sequencing + both-legs-or-NULL + direct-leg composition, partial
  close, unavailable-port fail-closed, pricing/overhead fuzz properties.
- `bench/raydium-clmm-live-e2e.test.ts` — full lifecycle against the
  deterministic fake port (`bench/raydium-clmm-fake.ts`) writing a
  transcript artifact (`bench/tmp-raydium-live/transcript.json`, asserted
  then cleaned): enter → mark → increase → collect → close with the
  realized identity re-derived from the artifact; default-off refusal
  with zero port calls.
- No test uses a wallet key, network write, or SDK signing path.

## Approval-required live-enable checklist (no step done here)

1. **Paper evidence review:** Raydium paper-lane cohort (closes, PF,
   drawdown) reviewed by the operator; promotion criteria recorded.
2. **SDK pin:** add `@raydium-io/raydium-sdk-v2` exact-pinned; audit
   license/transitives; committed mainnet read fixtures; program-ID
   allowlist asserts (`CAMMCzo5YL8w4VFF8KVHrK22GGUsp5VTaW7grrKgrWqK`).
3. **Production port:** wrap the SDK behind `RaydiumClmmSdkPort` with
   simulation/preflight before every send, canonical program-ID checks
   on every instruction, explicit slippage minima from caller floors,
   and signing only through the engine's existing wallet path (no SDK
   convenience auto-execute without preflight).
4. **Engine wiring:** venue router in the engine scan loop (`engine/cycle/`)
   behind `RAYDIUM_LIVE_ENABLED`; persisted `venue` + NFT descriptor columns
   already exist (migration v42) — position identity, reconcile
   (venue-scoped, chain-authoritative), stale-read tracker keyed by ref,
   and settlement jobs (direct legs + both-legs-or-NULL) wired per venue.
5. **Gate parity review:** token-risk/blacklist/freeze screening for
   Raydium mints (on-chain authorities + overlay), fee/IL and
   volume-authenticity semantics for tick venues (unknown → ENTER
   blocked), min-ticket/percentage caps, exit-impact probe on the
   non-major leg.
6. **Canary sizing:** dedicated tiny caps independent of Meteora lanes
   (per-entry USD cap + max open), paper-first soak on the live profile
   shape, `prism audit-pnl` clean on canary closes.
7. **Formal re-run:** `bun run verify` green including the new Lean/TLA
   controls after wiring; rollback = set `RAYDIUM_LIVE_ENABLED=false`
   (adapter actions refuse; reads/reconcile keep working).

## Recommended next step

**Raydium CLMM canary next, Orca Whirlpool second.** The ADR originally
ranked Orca first (closest DLMM semantics, web3.js-v1 legacy SDK), but
the Raydium paper lane has already produced an operating cohort and this
seam now carries the venue-agnostic contract Orca will reuse verbatim
(NFT identity, claimable fees, tick ranges). The marginal cost of the
Raydium canary is therefore mostly the SDK pin + wiring checklist above,
while Orca still needs its own read-only → paper ladder. Revisit if the
paper cohort's expectancy is negative at review (checklist step 1).
