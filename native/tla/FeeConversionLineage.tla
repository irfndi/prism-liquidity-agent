---- MODULE FeeConversionLineage ----
\* Formal model of the conversion-lineage accounting fix (F4) in
\* `engine/autonomous/orphan-settlement.ts` + `engine/autonomous/settlement-actualization.ts`:
\* a claimed-fee leg whose swap failed stays in the wallet behind a
\* `fee_conversion_pending` row, and the claim already booked it as fee income.
\*
\* The model keeps the amounts symbolic on purpose — the invariant is about
\* WHICH value the ledger credits for that inventory, not about arithmetic:
\*   - active (`pending`) inventory is RESERVED from the orphan sweep, so the
\*     claim-time booking stands and no sale proceeds are credited;
\*   - terminal inventory (retry budget spent) may be swept, and the sale then
\*     REPLACES the booking: the group credits the proceeds and the finalize
\*     debits the replaced booking exactly once.
\*
\* Defect constants (each buggy config enables exactly one):
\*   SweepActiveInventory    -> the sweep sells `pending` inventory too
\*                              (PendingInventoryNeverSwept)
\*   SkipReplacementDebit    -> the sale credits proceeds but keeps the booking
\*                              (InventoryCountedOnce: the F4 double count)
\*   DebitEveryRefinalize    -> a refinalize applies the debit again
\*                              (DebitAtMostOnce)
\*
\* Run:
\*   bunx everystate -config FeeConversionLineageFixed.cfg FeeConversionLineage.tla
\*   bunx everystate -config FeeConversionLineageSweepActiveBuggy.cfg FeeConversionLineage.tla
\*   bunx everystate -config FeeConversionLineageSkipDebitBuggy.cfg FeeConversionLineage.tla
\*   bunx everystate -config FeeConversionLineageDoubleDebitBuggy.cfg FeeConversionLineage.tla

EXTENDS TLC

CONSTANTS
  SweepActiveInventory,  \* defect: pending inventory is swept
  SkipReplacementDebit,  \* defect: proceeds credited without debiting the booking
  DebitEveryRefinalize   \* defect: the replaced booking is debited twice

VARIABLES
  conversion,  \* "pending" | "terminal"
  phase,       \* "open" | "swept" | "done"
  sweep,       \* "none" | "reserved" | "sold"
  debit,       \* "zero" | "once" | "twice"  (applications of the replaced booking)
  credit       \* "none" | "booking" | "proceeds" | "bookingAndProceeds" | "negative"

vars == <<conversion, phase, sweep, debit, credit>>

\* Sweep verdict for the holding: active inventory may only be reserved;
\* terminal inventory is recovered by a sale.
AllowedSweeps ==
  IF conversion = "pending"
  THEN IF SweepActiveInventory THEN {"reserved", "sold"} ELSE {"reserved"}
  ELSE {"sold"}

\* Debit applications the finalize performs for the replaced booking. A group
\* with no sale keeps the booking untouched.
AllowedDebits ==
  IF sweep = "sold"
  THEN
    IF SkipReplacementDebit
    THEN {"zero", "once"}
    ELSE IF DebitEveryRefinalize THEN {"twice"} ELSE {"once"}
  ELSE {"zero"}

\* What the written realized figure credits for the inventory. A sale always
\* contributes its proceeds to the group gross; the debit removes the booking.
CreditFor(d) ==
  IF sweep # "sold"
  THEN "booking"
  ELSE IF d = "zero" THEN "bookingAndProceeds"
  ELSE IF d = "once" THEN "proceeds"
  ELSE "negative"

Init ==
  /\ conversion \in {"pending", "terminal"}
  /\ phase = "open"
  /\ sweep = "none"
  /\ debit = "zero"
  /\ credit = "none"

SweepHolding ==
  /\ phase = "open"
  /\ sweep' \in AllowedSweeps
  /\ phase' = "swept"
  /\ UNCHANGED <<conversion, debit, credit>>

Finalize ==
  /\ phase = "swept"
  /\ debit' \in AllowedDebits
  /\ credit' = CreditFor(debit')
  /\ phase' = "done"
  /\ UNCHANGED <<conversion, sweep>>

Stutter == UNCHANGED vars

Next == SweepHolding \/ Finalize \/ Stutter

Spec == Init /\ [][Next]_vars

TypeInvariant ==
  /\ conversion \in {"pending", "terminal"}
  /\ phase \in {"open", "swept", "done"}
  /\ sweep \in {"none", "reserved", "sold"}
  /\ debit \in {"zero", "once", "twice"}
  /\ credit \in {"none", "booking", "proceeds", "bookingAndProceeds", "negative"}

\* Active (unconverted, still-retried) claim inventory is never sold by the
\* orphan sweep as unattributed position proceeds.
PendingInventoryNeverSwept ==
  sweep = "sold" => conversion = "terminal"

\* The inventory is credited exactly once: the claim-time booking while no sale
\* replaced it, otherwise the sale proceeds (never both).
InventoryCountedOnce ==
  phase = "done" => credit = IF sweep = "sold" THEN "proceeds" ELSE "booking"

\* The replaced booking leaves the stored fee total at most once, so a
\* refinalize can never debit it again.
DebitAtMostOnce ==
  debit # "twice"

====
