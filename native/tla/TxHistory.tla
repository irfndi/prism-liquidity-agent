---- MODULE TxHistory ----
\* Formal model of the tx-history backfill watermark safety contract in
\* `engine/tx-history-reconcile.ts` (AX-X, #385): a sweep pages the wallet's
\* signatures from the `tx_history_last_signature` watermark, decodes the
\* DLMM-touching ones, inserts closed-missed position rows, and advances the
\* watermark ONLY on a complete sweep.
\*
\* Mapping to the runtime (`executeTxHistorySweep`):
\*   - signatures are the finite chain sequence 1..NumSigs, oldest first;
\*     `watermark` is the covered prefix length (0 = no watermark yet, the
\*     TS null). A complete sweep covers watermark+1..NumSigs and advances
\*     the watermark to the head (`advanceWatermark` to the newest sig).
\*   - phases: fetching = `collectSignatures` paging, decoding =
\*     `fetchCandidates` + `buildEvents` (raw fetch + instruction decode),
\*     inserting = `insertClosedPositions`, done = TS status "complete",
\*     failed = TS status "partial"/"failed" (processing finished or threw
\*     with the watermark retained). Disabled/paper sweeps never touch the
\*     watermark and are not modeled.
\*   - `complete` in TS is `completeWindow && failures === 0 &&
\*     counters.failed === 0 && counters.unresolved === 0`. The model
\*     folds every incompleteness source into `sweepFailed`: a page fetch
\*     that throws aborts the sweep BEFORE any decode/insert (FetchAbort
\*     jumps straight to the exhausted inserting phase, exactly like the
\*     TS catch), a null raw fetch skips that signature's decode
\*     (DecodeFail), a failed row insert skips that row (InsertFail), and
\*     a transient unresolved pool write skips its row exactly like
\*     InsertFail (no row is written, the sweep is not complete). The
\*     maxSigs truncated-window incompleteness (`completeWindow = FALSE`)
\*     is subsumed the same way: like the modeled sources it retains the
\*     watermark, and replaying the window next sweep is the same
\*     reprocessing this model explores.
\*   - each signature stands for one closed-missed candidate row (the TS
\*     row is keyed by position pubkey and needs its open+close pair
\*     decoded; the model collapses the pair to its candidate signature).
\*     `inserted` is the set of rows in the DB; `insertCounts[s]` counts
\*     successful inserts of s, making the known-row skip in
\*     `insertOneClosed` (`existing !== null -> "known"`) checkable.
\*   - `decoded` is every candidate ever successfully decoded, and
\*     `failedPending` the signatures whose latest fetch/decode outcome is
\*     a failure (a later successful decode clears the mark). When any
\*     read fails this sweep (`readFailed`), the TS sweep DEFERS every
\*     write (`counters` stay zero): with a transaction unread, the fold
\*     may have picked a provisional close whose true earlier close sits
\*     in the unread transaction, and committing it would be
\*     unrecoverable on replay (the known-row skip would keep the wrong
\*     row). Insert-phase failures are different (no row written, safe to
\*     retry), so writes proceed whenever reads were clean. The insert
\*     contract stays `inserted \subseteq decoded` (decoded in SOME
\*     sweep), now strengthened: a row is inserted only by a sweep whose
\*     reads all succeeded.
\*
\* The defect this model was written for is advancing the watermark on a
\* partial/failed sweep: every signature past the failure is then never
\* re-scanned, and its missed close is lost forever. AdvanceOnPartial =
\* FALSE is the runtime (`if (complete) await advanceWatermark(...)`);
\* TRUE selects the defective build and must violate
\* WatermarkNeverPastFailure.
\*
\* Environment failures (fetch throw, decode skip, insert failure) are
\* nondeterministic but bounded by MaxFailures across the whole run, which
\* keeps the model finite: a signature can be failed, then recovered by a
\* later sweep, at most within that budget.
\*
\* Liveness is weak and explicit: with failures exhausted, a complete
\* sweep eventually advances the watermark to the head (WF on Step, the
\* disjunction of all non-stutter actions, as in TaExhaustion). Each sweep
\* either fails (consuming budget) or completes, so the head is reached
\* within MaxFailures+1 sweeps.
\*
\* Run:
\*   bunx everystate -config TxHistoryFixed.cfg TxHistory.tla
\*   bunx everystate -config TxHistoryBuggy.cfg TxHistory.tla

EXTENDS Naturals, TLC

CONSTANTS
  NumSigs,           \* chain signatures are 1..NumSigs, oldest first
  MaxFailures,       \* bound on injected fetch/decode/insert failures (run-wide)
  AdvanceOnPartial   \* TRUE = defective build: advance watermark on partial sweeps

VARIABLES
  watermark,       \* covered prefix length: 0..NumSigs (0 = no watermark)
  prevWatermark,   \* watermark before the last EndSweep (monotonicity ghost)
  inserted,        \* candidate rows present in the DB
  insertCounts,    \* [Sigs -> Nat] successful inserts per signature (ghost)
  decoded,         \* signatures successfully decoded at least once
  failedPending,   \* latest fetch/decode outcome is a failure (not yet recovered)
  fetched,         \* signatures fetched this sweep (the decode input set)
  thisDecoded,     \* signatures decoded this sweep (the insert input set)
  phase,           \* "idle" | "fetching" | "decoding" | "inserting" | "done" | "failed"
  cursor,          \* next signature to process in the current phase
  sweepFailed,     \* any fetch/decode/insert failure or abort this sweep
  readFailed,      \* a fetch/decode failure this sweep: all writes deferred
  failuresUsed     \* injected failures consumed so far

vars == <<watermark, prevWatermark, inserted, insertCounts, decoded,
          failedPending, fetched, thisDecoded, phase, cursor, sweepFailed,
          readFailed, failuresUsed>>

Sigs == 1..NumSigs

Init ==
  /\ watermark = 0
  /\ prevWatermark = 0
  /\ inserted = {}
  /\ insertCounts = [s \in Sigs |-> 0]
  /\ decoded = {}
  /\ failedPending = {}
  /\ fetched = {}
  /\ thisDecoded = {}
  /\ phase = "idle"
  /\ cursor = 1
  /\ sweepFailed = FALSE
  /\ readFailed = FALSE
  /\ failuresUsed = 0

\* ── Sweep start ──────────────────────────────────────────────────────────────

StartSweep ==
  /\ phase \in {"idle", "done", "failed"}
  /\ phase' = "fetching"
  /\ cursor' = watermark + 1
  /\ sweepFailed' = FALSE
  /\ readFailed' = FALSE
  /\ fetched' = {}
  /\ thisDecoded' = {}
  /\ UNCHANGED <<watermark, prevWatermark, inserted, insertCounts, decoded,
                 failedPending, failuresUsed>>

\* ── Fetching: `collectSignatures` paging (per-signature abstraction) ─────────

FetchOk ==
  /\ phase = "fetching"
  /\ cursor <= NumSigs
  /\ fetched' = fetched \cup {cursor}
  /\ cursor' = cursor + 1
  /\ UNCHANGED <<watermark, prevWatermark, inserted, insertCounts, decoded,
                 failedPending, thisDecoded, phase, sweepFailed, readFailed,
                 failuresUsed>>

\* A page fetch throws: `collectSignatures` propagates and the sweep catch
\* returns "failed" before `fetchCandidates`/`buildEvents` ever run, so no
\* signature of THIS sweep is decoded or inserted. Jump to the exhausted
\* inserting phase (nothing to insert) with the sweep marked failed.
FetchAbort ==
  /\ phase = "fetching"
  /\ cursor <= NumSigs
  /\ failuresUsed < MaxFailures
  /\ failedPending' = failedPending \cup {cursor}
  /\ sweepFailed' = TRUE
  /\ readFailed' = TRUE
  /\ failuresUsed' = failuresUsed + 1
  /\ phase' = "inserting"
  /\ cursor' = NumSigs + 1
  /\ UNCHANGED <<watermark, prevWatermark, inserted, insertCounts, decoded,
                 fetched, thisDecoded>>

FetchExhausted ==
  /\ phase = "fetching"
  /\ cursor > NumSigs
  /\ phase' = "decoding"
  /\ cursor' = watermark + 1
  /\ UNCHANGED <<watermark, prevWatermark, inserted, insertCounts, decoded,
                 failedPending, fetched, thisDecoded, sweepFailed, readFailed,
                 failuresUsed>>

\* ── Decoding: `fetchCandidates` filtering + `buildEvents` raw decode ────────

\* Successful decode: the candidate joins this sweep's insert set, joins the
\* ever-decoded set, and clears any earlier failure mark (recovery).
DecodeOk ==
  /\ phase = "decoding"
  /\ cursor <= NumSigs
  /\ cursor \in fetched
  /\ thisDecoded' = thisDecoded \cup {cursor}
  /\ decoded' = decoded \cup {cursor}
  /\ failedPending' = failedPending \ {cursor}
  /\ cursor' = cursor + 1
  /\ UNCHANGED <<watermark, prevWatermark, inserted, insertCounts, fetched,
                 phase, sweepFailed, readFailed, failuresUsed>>

\* Raw fetch returns null (`buildEvents` failures++): the signature's decode
\* is skipped this sweep and the sweep is marked failed, but processing of
\* the remaining candidates continues. The sweep is read-failed, so the
\* inserting phase defers every write (the TS defer-on-read-failure).
DecodeFail ==
  /\ phase = "decoding"
  /\ cursor <= NumSigs
  /\ cursor \in fetched
  /\ failuresUsed < MaxFailures
  /\ failedPending' = failedPending \cup {cursor}
  /\ sweepFailed' = TRUE
  /\ readFailed' = TRUE
  /\ failuresUsed' = failuresUsed + 1
  /\ cursor' = cursor + 1
  /\ UNCHANGED <<watermark, prevWatermark, inserted, insertCounts, decoded,
                 fetched, thisDecoded, phase>>

DecodeSkipNotFetched ==
  /\ phase = "decoding"
  /\ cursor <= NumSigs
  /\ cursor \notin fetched
  /\ cursor' = cursor + 1
  /\ UNCHANGED <<watermark, prevWatermark, inserted, insertCounts, decoded,
                 failedPending, fetched, thisDecoded, phase, sweepFailed,
                 readFailed, failuresUsed>>

DecodeExhausted ==
  /\ phase = "decoding"
  /\ cursor > NumSigs
  /\ phase' = "inserting"
  /\ cursor' = watermark + 1
  /\ UNCHANGED <<watermark, prevWatermark, inserted, insertCounts, decoded,
                 failedPending, fetched, thisDecoded, sweepFailed, readFailed,
                 failuresUsed>>

\* ── Inserting: `insertClosedPositions` ──────────────────────────────────────

InsertOk ==
  /\ phase = "inserting"
  /\ ~readFailed
  /\ cursor <= NumSigs
  /\ cursor \in thisDecoded
  /\ cursor \notin inserted
  /\ inserted' = inserted \cup {cursor}
  /\ insertCounts' = [insertCounts EXCEPT ![cursor] = @ + 1]
  /\ cursor' = cursor + 1
  /\ UNCHANGED <<watermark, prevWatermark, decoded, failedPending, fetched,
                 thisDecoded, phase, sweepFailed, readFailed, failuresUsed>>

\* Row insert throws (`counters.failed++`): the row is not recorded and the
\* sweep is marked failed, so the watermark is retained and the candidate
\* is retried (re-decoded, then re-inserted) next sweep.
InsertFail ==
  /\ phase = "inserting"
  /\ ~readFailed
  /\ cursor <= NumSigs
  /\ cursor \in thisDecoded
  /\ cursor \notin inserted
  /\ failuresUsed < MaxFailures
  /\ sweepFailed' = TRUE
  /\ failuresUsed' = failuresUsed + 1
  /\ cursor' = cursor + 1
  /\ UNCHANGED <<watermark, prevWatermark, inserted, insertCounts, decoded,
                 failedPending, fetched, thisDecoded, phase, readFailed>>

\* Known-row skip (`insertOneClosed` returns "known"), never-decoded
\* signatures, and deferred writes on a read-failed sweep (`readFailed`:
\* the TS sweep writes nothing at all): nothing to insert, cursor
\* advances, no count changes. This action is the idempotence witness on
\* a replayed partial sweep.
InsertSkip ==
  /\ phase = "inserting"
  /\ cursor <= NumSigs
  /\ (readFailed \/ cursor \notin (thisDecoded \ inserted))
  /\ cursor' = cursor + 1
  /\ UNCHANGED <<watermark, prevWatermark, inserted, insertCounts, decoded,
                 failedPending, fetched, thisDecoded, phase, sweepFailed,
                 readFailed, failuresUsed>>

\* ── Sweep end: the watermark decision ───────────────────────────────────────

\* The runtime: `if (complete) await advanceWatermark(db, newestSignature)`.
\* The selected build advances only on a complete sweep; the defective
\* build (AdvanceOnPartial) advances regardless. `complete` here is
\* ~sweepFailed, the fold of completeWindow/failures/counters.failed.
EndSweep ==
  /\ phase = "inserting"
  /\ cursor > NumSigs
  /\ LET complete == ~sweepFailed
         advance == complete \/ AdvanceOnPartial
     IN /\ watermark' = IF advance THEN NumSigs ELSE watermark
        /\ prevWatermark' = watermark
        /\ phase' = IF complete THEN "done" ELSE "failed"
  /\ UNCHANGED <<inserted, insertCounts, decoded, failedPending, fetched,
                 thisDecoded, cursor, sweepFailed, readFailed, failuresUsed>>

Step == StartSweep \/ FetchOk \/ FetchAbort \/ FetchExhausted \/ DecodeOk
        \/ DecodeFail \/ DecodeSkipNotFetched \/ DecodeExhausted \/ InsertOk
        \/ InsertFail \/ InsertSkip \/ EndSweep

Next == Step \/ UNCHANGED vars

Spec == Init /\ [][Next]_vars /\ WF_vars(Step)

TypeInvariant ==
  /\ watermark \in 0..NumSigs
  /\ prevWatermark \in 0..NumSigs
  /\ inserted \subseteq Sigs
  /\ decoded \subseteq Sigs
  /\ failedPending \subseteq Sigs
  /\ fetched \subseteq Sigs
  /\ thisDecoded \subseteq fetched
  /\ phase \in {"idle", "fetching", "decoding", "inserting", "done", "failed"}
  /\ cursor \in 1..NumSigs + 1
  /\ sweepFailed \in BOOLEAN
  /\ readFailed \in BOOLEAN
  /\ failuresUsed \in 0..MaxFailures
  /\ \A s \in Sigs: insertCounts[s] \in 0..NumSigs

\* 1. SAFETY (the contract): the watermark never covers a signature that was
\*    never successfully decoded, nor one whose latest outcome is a
\*    failure -- a fetch abort, a skipped decode, or (transitively) any
\*    signature a failed sweep never reached. Advancing past such a
\*    signature loses its backfill forever: the next sweep starts AFTER it.
\*    The AdvanceOnPartial build violates this and only this first.
WatermarkNeverPastFailure ==
  \A s \in 1..watermark: s \in decoded /\ s \notin failedPending

\* 2. Rows are inserted only from candidates some sweep decoded (possibly a
\*    partial one -- see the header note) and never while the signature's
\*    decode is still failed-pending without a later recovery.
InsertedSubsetDecoded == inserted \subseteq decoded

\* 3. Idempotence: replaying a partial sweep (watermark retained) finds the
\*    rows it already inserted and skips them (`"known"`), so no signature
\*    is ever inserted twice.
IdempotentInserts == \A s \in Sigs: insertCounts[s] <= 1

\* 4. In particular, no signature at or below the watermark is re-inserted.
NoReinsertAtOrBelowWatermark ==
  \A s \in Sigs: (s <= watermark /\ s \in inserted) => insertCounts[s] = 1

\* 5. Monotonicity: the watermark never moves backward (prevWatermark is
\*    the value before the last EndSweep; only EndSweep changes watermark).
WatermarkMonotone == prevWatermark <= watermark

\* 6. Completeness of an advance: every signature the watermark covers has
\*    its row inserted (a complete sweep inserts or known-skips its whole
\*    range; an insert failure would have marked the sweep failed).
WatermarkCoveredInserted == \A s \in 1..watermark: s \in inserted

\* Liveness (weak): Once the failure budget is spent, sweeps complete and
\* the watermark reaches the head. Stated as <>watermark = NumSigs under
\* WF_vars(Step); unconditional because every failed sweep consumes at
\* least one unit of the finite budget.
EventuallyAtHead == <>(watermark = NumSigs)

====
