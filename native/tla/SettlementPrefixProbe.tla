---- MODULE SettlementPrefixProbe ----
\* Formal model of the settlement sale-impact PREFIX PROBE
\* (`resolveSettlementSaleChunk` / `dyadicSaleProbe` in
\* `engine/autonomous/settlement-execution.ts`).
\*
\* The guard: before submitting a settlement sale, the quoted SOL out is
\* compared against the token leg's spot value (`settlementQuoteShortfallPct`).
\* A shortfall over the cap sells only the largest within-cap PROBE PREFIX —
\* ½, then ¼, then ⅛ — and re-queues the remainder as a fresh pending job under
\* the same expiry. Field basis (2026-12-14 WEIGHTS): the sale's shortfall vs
\* spot was 15.7% while Jupiter's own reported impact was under its cap, so the
\* guard keys on quoted-vs-spot and the adapter's `priceImpactBps` cannot stand
\* in for it.
\*
\* Two properties matter and neither is obvious from the loop:
\*   1. The walk is BOUNDED — at most three extra quotes after the full-size
\*      attempt, because the divisor list is the fixed ½/¼/⅛ constant.
\*   2. It NEVER STRANDS — a breaching-but-quotable probe is remembered as the
\*      dust floor, so when even the ⅛ prefix breaches its quote the ⅛ still
\*      SELLS (progress every cycle, bounded by the job expiry) instead of
\*      leaving the tokens unsold.
\*
\* Defect constants (each must violate exactly one invariant):
\*   StrandOnFloorBug -> the breaching ⅛ dust floor is discarded at the end of
\*                       the walk, stranding a quotable remainder
\*                       (violates NeverStrands only)
\*   ExtraProbeBug    -> a fourth 1/16 probe is appended to the divisor list,
\*                       spending a fourth extra quote (violates ProbeBudget
\*                       only)
\*
\* Run:
\*   bunx everystate -config SettlementPrefixProbeFixed.cfg SettlementPrefixProbe.tla
\*   bunx everystate -config SettlementPrefixProbeStrandBuggy.cfg SettlementPrefixProbe.tla
\*   bunx everystate -config SettlementPrefixProbeBudgetBuggy.cfg SettlementPrefixProbe.tla

EXTENDS Naturals, Sequences, TLC

CONSTANTS
  StrandOnFloorBug,   \* defect: the breaching ⅛ dust floor is discarded
  ExtraProbeBug,      \* defect: a fourth (1/16) probe is appended
  Amount              \* atomic sale amount for the job

DivisorList == IF ExtraProbeBug THEN <<2, 4, 8, 16>> ELSE <<2, 4, 8>>

Chunk(k) == Amount \div DivisorList[k]

VARIABLES
  phase,        \* "full" | "probe" | "done"
  fullWithin,   \* was the FULL-size quote within the impact cap?
  idx,          \* next probe index (1-based into DivisorList)
  floorProbe,   \* smallest breaching-but-quotable chunk (0 = none yet)
  chosen,       \* the chunk submitted this cycle (0 = nothing)
  partial,      \* the submitted chunk is a strict prefix
  probesTried,  \* extra quotes actually spent
  anyQuotable   \* some probe produced a quote (within cap or breaching)

vars == <<phase, fullWithin, idx, floorProbe, chosen, partial, probesTried, anyQuotable>>

Init ==
  /\ phase = "full"
  /\ fullWithin \in BOOLEAN
  /\ idx = 1
  /\ floorProbe = 0
  /\ chosen = 0
  /\ partial = FALSE
  /\ probesTried = 0
  /\ anyQuotable = FALSE

\* The full-size quote first: within the cap settles the whole sale at once.
FullQuote ==
  /\ phase = "full"
  /\ phase' = IF fullWithin THEN "done" ELSE "probe"
  /\ chosen' = IF fullWithin THEN Amount ELSE chosen
  /\ UNCHANGED <<fullWithin, idx, floorProbe, partial, probesTried, anyQuotable>>

\* One dyadic prefix probe. "within" settles at this prefix; "breach" is
\* quotable-but-over-cap and becomes the dust floor; "fail" (no quote at all) is
\* skipped and leaves the floor alone. Split into explicit actions so the last
\* probe's decision (settle vs dust floor vs nothing) is readable.
IsLast == idx = Len(DivisorList)

ProbeWithin ==
  /\ phase = "probe"
  /\ idx <= Len(DivisorList)
  /\ chosen' = Chunk(idx)
  /\ partial' = TRUE
  /\ anyQuotable' = TRUE
  /\ probesTried' = probesTried + 1
  /\ idx' = idx + 1
  /\ phase' = "done"
  /\ UNCHANGED <<fullWithin, floorProbe>>

\* Breaching AND last: the dust floor is the only sale left. The defect drops
\* it, stranding a quotable remainder.
ProbeBreachLast ==
  /\ phase = "probe"
  /\ IsLast
  /\ chosen' = IF StrandOnFloorBug THEN 0 ELSE Chunk(idx)
  /\ floorProbe' = Chunk(idx)
  /\ partial' = TRUE
  /\ anyQuotable' = TRUE
  /\ probesTried' = probesTried + 1
  /\ idx' = idx + 1
  /\ phase' = "done"
  /\ UNCHANGED <<fullWithin>>

ProbeBreachMore ==
  /\ phase = "probe"
  /\ idx < Len(DivisorList)
  /\ floorProbe' = Chunk(idx)
  /\ partial' = TRUE
  /\ anyQuotable' = TRUE
  /\ probesTried' = probesTried + 1
  /\ idx' = idx + 1
  /\ phase' = "probe"
  /\ UNCHANGED <<fullWithin, chosen>>

\* Unquotable AND last: settle on whatever dust floor a earlier breach left.
ProbeFailLast ==
  /\ phase = "probe"
  /\ IsLast
  /\ chosen' = floorProbe
  /\ probesTried' = probesTried + 1
  /\ idx' = idx + 1
  /\ phase' = "done"
  /\ UNCHANGED <<fullWithin, floorProbe, partial, anyQuotable>>

ProbeFailMore ==
  /\ phase = "probe"
  /\ idx < Len(DivisorList)
  /\ probesTried' = probesTried + 1
  /\ idx' = idx + 1
  /\ phase' = "probe"
  /\ UNCHANGED <<fullWithin, floorProbe, chosen, partial, anyQuotable>>

Stutter == UNCHANGED vars

Next == FullQuote \/ ProbeWithin \/ ProbeBreachLast \/ ProbeBreachMore
        \/ ProbeFailLast \/ ProbeFailMore \/ Stutter

Spec == Init /\ [][Next]_vars

TypeInvariant ==
  /\ phase \in {"full", "probe", "done"}
  /\ idx \in 1..(Len(DivisorList) + 1)
  /\ probesTried \in 0..4
  /\ chosen \in 0..Amount
  /\ floorProbe \in 0..Amount

\* Bounded walk: at most THREE extra quotes after the full-size attempt — the
\* fixed contract, not a value that follows the defect constant (otherwise the
\* control could never fail).
ProbeBudget == probesTried <= 3

\* Never strands: whenever any probe produced a quote, a chunk is submitted —
\* the breaching ⅛ dust floor sells anyway rather than leaving tokens unsold.
NeverStrands == (phase = "done" /\ anyQuotable) => chosen > 0

\* A prefix is a PREFIX: whatever is submitted as partial is strictly smaller
\* than the full amount (the remainder is re-queued, never silently dropped).
PrefixIsProper == (phase = "done" /\ partial) => chosen < Amount

\* The full amount is only ever sold when the full-size quote was within the
\* cap — a breaching full quote must be split.
FullSizeOnlyWhenWithin == (phase = "done" /\ chosen = Amount) => fullWithin

\* A probe never submits more than the job holds.
NeverOverSells == chosen <= Amount

====
