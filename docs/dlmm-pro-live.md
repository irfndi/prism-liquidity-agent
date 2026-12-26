# Meteora DLMM Pro live API contract & readiness (Issue #521, P1)

Status: **paper-only lane, live-probed.** The read-only client
(`engine/venues/dlmm-pro-readonly.ts`), the market provider
(`engine/dlmm-pro-market-service.ts`) and the isolated paper lane
(`engine/dlmm-pro-paper-service.ts`) now speak the REAL live DLMM Pro API.
Nothing here can sign, swap, or open a live position; the lane is registered
`paper-only` in `engine/venues/registry.ts` and every row persists only to the
isolated `dlmm_pro_paper_positions` table.

This document records the API contract, the fail-closed mapping, the verified
program IDs, and the ADR promotion gate that must clear before any live DLMM
Pro executable is wired.

## API host & endpoints

| Item | Value |
| --- | --- |
| Base URL (default) | `https://dlmm-pro.datapi.meteora.ag` |
| Override | `DLMM_PRO_API_URL` (empty = built-in default) |
| Single pool | `GET /pools/<poolAddress>` → one pool object (no envelope) |
| Pool list | `GET /pools?page=<n>&page_size=<n>` → `{ total, pages, current_page, page_size, data: [pool, ...] }` |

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

| Live field | Mapped to |
| --- | --- |
| `address`, `token_x`, `token_y` | pool identity + `tokenX`/`tokenY` (mint `address`, symbol, decimals, `price`) |
| `tick_current_id` | `liquidity.currentTick` / `dlmmPro` tick data |
| `pool_config.tick_spacing` | `dlmmPro.tickSpacing` / `spacingBps` |
| `current_price` | `dlmmPro.priceNative` (tick+decimals derivation only when absent) |
| `tvl` | `tvlUsd` |
| `volume["24h"]` | `volume24hUsd` |
| `fees["24h"]` (fallback `limit_order_fees["24h"]`) | `fees24hUsd` (measured print; never synthesized) |
| `pool_config.base_fee_pct` | `dlmmPro.feePctNow` / `feeRatePpm`; flat `feeSchedule` ONLY when `pool_config.has_fee_scheduler === false` |
| `pool_config.is_activated` | `dlmmPro.isActive` + ENTER activation gate |
| `add_liquidity_enabled` / `remove_liquidity_enabled` / `swap_enabled` | deposits / withdrawals / remove-liquidity gates + `actionsDisabled` |
| `is_blacklisted` | `safety.blacklisted` (fail-closed) |
| `token_x`/`token_y` `.is_verified` / `.freeze_authority_disabled` | `safety.verifiedX|Y` / `safety.freezeDisabledX|Y` |
| `created_at` | `dlmmPro.poolCreatedAtMs` (already **milliseconds**; values `< 1e12` are treated as seconds) |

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

| Program | ID | Verification |
| --- | --- | --- |
| Meteora DLMM Pro | `dPro1D5wiqnGMH8vMDG23jh35btTHoWdyqXjqkqxe8n` | Live pool `2PraS1oYLZX24eT96wbCEosd7GHULPAiMoF7sj1HDjkF` (`GET /pools/<addr>`) is owned by this program on mainnet RPC |
| Meteora DLMM (classic) | `LBUZKhRxPF3XUpBCjp4YzTKgLccjZhTSDM9YuVaPwxo` | `engine/pool-kind.ts` registry constant |
| Orca Whirlpool | `whirLbMiicVdio4qvUfM5KAg6Ct8VwpYzGff3uctyCc` | `engine/pool-kind.ts` registry constant |
| Raydium CLMM | `CAMMCzo5YL8w4VFF8KVHrK22GGUsp5VTaW7grrKgrWqK` | `engine/pool-kind.ts` registry constant |

The venue registry (`engine/venue.ts`) remains the single source of
program→venue truth; an optional payload `programId` that disagrees with the
DLMM Pro ID still rejects the snapshot.

## ADR promotion gate (live enable is approval-required)

The ADR guardrails for live venues (recorded for the venue-agnostic live seam
in `docs/raydium-live-clmm.md`) apply unchanged. **This slice only repairs the
read-only/paper data path; no live DLMM Pro executable exists.** Promotion is
gated on all of the following:

1. **Paper evidence review:** a DLMM Pro paper cohort (closes, profit factor,
   drawdown, fee realization) reviewed by the operator, with promotion
   criteria recorded — the current universe is small-TVL/new pools (probe:
   only 4 of the first 200 pools clear `$20k` TVL; default paper floors
   currently admit none of them), so floors must be calibrated to real data
   before drawing conclusions.
2. **SDK pin + read fixtures:** exact-pin the official DLMM Pro SDK (or
   documented CPI surface), commit mainnet read fixtures, assert program-ID
   ownership on every instruction.
3. **Position identity & lifecycle:** position-NFT/account identity, exact
   tick math, collect/close semantics, reconcile, stale-read handling, and
   both-legs-or-NULL settlement wired through the venue-agnostic contract
   (`engine/venue-execution.ts`).
4. **Gate parity:** token-risk/blacklist/freeze screening, fee/IL and
   volume-authenticity semantics for tick venues, min-ticket/percentage caps,
   exit-impact probe on the non-major leg.
5. **Canary sizing + rollback:** dedicated tiny caps, paper-first soak on the
   live profile shape, clean `prism audit-pnl` closes, and a single
   default-off live opt-in kill switch (planned for Slice 2; it does not
   exist yet).
6. **Formal re-run:** `bun run verify` green including the new Lean/TLA
   controls and negative controls after wiring.

Until then the lane stays opt-in paper only (`DLMM_PRO_PAPER_ENABLED=true`
**and** `PAPER_TRADING=true`), with the isolated ledger and reset-generation
guard documented in `docs/dlmm-pro-paper-lane.md`.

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
