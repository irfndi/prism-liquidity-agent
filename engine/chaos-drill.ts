/**
 * Test-only SIGKILL crash point for the chaos drills (`bench/chaos-drills.test.ts`).
 *
 * Inactive unless BOTH `PRISM_CHAOS_DRILL_PHASE` names this exact phase and
 * `PRISM_CHAOS_DRILL_READY` gives the ready-file path. Production processes
 * never set either variable, so this is a no-op outside the drill harness.
 *
 * The hook writes a durable ready marker and blocks the thread until the
 * parent harness sends SIGKILL. The engine's SQLite WAL state at that moment
 * is therefore a real post-crash disk state, not a simulated exception.
 */
import { closeSync, fsyncSync, openSync, writeSync } from "node:fs";

const CHAOS_PHASE_ENV = "PRISM_CHAOS_DRILL_PHASE";
const CHAOS_READY_ENV = "PRISM_CHAOS_DRILL_READY";

const BLOCK_BUFFER = new SharedArrayBuffer(4);
const BLOCK_VIEW = new Int32Array(BLOCK_BUFFER);

/** Block forever (until SIGKILL) when the harness armed this phase. */
export function chaosDrillPoint(phase: string): void {
  if (process.env[CHAOS_PHASE_ENV] !== phase) return;
  const readyPath = process.env[CHAOS_READY_ENV];
  if (readyPath === undefined || readyPath.length === 0) return;
  const fd = openSync(readyPath, "w", 0o600);
  try {
    writeSync(fd, `${JSON.stringify({ phase, pid: process.pid })}\n`);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  // The parent harness polls for the ready file and sends SIGKILL. A bounded
  // wait loop keeps the thread parked without burning CPU.
  for (;;) {
    Atomics.wait(BLOCK_VIEW, 0, 0, 60_000);
  }
}
