/**
 * Terminal-action decision-provenance counters (Phase 0 scaling prerequisite
 * F11).
 *
 * The Blood orchestrator assemblies decide gate verdicts in one of three ways:
 * Blood primary (applied), Blood fallback-to-TS (error/timeout/mismatch), or
 * TS-only (orchestrator off/shadow). These counters attribute each assembly's
 * terminal verdict to that provenance so scaling work can measure how much of
 * the decision surface Blood actually owns — without changing any verdict.
 *
 * A counter records the action the ASSEMBLY's verdict terminated at, not an
 * executed trade: a single real ENTER can carry several assembly-level ENTER
 * observations (candidate admission, quality pass, skip-ladder pass, score
 * pass). Executed-action counts stay in the cycle metrics. HOLD/NONE are not
 * terminal actions and are never counted.
 *
 * Process-lifetime counters; `resetTerminalActionProvenance` runs when the
 * orchestrator starts a new session so a restart reports a fresh window.
 */

/** Single source of truth: terminal-action keys (contracts/OpenAPI derive from these). */
export const TERMINAL_ACTION_CATALOG = ["ENTER", "EXIT", "REBALANCE", "SKIP"] as const;
export type TerminalAction = (typeof TERMINAL_ACTION_CATALOG)[number];

/** Single source of truth: decision-provenance keys. */
export const DECISION_PROVENANCE_CATALOG = ["blood-primary", "blood-fallback", "ts-only"] as const;
export type TerminalDecisionProvenance = (typeof DECISION_PROVENANCE_CATALOG)[number];

/** The S4a–S4h orchestrated assemblies whose verdicts terminate a lane. */
export const DECISION_ASSEMBLY_CATALOG = [
  "candidate-gate",
  "exit-ladder",
  "exit-ordering",
  "enter-quality",
  "enter-skip",
  "rebalance-lane",
  "launch-lane",
  "weighted-score",
] as const;
export type BloodDecisionAssembly = (typeof DECISION_ASSEMBLY_CATALOG)[number];

/**
 * Primary-dispatch labels: the shared assembly catalog plus the scheduler
 * resolver. The scheduler plan is not a terminal action, so it is counted per
 * label only (never in terminal-action provenance).
 */
export const BLOOD_ORCHESTRATOR_PRIMARY_LABELS = [
  ...DECISION_ASSEMBLY_CATALOG,
  "schedule",
] as const;
export type BloodOrchestratorPrimaryLabel = (typeof BLOOD_ORCHESTRATOR_PRIMARY_LABELS)[number];

export interface TerminalActionProvenanceSnapshot {
  readonly generatedAt: number;
  readonly total: number;
  readonly byAction: Readonly<
    Record<TerminalAction, Readonly<Record<TerminalDecisionProvenance, number>>>
  >;
  readonly byAssembly: Readonly<
    Record<BloodDecisionAssembly, Readonly<Record<TerminalDecisionProvenance, number>>>
  >;
}

function emptyProvenanceCounts(): Record<TerminalDecisionProvenance, number> {
  return { "blood-primary": 0, "blood-fallback": 0, "ts-only": 0 };
}

const byAction = new Map<TerminalAction, Record<TerminalDecisionProvenance, number>>(
  TERMINAL_ACTION_CATALOG.map((action) => [action, emptyProvenanceCounts()]),
);
const byAssembly = new Map<BloodDecisionAssembly, Record<TerminalDecisionProvenance, number>>(
  DECISION_ASSEMBLY_CATALOG.map((assembly) => [assembly, emptyProvenanceCounts()]),
);

/** Verdict shape shared by the orchestrated assemblies (structural, minimal). */
export interface AssemblyVerdict {
  readonly action?: string | undefined;
  readonly passed?: boolean | undefined;
}

/**
 * The terminal action an assembly verdict decides, or null when the verdict is
 * a non-terminal pass-through (HOLD/NONE, or a gate that did not fire). Quality
 * and skip ladders are successive veto checks: only their veto (SKIP) is
 * terminal, so a PASS/PROCEED there records nothing. The candidate-gate
 * admission and the weighted-score ordering pass both terminate an ENTER
 * stage, so each records ENTER; a real entry can therefore carry both
 * assembly-level ENTER observations.
 */
const ASSEMBLY_ACTION_MAP: Readonly<
  Record<Exclude<BloodDecisionAssembly, "candidate-gate">, Readonly<Record<string, TerminalAction>>>
> = {
  "enter-quality": { REJECT: "SKIP" },
  "enter-skip": { SKIP: "SKIP" },
  "weighted-score": { REJECT: "SKIP", PASS: "ENTER" },
  "exit-ladder": { EXIT: "EXIT" },
  "exit-ordering": { EXIT: "EXIT", REBALANCE: "REBALANCE" },
  "rebalance-lane": { EXIT: "EXIT", REBALANCE: "REBALANCE" },
  "launch-lane": { EXIT: "EXIT", REBALANCE: "REBALANCE" },
};

import { createLogger } from "./logger.js";

const logger = createLogger("terminal-action-provenance");

/**
 * Known non-terminal pass-through actions. Any OTHER unmapped action is a
 * vocabulary drift in an assembly verdict, not a silent no-op: it is warned
 * once per assembly/action so the catalog can be extended deliberately.
 */
const NON_TERMINAL_ACTIONS: ReadonlySet<string> = new Set(["HOLD", "NONE", "PASS", "PROCEED"]);
const warnedUnmappedActions = new Set<string>();

function terminalActionForVerdict(
  assembly: BloodDecisionAssembly,
  verdict: AssemblyVerdict,
): TerminalAction | null {
  if (assembly === "candidate-gate") {
    if (verdict.passed === undefined) return null;
    return verdict.passed ? "ENTER" : "SKIP";
  }
  const action = verdict.action;
  if (action === undefined) return null;
  const mapped = ASSEMBLY_ACTION_MAP[assembly][action];
  if (mapped !== undefined) return mapped;
  if (!NON_TERMINAL_ACTIONS.has(action)) {
    const key = `${assembly}:${action}`;
    if (!warnedUnmappedActions.has(key)) {
      warnedUnmappedActions.add(key);
      logger.warn("Unmapped Blood assembly action — terminal provenance not recorded", {
        assembly,
        action,
      });
    }
  }
  return null;
}

/**
 * Attribute one assembly verdict to its decision provenance. A verdict that
 * decides no terminal action (HOLD/NONE/unfired) records nothing.
 */
export function recordTerminalActionVerdict(input: {
  readonly assembly: BloodDecisionAssembly;
  readonly provenance: TerminalDecisionProvenance;
  readonly verdict: AssemblyVerdict;
}): void {
  const action = terminalActionForVerdict(input.assembly, input.verdict);
  if (action === null) return;
  const actionCounts = byAction.get(action);
  if (actionCounts !== undefined) actionCounts[input.provenance] += 1;
  const assemblyCounts = byAssembly.get(input.assembly);
  if (assemblyCounts !== undefined) assemblyCounts[input.provenance] += 1;
}

/** Current counters (defensive copies; diagnostics never mutate the ledger). */
export function terminalActionProvenanceSnapshot(): TerminalActionProvenanceSnapshot {
  // SAFETY: the loop below writes every member of each map's key union exactly
  // once before the object escapes; no other keys exist.
  const snapshotByAction = {} as Record<
    TerminalAction,
    Readonly<Record<TerminalDecisionProvenance, number>>
  >;
  let total = 0;
  for (const action of TERMINAL_ACTION_CATALOG) {
    const counts = byAction.get(action) ?? emptyProvenanceCounts();
    snapshotByAction[action] = { ...counts };
    for (const provenance of DECISION_PROVENANCE_CATALOG) total += counts[provenance];
  }
  // SAFETY: the loop below writes every member of the assembly key union
  // exactly once before the object escapes; no other keys exist.
  const snapshotByAssembly = {} as Record<
    BloodDecisionAssembly,
    Readonly<Record<TerminalDecisionProvenance, number>>
  >;
  for (const assembly of DECISION_ASSEMBLY_CATALOG) {
    snapshotByAssembly[assembly] = { ...(byAssembly.get(assembly) ?? emptyProvenanceCounts()) };
  }
  return {
    generatedAt: Date.now(),
    total,
    byAction: snapshotByAction,
    byAssembly: snapshotByAssembly,
  };
}

/** Clear every counter (orchestrator session start / tests). */
export function resetTerminalActionProvenance(): void {
  for (const action of TERMINAL_ACTION_CATALOG) byAction.set(action, emptyProvenanceCounts());
  for (const assembly of DECISION_ASSEMBLY_CATALOG) {
    byAssembly.set(assembly, emptyProvenanceCounts());
  }
}
