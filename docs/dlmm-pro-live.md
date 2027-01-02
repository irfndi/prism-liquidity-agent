# Meteora DLMM Pro live lane (Issue #521, Slices 1–4)

Status: **live API + opt-in SDK adapter + multi-range + native limit-order
unwind + opt-in live cycle/reconcile, default OFF.** The read-only client
(`engine/venues/dlmm-pro-readonly.ts`), the market provider
(`engine/dlmm-pro-market-service.ts`) and the isolated paper lane
(`engine/dlmm-pro-paper-service.ts`) speak the REAL live DLMM Pro API. The
pinned `@meteora-ag/dlmm-pro-sdk@0.2.0` boundary
(`engine/venues/dlmm-pro-sdk-port.ts`) and the opt-in adapter
(`engine/dlmm-pro-live.ts`) can also build real transactions, but every ENTER
is refused until an operator sets `DLMM_PRO_LIVE_ENABLED=true` with
`PAPER_TRADING=false`, a wallet key and an injected SDK port. The live cycle
hook (`engine/cycle/dlmm-pro-live-cycle-hook.ts`) consumes the adapter for
reconcile/monitor/EXIT and gated ENTER; EXITs keep running even when the flag
is turned back off. The venue registry stays `paper-only`; no Cloudflare
compute is involved.

This document records the API contract, the fail-closed mapping, the verified
program IDs, the Slice 2/3 SDK surface, the Slice 4 canary cycle, and the ADR
promotion gate.

## API host & endpoints

| Item               | Value                                                                                                |
| ------------------ | ---------------------------------------------------------------------------------------------------- |
| Base URL (default) | `https://dlmm-pro.datapi.meteora.ag`                                                                 |
| Override           | `DLMM_PRO_API_URL` (empty = built-in default)                                                        |
| Single pool        | `GET /pools/<poolAddress>` → one pool object (no envelope)                                           |
| Pool list          | `GET /pools?page=<n>&page_size=<n>` → `{ total, pages, current_page, page_size, data: [pool, ...] }` |

The old guessed host `https://dlmm-pro-api.meteora.ag` returns **404** — it is
not the live product API. The client keeps the `DLMM_PRO_API_URL` override and
defaults to the verified host above.

**Pagination.** The API ignores `limit`, and without `page_size` it serves a
fixed `page_size: 10` (so `limit=20` still returns 10 rows). The client sends
`page_size` (capped at 100) and walks `page=1..` until the requested count is
satisfied, respecting the envelope's `pages` (or deriving it from
`total / page_size`), deduping by pool address. A later-page failure returns
the pages already collected; a first-page failure stays `[]` (fail-open).

**Probe (2026-12-26):** `total: 3884`, `pages: 389`, `page_size: 10` on the
default list; `/pools/<address>` returns 200 for live DLMM Pro pools.

## Live payload → snapshot mapping

| Live field                                                            | Mapped to                                                                                                  |
| --------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------- |
| `address`, `token_x`, `token_y`                                       | pool identity + `tokenX`/`tokenY` (mint `address`, symbol, decimals, `price`)                              |
| `tick_current_id`                                                     | `liquidity.currentTick` / `dlmmPro` tick data                                                              |
| `pool_config.tick_spacing`                                            | `dlmmPro.tickSpacing` / `spacingBps`                                                                       |
| `current_price`                                                       | `dlmmPro.priceNative` (tick+decimals derivation only when absent)                                          |
| `tvl`                                                                 | `tvlUsd`                                                                                                   |
| `volume["24h"]`                                                       | `volume24hUsd`                                                                                             |
| `fees["24h"]` (fallback `limit_order_fees["24h"]`)                    | `fees24hUsd` (measured print; never synthesized)                                                           |
| `pool_config.base_fee_pct`                                            | `dlmmPro.feePctNow` / `feeRatePpm`; flat `feeSchedule` ONLY when `pool_config.has_fee_scheduler === false` |
| `pool_config.collect_fee_mode`                                        | `dlmmPro.collectFeeMode` (`0` OutputToken, `1` OnlyY; unknown stays null)                                  |
| `pool_config.is_activated`                                            | `dlmmPro.isActive` + ENTER activation gate                                                                 |
| `add_liquidity_enabled` / `remove_liquidity_enabled` / `swap_enabled` | deposits / withdrawals / remove-liquidity gates + `actionsDisabled`                                        |
| `is_blacklisted`                                                      | `safety.blacklisted` (fail-closed)                                                                         |
| `token_x`/`token_y` `.is_verified` / `freeze_authority_disabled`      | `safety.verifiedX`/`verifiedY` and `safety.freezeDisabledX`/`freezeDisabledY`                              |
| `created_at`                                                          | `dlmmPro.poolCreatedAtMs` (already **milliseconds**; values `< 1e12` are treated as seconds)               |

`fee_tvl_ratio["24h"]` and the API's `apr` field are the DAILY fee/TVL ratio
the API reports; Prism computes its own annualized APR from measured 24h fees
and TVL. A fee-scheduler-enabled pool whose schedule parameters are absent
keeps `feeSchedule: null` — the client never fabricates a decay curve from
`base_fee_pct`, so that pool cannot pass the scheduled-fee paper admission.

## Fail-closed rules

- **Blacklist.** `is_blacklisted: true` maps to `safety.blacklisted === true`,
  forces `poolEnterEligibility.eligible === false` with the reason
  `pool is blacklisted`, and adds a snapshot warning. It is never treated as
  unknown or eligible.
- **Access.** ENTER requires `pool_config.is_activated === true`, all three
  action switches `true`, and confirmed withdrawals (`remove_liquidity_enabled`)
  so capital can always exit. Missing switches or a disabled swap/remove switch
  fail closed. The live payload has neither an activation timestamp nor a
  breaker field: an activated pool with no explicit timestamp is anchored at
  its `created_at`, and the breaker/action-disabled state is cleared only by an
  explicit `is_activated === true` + `add_liquidity_enabled === true` +
  `swap_enabled === true` trio. Anything absent or unknown stays unknown and
  fails closed (the Lean `dlmm_pro_breaker_clear`/`dlmm_pro_activation_ready`
  kernels are the invariant of record).
- **Schedules.** A flat schedule is synthesized from `base_fee_pct` only for
  `has_fee_scheduler === false`. Scheduler pools without parameters remain
  unknown and are excluded from scheduled-fee admission/accrual.
- **Timestamps.** `created_at` is milliseconds; the previous unconditional
  `× 1000` produced year ~58,000 ages. Values below `1e12` are unix seconds.

## Verified program IDs

| Program                | ID                                             | Verification                                                                                                           |
| ---------------------- | ---------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------- |
| Meteora DLMM Pro       | `dPro1D5wiqnGMH8vMDG23jh35btTHoWdyqXjqkqxe8n`  | Live pool `2PraS1oYLZX24eT96wbCEosd7GHULPAiMoF7sj1HDjkF` (`GET /pools/<addr>`) is owned by this program on mainnet RPC |
| Meteora DLMM (classic) | `LBUZKhRxPF3XUpBCjp4YzTKgLccjZhTSDM9YuVaPwxo`  | `engine/pool-kind.ts` registry constant                                                                                |
| Orca Whirlpool         | `whirLbMiicVdio4qvUfM5KAg6Ct8VwpYzGff3uctyCc`  | `engine/pool-kind.ts` registry constant                                                                                |
| Raydium CLMM           | `CAMMCzo5YL8w4VFF8KVHrK22GGUsp5VTaW7grrKgrWqK` | `engine/pool-kind.ts` registry constant                                                                                |

The venue registry (`engine/venue.ts`) remains the single source of
program→venue truth; an optional payload `programId` that disagrees with the
DLMM Pro ID still rejects the snapshot.

## SDK pin & live adapter (Slice 2)

`@meteora-ag/dlmm-pro-sdk@0.2.0` is exact-pinned. Its Anchor build graph is
kept behind `engine/venues/dlmm-pro-sdk-port.ts`: no Anchor `Program`, `BN` or
IDL object crosses that seam (the port loads the SDK and Anchor's `BN`
lazily), and `bn.js`/`@types/bn.js` are not direct dependencies. The port
exposes plain TypeScript values, decimal atomic strings and
`@solana/web3.js` `Transaction`/`TransactionInstruction`/`PublicKey` only.

`engine/dlmm-pro-live.ts` builds the opt-in `DlmmProLiveAdapter`:

- Every action passes `evaluateVenueLiveGate` (`DLMM_PRO_LIVE_ENABLED=true`,
  `PAPER_TRADING=false`, wallet key, injected execution port) and then
  `PolicyGuardedSigner` with `allowDlmmProPrograms: true`; without the opt-in
  the signer allowlist omits the DLMM Pro program + access registry.
- SDK builders that initialize a fresh NFT (`position.openPosition` /
  multi-range open, `limitOrder.openLimitOrder`) require the ephemeral
  position-NFT mint keypair to co-sign. The ephemeral signature is attached
  AFTER the policy-guarded wallet signature and the local signer merges
  (`partialSign`) instead of replacing the signature array, so both ed25519
  signatures are present before the transaction is serialized.
- ENTER preflight fails closed on unreadable pool state, unknown/zero tick
  spacing, inactive deposits, a disabled AddLiquidity circuit-breaker group,
  an unresolved activation whitelist, or a missing required token badge.
- EXIT sovereignty: `decreasePosition`, `claimFees`, `closePosition` and
  `removeMultiRangeLiquidity` never consult `addLiquidityEnabled`; they only
  require their own action group.
- Withdrawal atomics are measured from the wallet delta around the exit, and
  realized PnL follows the shared both-legs-or-NULL booking rules in
  `engine/venue-execution.ts`.

The SDK methods actually wired from `0.2.0` are: `position.openPosition`,
`position.addLiquidity`, `position.addLiquidityByWeight`,
`position.removeLiquidity`, `position.claimFee`, `position.closePosition`,
`position.getClaimableFees`, `reward.claimReward`, `state.fetchPool`,
`state.fetchPoolWithExtensions`, `state.fetchCircuitBreaker`,
`state.fetchTokenBadge`, `state.fetchPositionArrayWithPositions`,
`state.fetchTickArraysWithTicks`, `decodeLimitOrderDataFromData`,
`limitOrder.openLimitOrder`, `limitOrder.cancelLimitOrder` and
`limitOrder.closeLimitOrder`.

## Multi-range positions (Slice 3)

DLMM Pro positions are position NFTs with up to `POSITION_MAX_RANGE = 45`
tick-range slots. The real SDK exposes multi-range in `0.2.0` as
`tickRanges: TickRange[]` on `position.openPosition`, not a
`buildAddMultiRangeLiquidity` helper; liquidity is added with
`addLiquidityByWeight` (weighted multiplier over the same slots) and removed
with `removeLiquidity` (`bitmap` + per-slot `liquidities`).

`validateDlmmProRanges(ranges, tickSpacing)` is a pure, fail-closed validator:

- `1 <= ranges.length <= 45` (never zero, never above the SDK maximum);
- both ticks are safe integers inside the program tick bounds, are multiples
  of a positive `tickSpacing`, and satisfy `lower < upper`;
- ranges are strictly ascending by lower tick and non-overlapping
  (`prev.upper <= next.lower`, so touching edges are allowed).

`DlmmProSdkPort` adds `buildOpenMultiRangePosition`,
`buildAddMultiRangeLiquidity` and `buildRemoveMultiRangeLiquidity`;
`DlmmProLiveAdapter` adds `openMultiRangePosition`,
`addMultiRangeLiquidity` and `removeMultiRangeLiquidity`. Opening/adding
requires the full live gate + `addLiquidityEnabled` + the same whitelist/badge
preflight as `openPosition`; removing is EXIT-sovereign (allowed with
`DLMM_PRO_LIVE_ENABLED=false` or `addLiquidityEnabled=false`, blocked only by
the on-chain RemoveLiquidity group).

## Native limit-order unwind (Slice 3)

`engine/venues/dlmm-pro-limit-orders.ts` maps the classic-DLMM maker-unwind
policy (`engine/maker-unwind.ts`) onto DLMM Pro's native limit orders with zero
duplicated policy math:

- `planDlmmProLimitUnwind(policyInput, poolRead, options)` calls
  `evaluateMakerUnwind` and returns `place-limit-order`,
  `hold-limit-order`, `cancel-and-market-exit` or `fallback-market-exit`.
  Placement is a Token-X ask (`isAskSide: true`) strictly above the active
  tick (`lowerTickId > tickCurrentId`), spacing-aligned, `lower < upper`, and
  bounded to `1..LIMIT_ORDER_MAX_TICK (25)` tick entries. Loss cap, timeout,
  downside break, quote/stable X leg, missing Token X, malformed input or an
  uneconomic ticket always falls back to a taker exit; an existing open order
  is cancelled first.
- `readLimitOrder` projects the order account (`decodeLimitOrderDataFromData`)
  plus the order ticks' `openOrderAmount` + `processedOrderRemainingAmount` and
  `fulfilledOrderAmountX/Y` into deposited/remaining/filled amounts, ask side,
  lower/upper tick and a `filled` boolean.
- `executeDlmmProLimitUnwind` signs every transaction through
  `PolicyGuardedSigner` with `allowDlmmProPrograms: true`. Placement requires
  the full live gate, `addLiquidityEnabled` and the OpenLimitOrder group; a
  rejected placement falls back to the supplied market exit. Hold re-reads the
  order; a completed fill cancels + closes it and exits to market. Cancel/close
  are EXIT-sovereign: they never check `DLMM_PRO_LIVE_ENABLED` or
  `addLiquidityEnabled`, only the on-chain CloseLimitOrder group.

The formal model `native/tla/DlmmProLive.tla` proves `LiveGateRequiredForEnter`,
`ExitSovereignty`, `LossCapCancelsLimitOrder` and `MultiRangeBounded`, with
three negative controls (`DlmmProLiveEnterBypassBuggy.cfg`,
`DlmmProLiveExitBlockedBuggy.cfg`, `DlmmProLiveOrphanLimitBuggy.cfg`).

## Opt-in live cycle, reconcile & canary caps (Slice 4)

`engine/dlmm-pro-live-cycle.ts` is the cycle coordinator over
`DlmmProLiveAdapter`; `engine/cycle/dlmm-pro-live-cycle-hook.ts` wires it into
the scan loop behind `DLMM_PRO_LIVE_ENABLED`. The live book persists one
metadata row per position (`dlmm-pro-live-position:<positionId>`), so a
restart re-reads the book before any venue call. With the flag off and an
empty book the hook is a strict no-op: no SDK import, RPC call, signer
construction or venue action.

- **Canary caps.** `DLMM_PRO_LIVE_MAX_SIZE_USD` (default `25`, bounds `5..500`)
  is an absolute ticket clamp: a requested size is clamped DOWN and never
  raised. `DLMM_PRO_LIVE_MAX_OPEN_POSITIONS` (default `1`, bounds `1..5`)
  bounds the live book independently of `MAX_OPEN_POSITIONS`. `ENTER` is
  additionally gated on `PAPER_TRADING=false`, a wallet key, a built SDK port,
  pool activation, all three action switches (`add_liquidity_enabled &&
  remove_liquidity_enabled && swap_enabled`), the blacklist, unverified
  freeze-enabled legs, the paper lane's market floors (`DLMM_PRO_PAPER_MIN_TVL_USD`,
  `_MIN_FEE_APR_PCT`, `_MIN_POOL_AGE_HOURS`), and `MAX_POSITIONS_PER_TOKEN`
  across the whole live book. One live position per pool; no same-cycle
  re-entry after an exit.
- **SOL-funded single-sided Y entries.** A pool whose quote leg is native SOL
  (`tokenYMint === SOL_MINT`) is entered **single-sided Y**: the coordinator
  plans a spacing-aligned band strictly BELOW the active tick
  (`upperTick <= alignedCurrentTick - tickSpacing`) and deposits 100% of the
  ticket in SOL (`base: "y"`, `amountXAtomic = "0"`). The pinned SDK derives
  liquidity from token Y alone in its `tickCurrentId >= tickUpperId` branch, so
  no token X is ever required (a live canary wallet does not hold a newly
  discovered memecoin); a position uses one of the 45
  (`POSITION_MAX_RANGE`) tick-range slots. Non-SOL-quote pools keep the
  two-sided straddle and are only entered when the wallet holds both legs.
- **Pre-submit funding guard.** `openPosition`/`openMultiRangePosition` read
  the wallet and refuse BEFORE building a transaction or persisting a
  recoverable entry intent when any requested leg is short:
  `[insufficient-balance]` names the leg and atomic shortfall. The native SOL
  requirement is the requested SOL maximum (an existing wSOL balance counts)
  plus a `0.05 SOL` fee/rent reserve. Prior behavior submitted the transaction
  and failed on-chain with an opaque error that consumed the whole blockhash
  validity window without an actionable log.
- **Actionable cycle warnings.** Each unique cycle warning is logged (deduped,
  capped at five per cycle with an omitted-count line) and `https?://…` URLs
  are replaced with `[redacted-url]` in both the warning text and its detail;
  operators see the exact refusal/failure reason in `engine.log` instead of
  only a `warnings: <count>` number. The hook's `Connection` keeps
  `disableRetryOnRateLimit: true` (web3.js's own five retries would ignore the
  pacing budget and dump raw `Server responded with 429` lines to stderr) and
  instead routes every request through `createPacedRpcFetch`
  (`engine/venues/dlmm-pro-rpc-fetch.ts`): one serial queue spaces dispatches
  by `RPC_MIN_INTERVAL_MS`, HTTP 429 (and, for read methods, 5xx) responses are
  retried up to three times with `Retry-After`-aware exponential backoff
  (600 → 1200 → 2400 ms cap), and configured `SOLANA_RPC_FALLBACK_URL` legs
  rotate in on a retryable failure. A write (`sendTransaction`) retries 429
  only — the gateway rejected it before forwarding — never a 5xx.
- **Reconcile & stale-read guard.** Every cycle reconciles the persisted open
  book FIRST against `reconcilePosition` (`present` / `absent` / `unreadable`).
  A confirmed missing position account closes the row with NULL realized — the
  only body that may close from reconcile. An unreadable read marks the row
  `lastReadFailedAtMs`/`consecutiveReadFailures` and SKIPS stop-loss,
  trailing, take-profit and timebox exits that cycle; it never soft-closes an
  open position on an RPC error. A verified read resumes evaluation and resets
  the failure counters.
- **Deterministic exits.** Stop-loss (capital protection), equity trailing
  stop (`TRAILING_STOP_PCT`, 0 = off), take-profit and the hold-cap timebox
  reuse the DLMM Pro paper lane's thresholds
  (`DLMM_PRO_PAPER_TAKE_PROFIT_PCT` / `_STOP_LOSS_PCT` / `_MAX_HOLD_HOURS`) so
  live canary behavior is directly comparable to the paper soak.
- **EXIT sovereignty.** Open live positions are reconciled, monitored and
  closable even after `DLMM_PRO_LIVE_ENABLED` is flipped back to `false` or the
  profile flips to paper. `decreasePosition`, `claimFees` and `closePosition`
  require only a wallet and an execution port; their transactions sign through
  the isolated `PolicyGuardedSigner` DLMM Pro allowlist. `ENTER`-side actions
  remain fully gated.
- **Both-legs-or-NULL settlement.** Realized USD comes from the adapter's
  measured wallet-delta withdrawal minus measured entry overhead, prior
  fees/rewards and modeled close costs. The withdrawal is composed from the
  priced pool-leg deltas **plus the native-SOL delta** (unwrapped SOL principal
  and same-mint rewards, position/bin rent refund, minus exit fees). Native
  lamports and the X/Y SPL balances are disjoint accounts, so a SOL pool leg is
  counted once; stablecoin legs already sit inside the token-leg deltas and the
  persisted `directLegProceedsUsd` (native SOL + stable legs) is audited for
  settlement composition, never added on top of the gross. Dropping the native
  leg booked a 100%-SOL canary close (field 2026-12-27 `7nafFDet…`: `$25.00`
  deposited, zero token leg, `$25.13` native SOL) as `-$25.00` and lost the
  SOL/rent side of mixed closes (`Eurce6Gk…`: `-$5.21` booked vs ~`-$4.01` of
  chain truth). An empty (zero-atomic) leg is worth `$0` and needs no quote, so
  a 100%-SOL close never goes NULL because the empty memecoin has no price.
  Closed rows persist `grossWithdrawnUsd`, `directLegProceedsUsd`,
  `closeCostsUsd` and `closeTxSignatures` (nullable; legacy rows read cleanly).
  Realized SOL is derived from the SAME identity at the entry and exit SOL
  prices. An unpriceable used leg, unknown entry overhead, or missing SOL price
  records `null` — never `$0`, never the last mark.
- **Take-profit cost hurdle (advisory).** A TP target at or below the modeled
  round-trip cost (`~entry overhead + swap + both transactions`, e.g. 1% on a
  `$25` ticket against `$0.43` = 1.72%) cannot pay for itself; the hook logs one
  redacted warning per distinct target/ticket/cost tuple. The TP EXIT itself
  stays capital-positive and is never blocked or downgraded.
- **Native limit-order unwind, optional.** An existing native Ask (created by
  an operator/plugin path) is evaluated on EVERY readable cycle — fill,
  timeout and cancel rules apply even when no new exit signal fires. A loss
  cap, a timeout, a disabled policy, a failed cancel/close or an unreadable
  order ALWAYS cancels + closes the order and exits the LP to market. A
  capital-protection exit with an existing order cancels + closes the order
  first, so no order is stranded. If the cancel/close cannot be confirmed
  before a mandatory market exit, the unresolved order is persisted as
  `pendingLimitOrderCleanup` and retried every cycle (open or closed LP row)
  until it is confirmed gone on-chain — the LP exit never waits on it. New
  placement is deliberately NOT wired into the canary cycle: it requires the LP
  withdrawn and staged first, and the cycle does not carry that staging ledger.
  The standalone placement path in `engine/venues/dlmm-pro-limit-orders.ts`
  remains available to an operator integration and is covered by its own
  tests.
- **Wallet safety pause blocks ENTER only.** An unresolved wallet safety pause
  (`daily_drawdown`, `execution_failures`, `core_data_unavailable`,
  `settlement_overdue`) refuses live DLMM Pro ENTERs with a `[safety-pause]`
  reason; reconcile, native-order cleanup and exits stay fully available.
- **Cross-lane per-token exposure is hydrated, never assumed.** The hook
  publishes the open live book as read-only input to the classic lane's
  `MAX_POSITIONS_PER_TOKEN` cap. The runtime value starts `null` (UNKNOWN, not
  an empty book); an unreadable persisted-book read publishes nothing and keeps
  the previous snapshot, and only a successful read may publish `[]`. While
  `null` and `DLMM_PRO_LIVE_ENABLED=true`, cap-controlled classic ENTERs are
  refused fail-closed (EXIT is free); a disabled lane stays zero-impact. The
  FINAL snapshot is republished after the coordinator runs, so a same-cycle
  ENTER/EXIT is visible to classic decisions in the same pass.
- **Recoverable entry intents.** The adapter persists the derived position
  identity (`poolAddress`/`nftMint`/`positionAddress`) plus the signing blockhash
  and submission timestamp BEFORE submitting the open transaction. A crash or
  a liquidity-add failure therefore leaves an intent the next cycle reconciles
  and closes, and an unresolved intent blocks new ENTERs (an untracked funded
  position must never exist). An `absent` read inside the submitted blockhash's
  conservative validity window is NOT treated as proof of non-execution: the
  intent is kept and re-reconciled until the window expires. The executed
  principal amounts — priced at entry — are the recorded deposit basis, not
  the requested ticket. A close that completed its fee claim before a later
  phase failed persists the claimed fees/rewards on the row so a retried close
  never loses (or double-counts) them; the same applies once liquidity removal
  confirmed (the retry's wallet baseline no longer sees the principal), which
  books realized `null` rather than an understated figure. Rewards swept in
  mints outside the measured pool-leg/SOL wallet deltas are added to realized
  exactly once — and make it `null` when unpriceable.
- **Post-open visibility gate.** After the open transaction confirms, the
  adapter polls the position account at `confirmed` commitment (8 s budget,
  500 ms interval, injectable clock/sleep) until it is owned by the DLMM Pro
  program — never `SystemProgram` — before submitting `addLiquidity`. Because a
  load balancer can answer that poll from one replica while another still
  serves the pre-open state, a preflight-only `AccountOwnedByWrongProgram`
  (3007 / 0xbbf) simulation failure or a pre-broadcast HTTP 429 is retried with
  real backoff (`[1500, 3000, 4500]` ms by default, injectable
  `addRetryDelaysMs`/`sleep`): each retry sleeps FIRST, then re-checks
  visibility, and a transport failure inside that re-check poll is advisory
  (it costs no transaction and never spends the remaining retry budget). A
  broadcast/confirmation failure is never retried — not even when its logs
  mention 429 or 3007 — so liquidity can never be added twice. When the budget
  exhausts, the last preflight error is rethrown and the entry intent stays
  fail-closed for `cleanupEntryIntent`.
- **Zero-liquidity orphan close.** `closePosition` derives its close
  `tickRanges` from EVERY initialized slot (deduplicated/ascending), while
  `removeLiquidity` stays scoped to funded slots and is skipped when nothing is
  funded. A position whose open landed but whose add failed therefore burns
  the NFT, closes the token accounts and refunds rent instead of failing with
  the SDK's `PoolError 6037` (`tickRanges must have 1..=POSITION_MAX_RANGE
  entries`). A failed orphan close logs a redacted structured warning naming
  the position, pool and error.
- **Unknown is not zero.** An unreadable/unpriceable pending-fee read makes
  mark equity unknown: mark-based economic exits (stop-loss/trailing/
  take-profit) are skipped for that cycle while the timebox still fires.

Both canary caps are non-secret `config.toml`-admissible keys with `.env`
support; `isSecretConfigKey` returns `false` for both and
`KNOWN_CONFIG_KEYS` stays sorted (enforced by `bench/config-core.test.ts`).

## ADR promotion gate (live enable is approval-required)

The ADR guardrails for live venues (recorded for the venue-agnostic live seam
in `docs/raydium-live-clmm.md`) apply unchanged. **The venue registry stays
`paper-only`; the live adapter is opt-in and default-off.** Promotion to a
registry-level live venue is gated on all of the following:

1. **Paper evidence review:** a DLMM Pro paper cohort (closes, profit factor,
   drawdown, fee realization) reviewed by the operator, with promotion
   criteria recorded — the current universe is small-TVL/new pools (probe:
   only 4 of the first 200 pools clear `$20k` TVL; default paper floors
   currently admit none of them), so floors must be calibrated to real data
   before drawing conclusions.
2. **SDK pin + read fixtures:** exact-pin the official DLMM Pro SDK (done:
   `@meteora-ag/dlmm-pro-sdk@0.2.0`), commit mainnet read fixtures, assert
   program-ID ownership on every instruction (the SDK port + signer allowlist
   are done).
3. **Position identity & lifecycle:** position-NFT/account identity, exact
   tick math, collect/close semantics, reconcile, stale-read handling, and
   both-legs-or-NULL settlement wired through the venue-agnostic contract
   (`engine/venue-execution.ts`). The position-NFT identity, multi-range
   slots, close path, both-legs-or-NULL booking, reconcile, stale-read guard
   and the opt-in live cycle are wired (Slice 4).
4. **Gate parity:** token-risk/blacklist/freeze screening, fee/IL and
   volume-authenticity semantics for tick venues, min-ticket/percentage caps,
   exit-impact probe on the non-major leg.
5. **Canary sizing + rollback:** dedicated tiny caps, paper-first soak on the
   live profile shape, clean `prism audit-pnl` closes, and a single
   default-off live opt-in kill switch (`DLMM_PRO_LIVE_ENABLED`). The canary
   caps (`DLMM_PRO_LIVE_MAX_SIZE_USD`, `DLMM_PRO_LIVE_MAX_OPEN_POSITIONS`) and
   the exit-sovereign cycle are wired; the live soak still awaits operator
   review of the paper cohort.
6. **Formal re-run:** `bun run verify` green including the Lean/TLA controls
   and negative controls after wiring (`DlmmProLive.tla` is wired into
   `bun run verify:tla`).

Until then the lane stays opt-in paper only (`DLMM_PRO_PAPER_ENABLED=true`
**and** `PAPER_TRADING=true`), with the isolated ledger and reset-generation
guard documented in `docs/dlmm-pro-paper-lane.md`.

## Capital-efficiency knobs (live-only, default off)

The live `Eurce6Gk…` (`TAPP/SOL`) audit (`$25` across 3,200 ticks = `−28.7%`,
15× decayed 1h fee run-rate vs 24h APR, stuck out-of-range above earning
`$0/hr` for 12h) produced six opt-in knobs. All default `0`, which disables the
new gates and the range/timebox/above-range overrides: the live lane inherits
the paper range and timebox exactly and every new admission gate stays off.
One behavior is NOT knob-gated: candidate ordering by measured stable yield
applies unconditionally whenever windowed fee data is present (falling back to
`expectedFeeAprPct` when unmeasured), even with every knob at `0`. The knobs are
hot-reloadable and DB-settable.

- **Range/timebox overrides.** `DLMM_PRO_LIVE_RANGE_HALF_WIDTH_PCT` (0–0.5)
  overrides `DLMM_PRO_PAPER_RANGE_HALF_WIDTH_PCT` for live ENTERs; `0.03` on
  tick spacing 128 maps a 3,200-tick band to 640 ticks (5× tighter fee
  concentration per dollar). `DLMM_PRO_LIVE_MAX_HOLD_HOURS` (0–168) overrides
  `DLMM_PRO_PAPER_MAX_HOLD_HOURS` for the live timebox.
- **Admission floors.** `DLMM_PRO_LIVE_MIN_BASE_FEE_PCT` (0–20) rejects an
  unmeasured (`null`) or below-floor measured base fee with
  `[base-fee-floor]`; `DLMM_PRO_LIVE_MAX_TVL_USD` (0–100M) rejects pools deeper
  than the cap with `[max-tvl]` so a tiny ticket is not diluted.
- **Stable measured-yield admission + ordering.** `engine/dlmm-pro-capital-efficiency.ts`
  computes the MIN annualized daily rate across the DLMM Pro API's windowed
  fees (`fees.{1h,4h,12h,24h}`), so a decayed 24h burst cannot admit a pool on
  stale yield. **Ordering is unconditional**: candidates are always sorted by
  measured stable fee APR whenever windowed fee data is present, falling back
  to `expectedFeeAprPct` when unmeasured — so a decayed-yield pool ranks lower
  even when every knob is `0`. **Admission rejection on measured fees** applies
  only when `DLMM_PRO_LIVE_OVERHEAD_PAYBACK_MULT > 0`: the gate projects
  `stableDailyFees × (ticket/TVL) × (maxHold/24h)` against
  `roundTripCost × multiple` (entry overhead `0.005 SOL × live SOL price` +
  close swap/tx costs, the known costs preserved above the `$0.35` floor when
  SOL is unknown); unmeasured windows fail closed and an under-payback
  candidate is rejected with `[overhead-payback]` naming projected vs required
  fees and payback hours. At `0` admission still checks the pre-existing
  `expectedFeeAprPct` floor, and measured ordering merely ranks decayed-yield
  pools lower.
- **Above-range idle EXIT.** `DLMM_PRO_LIVE_ABOVE_RANGE_GRACE_MS`
  (0–86,400,000) stamps `outOfRangeAboveSinceMs` while the cleanly-read active
  tick is above `upperTick` (resetting inside/below) and emits a
  `above-range-idle` EXIT once the grace elapses, so an out-of-range-above SOL
  bid earning `$0/hr` recycles instead of waiting out the full timebox. At
  `0` no extra pool read is made and the prior stamp is carried unchanged.

## Tests

- `bench/dlmm-pro-readonly.test.ts` — real captured payloads in
  `bench/fixtures/dlmm-pro/` (`pools-page-1.json`, `pools-page-2.json`,
  `pool-sol-usdc.json`, `pool-blacklisted.json`): tick/config mapping,
  millisecond `created_at`, base-fee derivation, scheduler-pool exclusion,
  blacklist fail-closed, pagination and partial-failure behavior.
- `bench/dlmm-pro-paper-service.test.ts` — admission/accrual over the real
  fixed-fee/base-fee contract and the access-state matrix.
- `bench/dlmm-pro-paper-e2e.test.ts` — full cycle through the live market
  layer over the captured payload to a persisted paper row.
- `bench/dlmm-pro-live.test.ts` — gate/preflight, entry-overhead and
  both-legs-or-NULL close composition, `validateDlmmProRanges` (0/1/45/46
  ranges, overlap, alignment) and the multi-range open/add/remove paths
  (ENTER gate vs EXIT sovereignty).
- `bench/dlmm-pro-limit-orders.test.ts` — ask-side above-active alignment,
  the 1–25 tick cap, `evaluateMakerUnwind` loss-cap/timeout/downtrend
  cancel-and-market-exit, fill detection + close, live-gate refusal on
  placement, EXIT sovereignty on cancel/close, and `PolicyGuardedSigner`
  program-ID enforcement.
- `bench/dlmm-pro-live-cycle.test.ts` — default-off zero-ENTER/no-SDK no-op,
  paper-mode ENTER refusal, canary ticket/book caps, per-token cap, blacklist
  and freeze screening, disabled-flag EXIT sovereignty, stale-read refusal to
  soft-close, absent-position NULL booking, unpriced-leg NULL realized, signer
  allowlist enforcement on ENTER/EXIT, limit-order timeout cancel + market
  fallback, and metadata-row persistence.
- `native/tla/DlmmProLive.tla` + fixed/buggy configs — registered in
  `scripts/tla-verify.sh` and executed by `bun run verify:tla`.
