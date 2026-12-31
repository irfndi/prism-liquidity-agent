---- MODULE CapitalPolicy ----
\* Formal model of the AX-CAP derived capital policy (Issue #888, PR #1310 /
\* #1326) beside the open-position lifecycle:
\*   engine/capital-policy.ts          deriveCapitalPolicy / evaluateCapitalPolicyGate
\*   engine/capital-policy-integer.ts  deriveCapitalPolicyInteger (integer twin)
\*
\* Per cycle `deriveCapitalPolicy` yields status in {"off", "refused", "derived"}:
\*   - "off"     : policy disabled; callers keep the static limits.
\*   - "refused" : degenerate/unmeasured input; callers keep static limits AND
\*                 refuse NEW entries (never substitute a fallback ticket).
\*   - "derived" : ticket = clamp(rawTicket, Floor, StaticCeiling),
\*                 deployedCeiling = DeployedCeiling,
\*                 maxPositions = clamp(floor(deployedCeiling / ticket), 1,
\*                                      StaticMaxPositions),
\*                 with deployedCeiling >= ticket enforced (else refused).
\*
\* The lifecycle chains ~open -> ENTER (open' = TRUE) -> EXIT (open' = FALSE).
\* EXIT is capital protection and never passes through the capital gate: when
\* equity drops and the policy becomes "refused" while a position needs EXIT,
\* the EXIT is never suppressed.
\*
\* Switches (all FALSE = fixed production policy; each TRUE isolates exactly
\* one negative control):
\*   AllowRefusedEnter     TRUE = ENTER allowed while policy status refused
\*                               (RefusedNeverEnters fails)
\*   IgnoreTicketFloor     TRUE = ticket not raised to the overhead floor
\*                               (TicketRespectsFloor fails)
\*   IgnoreTicketCeiling   TRUE = ticket not clamped to the ceiling and the
\*                               deployed-below-ticket refusal ignored
\*                               (TicketRespectsCeiling fails)
\*   IgnoreDeployedCap     TRUE = maxPositions ignores the deployed ceiling
\*                               (DeployedRespectsCap fails)
\*   BlockExitOnRefused    TRUE = a refused policy suppresses a due EXIT
\*                               (ExitNeverBlockedByCapitalRefusal fails)
\*
\* Run:
\*   bunx everystate -config CapitalPolicyFixed.cfg CapitalPolicy.tla
\*   bunx everystate -config CapitalPolicyRefusedEnterBuggy.cfg CapitalPolicy.tla
\*   bunx everystate -config CapitalPolicyFloorBuggy.cfg CapitalPolicy.tla
\*   bunx everystate -config CapitalPolicyCeilingBuggy.cfg CapitalPolicy.tla
\*   bunx everystate -config CapitalPolicyDeployedCapBuggy.cfg CapitalPolicy.tla
\*   bunx everystate -config CapitalPolicyExitBlockedBuggy.cfg CapitalPolicy.tla

EXTENDS Integers, TLC

CONSTANTS
  Floor,                  \* overhead-derived minimum ticket floor
  RawTicket,              \* equity x perPositionPct (raw ticket)
  StaticCeiling,          \* MAX_ENTRY_SIZE_USD absolute ticket ceiling
  DeployedCeiling,        \* equity x deployedPct total deployment ceiling
  StaticMaxPositions,     \* MAX_OPEN_POSITIONS absolute position cap
  MaxSteps,               \* bounded action steps
  AllowRefusedEnter,      \* defect: ENTER allowed while policy refused
  IgnoreTicketFloor,      \* defect: ticket not raised to Floor
  IgnoreTicketCeiling,    \* defect: ticket not clamped to StaticCeiling
  IgnoreDeployedCap,      \* defect: maxPositions ignores DeployedCeiling
  BlockExitOnRefused      \* defect: refused policy suppresses due EXIT

Statuses == {"off", "refused", "derived"}

MaxInt(a, b) == IF a >= b THEN a ELSE b

MinInt(a, b) == IF a <= b THEN a ELSE b

\* The derived ticket clamp: raise to Floor, then cap at StaticCeiling.
DerivedTicket ==
  LET floored ==
        IF IgnoreTicketFloor THEN RawTicket
        ELSE MaxInt(RawTicket, Floor)
  IN IF IgnoreTicketCeiling THEN floored
     ELSE MinInt(floored, StaticCeiling)

\* Derived position count: floor(deployedCeiling / ticket) capped at the
\* static position safety ceiling. When the ceiling defect pushes ticket above
\* DeployedCeiling the integer quotient is 0 (the deployed cap is unfundable).
DerivedMaxPositions ==
  IF IgnoreDeployedCap THEN StaticMaxPositions
  ELSE MinInt(DeployedCeiling \div DerivedTicket, StaticMaxPositions)

MaxValue == MaxInt(RawTicket, MaxInt(Floor, MaxInt(StaticCeiling, DeployedCeiling)))

VARIABLES
  policyStatus,         \* "off" | "refused" | "derived"
  ticket,               \* derived ticket USD (0 unless derived)
  deployedCeiling,      \* derived deployment ceiling USD (0 unless derived)
  maxPositions,         \* derived position count (0 unless derived)
  open,                 \* a position is currently open
  exitNeeded,           \* the open position needs EXIT
  enteredWhileRefused,  \* ghost: ENTER admitted while policy status refused
  exitBlocked,          \* ghost: due EXIT suppressed by a refused policy
  steps                 \* bounded step counter

vars ==
  <<policyStatus, ticket, deployedCeiling, maxPositions, open, exitNeeded,
    enteredWhileRefused, exitBlocked, steps>>

Init ==
  /\ policyStatus = "off"
  /\ ticket = 0
  /\ deployedCeiling = 0
  /\ maxPositions = 0
  /\ open = FALSE
  /\ exitNeeded = FALSE
  /\ enteredWhileRefused = FALSE
  /\ exitBlocked = FALSE
  /\ steps = 0

\* One multi-cycle policy derivation: status is chosen from the policy domain
\* and the derived fields are computed (or zeroed for off/refused). The policy
\* can change every cycle while an open position keeps being evaluated.
Derive(nextStatus) ==
  /\ steps < MaxSteps
  /\ nextStatus \in Statuses
  /\ policyStatus' = nextStatus
  /\ ticket' = IF nextStatus = "derived" THEN DerivedTicket ELSE 0
  /\ deployedCeiling' = IF nextStatus = "derived" THEN DeployedCeiling ELSE 0
  /\ maxPositions' = IF nextStatus = "derived" THEN DerivedMaxPositions ELSE 0
  /\ steps' = steps + 1
  /\ UNCHANGED <<open, exitNeeded, enteredWhileRefused, exitBlocked>>

\* ENTER a new position: only a non-refused policy may deploy new capital
\* unless the AllowRefusedEnter defect is switched on.
Enter ==
  /\ steps < MaxSteps
  /\ ~open
  /\ (policyStatus /= "refused" \/ AllowRefusedEnter)
  /\ open' = TRUE
  /\ exitNeeded' = FALSE
  /\ enteredWhileRefused' =
       (enteredWhileRefused \/ (policyStatus = "refused"))
  /\ steps' = steps + 1
  /\ UNCHANGED <<policyStatus, ticket, deployedCeiling, maxPositions, exitBlocked>>

\* Equity drops / inputs become degenerate: the policy becomes refused and the
\* open position now needs a capital-protection EXIT.
EquityDrop ==
  /\ steps < MaxSteps
  /\ open
  /\ ~(policyStatus = "refused" /\ exitNeeded)
  /\ policyStatus' = "refused"
  /\ ticket' = 0
  /\ deployedCeiling' = 0
  /\ maxPositions' = 0
  /\ exitNeeded' = TRUE
  /\ steps' = steps + 1
  /\ UNCHANGED <<open, enteredWhileRefused, exitBlocked>>

\* EXIT evaluation: a due EXIT on an open position is always approved,
\* regardless of the current policy status. BlockExitOnRefused models the
\* defect that lets a refused policy suppress the EXIT.
EvaluateExit ==
  /\ steps < MaxSteps
  /\ open
  /\ exitNeeded
  /\ LET blocked == BlockExitOnRefused /\ policyStatus = "refused"
         allowed == ~blocked
     IN /\ exitBlocked' = (exitBlocked \/ blocked)
        /\ open' = (IF allowed THEN FALSE ELSE open)
        /\ exitNeeded' = (IF allowed THEN FALSE ELSE exitNeeded)
  /\ steps' = steps + 1
  /\ UNCHANGED
       <<policyStatus, ticket, deployedCeiling, maxPositions,
         enteredWhileRefused>>

Stutter == UNCHANGED vars

Next ==
  \/ \E s \in Statuses: Derive(s)
  \/ Enter
  \/ EquityDrop
  \/ EvaluateExit
  \/ Stutter

Spec == Init /\ [][Next]_vars

TypeOK ==
  /\ policyStatus \in Statuses
  /\ ticket \in 0..MaxValue
  /\ deployedCeiling \in 0..MaxValue
  /\ maxPositions \in 0..StaticMaxPositions
  /\ open \in BOOLEAN
  /\ exitNeeded \in BOOLEAN
  /\ enteredWhileRefused \in BOOLEAN
  /\ exitBlocked \in BOOLEAN
  /\ steps \in 0..MaxSteps

\* A refused policy never admits a new ENTER (only EXIT stays free).
\* Violated by AllowRefusedEnter = TRUE.
RefusedNeverEnters ==
  enteredWhileRefused = FALSE

\* A derived ticket is never below the overhead-derived minimum floor.
\* Violated by IgnoreTicketFloor = TRUE.
TicketRespectsFloor ==
  (policyStatus = "derived") => (ticket >= Floor)

\* A derived ticket never exceeds the deployed ceiling (the static ticket
\* ceiling and the deployed-below-ticket refusal keep it funded).
\* Violated by IgnoreTicketCeiling = TRUE.
TicketRespectsCeiling ==
  (policyStatus = "derived") => (ticket <= deployedCeiling)

\* The derived position count times the ticket never exceeds the deployed
\* ceiling (floor(deployedCeiling / ticket) capped at StaticMaxPositions).
\* Violated by IgnoreDeployedCap = TRUE.
DeployedRespectsCap ==
  (policyStatus = "derived") => (ticket * maxPositions <= deployedCeiling)

\* Capital refusal never blocks a due EXIT on an open position when equity
\* drops and the policy becomes refused. Violated by BlockExitOnRefused = TRUE.
ExitNeverBlockedByCapitalRefusal ==
  exitBlocked = FALSE

====
