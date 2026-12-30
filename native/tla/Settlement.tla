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
\*      IgnoreOverheadCoverBug = TRUE models dropping the overhead-cover
\*      clause (must violate OverheadCoverGate only): EntryOverheadC = 700
\*      exceeds both direct amounts (600/550), so a direct-only group
\*      (zero-intent jobs) is core-priced but overhead-uncovered and the
\*      clause bites in the fixed build too; adding one confirmed job
\*      (gross >= 1050) covers it.
\*
\*   2. Sibling-wait / confirmed-jobs finalization
\*      (`finalizeOneSettlementGroup` + `hasUnconfirmedSettlementSibling` +
\*      `settlementGroupReady`/`completeConfirmedJobs`): a group is finalized
\*      only after every job confirmed AND no unconfirmed sibling remains for
\*      the same position (e.g. a chunk remainder queued moments ago).
\*      Finalizing a partial subset books a partial sale as the whole group.
\*      `jobsConfirmed` is an existential input (FALSE reachable), not a
\*      hardcoded TRUE. FinalizeWithUnconfirmedSibling = TRUE models dropping
\*      the sibling wait (must violate NoPrematureFinalization only);
\*      FinalizeWithUnconfirmedJobs = TRUE models finalizing an
\*      unconfirmed-job group (must violate FinalizeRequiresConfirmedJobs
\*      only).
\*
\*   3. Actualization plan (`planSettlementActualization` /
\*      `settlementActualizationResidualUsd`): a plan (residual DB rewrite
\*      from booked to actual) exists iff both figures are present, the diff
\*      clears the $0.05 epsilon (5c here), entry overhead is measured, and
\*      an EXIT withdrawn-net anchors the identity. The residual modeled
\*      costs then satisfy `actual = withdrawnNet + priorFees + rewards -
\*      deposit - residual`; a residual below -epsilon is booked as-is and
\*      flagged (`negativeResidual`), never clamped. Defects:
\*      ActualizationResidualDriftBug (residual omits rewards; violates
\*      ActualizationResidualIdentity only), ActualizationGateBug (plan
\*      whenever both figures present, dropping diff/overhead/withdrawn
\*      gates; violates ActualizationGateRespected only), and
\*      SuppressNegativeResidualFlagBug (flag dropped; violates
\*      NegativeResidualFlagged only, which is stated against the booked
\*      residual field so a drifted residual is caught by the identity
\*      invariant, not double-counted here).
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
\*   bunx everystate -config SettlementUnconfirmedJobBuggy.cfg Settlement.tla
\*   bunx everystate -config SettlementOverheadCoverBuggy.cfg Settlement.tla
\*   bunx everystate -config SettlementActualizationDriftBuggy.cfg Settlement.tla
\*   bunx everystate -config SettlementActualizationGateBuggy.cfg Settlement.tla
\*   bunx everystate -config SettlementNegativeResidualBuggy.cfg Settlement.tla

EXTENDS Naturals, Integers, Sequences

CONSTANTS
  DoubleCountDirectLeg,         \* defect: direct leg added twice
  FinalizeWithUnconfirmedSibling, \* defect: finalize before sibling confirms
  FinalizeWithUnconfirmedJobs,  \* defect: finalize with unconfirmed jobs
  IgnoreOverheadCoverBug,       \* defect: overhead-cover clause dropped
  ActualizationResidualDriftBug, \* defect: residual omits rewards term
  ActualizationGateBug,         \* defect: diff/overhead/withdrawn gates dropped
  SuppressNegativeResidualFlagBug, \* defect: negative-residual flag dropped
  ChunkDriftBug,                \* defect: chunk/remainder conservation broken
  ClaimRaceBug,                 \* defect: rival claimants both submit (#615)
  PauseLatchBug,                \* defect: re-read drops unpersisted pause (#598)
  BlockhashExpiryRaceBug,       \* defect: clear/rebroadcast without proven expiry (#1254)
  BlockhashExpiryLane,          \* enable only the expiry-recovery lane (dedicated config)
  MaxSettled,                   \* bounded direct-leg composition log
  MaxFinalizations,             \* bounded sibling-wait log
  MaxActualizations,            \* bounded actualization log
  MaxChunks,                    \* bounded dyadic chunk log
  MaxClaims,                    \* bounded claim-lease log
  MaxPauseSteps,                \* bounded pause-latch log
  MaxExpirySteps,               \* bounded blockhash-expiry recovery log
  MaxAmount                     \* max atomic sale amount in chunk lane (small)

DepositC == 1988
\* 700 > DirectLegAmtC (600) and CloseSolAmtC (550) so the overhead-cover
\* clause in FullyPriced bites: a core-priced direct-only group stays NULL,
\* while direct + one confirmed job (gross >= 1050) covers the overhead.
EntryOverheadC == 700
CloseCostsC == 40
JobOutputC == 500
DirectLegAmtC == 600
CloseSolAmtC == 550
Unknown == 1000000007

VARIABLES
  settled,          \* <<src, j1, j2, booked>> direct-leg composition log
  finalizations,    \* <<siblingUnconfirmed, jobsConfirmed, booked>> finalized groups
  actualized,       \* <<withdrawnNet, priorFees, rewards, deposit, booked, actual,
                      \*    residualStored, hasPlan, negativeFlag, figuresPresent,
                      \*    overheadKnown, withdrawnPresent, fromUsd, toUsd>>
  chunks,           \* <<amount, divisor, chunk, remainder>>
  claims,           \* <<worker, otherHeld, acquired, submitted>> claim-lease log
  pauseSteps,       \* <<armedInMemory, persisted, entriesBlocked>> pause log
  expirySteps       \* <<hasLvb, heightPast, statusAbsent, rpcError, expired,
                    \*    confirmed, cleared, rebroadcast>> expiry-recovery log

vars == <<settled, finalizations, actualized, chunks, claims, pauseSteps, expirySteps>>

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

CorePriced(src, j1, j2) ==
  /\ DirectPriced(src)
  /\ JobPriced(j1)
  /\ JobPriced(j2)

OverheadCovered(src, j1, j2) ==
  EntryOverheadC = 0 \/ GrossProceeds(src, j1, j2) >= EntryOverheadC

FullyPriced(src, j1, j2) ==
  /\ CorePriced(src, j1, j2)
  /\ OverheadCovered(src, j1, j2)

ExpectedComposition(src, j1, j2) ==
  DirectValue(src) + JobOutput(j1) + JobOutput(j2)
    - DepositC - EntryOverheadC - CloseCostsC

\* The build's own priced check: the IgnoreOverheadCoverBug defect drops
\* the OverheadCovered conjunct (the specification FullyPriced keeps it).
BookFullyPriced(src, j1, j2) ==
  IF IgnoreOverheadCoverBug
  THEN CorePriced(src, j1, j2)
  ELSE FullyPriced(src, j1, j2)

BookComposition(src, j1, j2) ==
  IF ~BookFullyPriced(src, j1, j2) THEN Unknown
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
  /\ expirySteps = <<>>

\* Direct-leg composition lane: one candidate close settles.
SettleGroup ==
  /\ Len(settled) < MaxSettled
  /\ \E src \in DirectSources, j1 \in JobKinds, j2 \in JobKinds:
       settled' = Append(settled, <<src, j1, j2, BookComposition(src, j1, j2)>>)
  /\ UNCHANGED <<finalizations, actualized, chunks, claims, pauseSteps, expirySteps>>

\* Sibling-wait / confirmed-jobs lane: a group finalizes. Both the
\* sibling state and whether every job in the group confirmed are inputs;
\* the fixed build refuses to finalize with either an unconfirmed sibling
\* or unconfirmed jobs. Each defect drops exactly one guard.
FinalizeGroup ==
  /\ Len(finalizations) < MaxFinalizations
  /\ \E sib \in BOOLEAN, jobsConfirmed \in BOOLEAN, booked \in {-1000, 500}:
       /\ (jobsConfirmed \/ FinalizeWithUnconfirmedJobs)
       /\ (~sib \/ FinalizeWithUnconfirmedSibling)
       /\ finalizations' = Append(finalizations, <<sib, jobsConfirmed, booked>>)
  /\ UNCHANGED <<settled, actualized, chunks, claims, pauseSteps, expirySteps>>

\* Actualization audit epsilon in cents ($0.05): the plan gate requires
\* |actual - booked| > epsilon and flags residuals below -epsilon.
ActualizationEpsilonC == 5

\* (booked, actual) pairs: at-threshold (diff 0), on-epsilon (diff = 5,
\* still no plan: the engine returns null at <= epsilon), and two clear
\* revisions in opposite directions.
ActualizationPairs ==
  {<<100, 100>>, <<100, 95>>, <<0, 100>>, <<100, -50>>}

\* Actualization lane: mirrors planSettlementActualization. A plan exists
\* iff both figures are present (one bundled boolean), entry overhead is
\* measured, an EXIT withdrawn-net exists, and the diff clears epsilon.
\* figuresPresent/overheadKnown/withdrawnPresent, the (booked, actual)
\* pair and the money inputs are all existential inputs, so every gate
\* branch (pass and fail) is reachable in the fixed build.
\* Money inputs use fixed nonzero representatives for pf/rw/dep (w keeps
\* both signs): they enter only through w + pf + rw - dep, so varying them
\* adds no guard branch — the gate branches stay fully varied via the
\* pairs and booleans below. This bounds the merged-lane state space.
Actualize ==
  /\ Len(actualized) < MaxActualizations
  /\ \E w \in {0, 500}, pf \in {10}, rw \in {20}, dep \in {100}:
       \E ba \in ActualizationPairs:
         \E figuresPresent \in BOOLEAN, overheadKnown \in BOOLEAN,
            withdrawnPresent \in BOOLEAN:
           LET booked == ba[1]
               act == ba[2]
               diff == IF act >= booked THEN act - booked ELSE booked - act
               gateOk == figuresPresent /\ overheadKnown /\ withdrawnPresent
                           /\ diff > ActualizationEpsilonC
               hasPlan == IF ActualizationGateBug THEN figuresPresent ELSE gateOk
               trueRes == w + pf + rw - dep - act
               storedRes == IF ~hasPlan THEN Unknown
                            ELSE IF ActualizationResidualDriftBug
                                 THEN w + pf - dep - act
                                 ELSE trueRes
               negFlag == IF SuppressNegativeResidualFlagBug THEN FALSE
                          ELSE (hasPlan /\ storedRes < -ActualizationEpsilonC)
               fromUsd == booked
               toUsd == IF hasPlan THEN act ELSE booked
           IN actualized' = Append(actualized,
                <<w, pf, rw, dep, booked, act, storedRes, hasPlan, negFlag,
                  figuresPresent, overheadKnown, withdrawnPresent,
                  fromUsd, toUsd>>)
  /\ UNCHANGED <<settled, finalizations, chunks, claims, pauseSteps, expirySteps>>

\* Dyadic chunk lane: a probe divisor in {2,4,8} splits the sale amount.
ChunkSale ==
  /\ Len(chunks) < MaxChunks
  /\ \E amount \in 1..MaxAmount, divisor \in {2, 4, 8}:
       LET base == amount \div divisor
           chunk == IF ChunkDriftBug THEN base + 1 ELSE base
           rem == amount - base
       IN chunks' = Append(chunks, <<amount, divisor, chunk, rem>>)
  /\ UNCHANGED <<settled, finalizations, actualized, claims, pauseSteps, expirySteps>>

\* Claim-lease lane (#615): fixed build acquires (and submits) only when no
\* rival holds an unexpired lease; the defective build submits regardless.
ClaimStep ==
  /\ Len(claims) < MaxClaims
  /\ \E w \in {"w1", "w2"}, otherHeld \in BOOLEAN:
       LET acquired == ~otherHeld \/ ClaimRaceBug
       IN claims' = Append(claims, <<w, otherHeld, acquired, acquired>>)
  /\ UNCHANGED <<settled, finalizations, actualized, chunks, pauseSteps, expirySteps>>

\* Pause-latch lane (#598): fixed build keeps the armed latch blocking
\* regardless of persist outcome; the defective re-read overwrite drops it.
PauseStep ==
  /\ Len(pauseSteps) < MaxPauseSteps
  /\ \E armed \in BOOLEAN, persisted \in BOOLEAN:
       LET blocked == IF PauseLatchBug THEN (armed /\ persisted) ELSE armed
       IN pauseSteps' = Append(pauseSteps, <<armed, persisted, blocked>>)
  /\ UNCHANGED <<settled, finalizations, actualized, chunks, claims, expirySteps>>

\* Blockhash-expiry recovery lane (#1254): a submitted job whose signature
\* reads `not_found` may clear its broadcast evidence and re-quote ONLY when
\* the finalized block height is past the persisted lastValidBlockHeight AND
\* the re-checked status is still absent AND no RPC error occurred AND the
\* job is unexpired. cleared/rebroadcast model the dead-signature clear and
\* the next-cycle fresh broadcast. BlockhashExpiryRaceBug drops the proof.
ExpiryRecovery ==
  /\ Len(expirySteps) < MaxExpirySteps
  /\ \E hasLvb \in BOOLEAN, heightPast \in BOOLEAN, statusAbsent \in BOOLEAN,
        rpcError \in BOOLEAN, expired \in BOOLEAN:
       LET confirmed == hasLvb /\ ~rpcError /\ heightPast /\ statusAbsent /\ ~expired
           cleared == IF BlockhashExpiryRaceBug THEN ~expired ELSE confirmed
           rebroadcast == cleared
       IN expirySteps' = Append(expirySteps,
            <<hasLvb, heightPast, statusAbsent, rpcError, expired,
              confirmed, cleared, rebroadcast>>)
  /\ UNCHANGED <<settled, finalizations, actualized, chunks, claims, pauseSteps>>

Next == SettleGroup \/ FinalizeGroup \/ Actualize \/ ChunkSale \/ ClaimStep \/ PauseStep
     \/ (BlockhashExpiryLane /\ ExpiryRecovery) \/ UNCHANGED vars

Spec == Init /\ [][Next]_vars

TypeInvariant ==
  /\ Len(settled) <= MaxSettled
  /\ Len(finalizations) <= MaxFinalizations
  /\ Len(actualized) <= MaxActualizations
  /\ Len(chunks) <= MaxChunks
  /\ Len(claims) <= MaxClaims
  /\ Len(pauseSteps) <= MaxPauseSteps
  /\ Len(expirySteps) <= MaxExpirySteps
  /\ \A i \in DOMAIN settled: settled[i][4] \in Int
  /\ \A i \in DOMAIN finalizations:
       /\ finalizations[i][1] \in BOOLEAN
       /\ finalizations[i][2] \in BOOLEAN
  /\ \A i \in DOMAIN actualized:
       /\ actualized[i][7] \in Int
       /\ actualized[i][8] \in BOOLEAN
       /\ actualized[i][9] \in BOOLEAN
       /\ actualized[i][10] \in BOOLEAN
       /\ actualized[i][11] \in BOOLEAN
       /\ actualized[i][12] \in BOOLEAN
       /\ actualized[i][13] \in Int
       /\ actualized[i][14] \in Int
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
  /\ \A i \in DOMAIN expirySteps:
       /\ expirySteps[i][1] \in BOOLEAN
       /\ expirySteps[i][2] \in BOOLEAN
       /\ expirySteps[i][3] \in BOOLEAN
       /\ expirySteps[i][4] \in BOOLEAN
       /\ expirySteps[i][5] \in BOOLEAN
       /\ expirySteps[i][6] \in BOOLEAN
       /\ expirySteps[i][7] \in BOOLEAN
       /\ expirySteps[i][8] \in BOOLEAN

\* Direct-leg composition matches the v39/v35 + both-legs-or-NULL algebra:
\* fully priced groups book the component sum (direct leg once), and a
\* group whose direct leg or a positive-intent job is unpriced books NULL.
\* The core-priced-but-overhead-uncovered case is governed by
\* OverheadCoverGate below, so each defect violates exactly one invariant.
SettledCompositionMatches ==
  \A i \in DOMAIN settled:
    LET e == settled[i]
        src == e[1]
        j1 == e[2]
        j2 == e[3]
        booked == e[4]
    IN /\ (FullyPriced(src, j1, j2) => booked = ExpectedComposition(src, j1, j2))
       /\ (~CorePriced(src, j1, j2) => booked = Unknown)

\* A group whose gross proceeds do not cover the measured entry overhead
\* stays NULL rather than booking the floored remainder; never a number.
OverheadCoverGate ==
  \A i \in DOMAIN settled:
    LET e == settled[i]
        src == e[1]
        j1 == e[2]
        j2 == e[3]
        booked == e[4]
    IN ~OverheadCovered(src, j1, j2) => booked = Unknown

\* A settlement group never finalizes while an unconfirmed sibling remains.
NoPrematureFinalization ==
  \A i \in DOMAIN finalizations: finalizations[i][1] = FALSE

\* Finalization requires every job in the processed group confirmed.
FinalizeRequiresConfirmedJobs ==
  \A i \in DOMAIN finalizations: finalizations[i][2] = TRUE

\* The actualization plan gate, restated from the recorded inputs: a plan
\* exists iff both figures are present, overhead is measured, a withdrawn
\* net exists, and |actual - booked| clears the epsilon (the engine
\* returns null at diff <= epsilon, so diff = epsilon is not a plan).
ActualizationGateRespected ==
  \A i \in DOMAIN actualized:
    LET e == actualized[i]
        diff == IF e[6] >= e[5] THEN e[6] - e[5] ELSE e[5] - e[6]
    IN e[8] = (e[10] /\ e[11] /\ e[12] /\ diff > ActualizationEpsilonC)

\* Actualization residual identity holds exactly for every planned
\* revision, and the rewrite moves booked -> actual verbatim; with no
\* plan the booked figure stands (to = from).
ActualizationResidualIdentity ==
  \A i \in DOMAIN actualized:
    LET e == actualized[i]
    IN /\ (e[8] => (e[7] = e[1] + e[2] + e[3] - e[4] - e[6]
                     /\ e[13] = e[5] /\ e[14] = e[6]))
       /\ (~e[8] => e[14] = e[13])

\* The negative-residual flag honestly reflects the residual booked for
\* the DB rewrite: set iff a plan exists and that residual is below
\* -epsilon. (A wrong residual itself is caught by
\* ActualizationResidualIdentity, not double-counted here.)
NegativeResidualFlagged ==
  \A i \in DOMAIN actualized:
    LET e == actualized[i]
    IN e[9] = (e[8] /\ e[7] < -ActualizationEpsilonC)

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

\* Zero double-broadcast while the blockhash is unconfirmed (#1254): a
\* not_found submitted job is cleared to retryable (and re-broadcast) ONLY
\* when the proof holds — persisted lastValidBlockHeight present, no RPC
\* error, finalized height past it, status re-check still not_found, and the
\* job unexpired.
NoUnprovenExpiryRecovery ==
  \A i \in DOMAIN expirySteps:
    LET e == expirySteps[i]
        proven == e[1] /\ e[2] /\ e[3] /\ ~e[4] /\ ~e[5]
    IN /\ (e[7] => proven)
       /\ (e[8] => proven)

====
