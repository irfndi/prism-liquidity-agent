import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { Command } from "commander";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { AdapterLive } from "../engine/adapter-service.js";
import { BlacklistLive } from "../engine/blacklist-service.js";
import { ConfigLive, ConfigService, type AppConfig } from "../engine/config-service.js";
import { CopySignalLive } from "../engine/copy-trading-signals.js";
import { DbLive } from "../engine/db-service.js";
import { DexScreenerLive } from "../engine/dexscreener-service.js";
import { GeckoTerminalLive } from "../engine/gecko-terminal-service.js";
import { MeteoraDatapiLive } from "../engine/meteora-datapi-service.js";
import { DlmmProMarketLive } from "../engine/dlmm-pro-market-service.js";
import { OrcaMarketLive } from "../engine/orca-market-service.js";
import { RaydiumMarketLive } from "../engine/raydium-market-service.js";
import { RevenueConfigServiceLive } from "../engine/revenue-config-service.js";
import { assertNoSourceCollision, captureCycle } from "../engine/replay/capture.js";
import { inertAlertApi } from "../engine/replay/layer.js";
import { REDACTION_PLACEHOLDER } from "../engine/replay/cycle-fixture.js";
import { resetMetadataCache, seedMetadataCache, seedRowCounts } from "../engine/replay/seed.js";
import type { BoundaryServices } from "../engine/replay/layer.js";
import {
  AdapterService,
  BlacklistService,
  CopySignalService,
  DexScreenerService,
  DlmmProMarketService,
  GeckoTerminalService,
  MeteoraDatapiService,
  OrcaMarketService,
  RaydiumMarketService,
  RevenueConfigService,
} from "../engine/services.js";
import { getCurrentVersion } from "../engine/version.js";
import { resolveCliDbPath } from "./runtime.js";

/**
 * Resolve the boundary services from their live layers, exactly as the engine
 * wires them, so the recorder wraps the production clients instead of a
 * re-implementation of them. Alerts are inert during capture.
 */
async function resolveLiveBoundary(
  config: AppConfig,
  scratchDbPath: string,
): Promise<BoundaryServices> {
  const configLayer = Layer.succeed(ConfigService, config);
  // A capture must not touch the profile database: these services read and write
  // their own caches (token metadata, revenue config, copy-signal watermark), so
  // they get the throwaway scratch file instead of `config.sqliteDbPath`.
  const dbLayer = DbLive(scratchDbPath);
  const commonDeps = Layer.merge(configLayer, dbLayer);
  const liveLayer = Layer.mergeAll(
    Layer.provide(AdapterLive, commonDeps),
    Layer.provide(MeteoraDatapiLive, configLayer),
    Layer.provide(GeckoTerminalLive, configLayer),
    Layer.provide(DexScreenerLive, configLayer),
    Layer.provide(RaydiumMarketLive, configLayer),
    Layer.provide(OrcaMarketLive, configLayer),
    Layer.provide(DlmmProMarketLive, configLayer),
    Layer.provide(RevenueConfigServiceLive, commonDeps),
    Layer.provide(CopySignalLive, commonDeps),
    Layer.provide(
      BlacklistLive({
        deployerBlacklistPath: config.deployerBlacklistPath,
        tokenBlacklistPath: config.tokenBlacklistPath,
      }),
      commonDeps,
    ),
  );
  return Effect.runPromise(
    Effect.provide(
      Effect.gen(function* () {
        return {
          adapter: yield* AdapterService,
          datapi: yield* MeteoraDatapiService,
          gecko: yield* GeckoTerminalService,
          dexscreener: yield* DexScreenerService,
          raydium: yield* RaydiumMarketService,
          orca: yield* OrcaMarketService,
          dlmmPro: yield* DlmmProMarketService,
          revenueConfig: yield* RevenueConfigService,
          // Alerts are delivery, not input: a capture neither sends them nor
          // reads their cooldown state, so the recording holds the inert surface.
          alert: inertAlertApi(),
          copySignals: yield* CopySignalService,
          blacklist: yield* BlacklistService,
        } satisfies BoundaryServices;
      }),
      liveLayer,
    ),
  );
}

async function loadConfig(): Promise<AppConfig> {
  return Effect.runPromise(Effect.provide(ConfigService, ConfigLive));
}

interface CaptureCycleOutput {
  readonly fixturePath: string;
  readonly decisions: number;
  readonly bytes: number;
  readonly redactions: ReadonlyArray<string>;
  readonly seedRows: Record<string, number>;
  readonly boundaryCalls: Record<string, number>;
}

async function buildCaptureCycleOutput(input: {
  readonly fixturePath: string;
  readonly dbPath: string;
  readonly workDir: string;
  readonly config: AppConfig;
  readonly boundary: BoundaryServices;
  readonly prismVersion: string;
}): Promise<CaptureCycleOutput> {
  const captured = await captureCycle({
    config: input.config,
    sourceDbPath: input.dbPath,
    workDir: input.workDir,
    boundary: input.boundary,
    prismVersion: input.prismVersion,
  });
  mkdirSync(dirname(resolve(input.fixturePath)), { recursive: true });
  writeFileSync(input.fixturePath, captured.text, { mode: 0o600 });
  const boundaryCalls: Record<string, number> = {};
  for (const [service, methods] of Object.entries(captured.fixture.boundary)) {
    boundaryCalls[service] = Object.values(methods).reduce((sum, calls) => sum + calls.length, 0);
  }
  return {
    fixturePath: resolve(input.fixturePath),
    decisions: captured.decisions,
    bytes: Buffer.byteLength(captured.text),
    redactions: captured.fixture.redactions,
    seedRows: seedRowCounts(captured.fixture.seed),
    boundaryCalls,
  };
}

function formatCapture(output: CaptureCycleOutput): string {
  const seedTables = Object.entries(output.seedRows)
    .map(([table, rows]) => `${table}=${rows}`)
    .join(" ");
  const services = Object.entries(output.boundaryCalls)
    .map(([service, calls]) => `${service}=${calls}`)
    .join(" ");
  return [
    `Captured ${output.decisions} decision(s) into ${output.fixturePath} (${output.bytes} bytes)`,
    `Redacted keys: ${output.redactions.length === 0 ? "(none present)" : output.redactions.join(", ")}${output.redactions.length === 0 ? "" : ` (values replaced with ${REDACTION_PLACEHOLDER})`}`,
    `Seed rows: ${seedTables === "" ? "(empty database)" : seedTables}`,
    `Boundary calls: ${services}`,
    "Replay it with: prism replay-cycle --fixture " + output.fixturePath,
  ].join("\n");
}

export const captureCycleCommand = new Command("capture-cycle")
  .description(
    "Record one paper scan cycle (inputs + decisions) to a replayable fixture, secrets redacted",
  )
  .option("-f, --fixture <path>", "Fixture file to write", "prism-cycle.json")
  .option("-d, --db <path>", "Source SQLite database (copied, never written)")
  .option("-w, --work <dir>", "Scratch directory for the cycle database")
  .option("--json", "Emit the capture summary as JSON")
  .action(async (opts: { fixture?: string; db?: string; work?: string; json?: boolean }) => {
    try {
      const config = await loadConfig();
      if (config.paperTrading !== true) {
        throw new Error(
          "capture-cycle only records paper cycles — set PAPER_TRADING=true on the captured profile",
        );
      }
      if (config.systemOneEnabled === true) {
        throw new Error(
          "capture-cycle cannot record a System One consult (its HTTP call is not behind a service boundary) — disable System One for the captured profile",
        );
      }
      const dbPath = resolveCliDbPath(opts.db);
      const workDir = opts.work ?? `${dbPath}.replay-work`;
      const scratchDbPath = `${workDir}/boundary-cache.db`;
      const fixturePath = opts.fixture ?? "prism-cycle.json";
      // Both outputs are refused before the first write: a fixture or scratch
      // path that aliases the source profile would turn a read-only recording
      // into a destroyed database.
      assertNoSourceCollision(dbPath, scratchDbPath, "scratch boundary cache");
      assertNoSourceCollision(dbPath, fixturePath, "fixture output");
      assertNoSourceCollision(scratchDbPath, fixturePath, "fixture output");
      mkdirSync(workDir, { recursive: true });
      // Drop any cache left by an earlier capture in this work dir before
      // seeding, so target-only rows (watermarks written during capture) can
      // never leak into this run.
      resetMetadataCache(scratchDbPath);
      // Watermarks live in `metadata`: the scratch cache starts with the
      // profile's own rows so a captured cycle sees the same last-sequence it
      // would live, instead of an empty guard that accepts replays.
      seedMetadataCache(dbPath, scratchDbPath);
      const boundary = await resolveLiveBoundary(config, scratchDbPath);
      const output = await buildCaptureCycleOutput({
        fixturePath,
        dbPath,
        workDir,
        config,
        boundary,
        prismVersion: getCurrentVersion(),
      });
      console.log(opts.json === true ? JSON.stringify(output, null, 2) : formatCapture(output));
    } catch (err) {
      console.error(`Error: ${err instanceof Error ? err.message : String(err)}`);
      process.exitCode = 1;
    }
  });
