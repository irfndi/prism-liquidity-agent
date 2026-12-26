import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import * as Effect from "effect/Effect";
import { DbLive } from "../engine/db-service.js";
import { DbService } from "../engine/services.js";
import { CONFIG_VERSION_MARKER } from "../engine/config-service.js";
import { readConfigHistory, recordConfigHistory } from "../engine/config-history.js";
import { buildReportAnalytics } from "../engine/report-analytics.js";
import { readHarnessReadModel } from "../engine/harness-read-model.js";
import { validateCliEnvelope } from "../engine/harness-contracts.js";
import type { JsonValue } from "../engine/types.js";
import { formatConfigHistory } from "../cli/lib/config-history.js";
import { defaultAppConfig, makePosition } from "./helpers.js";

const dirs: string[] = [];

function configDir(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), "prism-config-history-"));
  dirs.push(dir);
  for (const [name, content] of Object.entries(files)) {
    writeFileSync(join(dir, name), content, "utf8");
  }
  return dir;
}

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("config snapshot + diff", () => {
  it("resolves effective non-secret keys across layers and excludes secrets/env-only keys", async () => {
    const dir = configDir({
      ".env": [
        `${CONFIG_VERSION_MARKER(2)}`,
        "SCAN_INTERVAL_MS=20000",
        "MIN_POOL_TVL_USD=75000",
        "MAX_OPEN_POSITIONS=4",
        "HELIUS_API_KEY=secret",
        "SOLANA_RPC_URL=https://rpc.example/?api-key=secret",
        "",
      ].join("\n"),
      "config.toml": [
        `${CONFIG_VERSION_MARKER(2)}`,
        "MIN_POOL_TVL_USD = 50000",
        "CONFIDENCE_THRESHOLD = 0.7",
        "",
      ].join("\n"),
    });
    const envPath = join(dir, ".env");
    const out = await Effect.runPromise(
      Effect.provide(
        Effect.gen(function* () {
          const db = yield* DbService;
          yield* db.setMetadata("config.MAX_OPEN_POSITIONS", "9");
          yield* db.setMetadata("config.AUTO_COMPOUND_FEES", "false");
          const baseline = yield* recordConfigHistory({
            db,
            source: "startup",
            configDir: dir,
            envPath,
            now: 1_000,
            prismVersion: "1.0.0",
          });
          writeFileSync(
            join(dir, "config.toml"),
            `${CONFIG_VERSION_MARKER(2)}\nCONFIDENCE_THRESHOLD = 0.8\nAUTO_COMPOUND_FEES = true\n`,
            "utf8",
          );
          const next = yield* recordConfigHistory({
            db,
            source: "startup",
            configDir: dir,
            envPath,
            now: 2_000,
            prismVersion: "1.0.0",
          });
          return { baseline, next };
        }),
        DbLive(":memory:"),
      ),
    );
    const snapshot = out.baseline?.snapshot ?? {};
    expect(snapshot["SCAN_INTERVAL_MS"]).toBe("20000");
    expect(snapshot["MIN_POOL_TVL_USD"]).toBe("75000");
    expect(snapshot["MAX_OPEN_POSITIONS"]).toBe("4");
    expect(snapshot["CONFIDENCE_THRESHOLD"]).toBe("0.7");
    expect(snapshot["AUTO_COMPOUND_FEES"]).toBe("false");
    for (const key of ["HELIUS_API_KEY", "WALLET_PRIVATE_KEY", "SOLANA_RPC_URL"]) {
      expect(snapshot[key]).toBeUndefined();
    }
    expect(out.baseline?.configHash).toMatch(/^[a-f0-9]{64}$/);
    expect(out.next?.changes).toEqual([
      { key: "AUTO_COMPOUND_FEES", from: "false", to: "true" },
      { key: "CONFIDENCE_THRESHOLD", from: "0.7", to: "0.8" },
    ]);
  });
});

describe("recordConfigHistory + report strategy timeline", () => {
  it("journals manual edits, Prism updates, pending CLI changes, and applies them on startup", async () => {
    const dir = configDir({
      ".env": `${CONFIG_VERSION_MARKER(2)}\nPAPER_TRADING=true\n`,
      "config.toml": `${CONFIG_VERSION_MARKER(2)}\nSCAN_INTERVAL_MS = 60000\n`,
    });
    const envPath = join(dir, ".env");
    const tomlPath = join(dir, "config.toml");
    const out = await Effect.runPromise(
      Effect.provide(
        Effect.gen(function* () {
          const db = yield* DbService;
          const baseline = yield* recordConfigHistory({
            db,
            source: "startup",
            configDir: dir,
            envPath,
            now: 1_000,
            prismVersion: "1.0.0",
          });
          const duplicate = yield* recordConfigHistory({
            db,
            source: "startup",
            configDir: dir,
            envPath,
            now: 2_000,
            prismVersion: "1.0.0",
          });
          writeFileSync(
            tomlPath,
            `${CONFIG_VERSION_MARKER(2)}\nSCAN_INTERVAL_MS = 120000\n`,
            "utf8",
          );
          const manual = yield* recordConfigHistory({
            db,
            source: "startup",
            configDir: dir,
            envPath,
            now: 3_000,
            prismVersion: "1.0.0",
          });
          const upgrade = yield* recordConfigHistory({
            db,
            source: "startup",
            configDir: dir,
            envPath,
            now: 4_000,
            prismVersion: "1.1.0",
          });
          writeFileSync(
            tomlPath,
            `${CONFIG_VERSION_MARKER(2)}\nSCAN_INTERVAL_MS = 180000\n`,
            "utf8",
          );
          const pending = yield* recordConfigHistory({
            db,
            source: "profile-install",
            label: "mine.toml",
            configDir: dir,
            envPath,
            now: 5_000,
            prismVersion: "1.1.0",
          });
          const applied = yield* recordConfigHistory({
            db,
            source: "startup",
            configDir: dir,
            envPath,
            now: 6_000,
            prismVersion: "1.1.0",
          });
          const history = yield* readConfigHistory(db);
          return { baseline, duplicate, manual, upgrade, pending, applied, history };
        }),
        DbLive(":memory:"),
      ),
    );

    expect(out.baseline).toMatchObject({
      source: "baseline",
      appliedAt: 1_000,
      prismVersion: "1.0.0",
    });
    expect(out.baseline?.snapshot["SCAN_INTERVAL_MS"]).toBe("60000");
    expect(out.baseline?.snapshot["HELIUS_API_KEY"]).toBeUndefined();
    expect(out.duplicate).toBeNull();
    expect(out.manual).toMatchObject({ source: "manual-edit", appliedAt: 3_000 });
    expect(out.manual?.changes).toContainEqual({
      key: "SCAN_INTERVAL_MS",
      from: "60000",
      to: "120000",
    });
    expect(out.upgrade).toMatchObject({
      source: "prism-update",
      label: "1.0.0 -> 1.1.0",
      appliedAt: 4_000,
    });
    expect(out.pending).toMatchObject({
      source: "profile-install",
      label: "mine.toml",
      appliedAt: null,
    });
    expect(out.pending?.changes).toContainEqual({
      key: "SCAN_INTERVAL_MS",
      from: "120000",
      to: "180000",
    });
    expect(out.applied?.id).toBe(out.pending?.id);
    expect(out.applied?.appliedAt).toBe(6_000);
    expect(out.history).toHaveLength(4);
    expect(out.history.at(-1)?.appliedAt).toBe(6_000);
  });

  it("marks every pending CLI change applied on the next engine boot", async () => {
    const dir = configDir({
      "config.toml": `${CONFIG_VERSION_MARKER(2)}\nSCAN_INTERVAL_MS = 60000\n`,
    });
    const envPath = join(dir, ".env");
    const history = await Effect.runPromise(
      Effect.provide(
        Effect.gen(function* () {
          const db = yield* DbService;
          yield* recordConfigHistory({
            db,
            source: "startup",
            configDir: dir,
            envPath,
            now: 1_000,
            prismVersion: "1.0.0",
          });
          writeFileSync(
            join(dir, "config.toml"),
            `${CONFIG_VERSION_MARKER(2)}\nSCAN_INTERVAL_MS = 70000\n`,
            "utf8",
          );
          yield* recordConfigHistory({
            db,
            source: "config-set",
            label: "SCAN_INTERVAL_MS",
            configDir: dir,
            envPath,
            now: 2_000,
            prismVersion: "1.0.0",
          });
          writeFileSync(
            join(dir, "config.toml"),
            `${CONFIG_VERSION_MARKER(2)}\nSCAN_INTERVAL_MS = 80000\n`,
            "utf8",
          );
          yield* recordConfigHistory({
            db,
            source: "profile-install",
            label: "mine.toml",
            configDir: dir,
            envPath,
            now: 3_000,
            prismVersion: "1.0.0",
          });
          yield* recordConfigHistory({
            db,
            source: "startup",
            configDir: dir,
            envPath,
            now: 4_000,
            prismVersion: "1.0.0",
          });
          return yield* readConfigHistory(db);
        }),
        DbLive(":memory:"),
      ),
    );
    expect(history).toHaveLength(3);
    expect(history.every((event) => event.appliedAt === 4_000 || event.appliedAt === 1_000)).toBe(
      true,
    );
    expect(history.filter((event) => event.appliedAt === null)).toHaveLength(0);
    expect(history.slice(1).map((event) => event.appliedAt)).toEqual([4_000, 4_000]);
  });

  it("attributes closed positions to the APPLIED config epoch at entry and shows pending changes", async () => {
    const dir = configDir({
      "config.toml": `${CONFIG_VERSION_MARKER(2)}\nSCAN_INTERVAL_MS = 60000\n`,
    });
    const envPath = join(dir, ".env");
    const tomlPath = join(dir, "config.toml");
    const report = await Effect.runPromise(
      Effect.provide(
        Effect.gen(function* () {
          const db = yield* DbService;
          yield* recordConfigHistory({
            db,
            source: "startup",
            configDir: dir,
            envPath,
            now: 1_000,
            prismVersion: "1.0.0",
          });
          writeFileSync(
            tomlPath,
            `${CONFIG_VERSION_MARKER(2)}\nSCAN_INTERVAL_MS = 120000\n`,
            "utf8",
          );
          yield* recordConfigHistory({
            db,
            source: "startup",
            configDir: dir,
            envPath,
            now: 3_000,
            prismVersion: "1.1.0",
          });
          // Pending change at 5_000 must NOT become an epoch until startup applies it.
          writeFileSync(
            tomlPath,
            `${CONFIG_VERSION_MARKER(2)}\nSCAN_INTERVAL_MS = 180000\n`,
            "utf8",
          );
          yield* recordConfigHistory({
            db,
            source: "profile-install",
            label: "pending.toml",
            configDir: dir,
            envPath,
            now: 5_000,
            prismVersion: "1.1.0",
          });
          yield* db.savePosition(
            makePosition({
              positionId: "epoch-1",
              positionPubKey: "epoch-1",
              poolAddress: "PoolEpoch11111111111111111111111111111111111",
              depositedUsd: 100,
              currentValueUsd: 110,
              entryPriceUsd: 100,
              timestamp: 1_500,
              realizedPnlUsd: 10,
              closedAt: 2_500,
            }),
          );
          yield* db.savePosition(
            makePosition({
              positionId: "epoch-2",
              positionPubKey: "epoch-2",
              poolAddress: "PoolEpoch22222222222222222222222222222222222",
              depositedUsd: 100,
              currentValueUsd: 95,
              entryPriceUsd: 100,
              timestamp: 3_500,
              realizedPnlUsd: -5,
              closedAt: 4_500,
            }),
          );
          return yield* buildReportAnalytics({ db, nowMs: 6_000 });
        }),
        DbLive(":memory:"),
      ),
    );

    expect(report.strategyTimeline.events).toHaveLength(3);
    expect(report.strategyTimeline.pendingEvents).toBe(1);
    expect(report.strategyTimeline.epochs).toHaveLength(2);
    const [first, second] = report.strategyTimeline.epochs;
    expect(first).toMatchObject({
      prismVersion: "1.0.0",
      startedAtMs: 1_000,
      endedAtMs: 3_000,
    });
    expect(first?.performance.closedTrades).toBe(1);
    expect(first?.performance.netRealizedPnlUsd).toBe(10);
    expect(second).toMatchObject({
      prismVersion: "1.1.0",
      source: "manual-edit",
      startedAtMs: 3_000,
      endedAtMs: null,
    });
    expect(second?.performance.closedTrades).toBe(1);
    expect(second?.performance.netRealizedPnlUsd).toBe(-5);
    expect(report.strategyTimeline.events.find((event) => event.pending)?.label).toBe(
      "pending.toml",
    );
    // SAFETY: the report is plain JSON-serializable data (same contract validation as `prism report --json`).
    const reportJson = JSON.parse(JSON.stringify(report)) as JsonValue;
    expect(validateCliEnvelope("report", reportJson)).toEqual({ ok: true, issues: [] });
    expect(report.strategyTimeline.epochs.map((epoch) => epoch.prismVersion)).toEqual([
      "1.0.0",
      "1.1.0",
    ]);
    expect(report.strategyTimeline.events.map((event) => event.pending)).toContain(true);

    const humanHistory = formatConfigHistory(
      report.strategyTimeline.events.map((event) => ({
        id: event.id,
        timestamp: event.atMs,
        appliedAt: event.appliedAtMs,
        prismVersion: event.prismVersion,
        configVersion: event.configVersion,
        configHash: "hash",
        source: event.source,
        label: event.label,
        changes: event.changes,
        snapshot: {},
      })),
    );
    expect(humanHistory).toContain("pending restart");
    expect(humanHistory).toContain("SCAN_INTERVAL_MS");
  });

  it("returns an empty list for limit 0 instead of the whole history", async () => {
    const event = {
      id: "1-a",
      timestamp: 1,
      appliedAt: 1,
      prismVersion: "1.0.0",
      configVersion: 2,
      configHash: "hash",
      source: "baseline",
      label: null,
      changes: [],
      snapshot: {},
    };
    const events = await Effect.runPromise(
      readConfigHistory(
        {
          getMetadataByPrefix: () =>
            Effect.succeed(new Map([["config_history:1-a", JSON.stringify(event)]])),
        },
        { limit: 0 },
      ),
    );
    expect(events).toEqual([]);
  });

  it("fails open to an empty history when the metadata read fails", async () => {
    const events = await Effect.runPromise(
      readConfigHistory({
        getMetadataByPrefix: () => Effect.fail(new Error("db down")),
      }),
    );
    expect(events).toEqual([]);
  });

  it("surfaces config-version drift and pending config changes as status diagnostics", async () => {
    const dir = configDir({ "config.toml": "SCAN_INTERVAL_MS = 60000\n" });
    const envPath = join(dir, ".env");
    const model = await Effect.runPromise(
      Effect.provide(
        Effect.gen(function* () {
          const db = yield* DbService;
          yield* recordConfigHistory({
            db,
            source: "startup",
            configDir: dir,
            envPath,
            now: 1_000,
            prismVersion: "1.0.0",
          });
          writeFileSync(join(dir, "config.toml"), "SCAN_INTERVAL_MS = 120000\n", "utf8");
          yield* recordConfigHistory({
            db,
            source: "profile-install",
            label: "mine.toml",
            configDir: dir,
            envPath,
            now: 2_000,
            prismVersion: "1.0.0",
          });
          return yield* readHarnessReadModel({
            db,
            config: defaultAppConfig({ paperTrading: true }),
            dbPath: ":memory:",
            configDir: dir,
            now: 3_000,
          });
        }),
        DbLive(":memory:"),
      ),
    );
    const codes = model.diagnostics.map((diagnostic) => diagnostic.code);
    expect(codes).toContain("config-version-drift");
    expect(codes).toContain("config-change-pending-restart");
    const drift = model.diagnostics.find(
      (diagnostic) => diagnostic.code === "config-version-drift",
    );
    expect(drift?.recommendations.join(" ")).toContain("prism config migrate --dry-run");
  });

  it("CLI config set records a pending event visible via prism config history --json", async () => {
    const home = mkdtempSync(join(tmpdir(), "prism-config-history-cli-"));
    dirs.push(home);
    const configRoot = join(home, ".config", "prism");
    const dataRoot = join(home, ".local", "share", "prism");
    const env: Record<string, string> = {};
    for (const [key, value] of Object.entries({
      ...process.env,
      NO_COLOR: "1",
      HOME: home,
      PRISM_INSTALL_DIR: join(home, "install"),
      PRISM_CONFIG_DIR: configRoot,
      PRISM_DATA_DIR: dataRoot,
      SQLITE_DB_PATH: join(home, "prism.db"),
    })) {
      if (value !== undefined) env[key] = value;
    }
    const cli = join(dirname(fileURLToPath(import.meta.url)), "..", "cli", "index.ts");
    const setProc = Bun.spawn(
      [process.execPath, cli, "config", "set", "SCAN_INTERVAL_MS", "120000"],
      { env, stdout: "pipe", stderr: "pipe" },
    );
    const [setOut, setCode] = await Promise.all([
      new Response(setProc.stdout).text(),
      setProc.exited,
    ]);
    expect(setCode).toBe(0);
    expect(setOut).toContain("SCAN_INTERVAL_MS");

    const historyProc = Bun.spawn([process.execPath, cli, "config", "history", "--json"], {
      env,
      stdout: "pipe",
      stderr: "pipe",
    });
    const [historyOut, historyCode] = await Promise.all([
      new Response(historyProc.stdout).text(),
      historyProc.exited,
    ]);
    expect(historyCode).toBe(0);
    // SAFETY: our own CLI's --json contract is one JSON document on stdout.
    const parsed = JSON.parse(historyOut.trim()) as {
      events: Array<{
        source: string;
        label: string | null;
        appliedAt: number | null;
        changes: Array<{ key: string; to: string | null }>;
      }>;
    };
    expect(parsed.events).toHaveLength(1);
    expect(parsed.events[0]).toMatchObject({
      source: "config-set",
      label: "SCAN_INTERVAL_MS",
      appliedAt: null,
    });
    expect(parsed.events[0]?.changes).toContainEqual({
      key: "SCAN_INTERVAL_MS",
      from: null,
      to: "120000",
    });
  }, 60_000);
});
