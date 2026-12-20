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
\* Run:
\*   bunx everystate -config SettlementFixed.cfg Settlement.tla
\*   bunx everystate -config SettlementDoubleCountBuggy.cfg Settlement.tla
\*   bunx everystate -config SettlementSiblingBuggy.cfg Settlement.tla
\*   bunx everystate -config SettlementChunkBuggy.cfg Settlement.tla

EXTENDS Naturals, Integers, Sequences

CONSTANTS
  DoubleCountDirectLeg,         \* defect: direct leg added twice
  FinalizeWithUnconfirmedSibling, \* defect: finalize before sibling confirms
  ChunkDriftBug,                \* defect: chunk/remainder conservation broken
  MaxSettled,                   \* bounded direct-leg composition log
  MaxFinalizations,             \* bounded sibling-wait log
  MaxActualizations,            \* bounded actualization log
  MaxChunks,                    \* bounded dyadic chunk log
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
  chunks            \* <<amount, divisor, chunk, remainder>>

vars == <<settled, finalizations, actualized, chunks>>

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

\* Direct-leg composition lane: one candidate close settles.
SettleGroup ==
  /\ Len(settled) < MaxSettled
  /\ \E src \in DirectSources, j1 \in JobKinds, j2 \in JobKinds:
       settled' = Append(settled, <<src, j1, j2, BookComposition(src, j1, j2)>>)
  /\ UNCHANGED <<finalizations, actualized, chunks>>

\* Sibling-wait lane: a group finalizes. Fixed build refuses to finalize
\* while an unconfirmed sibling exists; the defective build drops the wait.
FinalizeGroup ==
  /\ Len(finalizations) < MaxFinalizations
  /\ \E sib \in BOOLEAN, booked \in {-1000, 500}:
       /\ (~sib \/ FinalizeWithUnconfirmedSibling)
       /\ finalizations' = Append(finalizations, <<sib, TRUE, booked>>)
  /\ UNCHANGED <<settled, actualized, chunks>>

\* Actualization lane: residual costs make the audit identity exact.
Actualize ==
  /\ Len(actualized) < MaxActualizations
  /\ \E w \in {0, 500}, pf \in {0, 10}, rw \in {0, 20}, dep \in {100, 400}, act \in {-50, 100}:
       LET res == w + pf + rw - dep - act
       IN actualized' = Append(actualized, <<w, pf, rw, dep, act, res>>)
  /\ UNCHANGED <<settled, finalizations, chunks>>

\* Dyadic chunk lane: a probe divisor in {2,4,8} splits the sale amount.
ChunkSale ==
  /\ Len(chunks) < MaxChunks
  /\ \E amount \in 1..MaxAmount, divisor \in {2, 4, 8}:
       LET base == amount \div divisor
           chunk == IF ChunkDriftBug THEN base + 1 ELSE base
           rem == amount - base
       IN chunks' = Append(chunks, <<amount, divisor, chunk, rem>>)
  /\ UNCHANGED <<settled, finalizations, actualized>>

Next == SettleGroup \/ FinalizeGroup \/ Actualize \/ ChunkSale \/ UNCHANGED vars

Spec == Init /\ [][Next]_vars

TypeInvariant ==
  /\ Len(settled) <= MaxSettled
  /\ Len(finalizations) <= MaxFinalizations
  /\ Len(actualized) <= MaxActualizations
  /\ Len(chunks) <= MaxChunks
  /\ \A i \in DOMAIN settled: settled[i][4] \in Int
  /\ \A i \in DOMAIN finalizations: finalizations[i][2] \in BOOLEAN
  /\ \A i \in DOMAIN chunks:
       /\ chunks[i][1] \in 1..MaxAmount
       /\ chunks[i][2] \in {2, 4, 8}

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

====
