/**
 * Harness read-model position-ledger snapshot: the Blood
 * `harness-ledger-snapshot` subcommand (read-only `bsqlite`) is the primary
 * path behind `prism status`, `prism mcp` and the `/v1` HTTP endpoints; the
 * TypeScript `readHarnessPositionSnapshot` read is the fail-safe fallback on
 * kernel outage and the parity oracle.
 *
 * Both paths must produce byte-identical read-model output over the committed
 * synthetic ledger fixture, and the HTTP endpoints must stay healthy when the
 * kernel binary fails (strictly fail-safe).
 */
import { Database } from "bun:sqlite";
import * as Effect from "effect/Effect";
import * as ManagedRuntime from "effect/ManagedRuntime";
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
import { describe, expect, it } from "vitest";
import { DbLive } from "../engine/db-service.js";
import { DbService, type DbApi } from "../engine/services.js";
import { HttpStatusServer } from "../engine/http-status-server.js";
import { readHarnessReadModel, readPositionSnapshot } from "../engine/harness-read-model.js";
import { readHarnessLedgerSnapshotKernel } from "../engine/blood-harness-ledger-snapshot-kernel.js";
import { defaultAppConfig } from "./helpers.js";
import {
  LEDGER_FIXTURE_REL,
  harnessLedgerSnapshotParityDiffs,
} from "../scripts/blood/parity-ledger.js";
import { readHarnessLedgerSnapshotDoc } from "../scripts/blood/oracle-harness-ledger-snapshot.js";
import type { PrismStateSnapshot } from "../engine/state-service.js";

const ROOT = join(fileURLToPath(new URL(".", import.meta.url)), "..");
const FIXTURE = join(ROOT, LEDGER_FIXTURE_REL);
// Resolve the local parity build directly: the shared kernel resolver honors
// PRISM_BLOOD_BIN, which the test setup points at the TA-enter TS shim.
const LOCAL_BIN = join(ROOT, "native/blood/.out/prism-blood-kernels");
const bloodBinary = existsSync(LOCAL_BIN) ? LOCAL_BIN : null;

const NOW = 1_700_001_000_000;

function workingCopy() {
  const dir = mkdtempSync(join(tmpdir(), "blood-harness-snapshot-"));
  const dbPath = join(dir, "ledger.sqlite");
  copyFileSync(FIXTURE, dbPath);
  return { dir, dbPath };
}

async function withRealDb<T>(dbPath: string, run: (db: DbApi) => Promise<T>): Promise<T> {
  const runtime = ManagedRuntime.make(DbLive(dbPath));
  try {
    const db = await runtime.runPromise(
      Effect.gen(function* () {
        return yield* DbService;
      }),
    );
    return await run(db);
  } finally {
    await runtime.dispose();
  }
}

async function snapshotJson(
  db: DbApi,
  options: Parameters<typeof readPositionSnapshot>[1],
): Promise<string> {
  const snapshot = await Effect.runPromise(readPositionSnapshot(db, options));
  return JSON.stringify(snapshot);
}

function writeScript(dir: string, name: string, body: string): string {
  const path = join(dir, name);
  writeFileSync(path, body);
  chmodSync(path, 0o755);
  return path;
}

describe("harness-ledger-snapshot kernel client (TS fallback)", () => {
  it("returns null when the Blood binary is unavailable", async () => {
    expect(await readHarnessLedgerSnapshotKernel(FIXTURE, { binary: null })).toBeNull();
  });

  it("returns null when the Blood binary fails", async () => {
    const { dir } = workingCopy();
    try {
      const broken = writeScript(dir, "broken-kernel", "#!/bin/sh\nexit 1\n");
      expect(await readHarnessLedgerSnapshotKernel(FIXTURE, { binary: broken })).toBeNull();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("returns null when the Blood document is malformed", async () => {
    const { dir } = workingCopy();
    try {
      const garbage = writeScript(dir, "garbage-kernel", '#!/bin/sh\nprintf "not-json" > "$3"\n');
      expect(await readHarnessLedgerSnapshotKernel(FIXTURE, { binary: garbage })).toBeNull();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("returns null when a numeric cell is non-finite and rejects unknown venues", async () => {
    const { dir } = workingCopy();
    try {
      const doc = readHarnessLedgerSnapshotDoc(FIXTURE);
      const columnIndex = doc.active_positions.columns.indexOf("deposited_usd");
      expect(columnIndex).toBeGreaterThanOrEqual(0);

      const badNumeric = structuredClone(doc);
      const activeRow = badNumeric.active_positions.rows[0];
      expect(activeRow).toBeDefined();
      if (activeRow !== undefined) activeRow[columnIndex] = "NaN";
      const badNumericPath = join(dir, "bad-numeric.json");
      writeFileSync(badNumericPath, JSON.stringify(badNumeric));
      const badNumericKernel = writeScript(
        dir,
        "bad-numeric-kernel",
        `#!/bin/sh\ncp "${badNumericPath}" "$3"\n`,
      );
      expect(
        await readHarnessLedgerSnapshotKernel(FIXTURE, { binary: badNumericKernel }),
      ).toBeNull();

      const venueIndex = doc.active_positions.columns.indexOf("venue");
      const badVenue = structuredClone(doc);
      const venueRow = badVenue.active_positions.rows[0];
      expect(venueRow).toBeDefined();
      if (venueRow !== undefined) venueRow[venueIndex] = "not-a-venue";
      const badVenuePath = join(dir, "bad-venue.json");
      writeFileSync(badVenuePath, JSON.stringify(badVenue));
      const badVenueKernel = writeScript(
        dir,
        "bad-venue-kernel",
        `#!/bin/sh\ncp "${badVenuePath}" "$3"\n`,
      );
      expect(await readHarnessLedgerSnapshotKernel(FIXTURE, { binary: badVenueKernel })).toBeNull();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe.skipIf(bloodBinary === null)("harness-ledger-snapshot (Blood primary)", () => {
  it("reads the active position and closed realized totals", async () => {
    if (bloodBinary === null) return;
    const snapshot = await readHarnessLedgerSnapshotKernel(FIXTURE, { binary: bloodBinary });
    expect(snapshot).not.toBeNull();
    expect(snapshot?.activePositions.map((p) => p.positionId)).toEqual(["pos-5"]);
    expect(snapshot?.pendingClosePositions).toEqual([]);
    expect(snapshot?.closedRealizedPnlUsd).toBeCloseTo(10.25, 12);
    expect(snapshot?.closedRealizedPnlSol).toBeCloseTo(0.15, 12);
    expect(snapshot?.readFailed).toBe(false);
  });

  it("emits the same harness-ledger-snapshot document as the TS oracle", () => {
    if (bloodBinary === null) return;
    const before = readFileSync(FIXTURE);
    expect(harnessLedgerSnapshotParityDiffs(bloodBinary, FIXTURE)).toEqual([]);
    expect(readFileSync(FIXTURE).equals(before)).toBe(true);
  });

  it("reads pending-close rows byte-identically to the TS oracle", async () => {
    if (bloodBinary === null) return;
    const { dir, dbPath } = workingCopy();
    try {
      const db = new Database(dbPath);
      try {
        db.query(
          "UPDATE positions SET close_pending_verification_at = ? WHERE position_id = 'pos-5'",
        ).run(NOW);
      } finally {
        db.close();
      }
      const snapshot = await readHarnessLedgerSnapshotKernel(dbPath, { binary: bloodBinary });
      expect(snapshot?.activePositions).toEqual([]);
      expect(snapshot?.pendingClosePositions.map((p) => p.positionId)).toEqual(["pos-5"]);
      expect(harnessLedgerSnapshotParityDiffs(bloodBinary, dbPath)).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("preserves full double precision through the numeric transport", async () => {
    if (bloodBinary === null) return;
    const { dir, dbPath } = workingCopy();
    try {
      const db = new Database(dbPath);
      try {
        db.query("UPDATE positions SET realized_pnl_usd = ? WHERE position_id = 'pos-2'").run(
          0.10000000000000002,
        );
      } finally {
        db.close();
      }
      const kernel = await readHarnessLedgerSnapshotKernel(dbPath, { binary: bloodBinary });
      expect(kernel).not.toBeNull();
      await withRealDb(dbPath, async (realDb) => {
        const blood = await snapshotJson(realDb, {
          dbPath,
          kernelDeps: { binary: bloodBinary },
        });
        const fallback = await snapshotJson(realDb, { kernelDeps: { binary: null } });
        expect(blood).toBe(fallback);
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("is byte-identical to the TS fallback over the ledger fixture", async () => {
    if (bloodBinary === null) return;
    const { dir, dbPath } = workingCopy();
    try {
      await withRealDb(dbPath, async (realDb) => {
        const blood = await snapshotJson(realDb, {
          dbPath,
          kernelDeps: { binary: bloodBinary },
        });
        const fallback = await snapshotJson(realDb, { kernelDeps: { binary: null } });
        expect(blood).toBe(fallback);
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("harness read model (Blood fail-safe fallback)", () => {
  it("falls back to the TS position snapshot when the kernel fails", async () => {
    const { dir, dbPath } = workingCopy();
    try {
      const broken = writeScript(dir, "broken-kernel", "#!/bin/sh\nexit 1\n");
      await withRealDb(dbPath, async (realDb) => {
        const blood = await snapshotJson(realDb, {
          dbPath,
          kernelDeps: { binary: broken },
        });
        const fallback = await snapshotJson(realDb, { kernelDeps: { binary: null } });
        expect(blood).toBe(fallback);
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("keeps the /v1 HTTP endpoints serving through a kernel outage", async () => {
    const { dir, dbPath } = workingCopy();
    const previous = process.env.PRISM_BLOOD_BIN;
    const broken = writeScript(dir, "broken-kernel", "#!/bin/sh\nexit 1\n");
    process.env.PRISM_BLOOD_BIN = broken;
    try {
      await withRealDb(dbPath, async (realDb) => {
        const config = defaultAppConfig({
          agentInstanceId: "primary",
          paperTrading: true,
          sqliteDbPath: dbPath,
        });
        const state = {
          getSnapshot: () => Effect.succeed(mockSnapshot()),
          updateSnapshot: () => Effect.void,
          setAgentPolicy: () => Effect.void,
        };
        const port = await probePort();
        const server = new HttpStatusServer({ ...config, agentHttpPort: port }, state, {
          db: realDb,
        });
        await Effect.runPromise(server.start());
        try {
          const base = `http://127.0.0.1:${port}`;
          // SAFETY: the endpoint contract fixes these summary fields (companion OpenAPI).
          const summary = (await (await fetch(`${base}/v1/summary`)).json()) as {
            dbReadable: boolean;
            positionsReadFailed: boolean;
            openCount: number;
          };
          expect(summary.dbReadable).toBe(true);
          expect(summary.positionsReadFailed).toBe(false);
          expect(summary.openCount).toBeGreaterThanOrEqual(1);
          const positionsResponse = await fetch(`${base}/v1/positions`);
          expect(positionsResponse.status).toBe(200);
          // SAFETY: the endpoint contract fixes the positions array shape.
          const positions = (await positionsResponse.json()) as {
            positions: ReadonlyArray<{ positionId: string }>;
          };
          expect(positions.positions.map((p) => p.positionId)).toContain("pos-5");
        } finally {
          await Effect.runPromise(server.stop());
        }
      });
    } finally {
      if (previous === undefined) delete process.env.PRISM_BLOOD_BIN;
      else process.env.PRISM_BLOOD_BIN = previous;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("reads the model identically through Blood and the TS fallback", async () => {
    if (bloodBinary === null) return;
    const { dir, dbPath } = workingCopy();
    try {
      await withRealDb(dbPath, async (realDb) => {
        const config = defaultAppConfig({
          agentInstanceId: "primary",
          paperTrading: true,
          sqliteDbPath: dbPath,
        });
        // The DB is opened with a real file path; both runs read the same file.
        const blood = await Effect.runPromise(
          readHarnessReadModel({
            db: realDb,
            config,
            dbPath,
            configDir: dir,
            now: NOW,
            ledgerKernelDeps: { binary: bloodBinary },
          }),
        );
        const fallback = await Effect.runPromise(
          readHarnessReadModel({
            db: realDb,
            config,
            dbPath,
            configDir: dir,
            now: NOW,
            ledgerKernelDeps: { binary: null },
          }),
        );
        const strip = (model: typeof blood) => JSON.stringify({ ...model, timestamp: "t" });
        expect(strip(blood)).toBe(strip(fallback));
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

function mockSnapshot(): PrismStateSnapshot {
  return {
    programStartTime: NOW,
    scanCount: 0,
    lastCycleAt: null,
    portfolio: {
      totalValueUsd: 0,
      unrealizedPnlUsd: 0,
      realizedPnlUsd: 0,
      openPositions: 0,
      maxPositions: 3,
      walletBalanceUsd: 0,
    },
    positions: [],
    recentDecisions: [],
    agentPolicy: {
      mode: "supervised",
      proposalsQueued: 0,
      lastProposalAt: null,
      hardCaps: {
        maxPositionSizePct: 0.4,
        maxRebalanceRangeBins: 50,
        minProposalConfidence: 0.65,
        proposalStaleMs: 1_800_000,
      },
    },
    pendingProposals: [],
  };
}

function probePort(): Promise<number> {
  const probe = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch: () => new Response("ok"),
  });
  const port = probe.port;
  void probe.stop(true);
  if (port === undefined) throw new Error("ephemeral port probe failed");
  return Promise.resolve(port);
}
