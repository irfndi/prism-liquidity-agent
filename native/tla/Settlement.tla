---- MODULE Settlement ----
\* Formal model of the settlement accounting + chunking lanes
\* (`engine/autonomous/settlement-actualization.ts`,
\* `engine/autonomous/settlement-execution.ts`, `engine/db/settlements.ts`):
\*
\*   1. Direct-leg composition (v39 + v35 fallback):
\*      `settlementDirectProceedsUsd` uses the v39 direct-leg total when the
\*      column is present (native SOL delta incl. rent + stablecoin legs) and
\*      falls back to the legacy v35 close-SOL column only when v39 is absent.
\*      It is NULL unless the selected component is priced, the jobs are fully
\*      priced (`settlementJobsFullyPriced`), and the gross covers the measured
\*      entry overhead. The direct leg is added ONCE (`componentSum`).
\*      DoubleCountDirectLeg = TRUE models the defective build that adds the
\*      direct leg twice (must violate SettledCompositionMatches only).
\*
\*   2. Sibling-wait finalization (`finalizeOneSettlementGroup` +
\*      `hasUnconfirmedSettlementSibling`): a group is finalized only after
\*      every job confirmed AND no unconfirmed sibling remains for the same
\*      position (e.g. a chunk remainder queued moments ago). Finalizing a
\*      partial subset books a partial sale as the whole group.
\*      FinalizeWithUnconfirmedSibling = TRUE models dropping that wait (must
\*      violate NoPrematureFinalization only).
\*
\*   3. Actually residual identity (`planSettlementActualization` /
\*      `settlementActualizationResidualUsd`): the residual modeled costs
\*      satisfy `actual = withdrawnNet + priorFees + rewards - deposit -
\*      residual`. A negative residual is booked as-is and flagged, never
\*      clamped.
\*
\*   4. Dyadic sale-impact chunking (`dyadicSaleProbe`): each probe divisor
\*      in ½, ¼, ⅛ yields `chunk = amount \div divisor` and
\*      `remainder = amount - chunk`, so `chunk + remainder = amount`; the ⅛
\*      dust floor still makes progress on amounts >= 8.
\*      ChunkDriftBug = TRUE models a drifting chunk/remainder split (must
\*      violate ChunkConservation only).
\*
\*   5. Claim-lease fencing (#615, `claimSettlementJob` + the pre-submit
\*      renew in `processOneSettlementJob`): a worker may acquire+submit only
\*      when no rival holds an unexpired lease (`otherHeld = FALSE`; an
\*      expired lease reads as not-held, which is the crash-recovery path).
\*      ClaimRaceBug = TRUE models both workers acquiring/submitting (must
\*      violate NoSubmitWithoutClaim only). The SQL atomicity itself is
\*      covered by real-DB tests, not by this guard algebra.
\*
\*   6. Settlement-overdue pause latch (#598, `runCycleSettlementPhase`): an
\*      armed-in-memory pause blocks entries whether or not its persist
\*      landed; the DB re-read must not overwrite the latch with the stale
\*      row. PauseLatchBug = TRUE models the defective re-read overwrite:
\*      blocked reduces to `armed /\ persisted` (must violate
\*      UnpersistedPauseStaysArmed only).
\*
\* Run:
\*   bunx everystate -config SettlementFixed.cfg Settlement.tla
\*   bunx everystate -config SettlementDoubleCountBuggy.cfg Settlement.tla
\*   bunx everystate -config SettlementSiblingBuggy.cfg Settlement.tla
\*   bunx everystate -config SettlementChunkBuggy.cfg Settlement.tla
\*   bunx everystate -config SettlementClaimBuggy.cfg Settlement.tla
\*   bunx everystate -config SettlementPauseBuggy.cfg Settlement.tla

EXTENDS Naturals, Integers, Sequences

CONSTANTS
  DoubleCountDirectLeg,         \* defect: direct leg added twice
  FinalizeWithUnconfirmedSibling, \* defect: finalize before sibling confirms
  ChunkDriftBug,                \* defect: chunk/remainder conservation broken
  ClaimRaceBug,                 \* defect: rival claimants both submit (#615)
  PauseLatchBug,                \* defect: re-read drops unpersisted pause (#598)
  MaxSettled,                   \* bounded direct-leg composition log
  MaxFinalizations,             \* bounded sibling-wait log
  MaxActualizations,            \* bounded actualization log
  MaxChunks,                    \* bounded dyadic chunk log
  MaxClaims,                    \* bounded claim-lease log
  MaxPauseSteps,                \* bounded pause-latch log
  MaxAmount                     \* max atomic sale amount in chunk lane (small)

DepositC == 1988
EntryOverheadC == 300
CloseCostsC == 40
JobOutputC == 500
DirectLegAmtC == 600
CloseSolAmtC == 550
Unknown == 1000000007

VARIABLES
  settled,          \* <<src, j1, j2, booked>> direct-leg composition log
  finalizations,    \* <<siblingUnconfirmed, jobsConfirmed, booked>> finalized groups
  actualized,       \* <<withdrawnNet, priorFees, rewards, deposit, actual, residual>>
  chunks,           \* <<amount, divisor, chunk, remainder>>
  claims,           \* <<worker, otherHeld, acquired, submitted>> claim-lease log
  pauseSteps        \* <<armedInMemory, persisted, entriesBlocked>> pause log

vars == <<settled, finalizations, actualized, chunks, claims, pauseSteps>>

\* Direct-leg sources: v39 present priced/unpriced, or absent with v35
\* priced/unpriced (the legacy fallback).
DirectSources == {"v39Priced", "v39Unpriced", "v35Priced", "v35Unpriced"}

DirectPriced(src) == src \in {"v39Priced", "v35Priced"}

DirectValue(src) ==
  IF src = "v39Priced" THEN DirectLegAmtC
  ELSE IF src = "v35Priced" THEN CloseSolAmtC
  ELSE 0

JobKinds == {"posConfirmed", "posZero", "posUnconfirmed", "zeroIntent"}
JobPositiveIntent(kind) == kind /= "zeroIntent"
JobOutput(kind) == IF kind = "posConfirmed" THEN JobOutputC ELSE 0
JobPriced(kind) == ~JobPositiveIntent(kind) \/ kind = "posConfirmed"

GrossProceeds(src, j1, j2) ==
  DirectValue(src) + JobOutput(j1) + JobOutput(j2)

FullyPriced(src, j1, j2) ==
  /\ DirectPriced(src)
  /\ JobPriced(j1)
  /\ JobPriced(j2)
  /\ (EntryOverheadC = 0 \/ GrossProceeds(src, j1, j2) >= EntryOverheadC)

ExpectedComposition(src, j1, j2) ==
  DirectValue(src) + JobOutput(j1) + JobOutput(j2)
    - DepositC - EntryOverheadC - CloseCostsC

BookComposition(src, j1, j2) ==
  IF ~FullyPriced(src, j1, j2) THEN Unknown
  ELSE IF DoubleCountDirectLeg
       THEN ExpectedComposition(src, j1, j2) + DirectValue(src)
       ELSE ExpectedComposition(src, j1, j2)

Init ==
  /\ settled = <<>>
  /\ finalizations = <<>>
  /\ actualized = <<>>
  /\ chunks = <<>>
  /\ claims = <<>>
  /\ pauseSteps = <<>>

\* Direct-leg composition lane: one candidate close settles.
SettleGroup ==
  /\ Len(settled) < MaxSettled
  /\ \E src \in DirectSources, j1 \in JobKinds, j2 \in JobKinds:
       settled' = Append(settled, <<src, j1, j2, BookComposition(src, j1, j2)>>)
  /\ UNCHANGED <<finalizations, actualized, chunks, claims, pauseSteps>>

\* Sibling-wait lane: a group finalizes. Fixed build refuses to finalize
\* while an unconfirmed sibling exists; the defective build drops the wait.
FinalizeGroup ==
  /\ Len(finalizations) < MaxFinalizations
  /\ \E sib \in BOOLEAN, booked \in {-1000, 500}:
       /\ (~sib \/ FinalizeWithUnconfirmedSibling)
       /\ finalizations' = Append(finalizations, <<sib, TRUE, booked>>)
  /\ UNCHANGED <<settled, actualized, chunks, claims, pauseSteps>>

\* Actualization lane: residual costs make the audit identity exact.
Actualize ==
  /\ Len(actualized) < MaxActualizations
  /\ \E w \in {0, 500}, pf \in {0, 10}, rw \in {0, 20}, dep \in {100, 400}, act \in {-50, 100}:
       LET res == w + pf + rw - dep - act
       IN actualized' = Append(actualized, <<w, pf, rw, dep, act, res>>)
  /\ UNCHANGED <<settled, finalizations, chunks, claims, pauseSteps>>

\* Dyadic chunk lane: a probe divisor in {2,4,8} splits the sale amount.
ChunkSale ==
  /\ Len(chunks) < MaxChunks
  /\ \E amount \in 1..MaxAmount, divisor \in {2, 4, 8}:
       LET base == amount \div divisor
           chunk == IF ChunkDriftBug THEN base + 1 ELSE base
           rem == amount - base
       IN chunks' = Append(chunks, <<amount, divisor, chunk, rem>>)
  /\ UNCHANGED <<settled, finalizations, actualized, claims, pauseSteps>>

\* Claim-lease lane (#615): fixed build acquires (and submits) only when no
\* rival holds an unexpired lease; the defective build submits regardless.
ClaimStep ==
  /\ Len(claims) < MaxClaims
  /\ \E w \in {"w1", "w2"}, otherHeld \in BOOLEAN:
       LET acquired == ~otherHeld \/ ClaimRaceBug
       IN claims' = Append(claims, <<w, otherHeld, acquired, acquired>>)
  /\ UNCHANGED <<settled, finalizations, actualized, chunks, pauseSteps>>

\* Pause-latch lane (#598): fixed build keeps the armed latch blocking
\* regardless of persist outcome; the defective re-read overwrite drops it.
PauseStep ==
  /\ Len(pauseSteps) < MaxPauseSteps
  /\ \E armed \in BOOLEAN, persisted \in BOOLEAN:
       LET blocked == IF PauseLatchBug THEN (armed /\ persisted) ELSE armed
       IN pauseSteps' = Append(pauseSteps, <<armed, persisted, blocked>>)
  /\ UNCHANGED <<settled, finalizations, actualized, chunks, claims>>

Next == SettleGroup \/ FinalizeGroup \/ Actualize \/ ChunkSale \/ ClaimStep \/ PauseStep \/ UNCHANGED vars

Spec == Init /\ [][Next]_vars

TypeInvariant ==
  /\ Len(settled) <= MaxSettled
  /\ Len(finalizations) <= MaxFinalizations
  /\ Len(actualized) <= MaxActualizations
  /\ Len(chunks) <= MaxChunks
  /\ Len(claims) <= MaxClaims
  /\ Len(pauseSteps) <= MaxPauseSteps
  /\ \A i \in DOMAIN settled: settled[i][4] \in Int
  /\ \A i \in DOMAIN finalizations: finalizations[i][2] \in BOOLEAN
  /\ \A i \in DOMAIN chunks:
       /\ chunks[i][1] \in 1..MaxAmount
       /\ chunks[i][2] \in {2, 4, 8}
  /\ \A i \in DOMAIN claims:
       /\ claims[i][1] \in {"w1", "w2"}
       /\ claims[i][2] \in BOOLEAN
       /\ claims[i][3] \in BOOLEAN
       /\ claims[i][4] \in BOOLEAN
  /\ \A i \in DOMAIN pauseSteps:
       /\ pauseSteps[i][1] \in BOOLEAN
       /\ pauseSteps[i][2] \in BOOLEAN
       /\ pauseSteps[i][3] \in BOOLEAN

\* Direct-leg composition matches the v39/v35 + both-legs-or-NULL algebra.
SettledCompositionMatches ==
  \A i \in DOMAIN settled:
    LET e == settled[i]
        src == e[1]
        j1 == e[2]
        j2 == e[3]
        booked == e[4]
    IN IF FullyPriced(src, j1, j2)
       THEN booked = ExpectedComposition(src, j1, j2)
       ELSE booked = Unknown

\* A settlement group never finalizes while an unconfirmed sibling remains.
NoPrematureFinalization ==
  \A i \in DOMAIN finalizations: finalizations[i][1] = FALSE

\* Finalization requires every job in the processed group confirmed.
FinalizeRequiresConfirmedJobs ==
  \A i \in DOMAIN finalizations: finalizations[i][2] = TRUE

\* Actualization residual identity holds exactly.
ActualizationResidualIdentity ==
  \A i \in DOMAIN actualized:
    LET e == actualized[i]
    IN e[5] = e[1] + e[2] + e[3] - e[4] - e[6]

\* Dyadic chunk conservation: chunk + remainder = amount.
ChunkConservation ==
  \A i \in DOMAIN chunks:
    LET e == chunks[i]
    IN e[3] + e[4] = e[1]

\* The ⅛ dust floor still makes progress on amounts >= 8.
ChunkDustFloorProgress ==
  \A i \in DOMAIN chunks:
    LET e == chunks[i]
    IN (e[2] = 8 /\ e[1] >= 8) => e[3] > 0

\* No worker submits while a rival holds an unexpired claim lease (#615).
NoSubmitWithoutClaim ==
  \A i \in DOMAIN claims: claims[i][4] => ~claims[i][2]

\* An armed-but-unpersisted settlement_overdue pause stays latched (#598).
UnpersistedPauseStaysArmed ==
  \A i \in DOMAIN pauseSteps:
    (pauseSteps[i][1] /\ ~pauseSteps[i][2]) => pauseSteps[i][3]

====
