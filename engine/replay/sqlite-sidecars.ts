import { rmSync } from "node:fs";

/** Sidecar files SQLite may keep next to a database path. */
export const SQLITE_SIDECARS: ReadonlyArray<string> = ["", "-wal", "-shm", "-journal"];

/** Remove a scratch SQLite database and all of its sidecar files. */
export function removeDatabaseFiles(dbPath: string): void {
  for (const suffix of SQLITE_SIDECARS) rmSync(`${dbPath}${suffix}`, { force: true });
}
