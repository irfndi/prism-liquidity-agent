import { randomUUID } from "node:crypto";

/** A per-writer temp path beside the final cache file, so concurrent writers
 *  never interleave in one shared `.tmp` file before the rename. */
export function cacheTempPath(cachePath: string): string {
  return `${cachePath}.${process.pid}.${randomUUID()}.tmp`;
}
