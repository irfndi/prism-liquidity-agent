# Multi-venue / multi-chain direction: pool-kind foundation

Status: **P0 landed (this change)** — taxonomy + fail-closed gates, no new
trading. DLMM Pro itself is beta until at least the 0.2.0 mainnet deployment
(17 Dec 2026, breaking); nothing here trades on it yet.

Note on composition: `main` already carries the multi-venue expansion
(`engine/venue.ts` capability registry, Raydium/Orca read-only + paper
lanes, `venue-execution.ts` live seam — see
`docs/plan/2026-12-15-multi-venue-expansion.md`). This change deliberately
composes with that registry instead of duplicating it: it registers the one
venue the registry lacked (`meteora-dlmm-pro`) and adds only what the
registry does not carry — pricing-kind classification, `spacingBps`
normalization, scheduled-fee maths, the activation/circuit-breaker ENTER
guard, and native-limit-order support.

## Why: bins don't travel, ticks do

Classic DLMM bins are a Meteora-only invention. Every other concentrated
venue speaks ticks: √price, tickSpacing, `liquidity_net`, position NFTs.
Normalizing Prism on ticks/bps/percent (via `spacingBps`, where DLMM
binStep is already bps and CLMM tickSpacing counts 1bp ticks) makes the
strategy kernel venue-agnostic; each venue is then just an adapter that
translates native units at its boundary.

| Venue | Kind | Chain(s) | Grid | Position | Native limit orders | Fee shape |
|---|---|---|---|---|---|---|
| Meteora DLMM | `dlmm` | Solana | bins | position account | LO-mode pools only (Prism W14-blocked) | base + volatility, ≤10% |
| Meteora DLMM Pro | `dlmm_pro` | Solana | ticks 0.01% | Token-2022 NFT, ≤45 ranges | **every pool, maker earns 50% of LO fee share** | fixed/time/mcap decay 0.01–99% |
| Meteora DAMM v2 | `cpmm`* | Solana | full-range CP | NFT | no | scheduled, ≤99% |
| Orca Whirlpool | `orca_whirlpool` | Solana (Eclipse deployment shut Mar 2026 — Solana-only again) | ticks | NFT | no | tier 0.01–2%, optional adaptive |
| Raydium CLMM | `raydium_clmm` | Solana | ticks | NFT | CLMM LO indexed by third parties, not Prism | tier 0.01–1%, LP keeps 84% |
| Uniswap v3/v4 | `uniswap_v3` / `uniswap_v4` | Ethereum, Base, Arbitrum, +20 chains (v4) | ticks | NFT (v4: ERC-6909) | v4 hooks only, not native | tier / hook-dynamic |

*DAMM v2 is tagged `cpmm` in the taxonomy for now; it gets its own adapter
only if a passive full-range lane is ever wanted.

Volume context (Oct–Nov 2026, 30d): Jupiter aggregator $13.3B routes most of
it; Orca ~$7.8B, Raydium ~$5.5B, Meteora DLMM ~$4.0B. A DLMM-only Prism sees
a minority of Solana LP opportunity and none of EVM. DLMM Pro TVL was still
only ~$0.63M on 15 Dec — the direction is right, the liquidity is not there
yet. Jupiter's Metis router already routes Orca/Raydium/Meteora DLMM
(`excludeDexes=Raydium,Orca+V2,Meteora+DLMM`); DLMM Pro router coverage is
claimed by Meteora, not yet independently verified.

## What P0 does (this change)

- `engine/pool-kind.ts` — pure taxonomy: program-id classification
  (exact-match or null, never guessed), tick-vs-bin kinds, position identity
  (account/NFT/LP-token), native-limit-order support (DLMM Pro only today),
  `spacingBps`, pct→ticks/steps conversion, scheduled-fee maths
  (`feePctAt`, closed-form `expectedAverageFeePct`), and the fail-closed
  `poolEnterEligibility` trapped-capital guard (activation + circuit-breaker
  state must be *known open* before a tick-venue ENTER).
- `PoolState`/`DiscoveredPool` carry optional `poolKind` + `spacingBps`;
  the live adapter tags everything it serves `dlmm` (zero behaviour change,
  legacy fixtures compile unchanged).
- Market gate rejects *known* non-`dlmm` rows as shadow-only, so a future
  DataAPI/indexer feeding DLMM Pro pools can never leak them into binStep
  gates or the DLMM scan loop.

## Agility upgrades this unlocks (engine)

1. **Per-venue adapters behind the existing `AdapterApi` seam**
   (`../../engine/services.ts`): `DlmmAdapter` today becomes
   one of N; reads (pool state, ticks) are venue-parallelizable, decisions
   stay sequential as today. One venue's RPC outage degrades to that venue
   being skipped, not the whole scan.
2. **Event-driven order lane**: limit orders fill outside scan cycles, so
   the monitor (fill/cancel/collect) must be timer/event-driven per venue,
   not cycle-driven — the first Prism feature that cannot wait for the next
   scan.
3. **Gas-aware economics per chain**: Solana rent is refundable and claims
   are cheap; EVM claims/rebalances cost real gas. Claim cadence,
   min-ticket and rebalance intervals become per-chain parameters, not
   globals. `expectedAverageFeePct` similarly replaces snapshot fee-APR
   ranking wherever fees are scheduled.
4. **Per-venue circuit breakers** mirror the DLMM Pro program breaker:
   `ActionDisabled`-class failures pause that venue's ENTERs, never EXITs
   attempts on other venues.

## Strategy upgrades this unlocks (profitability)

1. **Real limit orders (W14 unblocked on DLMM Pro)**: dip-bid ladders
   replacing below-market single-sided runner/launch entries (capital earns
   maker fees while resting, fills at exact tick, no OOR bleed); TP-ask
   ladders replacing tp-ladder full closes and Jupiter settlement sales
   (the 15.7% spot-shortfall loss class). Pro provides trusted NFT linkage,
   batch fill state, exact-in quotes including LO liquidity, and
   amounts-from-liquidity — the four facts W14 was blocked on.
2. **Cross-venue capital allocation**: same pair on DLMM bins vs DLMM Pro
   ticks vs Orca vs Raydium — pick by expected fee capture *after* each
   venue's LP fee share (90%/90%/87%/84%), decay schedule and exit cost,
   not by headline APR. One pair, best venue wins.
3. **Fee-schedule timing**: enter cliff-fee pools at activation, harvest
   the decay, rotate out as the schedule decays (`expectedAverageFeePct`
   over the intended hold, never the cliff print).
4. **Multi-range shapes**: Wave/custom weights in one NFT (tight core +
   wide tails) instead of the `MAX_POSITIONS_PER_POOL` workaround;
   `compoundFees` one-tx claim+redeposit for the compound destination.

## Roadmap

- **P0 (this change)** — taxonomy, tagging, shadow-only gate. No trading.
- **P1** — DLMM Pro *paper* adapter + Pro pool discovery tagging from the
  indexer; tick-based range/drift conversion in the strategy kernel
  (Lean tick twins + laws first, per repo rules); eligibility gate wired
  into ENTER. Go-live needs: 0.2.0 stable, audit published, DataAPI quoting
  measured Pro fees (the datapi-only trust model needs a Pro source).
- **P2** — DLMM Pro live + limit-order lane (dip bids, TP asks), NFT
  delegate custody model (user holds NFT, Prism wallet delegated,
  payouts forced to owner ATA).
- **P3** — Orca/Raydium CLMM adapters (same tick kernel, Solana-first);
  EVM/Uniswap only after a chain abstraction exists (signing, gas, RPC,
  wallet) — deliberately last, highest fixed cost.

## Explicit non-goals

- No EVM code, no cross-chain bridging/hedging, no DAMM v2 lane in this
  wave. No tickSpacing→binStep fee modelling under any circumstances.
- No DLMM Pro live trading while the program is pre-0.2.0 or unaudited.
