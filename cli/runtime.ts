import { Effect, Layer } from "effect";
import { AdapterLive } from "../engine/adapter-service.js";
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
import { setLoggerConsoleTarget } from "../engine/logger.js";
import { getPrismDbPath, getPrismUserConfigDir } from "../engine/paths.js";
import { AdapterService, AuditService, DbService, FeedbackService } from "../engine/services.js";

/**
 * Shared CLI runtime plumbing: profile/DB path resolution, Effect layers, and
 * stdout hygiene. Every command builds its layers through these helpers rather
 * than re-declaring the same `DbLive(...) + ConfigLive + AdapterLive` wiring.
 */

/** True when argv requests machine-readable JSON output (`--json` or `-j`). */
export function isJsonCliInvocation(argv: readonly string[] = process.argv.slice(2)): boolean {
  for (const token of argv) {
    if (token === "--") continue;
    if (token === "--json" || token === "-j") return true;
  }
  return false;
}

/**
 * Configure process-wide CLI output behavior. When `--json` is present the
 * engine logger and startup warnings route strictly to stderr so stdout stays
 * one parseable JSON document.
 */
export interface CliRuntimeConfig {
  readonly json: boolean;
}

export function configureCliRuntime(
  argv: readonly string[] = process.argv.slice(2),
): CliRuntimeConfig {
  const json = isJsonCliInvocation(argv);
  setLoggerConsoleTarget(json ? "stderr" : "stdout");
  return { json };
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

/** DB + Config + Audit + Adapter layer (status with live wallet reads). */
export function buildCliStatusCoreLayer(
  dbPath: string = resolveCliDbPath(),
): Layer.Layer<DbService | ConfigService | AuditService | AdapterService, Error, never> {
  const dbLayer = DbLive(dbPath);
  const auditLayer = Layer.provide(AuditLive, dbLayer);
  const adapterLayer = Layer.provide(AdapterLive, Layer.merge(ConfigLive, dbLayer));
  return Layer.mergeAll(dbLayer, auditLayer, ConfigLive, adapterLayer);
}

/** DB + Config + Adapter layer (portfolio / close / explorer-style reads). */
export function buildCliPortfolioLayer(
  dbPath: string = resolveCliDbPath(),
): Layer.Layer<DbService | ConfigService | AdapterService, Error, never> {
  const dbLayer = DbLive(dbPath);
  const adapterLayer = Layer.provide(AdapterLive, Layer.merge(ConfigLive, dbLayer));
  return Layer.mergeAll(dbLayer, ConfigLive, adapterLayer);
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
export function buildHarnessMeta(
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

/**
 * Resolve the command+argv needed to self-spawn this Prism CLI.
 *
 * Source runs: `bun <cli/index.ts> ...` (execPath = bun, argv[1] = script).
 * Compiled binary runs: `Bun.main` lives under `/$bunfs/...` (or argv[1] is
 * the binary/absent), so the binary itself is `process.execPath` and the
 * script argument must be omitted — passing argv[1] would make the binary
 * treat itself as the command and fail.
 */
export interface SelfCliInvocation {
  readonly command: string;
  readonly argv: ReadonlyArray<string>;
}

export function selfCliInvocation(args: ReadonlyArray<string>): SelfCliInvocation {
  // SAFETY: globalThis.Bun is the Bun runtime's injected global; reading its main path is a runtime boundary read.
  const bunMain = (globalThis as { readonly Bun?: { readonly main?: string } }).Bun?.main ?? "";
  const script = process.argv[1] ?? "";
  const compiled =
    bunMain.startsWith("/$bunfs/") ||
    script === "" ||
    script === process.execPath ||
    bunMain === "";
  if (compiled) {
    return { command: process.execPath, argv: args };
  }
  return { command: process.execPath, argv: [script, ...args] };
}

/** Run an Effect against a layer and return the value (typed wrapper). */
export function runCli<
  A,
  E,
  R extends DbService | ConfigService | AuditService | AdapterService | FeedbackService,
>(effect: Effect.Effect<A, E, R>, layer: Layer.Layer<R, Error, never>): Promise<A> {
  return Effect.runPromise(effect.pipe(Effect.provide(layer)));
}
