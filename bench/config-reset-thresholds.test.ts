/**
 * `prism config reset-thresholds` + persisted threshold metadata helpers.
 *
 * Ways this could fail:
 *  - dry-run mutates or creates the DB;
 *  - reset leaves a global key, lane row, or evolution counter behind, or
 *    deletes unrelated metadata;
 *  - cleared keys do not re-seed startup thresholds from config (stale
 *    evolved values resurrected);
 *  - startup does not warn when persisted evolved thresholds override config.
 */
import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { Database } from "bun:sqlite";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Effect } from "effect";
import {
  EVOLVED_LANE_THRESHOLD_PREFIX,
  EVOLVED_THRESHOLD_METADATA_KEYS,
  THRESHOLD_EVOLUTION_COUNT_KEY,
  clearPersistedThresholdMetadata,
  readPersistedThresholdMetadata,
} from "../engine/db/signals.js";
import { DbLive } from "../engine/db-service.js";
import { DbService } from "../engine/services.js";
import {
  LANE_IDS,
  hydrateThresholds,
  type EvolvableThresholds,
} from "../engine/strategy-service.js";
import { logThresholdOverrides } from "../engine/cycle/startup-and-hydration.js";

const dirs: string[] = [];

const CONFIGURED: EvolvableThresholds = {
  minFeeIlRatio: 1.2,
  volumeAuthThreshold: 0.7,
  minBinUtilization: 0.3,
};

const allThresholdKeys = [
  ...EVOLVED_THRESHOLD_METADATA_KEYS,
  ...LANE_IDS.map((lane) => `${EVOLVED_LANE_THRESHOLD_PREFIX}${lane}`),
  THRESHOLD_EVOLUTION_COUNT_KEY,
].sort();

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  vi.restoreAllMocks();
});

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

async function seedThresholdRows(dbPath: string): Promise<void> {
  await Effect.runPromise(
    Effect.gen(function* () {
      const db = yield* DbService;
      yield* db.saveEvolvedThresholds({
        minFeeIlRatio: 2.7372,
        volumeAuthThreshold: 0.81,
        minBinUtilization: 0.42,
      });
      for (const lane of LANE_IDS) {
        yield* db.setMetadata(
          `${EVOLVED_LANE_THRESHOLD_PREFIX}${lane}`,
          JSON.stringify({
            minFeeIlRatio: lane === "normal" ? 3.0 : 2.5,
            volumeAuthThreshold: 0.7,
            minBinUtilization: 0.3,
          }),
        );
      }
      yield* db.setMetadata(THRESHOLD_EVOLUTION_COUNT_KEY, "4");
      yield* db.setMetadata("signal_weights:normal", JSON.stringify({ feeIlRatio: 1 }));
      yield* db.setMetadata("config.SCAN_INTERVAL_MS", "60000");
      yield* db.closeCleanly?.() ?? Effect.void;
    }).pipe(Effect.provide(DbLive(dbPath))),
  );
}

async function readDbMetadata(
  dbPath: string,
  keys: ReadonlyArray<string>,
): Promise<Record<string, string | null>> {
  return Effect.runPromise(
    Effect.gen(function* () {
      const db = yield* DbService;
      const out: Record<string, string | null> = {};
      for (const key of keys) out[key] = yield* db.getMetadata(key);
      yield* db.closeCleanly?.() ?? Effect.void;
      return out;
    }).pipe(Effect.provide(DbLive(dbPath))),
  );
}

function makeCliEnv(home: string, dbPath: string) {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries({
    ...process.env,
    NO_COLOR: "1",
    HOME: home,
    PRISM_INSTALL_DIR: join(home, "install"),
    PRISM_CONFIG_DIR: join(home, ".config", "prism"),
    PRISM_DATA_DIR: join(home, ".local", "share", "prism"),
    SQLITE_DB_PATH: dbPath,
  })) {
    if (value !== undefined) env[key] = value;
  }
  return env;
}

async function runCli(
  args: ReadonlyArray<string>,
  env: Record<string, string>,
): Promise<{ readonly code: number; readonly stdout: string; readonly stderr: string }> {
  const cli = join(dirname(fileURLToPath(import.meta.url)), "..", "cli", "index.ts");
  const proc = Bun.spawn([process.execPath, cli, ...args], {
    env,
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { code, stdout, stderr };
}

interface CliThresholdReport {
  readonly ok: boolean;
  readonly command: string;
  readonly dryRun: boolean;
  readonly dbPath: string;
  readonly keys: ReadonlyArray<{ readonly key: string; readonly value: string }>;
  readonly cleared: number;
  readonly restartRequired: boolean;
}

function parseCliReport(stdout: string): CliThresholdReport {
  // SAFETY: `prism config reset-thresholds --json` prints one JSON report on stdout.
  return JSON.parse(stdout.trim()) as CliThresholdReport;
}

describe("persisted threshold metadata helpers", () => {
  it("returns empty without creating a missing DB or failing on a DB without metadata", () => {
    const dir = tempDir("prism-threshold-helper-");
    const missing = join(dir, "missing.db");
    expect(readPersistedThresholdMetadata(missing)).toEqual([]);
    expect(clearPersistedThresholdMetadata(missing)).toEqual([]);
    expect(existsSync(missing)).toBe(false);

    const emptyDb = join(dir, "empty.db");
    const raw = new Database(emptyDb);
    raw.exec("CREATE TABLE unrelated (id INTEGER PRIMARY KEY)");
    raw.close();
    expect(readPersistedThresholdMetadata(emptyDb)).toEqual([]);
    expect(clearPersistedThresholdMetadata(emptyDb)).toEqual([]);
    expect(existsSync(emptyDb)).toBe(true);
  });

  it("reads every evolved-threshold key and atomically clears only those rows", async () => {
    const dir = tempDir("prism-threshold-helper-");
    const dbPath = join(dir, "prism.db");
    await seedThresholdRows(dbPath);

    const persisted = readPersistedThresholdMetadata(dbPath);
    expect(persisted.map((entry) => entry.key)).toEqual(allThresholdKeys);
    expect(persisted.find((entry) => entry.key === "evolved_min_fee_il_ratio")?.value).toBe(
      "2.7372",
    );
    expect(
      persisted.find((entry) => entry.key === `${EVOLVED_LANE_THRESHOLD_PREFIX}normal`)?.value,
    ).toContain('"minFeeIlRatio":3');
    expect(persisted.find((entry) => entry.key === THRESHOLD_EVOLUTION_COUNT_KEY)?.value).toBe("4");
    expect(persisted.some((entry) => entry.key === "signal_weights:normal")).toBe(false);

    // Reading is read-only; a second read sees the same rows.
    expect(readPersistedThresholdMetadata(dbPath)).toEqual(persisted);

    const cleared = clearPersistedThresholdMetadata(dbPath);
    expect(cleared).toEqual(persisted);
    expect(readPersistedThresholdMetadata(dbPath)).toEqual([]);
    expect(clearPersistedThresholdMetadata(dbPath)).toEqual([]);

    const remaining = await readDbMetadata(dbPath, [
      ...allThresholdKeys,
      "signal_weights:normal",
      "config.SCAN_INTERVAL_MS",
    ]);
    for (const key of allThresholdKeys) expect(remaining[key]).toBeNull();
    expect(remaining["signal_weights:normal"]).toBe(JSON.stringify({ feeIlRatio: 1 }));
    expect(remaining["config.SCAN_INTERVAL_MS"]).toBe("60000");
  });
});

describe("prism config reset-thresholds CLI", () => {
  it("--dry-run --json reports persisted keys without mutating; --json clears them", async () => {
    const home = tempDir("prism-threshold-cli-");
    mkdirSync(join(home, ".config", "prism"), { recursive: true });
    mkdirSync(join(home, ".local", "share", "prism"), { recursive: true });
    const dbPath = join(home, "prism.db");
    await seedThresholdRows(dbPath);
    const env = makeCliEnv(home, dbPath);

    const dry = await runCli(["config", "reset-thresholds", "--dry-run", "--json"], env);
    expect(dry.code).toBe(0);
    const dryReport = parseCliReport(dry.stdout);
    expect(dryReport).toMatchObject({
      ok: true,
      command: "reset-thresholds",
      dryRun: true,
      dbPath,
      cleared: 0,
      restartRequired: false,
    });
    expect(dryReport.keys.map((entry) => entry.key)).toEqual(allThresholdKeys);
    expect(readPersistedThresholdMetadata(dbPath)).toHaveLength(allThresholdKeys.length);

    const applied = await runCli(["config", "reset-thresholds", "--json"], env);
    expect(applied.code).toBe(0);
    const appliedReport = parseCliReport(applied.stdout);
    expect(appliedReport).toMatchObject({
      ok: true,
      command: "reset-thresholds",
      dryRun: false,
      dbPath,
      cleared: allThresholdKeys.length,
      restartRequired: true,
    });
    expect(appliedReport.keys.map((entry) => entry.key)).toEqual(allThresholdKeys);
    expect(readPersistedThresholdMetadata(dbPath)).toEqual([]);

    const remaining = await readDbMetadata(dbPath, [
      "signal_weights:normal",
      "config.SCAN_INTERVAL_MS",
    ]);
    expect(remaining["signal_weights:normal"]).toBe(JSON.stringify({ feeIlRatio: 1 }));
    expect(remaining["config.SCAN_INTERVAL_MS"]).toBe("60000");
  }, 60_000);

  it("human output confirms the clear and the prism-agent restart requirement", async () => {
    const home = tempDir("prism-threshold-cli-");
    mkdirSync(join(home, ".config", "prism"), { recursive: true });
    mkdirSync(join(home, ".local", "share", "prism"), { recursive: true });
    const dbPath = join(home, "prism.db");
    await seedThresholdRows(dbPath);
    const env = makeCliEnv(home, dbPath);

    const dry = await runCli(["config", "reset-thresholds", "--dry-run"], env);
    expect(dry.code).toBe(0);
    expect(dry.stdout).toContain("Dry-run: would clear");
    expect(dry.stdout).toContain("evolved_min_fee_il_ratio = 2.7372");
    expect(dry.stdout).toContain("restarting prism-agent");
    expect(readPersistedThresholdMetadata(dbPath)).toHaveLength(allThresholdKeys.length);

    const applied = await runCli(["config", "reset-thresholds"], env);
    expect(applied.code).toBe(0);
    expect(applied.stdout).toContain("Cleared");
    expect(applied.stdout).toContain("evolved_min_fee_il_ratio (was 2.7372)");
    expect(applied.stdout).toContain("Restart prism-agent");
    expect(applied.stdout).toContain("MIN_FEE_IL_RATIO");
    expect(readPersistedThresholdMetadata(dbPath)).toEqual([]);
  }, 60_000);

  it("a missing DB reports nothing persisted and is not created", async () => {
    const home = tempDir("prism-threshold-cli-");
    mkdirSync(join(home, ".config", "prism"), { recursive: true });
    mkdirSync(join(home, ".local", "share", "prism"), { recursive: true });
    const dbPath = join(home, "absent.db");
    const env = makeCliEnv(home, dbPath);

    const result = await runCli(["config", "reset-thresholds", "--json"], env);
    expect(result.code).toBe(0);
    const report = parseCliReport(result.stdout);
    expect(report).toMatchObject({
      ok: true,
      dryRun: false,
      dbPath,
      keys: [],
      cleared: 0,
      restartRequired: false,
    });
    expect(existsSync(dbPath)).toBe(false);
  }, 60_000);
});

describe("startup re-seeding after reset", () => {
  it("cleared rows leave no persisted thresholds, so hydration seeds config without resurrection", async () => {
    const dir = tempDir("prism-threshold-hydrate-");
    const dbPath = join(dir, "prism.db");
    await seedThresholdRows(dbPath);
    expect(clearPersistedThresholdMetadata(dbPath)).toHaveLength(allThresholdKeys.length);

    const state = await Effect.runPromise(
      Effect.gen(function* () {
        const db = yield* DbService;
        const persistedGlobal = yield* db.getEvolvedThresholds();
        const laneRaws: Array<string | null> = [];
        for (const lane of LANE_IDS) {
          laneRaws.push(yield* db.getMetadata(`${EVOLVED_LANE_THRESHOLD_PREFIX}${lane}`));
        }
        const count = yield* db.getMetadata(THRESHOLD_EVOLUTION_COUNT_KEY);
        yield* db.closeCleanly?.() ?? Effect.void;
        return { persistedGlobal, laneRaws, count };
      }).pipe(Effect.provide(DbLive(dbPath))),
    );
    expect(state.persistedGlobal).toBeNull();
    expect(state.laneRaws).toEqual(LANE_IDS.map(() => null));
    expect(state.count).toBeNull();

    const hydrated = hydrateThresholds({
      configured: CONFIGURED,
      persistedGlobal: state.persistedGlobal,
      persistedLanes: {},
    });
    expect(hydrated.global).toEqual(CONFIGURED);
    expect(hydrated.lanes).toEqual({
      normal: CONFIGURED,
      launch: CONFIGURED,
      "fallen-angel": CONFIGURED,
      "hot-window": CONFIGURED,
    });
    expect(hydrated.globalEvolved).toBe(false);
    expect(hydrated.evolvedLanes.size).toBe(0);
    expect(hydrated.globalRepaired).toBe(false);
    expect(hydrated.overrides).toEqual([]);
    // Startup must not write config values back as evolved rows.
    expect(readPersistedThresholdMetadata(dbPath)).toEqual([]);
  });

  it("startup warning names persisted overrides and the reset command; silent when re-seeded", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const overridden = hydrateThresholds({
      configured: CONFIGURED,
      persistedGlobal: {
        minFeeIlRatio: 2.7372,
        volumeAuthThreshold: 0.7,
        minBinUtilization: 0.3,
      },
      persistedLanes: {
        normal: { minFeeIlRatio: 3.0, volumeAuthThreshold: 0.7, minBinUtilization: 0.3 },
      },
    });
    expect(overridden.overrides.length).toBeGreaterThan(0);
    expect(logThresholdOverrides(CONFIGURED, overridden.overrides)).toBe(true);
    expect(warn).toHaveBeenCalledTimes(1);
    const [message, data] = warn.mock.calls[0] ?? [];
    expect(String(message)).toContain("threshold-evolution");
    expect(String(message)).toContain("override configured values");
    expect(String(message)).toContain("MIN_FEE_IL_RATIO");
    expect(String(message)).toContain("prism config reset-thresholds");
    // SAFETY: logThresholdOverrides emits a plain JSON-serializable payload.
    const payload = data as {
      readonly configured: { readonly minFeeIlRatio: number };
      readonly overrides: ReadonlyArray<{
        readonly scope: string;
        readonly fields: ReadonlyArray<{
          readonly field: string;
          readonly envKey: string;
          readonly configured: number;
          readonly effective: number;
        }>;
      }>;
    };
    expect(payload.configured.minFeeIlRatio).toBe(1.2);
    expect(payload.overrides.find((entry) => entry.scope === "global")?.fields).toEqual([
      {
        field: "minFeeIlRatio",
        envKey: "MIN_FEE_IL_RATIO",
        configured: 1.2,
        effective: 2.7372,
      },
    ]);
    expect(payload.overrides.find((entry) => entry.scope === "normal")?.fields).toEqual([
      { field: "minFeeIlRatio", envKey: "MIN_FEE_IL_RATIO", configured: 1.2, effective: 3.0 },
    ]);

    warn.mockClear();
    const reseeded = hydrateThresholds({
      configured: CONFIGURED,
      persistedGlobal: null,
      persistedLanes: {},
    });
    expect(logThresholdOverrides(CONFIGURED, reseeded.overrides)).toBe(false);
    expect(warn).not.toHaveBeenCalled();
  });
});
