---- MODULE DlmmProPaper ----
\* Formal model of the paper-only Meteora DLMM Pro admission and persistence
\* policy (`engine/dlmm-pro-paper-service.ts` + the refresh tail in
\* `engine/cycle/scan-universe.ts`).
\*
\* One modeled refresh can open the single paper slot only when every
\* fail-closed gate is satisfied:
\*   - access is confirmed open (unknown access state projects to false);
\*   - activation is known and reached (pre-activation rejects);
\*   - the remaining-hold scheduled-fee average clears its APR floor;
\*   - close persistence did not fail (a failed close consumes the capacity).
\* Defect flags bypass exactly one gate each; buggy configs are the negative
\* controls proving each invariant detects its regression.
\*
\* Run:
\*   bunx everystate -config DlmmProPaperFixed.cfg DlmmProPaper.tla
\*   bunx everystate -config DlmmProPaperAccessBuggy.cfg DlmmProPaper.tla
\*   bunx everystate -config DlmmProPaperActivationBuggy.cfg DlmmProPaper.tla
\*   bunx everystate -config DlmmProPaperFeeBuggy.cfg DlmmProPaper.tla
\*   bunx everystate -config DlmmProPaperCloseBuggy.cfg DlmmProPaper.tla

EXTENDS Naturals, TLC

CONSTANTS
  IgnoreAccess,                   \* defect: admit unknown/closed access state
  IgnoreActivation,               \* defect: admit before activation
  IgnoreFeeFloor,                 \* defect: admit below scheduled-fee floor
  PersistEntriesAfterFailedClose  \* defect: open after failed close write

VARIABLES
  open,                \* paper slot currently occupied
  hasOpened,           \* ghost: an open transition has occurred
  lastAccess,          \* ghost: access gate observed at the last open
  lastActivated,       \* ghost: activation gate observed at the last open
  lastFeeOk,           \* ghost: scheduled-fee floor observed at the last open
  lastCloseFailed      \* ghost: close-persistence failure at the last open

vars == <<open, hasOpened, lastAccess, lastActivated, lastFeeOk,
           lastCloseFailed>>

\* `isDlmmProPaperCandidate` + `refreshDlmmProPaperLane` entry guards,
\* parameterized by the single defect bypasses.
Admitted(access, activated, feeOk, closeFailed) ==
  /\ (IgnoreAccess \/ access)
  /\ (IgnoreActivation \/ activated)
  /\ (IgnoreFeeFloor \/ feeOk)
  /\ (PersistEntriesAfterFailedClose \/ ~closeFailed)

Init ==
  /\ open = FALSE
  /\ hasOpened = FALSE
  /\ lastAccess = TRUE
  /\ lastActivated = TRUE
  /\ lastFeeOk = TRUE
  /\ lastCloseFailed = FALSE

Open ==
  /\ ~open
  /\ \E access, activated, feeOk, closeFailed \in BOOLEAN :
       /\ Admitted(access, activated, feeOk, closeFailed)
       /\ open' = TRUE
       /\ hasOpened' = TRUE
       /\ lastAccess' = access
       /\ lastActivated' = activated
       /\ lastFeeOk' = feeOk
       /\ lastCloseFailed' = closeFailed

Close ==
  /\ open
  /\ open' = FALSE
  /\ UNCHANGED <<hasOpened, lastAccess, lastActivated, lastFeeOk,
                 lastCloseFailed>>

Next == Open \/ Close \/ UNCHANGED vars

Spec == Init /\ [][Next]_vars

TypeInvariant ==
  /\ open \in BOOLEAN
  /\ hasOpened \in BOOLEAN
  /\ lastAccess \in BOOLEAN
  /\ lastActivated \in BOOLEAN
  /\ lastFeeOk \in BOOLEAN
  /\ lastCloseFailed \in BOOLEAN

\* Unknown/closed access can never open (fail-closed). Violated only by
\* IgnoreAccess = TRUE.
AccessOpenRequired ==
  hasOpened => lastAccess

\* Pre-activation can never open. Violated only by IgnoreActivation = TRUE.
ActivatedRequired ==
  hasOpened => lastActivated

\* Entries require the remaining-hold scheduled-fee floor. Violated only by
\* IgnoreFeeFloor = TRUE.
FeeFloorRequired ==
  hasOpened => lastFeeOk

\* No new entry is persisted after a failed close persistence. Violated only
\* by PersistEntriesAfterFailedClose = TRUE.
NoEntryAfterFailedClose ==
  hasOpened => ~lastCloseFailed

====
