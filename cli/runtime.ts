import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { AuditLive } from "../engine/audit-service.js";
import {
  ConfigLive,
  ConfigService,
  parseConfigBoolean,
  type AppConfig,
} from "../engine/config-service.js";
import { DbLive } from "../engine/db-service.js";
import { FeedbackLive } from "../engine/feedback-service.js";
import { computeHarnessInstanceId } from "../engine/harness-read-model.js";
import { getPrismDbPath, getPrismUserConfigDir } from "../engine/paths.js";
import { AdapterService, AuditService, DbService, FeedbackService } from "../engine/services.js";

/**
 * Shared CLI runtime plumbing: profile/DB path resolution, Effect layers, and
 * stdout hygiene. Every command builds its layers through these helpers rather
 * than re-declaring the same `DbLive(...) + ConfigLive` wiring.
 *
 * This module stays free of the Solana SDK graph on purpose: every command
 * group imports it, so a static `AdapterLive` import here charged the
 * dlmm/anchor/web3 evaluation cost to commands that never touch a pool. The
 * adapter-bearing builders live in `./runtime-adapter.ts` (issue #578).
 */

/** True when argv requests machine-readable JSON output (`--json` or `-j`). */
export function isJsonCliInvocation(argv: readonly string[] = process.argv.slice(2)): boolean {
  for (const token of argv) {
    if (token === "--") continue;
    if (token === "--json" || token === "-j") return true;
  }
  return false;
}

export function resolveCliDbPath(override?: string): string {
  return override ?? process.env.SQLITE_DB_PATH ?? getPrismDbPath();
}

export function resolveCliConfigDir(): string {
  return process.env.PRISM_CONFIG_DIR ?? getPrismUserConfigDir();
}

/** DB + Config layer (proposal queue, config, read-only DB tools). */
export function buildCliDbConfigLayer(
  dbPath: string = resolveCliDbPath(),
): Layer.Layer<DbService | ConfigService, Error, never> {
  return Layer.merge(DbLive(dbPath), ConfigLive);
}

/** DB + Config + Audit layer (status/read surfaces). */
export function buildCliAuditLayer(
  dbPath: string = resolveCliDbPath(),
): Layer.Layer<DbService | ConfigService | AuditService, Error, never> {
  const dbLayer = DbLive(dbPath);
  const auditLayer = Layer.provide(AuditLive, dbLayer);
  return Layer.mergeAll(dbLayer, auditLayer, ConfigLive);
}

/** Feedback service layer (cloud/local agent feedback). */
export function buildCliFeedbackLayer(
  dbPath: string = resolveCliDbPath(),
): Layer.Layer<FeedbackService | ConfigService, Error, never> {
  const dbLayer = DbLive(dbPath);
  return Layer.merge(Layer.provide(FeedbackLive, Layer.merge(ConfigLive, dbLayer)), ConfigLive);
}

export interface HarnessResponseMeta {
  readonly instanceId: string;
  readonly paperTrading: boolean;
}

/** Standard metadata attached to CLI JSON envelopes and MCP errors. */
function buildHarnessMeta(
  config: AppConfig,
  dbPath: string = resolveCliDbPath(),
): HarnessResponseMeta {
  return {
    instanceId: computeHarnessInstanceId({
      configDir: resolveCliConfigDir(),
      dbPath,
      agentInstanceId: config.agentInstanceId,
      paperTrading: config.paperTrading,
    }),
    paperTrading: config.paperTrading,
  };
}

/** Load harness metadata for error envelopes; never throws. */
export async function loadCliMetaSafe(): Promise<HarnessResponseMeta> {
  try {
    return await Effect.runPromise(
      Effect.gen(function* () {
        const config = yield* ConfigService;
        return buildHarnessMeta(config, resolveCliDbPath());
      }).pipe(Effect.provide(buildCliDbConfigLayer())),
    );
  } catch {
    const paperTrading = parseConfigBoolean(process.env.PAPER_TRADING ?? "") !== false;
    return { instanceId: `unknown:${paperTrading ? "paper" : "live"}`, paperTrading };
  }
}

/** Run an Effect against a layer and return the value (typed wrapper). */
export function runCli<
  A,
  E,
  R extends DbService | ConfigService | AuditService | AdapterService | FeedbackService,
>(effect: Effect.Effect<A, E, R>, layer: Layer.Layer<R, Error, never>): Promise<A> {
  return Effect.runPromise(effect.pipe(Effect.provide(layer)));
}
