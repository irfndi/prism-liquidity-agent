/**
 * Execution-outcome counter stage over an explicit narrow interface (#889).
 * Behaviour matches the former startup-and-hydration closure.
 */

export interface ExecutionOutcomeState {
  readonly consecutiveExecutionFailures: number;
  readonly executionFailuresThisCycle: number;
}

export interface ExecutionOutcomeOutcome {
  readonly consecutiveExecutionFailures: number;
  readonly executionFailuresThisCycle: number;
}

export interface ExecutionOutcomeTarget {
  consecutiveExecutionFailures: number;
  executionFailuresThisCycle: number;
}

export function recordExecutionOutcomeState(
  state: ExecutionOutcomeState,
  executed: boolean,
): ExecutionOutcomeOutcome {
  return {
    consecutiveExecutionFailures: executed ? 0 : state.consecutiveExecutionFailures + 1,
    executionFailuresThisCycle: executed
      ? state.executionFailuresThisCycle
      : state.executionFailuresThisCycle + 1,
  };
}

export function applyExecutionOutcome(
  target: ExecutionOutcomeTarget,
  outcome: ExecutionOutcomeOutcome,
): void {
  target.consecutiveExecutionFailures = outcome.consecutiveExecutionFailures;
  target.executionFailuresThisCycle = outcome.executionFailuresThisCycle;
}
