import type { Database } from "bun:sqlite";

/**
 * Position-close hook seam (`#889`): lets an optional advisory plugin annotate
 * closed rows without the DB layer importing plugin code. With no plugin
 * enabled the registry is empty and every call is a no-op.
 */
export type PositionCloseHook = (db: Database, positionId: string, closedAtMs?: number) => void;

const hooks = new Set<PositionCloseHook>();

/** Position-scoped transient metadata prefixes cleared whenever a position closes. */
const POSITION_CLOSE_METADATA_PREFIXES: readonly string[] = ["wave-riding:"];

export function registerPositionCloseHook(hook: PositionCloseHook): void {
  hooks.add(hook);
}

function clearTransientPositionMetadata(db: Database, positionId: string): void {
  for (const prefix of POSITION_CLOSE_METADATA_PREFIXES) {
    try {
      db.query("DELETE FROM metadata WHERE key = ?").run(`${prefix}${positionId}`);
    } catch {
      // Fail-open: metadata cleanup never fails the close it observes.
    }
  }
}

/** Run registered close hooks fail-open: an annotation never fails the write. */
export function runPositionCloseHooks(db: Database, positionId: string, closedAtMs?: number): void {
  clearTransientPositionMetadata(db, positionId);
  for (const hook of hooks) {
    try {
      hook(db, positionId, closedAtMs);
    } catch {
      // Fail-open: advisory annotations never fail the close they observe.
    }
  }
}
