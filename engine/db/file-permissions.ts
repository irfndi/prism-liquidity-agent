import fs from "node:fs";

export function chmodDbFiles(dbPath: string): void {
  // Storage lifecycle/privacy (AX-T): DB + WAL/SHM hold decisions and token
  // metadata; on multi-user boxes they must not be world-readable (sqlite
  // creates them 644 under a default umask). Best-effort, never fatal.
  if (dbPath === ":memory:") return;
  for (const p of [dbPath, `${dbPath}-wal`, `${dbPath}-shm`]) {
    try {
      fs.chmodSync(p, 0o600);
    } catch {
      // File may not exist yet (wal/shm) or fs may not support modes.
    }
  }
}

/** Pre-create the DB path with 0600 so there is no world-readable window. */
export function ensurePrivateDbFile(dbPath: string): void {
  if (dbPath === ":memory:") return;
  try {
    const fd = fs.openSync(dbPath, "a", 0o600);
    fs.closeSync(fd);
    fs.chmodSync(dbPath, 0o600);
  } catch {
    // Best-effort: database open will surface real errors.
  }
}
