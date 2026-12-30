# Chaos drills and paper-vs-live realism drift

Issue #895 adds two pre-v1.0 reliability tools:

1. **Real-process SIGKILL crash-recovery drills** (`bench/chaos-drills.test.ts` +
   `bench/chaos/worker.ts`) that kill a running production scan process at
   durable phase boundaries and verify clean convergence on restart.
2. **`prism forensics --paper-drift`**, a read-only report comparing a
   paper/shadow profile SQLite ledger against a live profile ledger on matched
   pools and window.

## Crash-recovery chaos drills

### Architecture

- `bench/chaos/worker.ts` spawns the real production scan `program` against a
  file-backed SQLite DB (`DbLive`) and a deterministic recorded-chain adapter
  (`bench/chaos/chain.ts`). No network is used.
- The recorded chain state is a JSON file holding positions, wallet balances,
  pending fees, confirmed swap receipts and an append-only broadcast log. Every
  adapter mutation is persisted synchronously before returning, so a `SIGKILL`
  leaves a coherent chain-side record for the restarted process.
- `engine/chaos-drill.ts` is the only production hook surface. It is a no-op
  unless **both** `PRISM_CHAOS_DRILL_PHASE` matches the hook's phase and
  `PRISM_CHAOS_DRILL_READY` names a ready-file path. When armed, it writes the
  ready marker durably and parks the thread until the parent sends `SIGKILL`.
- The parent (`bench/chaos/harness.ts`) polls for the ready file (bounded
  timeout), sends `SIGKILL`, confirms the process died by `SIGKILL`, then starts
  a fresh worker process against the same DB and recorded chain.
- `bench/chaos-drills.test.ts` also invokes the real
  `prism audit-pnl --json --db <path>` CLI after each recovery and asserts zero
  drift.

### Drill matrix

| Drill | Crash phase (`PRISM_CHAOS_DRILL_PHASE`) | Durable state at kill | Recovery proof |
| --- | --- | --- | --- |
| Mid-ENTER pending verification | `enter-pending` | On-chain position + broadcast recorded; `execution_operations` submitted; durable pending-ENTER context; no ledger position row yet | Startup reconcile adopts the on-chain position with its entry context; no second entry broadcast; no duplicate row |
| Mid-EXIT close pending verification | `exit-pending` | Chain position closed + exit broadcast recorded; exit operation confirmed; row still open with `close_pending_verification_at` | Pending-close reconcile sees the chain position absent, closes the row once with honest `NULL` realized (both-legs-or-NULL) and a resolution event; no second exit broadcast |
| Mid-partial-settlement chunk | `settlement-chunk` | Partial chunk swap confirmed on chain; parent job `submitted` with signature; remainder job durably queued `pending` | Restart reclaims after the 5-minute claim lease, resolves the submitted chunk via `getSwapStatus`/`getConfirmedSwapOutput` (no resubmit), sells the remainder once, finalizes the group exactly once |
| Mid-fee-claim | `fee-claim` | Claim tx on chain; `fee_claims` row, position cumulative fees, `lastFeeClaimAt` and CLAIM event durable; destination conversion/compound not yet run | Restart sees pending fees zero and never broadcasts another claim or double-books the cumulative/CLAIM row |

### Deterministic fault-injection drills

The same recorded-chain adapter injects deterministic RPC/chain faults (no
network) so the recovery paths can be exercised without a real outage. Each
fault drill asserts zero duplicate broadcast signatures and `audit-pnl` drift
of zero:

| Drill | Injected fault | Proof |
| --- | --- | --- |
| RPC 429 storm + failover mid-EXIT | Two pre-broadcast exit attempts reject with HTTP 429, then the next attempt succeeds | Exactly one exit broadcast; the ledger closes and `audit-pnl` drift is 0 |
| Stale blockhash reconciliation | The first exit attempt rejects with a stale-blockhash error before any chain mutation | The retry broadcasts once with a fresh envelope; no duplicate signature |
| Split-brain primary/fallback RPC close verification | Wallet-wide position reads fail and the first direct presence probe errors; the fallback probe reports the account absent | Pending close resolves to absent without a second exit broadcast; drift is 0 |
| Priority-fee spike during an active-bin drop | Active bin drops out of range while the exit priority fee spikes to 5M micro-lamports/CU | The production `selectedPriorityFeeInstruction` clamp keeps the exit fee within the hard lamport cap; exactly one exit broadcast; drift is 0 |

### Expected invariants and thresholds

- **Zero double-broadcast:** the recorded chain broadcast log has exactly one
  entry, exit or claim broadcast; the settlement drill has exactly two
  `settlement-swap` broadcasts (one chunk + one remainder) with distinct
  signatures. `duplicateBroadcastSignatures === 0`.
- **Zero orphaned exposure / phantom rows:** every recorded on-chain position
  has exactly one matching open ledger row, and every closed ledger row has no
  chain position. `pendingCloseRows === 0` and `pendingEnterContexts === 0`
  after recovery.
- **No double-counted realized PnL:** the settlement group has one EXIT event,
  both jobs carry the same finalized realized figure as the position row, and
  sum of job outputs matches the post-sale proceeds.
- **Ledger convergence:** `prism audit-pnl --json` exits `0` with
  `counts.drift === 0` and `counts["rent-unaccounted"] === 0`. The mid-EXIT
  drill intentionally reports one `unpriced` close: the chain close happened
  while the ledger had no priced withdrawal, so the both-legs-or-NULL rule
  records `NULL` rather than fabricating a value.
- **Determinism:** the normalized report has no timestamps or random ids and is
  written to `bench/tmp-chaos/chaos-report.json` (ignored by git, regenerated by
  the suite).

The settlement drill's recovery worker applies a deterministic clock offset
(`--clock-offset-ms`, 10 minutes) so the crashed worker's 5-minute settlement
claim lease and 1-second retry backoff are expired without wall-clock sleeps.

### Running

```bash
bun run test:chaos
timeout 240 bun run test -- bench/chaos-drills.test.ts
```

## Paper-vs-live realism drift (`prism forensics --paper-drift`)

`prism forensics --paper-drift [paper.db|data-dir] --live-db <live.db>` opens
both profile SQLite databases strictly read-only and compares their closed
positions over the same window. The v0.26.0-compatible spelling
`--paper-drift --paper-db <path>` remains supported; a bare `--paper-drift`
with no path, or two differing paths, is rejected. `--live-db` defaults to
`--db`; `--window <days>`
defaults to **7** for this mode (`--all` scans all history); `--json` emits the
`schemaVersion: 1` document and `--top <n>` bounds the per-pool rows (max 50).
`--paper-drift` cannot be combined with `--reconcile`.

The paper argument accepts either a direct SQLite `.db` file or a Prism data
directory containing `prism.db`. A missing file, a directory without
`prism.db`, or an unreadable database fails with an actionable non-zero exit;
neither DB is created, migrated or mutated.

The human output is plain text and does **not** require the Blood renderer;
the regular forensics text report is unchanged.

### Matching and cohorts

- A pool is **matched** when both sides have at least one economic closed
  position on that pool in the window. The report carries an `overall` cohort
  (every economic close) and a `matched` cohort (only matched-pool closes), so
  an operator can separate selection effects from realism drift.
- Non-economic closes are quarantined by the shared ledger classifier
  (`tx_history_backfill`, empty reaps, unverified zero fills, zero-deposit
  rows) and excluded from every cohort; `quarantinedCloses` reports the count.
- Live rows ignore `paper-*` / pubkey-less / paper-exited rows; paper rows
  ignore live pubkeys. Synthetic `rollback:` / `orphan:` settlement jobs are
  excluded.

### Metric definitions (all drifts are `paper - live`)

| Metric | Paper source | Live source | Drift field |
| --- | --- | --- | --- |
| Closes / priced / unpriced | `positions` economic closes in the window | Same in live DB | Counts; `unpricedCount` = NULL `realized_pnl_usd` |
| Win rate | `realized_pnl_usd > 0` / priced closes | Same | `winRateDeltaPp = (paper - live) * 100` |
| Realized USD / SOL | Sum over priced closes; stored event-time `realized_pnl_sol` | Same | `netPnlSolDelta = paper - live` |
| Avg PnL/trade | Realized USD / priced closes | Same | — |
| Avg return % | Mean `realized_pnl_usd / deposited_usd` per priced close | Same | `avgPnlPctDeltaPp` |
| Return on capital % | Priced realized USD / same-cohort deposited USD | Same | — |
| Avg hold | `closed_at - timestamp` over valid closes | Same | — |
| Fee yield % | `cumulative_fees_claimed_usd / deposited_usd` | Same | `feeYieldBiasRatio = paper / live` when live > 0 |
| Fee accrual error | — | — | `feeAccrualErrorUsd = paper - live`; `feeAccrualErrorPct` |
| Execution overhead | EXIT metadata `modeledCostsUsd` | Measured `entry_overhead_usd` (positive only) + confirmed `settlement_jobs.execution_cost_usd` | `overheadDragUsdPerTrade`; `overheadGapBps` |
| Swap / settlement slippage | EXIT metadata `exitShortfallUsd + exitSlippageUsd` | Confirmed settlement `execution_cost_usd` | `slippageShortfallDriftUsd` |
| Priority-fee drag | ENTER/EXIT metadata `entryPriorityFeeUsd` | ENTER metadata `prepReceipts[].feeUsd` | `priorityFeeDragUsd` |
| Fill rate | `audit` ENTER rows (`executed = 1 / all ENTER`) | Same | `fillRateDeltaPp = (paper - live) * 100` |

`overheadPerTradeUsd` is the mean measured overhead per economic close;
`overheadPercentOfCapital` is overhead over deposited capital for that cohort.
A stored live `entry_overhead_usd = 0` is legacy/unmeasured (never a measured
free entry), and `nullOverheadCount` reports every close whose overhead could
not be measured; those rows are excluded from overhead averages, never booked
as zero. Likewise `unpricedCount` / `unpricedSolCount` count realized values
that stay NULL and are excluded from PnL and win-rate averages.

### Verdict and advisory buffer

The calibration verdict is sample-gated first:

- `insufficient_sample` when fewer than **5** matched pools, fewer than
  **10** economic closed trades per side, fewer than **10** priced closes per
  side, or no comparable priced PnL exists. It never recommends a buffer.
- Otherwise, a matched average-return gap above **+1pp** is
  `paper_optimistic`; below **-1pp** is `paper_pessimistic`; within the band
  the verdict falls back to the win-rate (5pp), overhead (25bps of capital) and
  fill-rate (5pp) tolerances before reporting `calibrated`.

For `paper_optimistic`, `verdict.recommendedBufferBps` is the ceiling of the
larger of the return gap (`avgPnlPctDeltaPp * 100`) and the measured
live-over-paper overhead gap in basis points of capital. It is **advisory
only**: the report never mutates config, sizing or execution policy.

### DLMM Pro paper book

When the paper DB has `dlmm_pro_paper_positions`, an additive block reports the
closed sample size, priced wins/win rate, realized PnL, average `entry_tvl_usd`,
and the share of closes below the **$20,000** low-TVL realism threshold
(`lowTvlCloses` / `lowTvlSharePct`). A missing table yields `dlmmPro: null`; a
legacy table without `entry_tvl_usd` or `pair_name` still reads its priced rows
and leaves those TVL fields NULL.

### Fail-closed / unknown rules

- Missing DBs, missing `prism.db` in a directory, and unreadable files throw an
  actionable error (CLI exits 1).
- Reads are SQLite `readonly`; optional tables (`audit`, `position_events`,
  `settlement_jobs`, `dlmm_pro_paper_positions`) and older columns are handled
  with NULL projections instead of failing the read.
- Every unknown metric stays `null`; nothing is fabricated as zero. Empty or
  unmatched ledgers report `matchedPoolCount: 0` and `insufficient_sample`.
- Unmatched pools are reported separately (`paperOnlyPools`, `liveOnlyPools`,
  counts) and never enter the matched cohort.

### Tests

`bench/paper-drift.test.ts` covers exact matched-pool identities, the
optimistic verdict and buffer math, both insufficient-sample floors, DLMM Pro
present/missing/legacy tables, unpriced PnL and null-overhead exclusion, the
7-day default, data-directory resolution, read-only byte stability, a
`fast-check` property over aggregation identities, and real CLI `--json` +
plain-text invocations with missing-path failures, including the retained
v0.26.0 `--paper-drift --paper-db` alias and the bare-flag rejection.
