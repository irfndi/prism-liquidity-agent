---- MODULE CooldownMergeTie ----
\* Formal model of the pool-cooldown MERGE (`mergePoolCooldown` in
\* `engine/cooldown.ts`, called from `engine/cycle/live-pool-signals.ts`).
\*
\* The failure story: `setPoolCooldown` is an INSERT OR REPLACE, and two
\* positions on ONE pool can both exit in one cycle (an OOR exit arms 4h, then a
\* trailing/low-yield exit re-arms from the same stale pre-cycle row). Every
\* writer therefore merges by MAX horizon instead of replacing, and a TIE
\* (both writers landing on the same duration — e.g. a low-yield exit with no
\* fee density falling back to the static OOR duration) must KEEP the reason
\* already persisted. Relabelling an active OOR cooldown as low-yield on a tie
\* would erase the OOR escalation history the merge exists to protect.
\*
\* Model: one cycle, one pool, two writers, no pre-existing row (the first
\* writer's row IS the persisted one — the path the failure story describes).
\*   w1 = the first exit's write (the one already persisted)
\*   w2 = the second exit's write (the tie candidate)
\*
\* Defect constants (each must violate exactly one invariant):
\*   TieOverwritesReason     -> the merge takes the candidate reason on an
\*                              exact horizon tie (violates
\*                              TieKeepsPersistedReason only; the narrow form
\*                              keeps shorter/longer candidates correct so this
\*                              control proves the tie, not the ordering)
\*   ShorterHorizonReplaces  -> the merge replaces the horizon instead of
\*                              taking the max (violates HorizonIsMax only;
\*                              the reason rule is untouched, so no reason
\*                              invariant fires)
\*
\* Run:
\*   bunx everystate -config CooldownMergeTieFixed.cfg CooldownMergeTie.tla
\*   bunx everystate -config CooldownMergeTieBuggy.cfg CooldownMergeTie.tla
\*   bunx everystate -config CooldownMergeTieShrinkBuggy.cfg CooldownMergeTie.tla

EXTENDS Naturals, TLC

CONSTANTS
  TieOverwritesReason,     \* defect: a horizon tie rewrites the stored reason
  ShorterHorizonReplaces,  \* defect: the horizon is replaced, not maxed
  ReasonSet,               \* candidate cooldown reasons ("oor" | "trailing" | "low-yield")
  DurationSet,             \* candidate cooldown horizons (ms)
  CountSet                 \* candidate consecutive-OOR-exit counts

VARIABLES
  phase,     \* "idle" -> "w1" -> "w2" -> "done"
  w1Until, w1Reason, w1Count,   \* first exit's computed write
  w2Until, w2Reason, w2Count,   \* second exit's computed write
  pUntil, pReason, pCount       \* the persisted row after both merges

vars == <<phase, w1Until, w1Reason, w1Count, w2Until, w2Reason, w2Count,
         pUntil, pReason, pCount>>

Init ==
  /\ phase = "idle"
  /\ w1Until \in DurationSet
  /\ w1Reason \in ReasonSet
  /\ w1Count \in CountSet
  /\ w2Until \in DurationSet
  /\ w2Reason \in ReasonSet
  /\ w2Count \in CountSet
  /\ pUntil = 0
  /\ pReason = "none"
  /\ pCount = 0

\* mergePoolCooldown(null, candidate) — the first write is stored verbatim.
Write1 ==
  /\ phase = "idle"
  /\ pUntil' = w1Until
  /\ pReason' = w1Reason
  /\ pCount' = w1Count
  /\ phase' = "w1"
  /\ UNCHANGED <<w1Until, w1Reason, w1Count, w2Until, w2Reason, w2Count>>

\* mergePoolCooldown(existing, candidate): max horizon, max OOR count, and a
\* reason that follows the LONGER horizon while a TIE keeps the persisted one.
MergeUntil(e, c) ==
  IF ShorterHorizonReplaces THEN c ELSE (IF e >= c THEN e ELSE c)

MergeReason(e, eR, c, cR) ==
  IF e > c THEN eR
  ELSE IF e = c THEN (IF TieOverwritesReason THEN cR ELSE eR)
  ELSE cR

MergeCount(e, c) == IF e >= c THEN e ELSE c

Write2 ==
  /\ phase = "w1"
  /\ pUntil' = MergeUntil(pUntil, w2Until)
  /\ pReason' = MergeReason(pUntil, pReason, w2Until, w2Reason)
  /\ pCount' = MergeCount(pCount, w2Count)
  /\ phase' = "w2"
  /\ UNCHANGED <<w1Until, w1Reason, w1Count, w2Until, w2Reason, w2Count>>

Finish ==
  /\ phase = "w2"
  /\ phase' = "done"
  /\ UNCHANGED <<w1Until, w1Reason, w1Count, w2Until, w2Reason, w2Count,
                pUntil, pReason, pCount>>

Stutter == UNCHANGED vars

Next == Write1 \/ Write2 \/ Finish \/ Stutter

Spec == Init /\ [][Next]_vars

TypeInvariant ==
  /\ phase \in {"idle", "w1", "w2", "done"}
  /\ w1Until \in DurationSet
  /\ w2Until \in DurationSet
  /\ w1Reason \in ReasonSet
  /\ w2Reason \in ReasonSet
  /\ pReason \in ReasonSet \cup {"none"}
  /\ pUntil \in Nat
  /\ pCount \in Nat

\* Two exits in one cycle never SHORTEN the pool's cooldown: the horizon after
\* both writes is the max of what either exit asked for.
HorizonIsMax ==
  (phase = "w2" \/ phase = "done") =>
    pUntil = (IF w1Until >= w2Until THEN w1Until ELSE w2Until)

\* A TIE keeps the reason already persisted — the second writer's tie cannot
\* relabel an active OOR cooldown as low-yield.
TieKeepsPersistedReason ==
  ((phase = "w2" \/ phase = "done") /\ w1Until = w2Until) => pReason = w1Reason

\* A strictly LONGER horizon does win its reason (the merge is not inert).
HorizonExtensionWinsReason ==
  ((phase = "w2" \/ phase = "done") /\ w1Until < w2Until) => pReason = w2Reason

\* A strictly SHORTER candidate never relabels the persisted cooldown.
ShorterCandidateCannotRelabel ==
  ((phase = "w2" \/ phase = "done") /\ w2Until < w1Until) => pReason = w1Reason

\* The OOR escalation counter merges by max: a non-OOR exit can never reset it.
CountIsMax ==
  (phase = "w2" \/ phase = "done") =>
    pCount = (IF w1Count >= w2Count THEN w1Count ELSE w2Count)

====
