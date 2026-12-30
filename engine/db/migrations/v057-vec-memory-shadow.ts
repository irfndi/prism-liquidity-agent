import type { Migration } from "../run-migrations.js";
import { ensureVecMemoryKeysIndex } from "../vec-memory-keys.js";

/** Backfills the vec_memory_keys shadow index introduced in v57. */
export const vecMemoryShadowIndexMigration: Migration = {
  version: 57,
  name: "vec_memory_shadow_index",
  up: ensureVecMemoryKeysIndex,
};
