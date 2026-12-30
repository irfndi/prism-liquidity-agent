import type { Database } from "bun:sqlite";

/**
 * Position-close hook seam (`#889`): lets an optional advisory plugin annotate
 * closed rows without the DB layer importing plugin code. With no plugin
 * enabled the registry is empty and every call is a no-op.
 */
export type PositionCloseHook = (db: Database, positionId: string, closedAtMs?: number) => void;

const hooks = new Set<PositionCloseHook>();

export function registerPositionCloseHook(hook: PositionCloseHook): void {
  hooks.add(hook);
}

/** Run registered close hooks fail-open: an annotation never fails the write. */
export function runPositionCloseHooks(db: Database, positionId: string, closedAtMs?: number): void {
  for (const hook of hooks) {
    try {
      hook(db, positionId, closedAtMs);
    } catch {
      // Fail-open: advisory annotations never fail the close they observe.
    }
  }
}
