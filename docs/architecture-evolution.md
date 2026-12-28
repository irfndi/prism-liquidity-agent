# Architecture evolution: the seams for multi-venue, multi-chain, DEX

Status: **design spec** — no interface, gate, or schema is implemented in this
change. Audience: whoever builds the multi-chain / multi-venue / DEX roadmap
targets (#498, #521, #553), so those land as additions beside the shipped
Meteora DLMM path instead of a rewrite of it.

> **Implemented slice:** Issue #889 Slice 1 (`QuantizedPoolContext`, unified
> pure `decidePool` core with live-vs-replay parity, `StrategyLane` and
> `AdvisoryPlugin` contracts) is documented in
> [`docs/architecture-evolution-slice1.md`](architecture-evolution-slice1.md).
> It is one slice of #889; the remaining stages (mutator retirement, full lane
> dispatch, venue/chain seams) are listed there.

The product direction this serves: Prism stays "user just runs it and
automation happens", while the system underneath grows to more LP venues, more
chains, and eventually DEX trading. That means the seams are named now, while
the system is small, and speculative abstractions are refused until a consumer
exists.

## 1. Current shape

| Layer | Entry points | One-line responsibility |
| --- | --- | --- |
| Config / profile | `engine/config-service.ts`, `engine/config/fields.ts`, `engine/config-toml.ts`, `engine/config-pack.ts` | Config truth, the three-tier policy spec (`docs/config-layers.md`), and the signed tighten-only config pack. |
| Decision engine | `engine/program.ts`, `ops/backtest/replay/evaluate-pool.ts`, `engine/cycle/live-*.ts`, `engine/strategy-service.ts`, `engine/risk-service.ts`, `engine/market-gate.ts`, `engine/market-runner.ts` | Per-cycle scan loop: metrics, safety screen, lane admission, `ENTER`/`REBALANCE`/`EXIT`/`HOLD`, and the risk gate chain. |
| Venue layer | `engine/venue.ts`, `engine/pool-kind.ts`, `engine/venue-model.ts`, `engine/venue-execution.ts`, `engine/venues/*-readonly.ts`, `engine/venue-inspect.ts`, `engine/venues/clmm-paper-kernel.ts` | Venue capability declarations, read-only inspectors, venue-agnostic read models and execution contract, shared CLMM paper kernel. |
| Live adapter (Meteora DLMM) | `engine/contracts/adapter.ts` (`AdapterService`), `engine/adapter-service.ts`, `engine/adapter/live/*` | The only live venue: DLMM pool/position reads, entry/exits/claims, swaps, wallet-positions reads over `@meteora-ag/dlmm` + Jupiter. |
| Execution / ledger | `engine/wallet-keystore.ts`, `engine/adapter/live/context.ts`, `engine/rpc-budget.ts`, `engine/rpc-endpoint-budget.ts`, `engine/adapter/withdrawal-settlement.ts`, `engine/cycle/settlement-ledger.ts`, `engine/pnl.ts`, `engine/db.ts` | Signing, RPC routing/pacing, transaction landing, settlement, PnL accounting, and the single-writer SQLite ledger. |
| Harness / CLI / MCP | `cli/index.ts`, `cli/proposals.ts`, `cli/mcp.ts`, `engine/http-status-server.ts`, `engine/harness-contracts.ts` | One-way external control (CLI proposal queue, MCP, read-only HTTP), frozen JSON envelopes, human approval boundary. |
| Kernel lane | `native/lean/PrismFormal/Kernels.lean`, `native/tla/`, `native/blood/*.blood`, `native/blood/fixtures/`, `scripts/blood/parity.ts` | Proof-checked integer kernels, model-checked invariants, and the Blood dual-lane kernel parity harness. |

```mermaid
flowchart TD
  H["Harness: CLI / MCP / HTTP"] -->|inert proposal rows| L[("SQLite ledger")]
  C["Config layers"] --> D["Decision loop"]
  L --> D
  D --> V["Venue seam"]
  V --> A["Meteora DLMM live adapter"]
  A --> S["Solana chain"]
  K["Kernels: Lean / TLA+ / Blood"] -.-> D
  D --> L
```

## 2. What today's seams already support

### Venue-agnostic by construction

- **Capability declarations.** `engine/venue.ts` already registers seven
  Solana venues with `pricingModel` (`bins` / `concentrated-ticks` /
  `constant-product`), `positionModel`, `feeAccounting`, `ranged`,
  `atomicRebalance`, `hasBinUtilization`, and `safetySource`, and fails closed
  for unknown program IDs. The same descriptor carries chain identity, pool
  kind, protocol constants, quoting entry point and the `paper-only` /
  `live-and-paper` execution mode with `assertVenueExecutionMode`;
  `engine/pool-kind.ts` already names
  `uniswap_v3` / `uniswap_v4` and expresses shared units in ticks / bps.
- **Read models.** `engine/venue-model.ts` is the closest thing to a venue
  contract: `VenuePoolSnapshot` (with a discriminated `VenueLiquidityState`
  of `bins` / `ticks` / `constant-product` / `unknown`), `VenuePositionRef`
  (`position-account` / `position-nft` / `fungible-lp`), `VenueRange`
  (`bins` / `ticks` / `none`), `VenuePositionRead`. Unknown is explicit null.
- **Execution contract.** `engine/venue-execution.ts` defines
  `VenueExecutionAdapter` (reads, `openPosition` / `increasePosition` /
  `decreasePosition` / `claimFees` / `closePosition`, optional
  `rebalancePosition` where absence means unsupported), the fail-closed live
  gate, both-legs-or-NULL realized PnL, measured entry overhead, and direct-leg
  proceeds composition.
- **Pure helpers and paper math.** `engine/venue-math.ts`,
  `engine/venue-guards.ts`, `engine/venue-paper.ts`, `engine/venue-triage.ts`,
  and the shared `engine/venues/clmm-paper-kernel.ts` used by the Raydium
  CLMM, Orca, and DLMM Pro paper lanes.
- **Replayable decision core.** `ops/backtest/replay/evaluate-pool.ts` is the pure,
  replayable evaluation seam; the kernel lanes (`native/lean`,
  `native/tla`, `native/blood`) are chain-free integer math.
- **Config and packs.** Tier 0/1/2 layering and the pack tighten-only rules
  (`docs/config-layers.md`) contain no venue or chain assumptions.

### Solana / Meteora-shaped by construction

- **`AdapterApi` is the DLMM adapter.** `engine/contracts/adapter.ts` mixes
  chain concerns (wallet holdings, native SOL balance, swaps) with Meteora
  concerns (`getPoolState` returns a bin-shaped `PoolState`, `getBinArray`,
  `prefetchDlmm`, `simulateRebalance`). Position identity is a Solana pubkey.
- **Bin-centric types.** `RebalanceParams` and decision targets in
  `engine/types.ts` carry `newLowerBinId` / `newUpperBinId` and the Meteora
  entry shapes `spot` / `curve` / `bidask`; the `Position` type carries
  `lowerBinId` / `upperBinId` / `liquidityShares`.
- **Bin-centric ledger.** The `positions` table in `engine/db.ts` (types in
  `engine/db/position-types.ts`) keys on pool address plus bin bounds with no
  `venue` or `chain_id` column. Each new paper venue got its own isolated
  table (`raydium_paper_positions`, `orca_paper_positions`,
  `dlmm_pro_paper_positions`) instead of one venue-keyed table.
- **Bin-centric gates.** Drift floors count bins (`engine/market-runner.ts`),
  bin utilization feeds `engine/strategy-service.ts`, bin-step bands, active
  bin vs range edges (`engine/bin-layout.ts`, `engine/bin-crowding.ts`), OOR
  and rebalance arithmetic.
- **Chain assumptions.** `engine/constants.ts` (`SOL_MINT`,
  `STABLECOIN_MINTS`), SPL / Token-2022 account layouts
  (`engine/wallet-account-layout.ts`) and mint-extension checks, ATA rent
  (`engine/ata-rent-reclaim.ts`), freeze / mint-authority gates, the Jupiter
  swap lifecycle (`engine/jupiter-client.ts`, `AdapterSwapsApi`), `PublicKey`
  / `Connection` inside `engine/adapter/live/*`, RPC URL redaction
  (`engine/rpc-url.ts`), and the RPC endpoint budget shape.
- **Safety source.** The live loop takes its blacklist / freeze / verified
  signals from the Meteora Data API; the fail-closed safety overlay for other
  venues exists as capability metadata only.
- **Settlement.** `engine/adapter/withdrawal-settlement.ts` assumes an SPL
  sale against quoted spot and composes native-SOL delta plus allowlisted
  stablecoin legs.

## 3. The three seams a new venue or chain needs

The core distinction to preserve: a **chain** owns signer, RPC, address
format, units and settlement finality; a **venue** owns pool model, quotes,
deposit/withdraw, fee reading and its liquidity semantics. Today both are
collapsed into "the adapter". A new Solana venue needs seams 3.1 and 3.3; a
new chain needs all three.

### 3.1 Venue adapter contract

Closest existing shape: `VenueExecutionAdapter`, `VenuePoolSnapshot`,
`VenuePositionRead`, `VenuePositionRef`. The missing piece is quoting, which
the safety probes need (`engine/exit-impact.ts` and the settlement
shortfall guard currently call the Jupiter swap seam directly).

```ts
interface VenueAdapter {
  readonly capabilities: VenueCapabilities;          // engine/venue.ts + semantics (3.3)
  // reads — already in VenueExecutionAdapter / venue-model.ts
  readPool(poolAddress: string): Promise<VenuePoolSnapshot | null>;
  readPosition(ref: VenuePositionRef): Promise<VenuePositionRead | null>;
  listWalletPositions(wallet: string): Promise<ReadonlyArray<VenuePositionRef>>;
  // quotes — the new part, consumed by exit-impact and settlement guards
  quoteExit(ref: VenuePositionRef, fraction: number): Promise<VenueQuote | null>;
  quoteEnter(poolAddress: string, amounts: VenueRangeAmounts): Promise<VenueQuote | null>;
  // actions — already in VenueExecutionAdapter
  openPosition(...): Promise<VenueActionReceipt>;
  increasePosition(...): Promise<VenueActionReceipt>;
  decreasePosition(...): Promise<VenueActionReceipt>;
  claimFees(...): Promise<VenueActionReceipt>;
  closePosition(...): Promise<VenueActionReceipt>;
  rebalancePosition?(...): Promise<VenueActionReceipt>;  // absence = unsupported
}
```

`VenueQuote` carries output atomics, spot value and derived impact so the
probes read a number, never a venue's error format. Every action receipt
carries the landed signature and atomic amounts with USD fields nullable — the
same both-legs-or-NULL discipline `engine/venue-execution.ts` already states.

### 3.2 Chain context

Today: `engine/adapter/live/context.ts` (connection, endpoint routing, pacing,
priority fee, landing), `engine/wallet-keystore.ts` (key),
`engine/wallet-account-layout.ts` (SPL layout), `engine/rpc-url.ts` (redaction).

```ts
interface ChainContext {
  readonly chainId: string;                          // "solana", "evm:8453", ...
  readonly nativeAsset: { symbol: string; decimals: number };
  parseAddress(input: string): string | null;        // address-format boundary
  submit(tx: ChainTransaction, opts: LandingOptions): Promise<ChainSubmission>;
  confirm(submission: ChainSubmission): Promise<ChainOutcome>;
  readonly signerAddress: string;                    // signing stays behind the wallet path
}
```

Rules: a venue adapter never imports `PublicKey` or `Connection`; it receives
a `ChainContext` and converts its own units at that edge. The RPC budget /
breaker shape (`engine/rpc-budget.ts`, `engine/rpc-endpoint-budget.ts`) and
the swap quote lifecycle already carry most of the contract a chain context
must expose. The existing live gate (`evaluateVenueLiveGate`) is already
venue-agnostic and stays the entry condition for every action.

### 3.3 Semantics declaration

The decision math must read a declaration, not a venue id or a chain check.
The three existing pieces (`VenueCapabilities.pricingModel`,
`engine/pool-kind.ts`, `VenueLiquidityState.kind`) already hold most of it.

```ts
interface PoolSemantics {
  readonly kind: "bins" | "ticks" | "constant-product";
  readonly ranged: boolean;
  readonly spacingBps: number | null;                // bin step or tick spacing, in bps
  readonly feeAccounting: "claimable-fees" | "embedded-in-lp";
  readonly hasBinUtilization: boolean;
  readonly atomicRebalance: boolean;
}
```

The core consumes a `PoolFacts` projection — tvl / volume / fee provenance
(`hasMeasuredVolume`, `hasMeasuredFees`), price, in-range, edge distance in
bps, depth, and range as `VenueRange`. Bin-only metrics stay unknown (null)
when `kind !== "bins"`, which is the convention `engine/strategy-service.ts`
already sets with `binUtilizationKnown`. Threshold questions ("price near the
edge", "drift too far") are asked in bps so the same gate serves bins and
ticks. Missing semantics fail closed.

## 4. DEX trading as a second strategy family

Today Prism has one strategy family: LP positions. Decisions are
`ENTER` / `REBALANCE` / `EXIT` / `HOLD`; a position is ranged liquidity with
claimable fees and an IL mark; the only mid-life action is rebalance. The
existing limit-order intent (W14) is deliberately blocked because the swap
seam has no trusted fill or expiry reconciliation, and that is the same gap a
DEX family has to close.

What a DEX execution policy needs beyond LP:

- **Position model.** Token inventory lots (quantity + cost basis) and open
  orders, not a ranged position. A trade has a fill event, not an LP close.
- **Order / quote lifecycle.** Quote → simulate → sign → submit → land →
  confirm → reconcile fill / expiry → cancel. The quote primitives already
  exist in `AdapterSwapsApi` (`quoteSwap`, `prepareSwap`, `simulateSwap`,
  `submitSwap`, `getSwapStatus`) with the Jupiter V2 path
  (`engine/jupiter-v2.ts`, `engine/swap-tx-verify.ts`); fill, expiry and
  cancel are the missing lifecycle facts.
- **Execution policy.** Slippage and max impact (already bounded in config),
  landing and MEV protection (priority fee / Jito paths live in
  `engine/adapter/live/context.ts`), idempotency for retries.
- **Risk.** Per-token exposure caps instead of per-pool exposure; min-ticket,
  wallet reserve, daily drawdown and kill switches are reusable; bin drift,
  IL and OOR gates do not apply.
- **Ledger.** Lot-based realized PnL and an order/fill record beside the
  existing position close row.

Which abstractions have to change:

- **The position model is the main one.** `Position`, the `positions` table,
  and `RebalanceParams` are bin-centric. They need `venue`, `chain_id`, and a
  position kind (`lp` | `spot` | `order`), with the range held as a
  `VenueRange` and identity as a `VenuePositionRef`.
- **Decision verbs.** Keep the LP verbs for LP lanes; introduce a family-tagged
  execution intent so risk, ledger and audit consume one union (`lp` vs
  `spot`) while each family keeps its own evaluate/execute pair.
- **Strategy boundary.** Lane labels (`positionMode`) already exist and can
  carry the family; the shared gate tail (token safety, floors, sizing,
  drawdown) should be reused unchanged, while the LP-only evaluation
  (`evaluate-pool` path, rebalance, fee capture) stays LP-only.

## 5. Blood's role

Blood is the systems/backend language for the **host and tooling**, and
eventually for the **shared kernel layer**. It is never the value or
credential path.

- **Where it already is.** The dual-lane kernel port (`native/blood/*.blood`
  against fixture tables, `scripts/blood/parity.ts`, pinned toolchain in
  `.github/workflows/blood-parity.yml`) — stages 0 and 1 complete per
  `docs/blood-migration.md`. The TUI (`cli/tui.ts`, rendered by Blood since
  stage 5, its golden-frame harness landed in #826 as the render parity seam)
  is done, the frozen Rust host (`native/rust/`) was retired (#890), and the
  next stage is offline tooling.
- **Why early adopter fits the roadmap.** The single binary with many profiles
  and the built-in TUI/CLI story are exactly the "user just runs it" promise.
  For the multi-venue roadmap, the shared kernel layer — range and spacing
  math, penalties, cooldowns, settlement probes — is the part that should be
  language-neutral: pure integer functions with fixture tables. A new venue's
  math written in that shape from day one can cross lanes later without a
  rewrite, and a third implementation is a useful cross-check against Lean.
- **What must stay in TypeScript (two hard lines).**
  1. **Value, identity and secrets.** Keys, signing, wallets, settlement, chain
     SDKs, RPC auth and TLS, and the SQLite / paper ledger stay in TS. Blood's
     crypto and TLS are unaudited and its ownership checker has known gaps.
  2. **Dual lane until parity is measured.** Blood is never on a runtime path
     until its parity gate is green (fixture parity, negative control, law
     checks, observation), and the incumbent lane is not deleted until the
     Blood leg is the one actually shipping. Stage 5 retires modules one at a
     time.
- **Consequence for today.** Do not port an orchestrator; keep new shared math
  as small pure kernels with fixtures, and let the venue adapter contract
  expose that math as plain functions so a future Blood host calls the same
  kernels the TS engine does.

## 6. Sequencing

The smallest refactors that buy the most optionality now, while the system is
small. Each is additive and independently revertible:

1. **Venue and chain identity on positions and decisions.** Add `venue` and
   `chain_id` columns (default `meteora-dlmm` / `solana`) and stamp them from
   the adapter. Bought: every later query and audit is venue-aware; the
   isolated paper tables can collapse into one later without another
   migration. *Landed (v63):* `venue`/`chain_id` exist on the positions,
   snapshots and paper tables, backfilled to `meteora-dlmm` / `solana`.
2. **One venue descriptor.** Fold the capability table and the execution
   registry into one table entry carrying chain, program IDs, semantics and
   execution mode, keeping the existing fail-closed readers as thin wrappers.
   Bought: adding a venue is one entry, not two. *Landed:*
   `engine/venue.ts` is the single descriptor table (id, chain, pool kind,
   capabilities, quoting entry point, execution spec); the legacy capability
   and execution-registry exports are projections over it, so gate semantics
   are unchanged. *Landed (`VenueQuote` + `PoolFacts`):* every descriptor now
  carries `quoteEnter`/`quoteExit` returning a normalized `VenueQuote`
  (output atomics, spot/quoted USD, derived impact), and the exit-impact and
  settlement-shortfall guards consume that instead of calling the Jupiter
  swap seam directly; `chainId` from the descriptor is persisted on position
  writes. The `PoolFacts` projection (`engine/pool-facts.ts`) normalizes
  range/OOR/drift into integer bps and gates bin-only fields (active/lower/
  upper bin, bin step, drift bins, bin utilization) behind the venue
  capabilities, so gates read bps facts instead of DLMM columns.
3. **De-bin the position types.** Adopt `VenueRange` and `VenuePositionRef`
   (already in `engine/venue-model.ts`) inside `Position`, `RebalanceParams`
   and decision targets, converting to SDK units at the adapter edge. Bought:
   the main blocker to every other venue and to the DEX family is removed.
4. **Split `AdapterApi` into `VenueApi` + `ChainContext`** behind the existing
   `AdapterService` facade with no behavior change; Meteora DLMM becomes the
   first implementation of both. Bought: a new chain is a new context, a new
   venue a new adapter, and tests fake one without the other.
5. **One bps edge-distance helper.** Route drift / range-distance checks
   through a shared bps function so tick venues inherit the same gates and
   the same unknown handling. Bought: one gate set across venues. *Landed:*
   `projectPoolFacts` computes signed edge distances and range width in bps
   for bin/tick/price inputs and the drift ENTER gate reads `netDriftBps`.
6. **Kernel discipline for new math.** Every new decision kernel is a pure
   integer module with a fixture table (with a Lean twin when it moves money).
   Bought: a later Blood parity gate is mechanical.

What **not** to do yet:

- No EVM implementation, no `viem` dependency, no Raydium or Orca live SDK
  pin before their paper cohorts and graduation gates (#498, #553).
- No plugin system, dynamic venue loading, or remote venue registry — venue
  constants stay code.
- No generic DEX engine scaffold, order-router abstraction, or spot ledger
  table before a paper spot lane exists.
- No multi-chain signer abstraction ahead of the pluggable signer work (#551).
- No collapsing the per-venue paper tables in the same change as identity
  columns — one seam at a time.
- No port of the orchestrator, TUI, or ledger to Blood outside its staged
  parity gate.
- No growth of `VenueCapabilities` into a general feature-flag system: add a
  flag only when a consumer branches on it.

## 7. Non-negotiables

1. **Single-writer ledger.** The daemon is the one writer of positions,
   settlements and the ledger, in any host language. Harness, CLI and MCP
   writes are inert proposal rows; `prism approve` is the only human approval
   boundary; EXIT is always free.
2. **Safety floors a pack cannot lower.** Tier 0 is the operator envelope and
   packs may only tighten it (`docs/config-layers.md` §9.2): paper stays
   forced, a pack can never flip paper to live, loosen size / drawdown /
   stop-loss / ticket / TVL floors, or disable a local kill switch. New venues
   inherit every existing floor; unknown metrics fail closed.
3. **Config and profile portability.** A profile is a config dir paired with
   its data dir; secrets live in `.env`, never in profiles, packs or argv;
   venue and chain constants live in code, not config; every effective value
   can name its provenance.
4. **Parity gates before any lane switch.** A new venue goes read-only
   inspect → isolated paper lane → live behind a default-off gate → paper
   cohort with `prism audit-pnl` parity. A new language leg goes fixture
   parity → negative control → law checks → observation, keeping the dual lane
   until retirement. Unknown venue, kind or semantics fails closed; unknown
   values are null, never zero; realized PnL is both-legs-or-NULL.
