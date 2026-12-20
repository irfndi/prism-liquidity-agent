---- MODULE SettlementLedger ----
\* Formal model of the orphan-settlement sweep's closed-ledger gate
\* (`engine/autonomous/orphan-settlement.ts` sweepOrphanSettlements): the sweep may
\* create a new orphan job only when the closed-position ledger was read
\* successfully. A readable EMPTY ledger is a valid state and still permits
\* an eligible holding; an unreadable ledger defers every new job.
\*
\* Defect constant:
\*   UnreadableAllowsJobs -> the old failure fallback treats a failed read as
\*                           an empty ledger (NoJobOnUnreadableLedger)
\*
\* Run:
\*   bunx everystate -config SettlementLedgerFixed.cfg SettlementLedger.tla
\*   bunx everystate -config SettlementLedgerBuggy.cfg SettlementLedger.tla

EXTENDS Naturals, TLC

CONSTANTS
  UnreadableAllowsJobs,  \* defect: failed ledger read falls back to empty
  HoldingEligible        \* the wallet holding is otherwise eligible for a job

VARIABLES
  ledger,                \* "empty" | "active" | "unreadable"
  phase,                 \* "read" | "classify" | "done"
  jobs                   \* jobs created for the eligible holding this sweep

vars == <<ledger, phase, jobs>>

Init ==
  /\ ledger \in {"empty", "active", "unreadable"}
  /\ phase = "read"
  /\ jobs = 0

ReadEmpty ==
  /\ phase = "read"
  /\ ledger = "empty"
  /\ phase' = "classify"
  /\ UNCHANGED <<ledger, jobs>>

ReadActive ==
  /\ phase = "read"
  /\ ledger = "active"
  /\ phase' = "classify"
  /\ UNCHANGED <<ledger, jobs>>

ReadFailure ==
  /\ phase = "read"
  /\ ledger = "unreadable"
  /\ phase' = "classify"
  /\ UNCHANGED <<ledger, jobs>>

\* Classification: readable ledgers may create the eligible job (empty or
\* active); an unreadable ledger creates none unless the defect is enabled.
Classify ==
  LET canCreate ==
        IF ledger = "unreadable"
        THEN UnreadableAllowsJobs
        ELSE HoldingEligible
  IN /\ phase = "classify"
     /\ jobs' = IF canCreate THEN 1 ELSE 0
     /\ phase' = "done"
     /\ UNCHANGED <<ledger>>

Stutter == UNCHANGED vars

Next == ReadEmpty \/ ReadActive \/ ReadFailure \/ Classify \/ Stutter

Spec == Init /\ [][Next]_vars

TypeInvariant ==
  /\ ledger \in {"empty", "active", "unreadable"}
  /\ phase \in {"read", "classify", "done"}
  /\ jobs \in {0, 1}

\* A failed read never creates an unattributed orphan job.
NoJobOnUnreadableLedger ==
  (ledger = "unreadable" /\ phase = "done") => jobs = 0

\* A readable empty ledger is not a failure: an eligible holding is allowed.
ReadableEmptyLedgerPermitsJobs ==
  (ledger = "empty" /\ phase = "done" /\ HoldingEligible) => jobs = 1

\* A readable active ledger uses the same eligibility rule.
ReadableActiveLedgerPermitsJobs ==
  (ledger = "active" /\ phase = "done" /\ HoldingEligible) => jobs = 1

====
