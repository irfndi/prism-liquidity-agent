/**
 * Cycle-completion signal.
 *
 * The scan loop reports each finished cycle to in-process observers here. The
 * harness that records and replays one cycle needs that edge to know the cycle
 * it started has finished; a plain in-engine hook gives it the edge directly
 * instead of inferring it from a log line, which only works while the log path
 * is interceptable (it is not, under some runtimes' instrumented builds).
 *
 * Listeners are observation-only: an emit never throws into the cycle, and a
 * process with no listener behaves exactly as before.
 */
interface CycleCompletion {
  readonly scanned: number;
  readonly decided: number;
  readonly executed: number;
  readonly failed: number;
}

type CycleListener = (cycle: CycleCompletion) => void;

const listeners = new Set<CycleListener>();

/** Subscribe to completed cycles. Returns the unsubscribe function. */
export function subscribeCycleComplete(listener: CycleListener): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** The loop's own cycle record, as much of it as the completion edge carries. */
interface CompletedCycleCounters {
  readonly poolsScanned: number;
  readonly poolsDecided: number;
  readonly poolsExecuted: number;
  readonly poolsFailed: number;
}

/** Report a finished cycle straight from the loop's cycle record. */
export function emitCycleCompleteFrom(cycle: CompletedCycleCounters): void {
  emitCycleComplete({
    scanned: cycle.poolsScanned,
    decided: cycle.poolsDecided,
    executed: cycle.poolsExecuted,
    failed: cycle.poolsFailed,
  });
}

/** Report a finished cycle to every subscriber (never throws). */
function emitCycleComplete(cycle: CycleCompletion): void {
  for (const listener of listeners) {
    try {
      listener(cycle);
    } catch {
      // Observation must never break the cycle that reported it.
    }
  }
}

export { announceSafetyPauseTransition } from "./safety-pause-alerts.js";
