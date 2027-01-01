/**
 * `prism report` ledger read: the Blood `report-ledger` subcommand (read-only
 * `bsqlite`) is the primary path; the TypeScript DB reads are the fallback on
 * kernel outage and the parity oracle.
 *
 * Both paths must produce the same report document (byte-identical JSON) over
 * the committed synthetic ledger fixture with snapshots and metadata seeded in
 * a temp copy, plus identical report-ledger documents to the TS oracle.
 */
import { Database } from "bun:sqlite";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import * as Effect from "effect/Effect";
import { describe, expect, it } from "vitest";
import { DbLive } from "../engine/db-service.js";
import { DbService } from "../engine/services.js";
import {
  buildReportAnalytics,
  buildReportAnalyticsWithLedger,
} from "../engine/report-analytics.js";
import {
  readReportLatestSnapshotsKernel,
  readReportLedgerKernel,
  readReportSnapshotsKernel,
} from "../engine/blood-report-ledger-kernel.js";
import { LEDGER_FIXTURE_REL } from "../scripts/blood/parity-ledger.js";
import {
  readReportLatestSnapshotsDoc,
  readReportLedgerDoc,
  readReportSnapshotsDoc,
} from "../scripts/blood/oracle-report-ledger.js";
import {
  reportLedgerDiffs,
  reportLedgerParityDiffs,
  reportSnapshotsDiffs,
  reportSnapshotsParityDiffs,
} from "../scripts/blood/parity-ledger.js";

const ROOT = join(fileURLToPath(new URL(".", import.meta.url)), "..");
const FIXTURE = join(ROOT, LEDGER_FIXTURE_REL);
// Resolve the local parity build directly: the shared kernel resolver honors
// PRISM_BLOOD_BIN, which the test setup points at the TA-enter TS shim.
const LOCAL_BIN = join(ROOT, "native/blood/.out/prism-blood-kernels");
const bloodBinary = existsSync(LOCAL_BIN) ? LOCAL_BIN : null;

const NOW = 1_700_000_700_000;
const WALLET = "wallet-1";
const AGENT = "agent-1";

function seededLedgerCopy(dir: string): string {
  const dbPath = join(dir, "ledger-report.sqlite");
  copyFileSync(FIXTURE, dbPath);
  const db = new Database(dbPath);
  try {
    const insertSnap = db.prepare(
      `INSERT INTO pool_snapshots (pool_address, timestamp, active_bin_id, tvl_usd,
         volume_24h_usd, fees_24h_usd, apr, current_price, bin_step, bin_array_json,
         token_x_symbol, token_y_symbol, stats_source, has_farm, reserves_known, venue)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    const snaps: Array<[string, number, number, number, number, number, number, number, number]> = [
      ["pool-a", 1_699_999_000_000, 8_388_608, 100_000.123, 50_000.5, 500.25, 100.5, 1.0, 10],
      ["pool-a", 1_699_999_600_000, 8_388_609, 100_100.5, 51_000.75, 510.75, 101.5, 1.02, 10],
      ["pool-a", 1_700_000_100_000, 8_388_610, 100_200.25, 52_000.25, 520.25, 102.5, 1.0125, 10],
      ["pool-b", 1_699_999_100_000, 8_388_608, 50_000.5, 10_000.25, 100.25, 50.5, 0.99, 20],
      ["pool-b", 1_700_000_200_000, 8_388_610, 50_050.5, 11_000.25, 110.25, 51.5, 0.995, 20],
      ["pool-e", 1_700_000_600_000, 8_388_608, 10_000.5, 1_000.25, 10.25, 20.5, 1.0, 15],
    ];
    for (const [pool, at, activeBin, tvl, volume, fees, apr, price, binStep] of snaps) {
      insertSnap.run(
        pool,
        at,
        activeBin,
        tvl,
        volume,
        fees,
        apr,
        price,
        binStep,
        "{}",
        "SOL",
        "USDC",
        "datapi",
        0,
        1,
        "meteora-dlmm",
      );
    }
    const meta = db.prepare("INSERT INTO metadata (key, value, updated_at) VALUES (?, ?, ?)");
    meta.run("cycle_health", JSON.stringify({ walletBalanceUsd: 50 }), 1);
    meta.run(
      "config_history:h1",
      JSON.stringify({
        id: "h1",
        timestamp: 1_699_990_000_000,
        appliedAt: 1_699_990_000_000,
        prismVersion: "1.0.0",
        configVersion: 1,
        configHash: "abc",
        source: "startup",
        label: null,
        changes: [],
        snapshot: {},
      }),
      1,
    );
    meta.run(
      "deploy_epoch:e1",
      JSON.stringify({
        epochId: "e1",
        prismVersion: "1.0.0",
        gitSha: "abcdef1",
        bundleSha: null,
        startedAtMs: 1_699_990_000_000,
      }),
      1,
    );
    meta.run(
      "market_stage_history",
      JSON.stringify({ stage: "neutral", atMs: 1_699_990_000_000 }),
      1,
    );
  } finally {
    db.close();
  }
  return dbPath;
}

function reportJson(
  dbPath: string,
  kernel: { readonly kernelPath?: string | null; readonly brokenBinary?: string } = {},
): Promise<string> {
  const layer = DbLive(dbPath);
  const effect = Effect.gen(function* () {
    const db = yield* DbService;
    const report = yield* buildReportAnalytics({
      db,
      dbPath: kernel.kernelPath === undefined ? undefined : dbPath,
      walletAddress: WALLET,
      agentInstanceId: AGENT,
      nowMs: NOW,
      ledgerKernelDeps:
        kernel.brokenBinary !== undefined
          ? { binary: kernel.brokenBinary }
          : kernel.kernelPath !== undefined
            ? { binary: kernel.kernelPath }
            : undefined,
    });
    return JSON.stringify(report);
  });
  return Effect.runPromise(Effect.provide(effect, layer));
}

describe("report ledger read (TS fallback)", () => {
  it("falls back to the TS reads when the Blood binary is unavailable", async () => {
    const dir = mkdtempSync(join(tmpdir(), "blood-report-ledger-fallback-"));
    try {
      const dbPath = seededLedgerCopy(dir);
      const ts = await reportJson(dbPath);
      const primary = await reportJson(dbPath, { kernelPath: null });
      expect(primary).toBe(ts);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("falls back to the TS reads when the Blood binary fails or emits garbage", async () => {
    const dir = mkdtempSync(join(tmpdir(), "blood-report-ledger-broken-"));
    try {
      const dbPath = seededLedgerCopy(dir);
      const ts = await reportJson(dbPath);
      const broken = join(dir, "broken-kernel");
      writeFileSync(broken, "#!/bin/sh\nexit 1\n");
      chmodSync(broken, 0o755);
      const garbage = join(dir, "garbage-kernel");
      writeFileSync(garbage, '#!/bin/sh\nprintf "not-json" > "$3"\n');
      chmodSync(garbage, 0o755);
      expect(await reportJson(dbPath, { kernelPath: broken })).toBe(ts);
      expect(await reportJson(dbPath, { kernelPath: garbage })).toBe(ts);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("falls back safely on a pre-migration schema (missing selected column)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "blood-report-ledger-premig-"));
    try {
      const dbPath = seededLedgerCopy(dir);
      const db = new Database(dbPath);
      try {
        db.exec("ALTER TABLE positions DROP COLUMN entry_mcap_usd");
      } finally {
        db.close();
      }
      const ts = await reportJson(dbPath);
      const primary = await reportJson(dbPath, { kernelPath: bloodBinary });
      expect(primary).toBe(ts);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe.skipIf(bloodBinary === null)("report ledger read (Blood primary)", () => {
  it("produces byte-identical report JSON to the TS reads", async () => {
    if (bloodBinary === null) return;
    const dir = mkdtempSync(join(tmpdir(), "blood-report-ledger-primary-"));
    try {
      const dbPath = seededLedgerCopy(dir);
      const ts = await reportJson(dbPath);
      const blood = await reportJson(dbPath, { kernelPath: bloodBinary });
      expect(blood).toBe(ts);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("exposes the report's ledger rows from that same read for the cards", async () => {
    if (bloodBinary === null) return;
    const dir = mkdtempSync(join(tmpdir(), "blood-report-ledger-view-"));
    try {
      const dbPath = seededLedgerCopy(dir);
      // Count kernel invocations so a duplicate full ledger read cannot hide
      // behind the identical fixture rows.
      const callLog = join(dir, "kernel-calls.log");
      const countingKernel = join(dir, "counting-kernel");
      writeFileSync(
        countingKernel,
        `#!/bin/sh\nprintf '%s\\n' "$*" >> "${callLog}"\nexec "${bloodBinary}" "$@"\n`,
      );
      chmodSync(countingKernel, 0o755);
      const view = await Effect.runPromise(
        Effect.provide(
          Effect.gen(function* () {
            const db = yield* DbService;
            return yield* buildReportAnalyticsWithLedger({
              db,
              dbPath,
              walletAddress: WALLET,
              agentInstanceId: AGENT,
              nowMs: NOW,
              ledgerKernelDeps: { binary: countingKernel },
            });
          }),
          DbLive(dbPath),
        ),
      );
      const doc = readReportLedgerKernel(dbPath, WALLET, AGENT, { binary: bloodBinary });
      expect(view.closedPositions).toEqual(doc?.closedPositions);
      expect(view.openPositions).toEqual(doc?.openPositions);
      expect(JSON.stringify(view.report)).toBe(
        await reportJson(dbPath, { kernelPath: bloodBinary }),
      );
      // One base `report-ledger` read (the `snapshots`/`latest` lookups share
      // the binary but are not full ledger reads).
      const baseReads = readFileSync(callLog, "utf8")
        .split("\n")
        .filter((line) => line.startsWith(`report-ledger `) && line.split(" ")[3] === WALLET);
      expect(baseReads).toHaveLength(1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("opens the ledger reader-only and leaves the database bytes unchanged", () => {
    if (bloodBinary === null) return;
    const dir = mkdtempSync(join(tmpdir(), "blood-report-ledger-readonly-"));
    try {
      const dbPath = seededLedgerCopy(dir);
      const before = readFileSync(dbPath);
      expect(readReportLedgerKernel(dbPath, WALLET, AGENT, { binary: bloodBinary })).not.toBeNull();
      expect(
        readReportSnapshotsKernel(
          dbPath,
          ["pool-a", "pool-b"],
          1_699_999_000_000,
          1_700_000_700_000,
          { binary: bloodBinary },
        ),
      ).not.toBeNull();
      expect(
        readReportLatestSnapshotsKernel(dbPath, ["pool-a", "pool-b"], { binary: bloodBinary }),
      ).not.toBeNull();
      expect(readFileSync(dbPath).equals(before)).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("emits the same report-ledger documents as the TS oracle", async () => {
    if (bloodBinary === null) return;
    const dir = mkdtempSync(join(tmpdir(), "blood-report-ledger-parity-"));
    try {
      const dbPath = seededLedgerCopy(dir);
      expect(reportLedgerParityDiffs(bloodBinary, dbPath)).toEqual([]);
      expect(
        reportSnapshotsParityDiffs(
          bloodBinary,
          dbPath,
          ["pool-a", "pool-b", "pool-e"],
          1_699_999_000_000,
          1_700_000_700_000,
        ),
      ).toEqual([]);
      expect(
        reportLedgerDiffs(
          JSON.stringify(readReportLedgerDoc(dbPath, WALLET, AGENT)),
          readReportLedgerDoc(dbPath, WALLET, AGENT),
        ),
      ).toEqual([]);
      expect(
        reportSnapshotsDiffs(
          JSON.stringify(readReportSnapshotsDoc(dbPath, ["pool-a"], 0, 9_999_999_999_999)),
          readReportSnapshotsDoc(dbPath, ["pool-a"], 0, 9_999_999_999_999),
        ),
      ).toEqual([]);
      expect(
        reportSnapshotsDiffs(
          JSON.stringify(readReportLatestSnapshotsDoc(dbPath, ["pool-a", "pool-b"])),
          readReportLatestSnapshotsDoc(dbPath, ["pool-a", "pool-b"]),
        ),
      ).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("preserves full double precision through the numeric transport", async () => {
    if (bloodBinary === null) return;
    const dir = mkdtempSync(join(tmpdir(), "blood-report-ledger-precision-"));
    try {
      const dbPath = seededLedgerCopy(dir);
      const db = new Database(dbPath);
      try {
        // A double whose shortest round-trip text needs 17 significant digits.
        db.query("UPDATE positions SET deposited_usd = ? WHERE position_id = 'pos-2'").run(
          0.10000000000000002,
        );
      } finally {
        db.close();
      }
      const doc = readReportLedgerKernel(dbPath, WALLET, AGENT, { binary: bloodBinary });
      expect(doc?.closedPositions.find((row) => row.positionId === "pos-2")?.depositedUsd).toBe(
        0.10000000000000002,
      );
      expect(reportLedgerParityDiffs(bloodBinary, dbPath)).toEqual([]);
      const ts = await reportJson(dbPath);
      const blood = await reportJson(dbPath, { kernelPath: bloodBinary });
      expect(blood).toBe(ts);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("reads the committed fixture base document without writes", () => {
    if (bloodBinary === null) return;
    const before = readFileSync(FIXTURE);
    expect(reportLedgerParityDiffs(bloodBinary, FIXTURE)).toEqual([]);
    expect(readFileSync(FIXTURE).equals(before)).toBe(true);
  });
});
