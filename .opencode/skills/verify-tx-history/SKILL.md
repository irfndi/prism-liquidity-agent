---
name: verify-tx-history
description: Check the tx-history backfill watermark invariants (advance only on a complete sweep, deferred writes on any unread transaction, idempotent known-row skip, monotone watermark, eventual head) against TxHistory.tla and the sweep tests. Use when touching engine/tx-history/sweep.ts, engine/tx-history/dlmm-decode.ts, engine/tx-history/rpc-pool.ts, engine/tx-history/http-chain.ts, engine/tx-history-reconcile.ts, or the tx_history_last_signature metadata keys.
---

# Verify tx-history backfill

## The promise

- The watermark (`tx_history_last_signature` / `_ts`) advances **only on a
  complete sweep**: `complete = completeWindow && readFailures === 0 &&
  counters.failed === 0 && counters.unresolved === 0`. A page fetch that
  throws aborts before any decode/insert; a truncated (maxSigs) window, a
  failed decode, or a failed/unresolved insert retains the watermark.
- **Deferred writes:** when any transaction in the window is unread
  (`readFailures > 0`), the sweep commits NO rows at all — a fold picked
  from an incomplete window could carry a provisional close whose true
  earlier close sits in the unread transaction, and the known-row skip
  would make that wrong row unrecoverable on replay. Insert-phase
  failures (no row written) are safe to retry and do not defer.
- Replay is idempotent: a known row (`existing !== null` → `"known"`) is
  never re-inserted or overwritten; `inserted ⊆ decoded` (in some sweep);
  no signature at or below the watermark is reprocessed as new; the
  watermark is monotone and never covers an uninserted signature.
- Liveness: with failures exhausted, a complete sweep eventually advances
  the watermark to the head (weak fairness on the sweep step).
- The sweep respects the caller's gates (disabled/paper never touch the
  watermark — the production caller gates before `runTxHistorySweep`),
  the dedicated multi-RPC pool pacing/rotation, and the adoption policy
  of reconcile (scan-set only when external adoption is off).

## The harm if it breaks

Advancing the watermark on a partial sweep is the defect this model was
written for: every signature past the failure is never re-scanned and its
missed open+close is lost forever — the position disappears from neither
reconcile (point-in-time) nor history, so exposure and realized PnL are
silently wrong. Committing rows from an incomplete window can persist a
provisional close that replay can never correct. A non-idempotent insert
duplicates closed-missed rows and double-counts history.

## Where the property lives

- `engine/tx-history/sweep.ts`: `runTxHistorySweep` →
  `executeTxHistorySweep` (collect → decode → insert → advance ordering;
  `await advanceWatermark(...)` guarded by `complete`),
  `sweepCompletes(completeWindow, readFailures, counters)`,
  `insertClosedPositions` (deferred-write branch: `readFailures > 0`
  returns `DEFERRED_COUNTERS`), `insertOneClosed` (known-row skip),
  `advanceWatermark` (newest signature + timestamp), `isDlmmCandidate`.
- `engine/tx-history/dlmm-decode.ts`: candidate detection, DLMM
  instruction decode (top-level + inner), event folding
  (`applyTxHistoryEvents`), wallet token deltas from
  pre/postTokenBalances.
- `engine/tx-history/rpc-pool.ts`: `resolveTxHistoryRpcUrls` (dedicated
  pool, falls back to the adapter RPC legs keyless), per-leg 429
  parking/rotation, `TX_HISTORY_RPC_MIN_INTERVAL_MS` pacing. JSON-RPC
  `-32015` (transaction version not supported) is classified as a
  non-transient endpoint-capability error: it rotates once across untried
  legs for that logical call without parking or consuming the retry budget,
  while the other `-32099..-32000` server errors remain transient.
- `engine/tx-history/http-chain.ts`: `createHttpTxHistoryChain` — the
  standard JSON-RPC chain (Helius enhanced is an optional accelerator,
  never a requirement); `getTransaction` requests
  `maxSupportedTransactionVersion: MAX_SUPPORTED_TRANSACTION_VERSION` (1)
  so v1 transactions decode.
- `engine/solana-tx-version.ts`: shared `MAX_SUPPORTED_TRANSACTION_VERSION`
  (1), imported by the tx-history HTTP chain and the live adapter meta reads
  (`engine/adapter/live/context.ts` landing monitor,
  `engine/adapter/live/swaps-and-quotes.ts` confirmed swap output/fee).
- `engine/tx-history-reconcile.ts`: barrel re-exporting the sweep; the
  production caller in `engine/program.ts` gates on
  `TX_HISTORY_RECONCILE_ENABLED` (default off, live-only) and passes the
  adoption policy through.
- `engine/tx-history/types.ts`: `TX_HISTORY_LAST_SIGNATURE_KEY`,
  `TX_HISTORY_LAST_TS_KEY`, `TxHistorySweepDeps`/`TxHistorySweepResult`.
- Formal: `native/tla/TxHistory.tla` — invariants `WatermarkNeverPastFailure`,
  `InsertedSubsetDecoded`, `IdempotentInserts`, `NoReinsertAtOrBelowWatermark`,
  `WatermarkMonotone`, `WatermarkCoveredInserted`, `EventuallyAtHead`,
  `TypeInvariant`; `TxHistoryFixed.cfg` (pass), `TxHistoryBuggy.cfg`
  (`AdvanceOnPartial` → `WatermarkNeverPastFailure`); registered in
  `scripts/tla-verify.sh`. There is **no Lean kernel** for this lane.
- Tests: `bench/tx-history-reconcile.test.ts`,
  `bench/tx-history-sweep-guard.test.ts`, `bench/adapter-tx-version.test.ts`.

## Run the check

```bash
bun run test -- bench/tx-history-reconcile.test.ts bench/tx-history-sweep-guard.test.ts && bun run verify:tla
```

Pass: both suites pass (complete-sweep advance, partial/truncated retain,
deferred writes on unread transactions, known-row replay, keyless chain),
and `TxHistoryFixed` reports `ok` while `TxHistoryBuggy` violates exactly
`WatermarkNeverPastFailure`.

One config: `node_modules/.bin/everystate -json -config native/tla/TxHistoryFixed.cfg native/tla/TxHistory.tla`.

## If it fails

1. **Read the invariant.** `WatermarkNeverPastFailure` →
   `if (complete) await advanceWatermark(...)` in `executeTxHistorySweep`
   lost its guard, or `sweepCompletes` grew a loophole (e.g. dropping
   `unresolved === 0`). `IdempotentInserts` /
   `NoReinsertAtOrBelowWatermark` → the known-row skip in
   `insertOneClosed` drifted. `WatermarkCoveredInserted` → rows are
   inserted after the advance, or the advance uses a newer signature than
   the inserted set.
2. **Confirm against the code, not just the model.** The model folds
   every incompleteness source into one `sweepFailed` budget; check the
   real source (fetch throw, null raw fetch, insert failure, truncated
   window, unresolved pool write) still retains the watermark.
3. **Real break = restore the guard.** Never weaken the invariant or
   delete the buggy control. A genuine semantics change updates
   `TxHistory.tla`, both configs, and this skill together.

## Prove the check still works

The negative control runs on every `verify:tla`. Scratch breaks the tests
must catch (revert after): advance unconditionally at the end of
`executeTxHistorySweep`; drop `counters.unresolved === 0` from
`sweepCompletes`; insert rows even when `readFailures > 0`; remove the
`existing !== null` skip in `insertOneClosed`.

## Scope and limits

- **Modeled (TLA+)**: finite signature prefix, bounded run-wide failure
  budget, fetch-abort/decode-fail/insert-fail folded into
  incompleteness, deferred writes when reads failed, known-row
  idempotence, monotone watermark, weak-fairness liveness to the head.
- **Not modeled**: DLMM instruction decoding correctness, token-delta
  computation, RPC paging/429 rotation behaviour of the dedicated pool,
  the disabled/paper caller gate, and Helius-enhanced vs keyless path
  equivalence — covered by the TS tests. Page-fetch abort jumps straight
  to the exhausted inserting phase in the model, exactly like the TS
  catch; the maxSigs truncation is subsumed as incompleteness. Transaction
  version negotiation (`maxSupportedTransactionVersion: 1` / v1 decode) and
  the JSON-RPC `-32015` capability classification are RPC-transport
  behaviour outside the model too — pinned by the TS tests.
- **No Lean kernel** exists for tx-history; do not claim parity cover.
  A follow-up kernel is optional — the TLA contract is the formal claim.

## Coverage record

| Covered files | Covered symbols |
| --- | --- |
| `engine/tx-history/sweep.ts` | `runTxHistorySweep`, `executeTxHistorySweep`, `sweepCompletes`, `insertClosedPositions`, `insertOneClosed`, `advanceWatermark`, `isDlmmCandidate` |
| `engine/tx-history/dlmm-decode.ts`, `engine/tx-history/rpc-pool.ts`, `engine/tx-history/http-chain.ts`, `engine/solana-tx-version.ts` | decode/fold/deltas, pool resolution + pacing (`-32015` capability classification), keyless HTTP chain (v1 `getTransaction` requests; TS tests, not in TLA) |
| `engine/adapter/live/context.ts`, `engine/adapter/live/swaps-and-quotes.ts` | live adapter `getTransaction` meta reads pinned to `MAX_SUPPORTED_TRANSACTION_VERSION: 1` (TS tests, not in TLA) |
| `engine/tx-history-reconcile.ts`, `engine/tx-history/types.ts` | barrel exports, `TX_HISTORY_LAST_SIGNATURE_KEY`/`_TS_KEY`, sweep deps/result types |
| `engine/program.ts` | caller gates (`TX_HISTORY_RECONCILE_ENABLED`, live-only, adoption policy) |
| `native/tla/TxHistory.tla` + configs, `scripts/tla-verify.sh` | 8 invariants, fixed pass + watermark buggy control |
| `bench/tx-history-reconcile.test.ts`, `bench/tx-history-sweep-guard.test.ts`, `bench/adapter-tx-version.test.ts` | real-code companion tests (v1 decode/watermark, `-32015` fail-fast, adapter meta reads) |

Last confirmed in sync at commit: `9eca9d37` (tx-history v1 support +
`-32015` non-transient classification: `bun run test -- bench/tx-history-reconcile.test.ts bench/tx-history-sweep-guard.test.ts bench/adapter-tx-version.test.ts`,
`bun run verify:tla` (all configs, 0 Java), `bun run typecheck:tsc`,
`bun run lint`, `bun run docs:audit`, and `bun run format:check` all green;
`executeTxHistorySweep` complete/advance ordering and the deferred-write
branch re-read — unchanged).
