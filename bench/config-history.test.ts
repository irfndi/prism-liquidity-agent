import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { Effect } from "effect";
import { DbLive } from "../engine/db-service.js";
import { DbService } from "../engine/services.js";
import { CONFIG_VERSION_MARKER } from "../engine/config-service.js";
import {
  buildConfigSnapshot,
  configSnapshotHash,
  diffConfigSnapshots,
  readConfigHistory,
  recordConfigHistory,
} from "../engine/config-history.js";
import { buildReportAnalytics } from "../engine/report-analytics.js";
import { readHarnessReadModel } from "../engine/harness-read-model.js";
import { validateCliEnvelope } from "../engine/harness-contracts.js";
import type { JsonValue } from "../engine/types.js";
import { formatConfigHistory } from "../cli/lib/config-history.js";
import { formatReportText } from "../cli/report.js";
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
  it("resolves effective non-secret keys across layers and excludes secrets/env-only keys", () => {
    const snapshot = buildConfigSnapshot({
      rawEnv: {
        SCAN_INTERVAL_MS: "10000",
        MIN_POOL_TVL_USD: "1",
        HELIUS_API_KEY: "secret",
        WALLET_PRIVATE_KEY: "secret",
        SOLANA_RPC_URL: "https://rpc.example/?api-key=secret",
      },
      dotEnv: new Map([
        ["SCAN_INTERVAL_MS", "20000"],
        ["MIN_POOL_TVL_USD", "75000"],
        ["MAX_OPEN_POSITIONS", "4"],
      ]),
      toml: new Map([
        ["MIN_POOL_TVL_USD", "50000"],
        ["CONFIDENCE_THRESHOLD", "0.7"],
      ]),
      db: new Map([
        ["MAX_OPEN_POSITIONS", "9"],
        ["AUTO_COMPOUND_FEES", "true"],
      ]),
    });
    expect(snapshot["SCAN_INTERVAL_MS"]).toBe("10000");
    expect(snapshot["MIN_POOL_TVL_USD"]).toBe("1");
    expect(snapshot["MAX_OPEN_POSITIONS"]).toBe("4");
    expect(snapshot["CONFIDENCE_THRESHOLD"]).toBe("0.7");
    expect(snapshot["AUTO_COMPOUND_FEES"]).toBe("true");
    for (const key of ["HELIUS_API_KEY", "WALLET_PRIVATE_KEY", "SOLANA_RPC_URL"]) {
      expect(snapshot[key]).toBeUndefined();
    }
    expect(configSnapshotHash(snapshot)).toMatch(/^[a-f0-9]{64}$/);
    expect(diffConfigSnapshots({ A: "1", B: "2", C: "3" }, { A: "9", B: "2", D: "4" })).toEqual([
      { key: "A", from: "1", to: "9" },
      { key: "C", from: "3", to: null },
      { key: "D", from: null, to: "4" },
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
    const reportJson = JSON.parse(JSON.stringify(report)) as JsonValue;
    expect(validateCliEnvelope("report", reportJson)).toEqual({ ok: true, issues: [] });
    const text = formatReportText(report);
    expect(text).toContain("Strategy timeline");
    expect(text).toContain("PENDING restart");
    expect(text).toContain("Performance by config epoch");
    expect(text).toContain("prism 1.0.0");
    expect(text).toContain("prism 1.1.0");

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
});
