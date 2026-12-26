/**
 * Issue #628: position snapshot read failures must never silently become an
 * empty healthy ledger.
 *
 * Failure enumeration for `readPositionSnapshot` (checked first, then coded):
 * 1. Atomic snapshot read fails AND every fallback leg fails → previously
 *    `[]` positions + $0 realized with health green.
 * 2. Atomic absent (lightweight mock) and `getAllPositions` fails → open
 *    exposure invented as flat.
 * 3. `getPendingCloseVerificationPositions` fails → pending-close exposure
 *    hidden.
 * 4. `getPosition(pendingId)` fails → that pending row dropped. (A successful
 *    null read is a close that committed mid-read — NOT a failure.)
 * 5. `getClosedPositions` fails → realized PnL invented as $0.
 * Partial failures keep the successful legs' data and set the flag.
 */
import { describe, it, expect } from "vitest";
import * as Effect from "effect/Effect";
import * as ManagedRuntime from "effect/ManagedRuntime";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DbLive } from "../engine/db-service.js";
import { DbService, type DbApi } from "../engine/services.js";
import { defaultAppConfig, makeDb, makePosition } from "./helpers.js";
import { readHarnessReadModel, readPositionSnapshot } from "../engine/harness-read-model.js";
import { CYCLE_HEALTH_METADATA_KEY, serializeCycleHealth } from "../engine/cycle-health.js";
import { HttpStatusServer } from "../engine/http-status-server.js";
import type { PrismStateSnapshot } from "../engine/state-service.js";

const POOL_A = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
const POOL_B = "So11111111111111111111111111111111111111112";
const NOW = Date.now();
const fail = (message: string) => Effect.fail(new Error(message));

type JsonPrimitive = string | number | boolean | null;
type JsonValue = JsonPrimitive | JsonValue[] | { readonly [key: string]: JsonValue };
type JsonRecord = { readonly [key: string]: JsonValue };

function isJsonRecord(value: JsonValue): value is JsonRecord {
  return value !== null && Object.prototype.toString.call(value) === "[object Object]";
}

function recordOf(value: JsonValue | undefined): JsonRecord {
  if (value === undefined || !isJsonRecord(value)) throw new Error("expected record");
  return value;
}

function arrayOf(value: JsonValue | undefined): ReadonlyArray<JsonValue> {
  if (!Array.isArray(value)) throw new Error("expected array");
  return value;
}

function mockSnapshot(): PrismStateSnapshot {
  return {
    programStartTime: Date.now(),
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

const activeRow = makePosition({
  positionId: "active-1",
  poolAddress: POOL_A,
  timestamp: NOW - 3_600_000,
});
const pendingRow = makePosition({
  positionId: "pending-1",
  poolAddress: POOL_B,
  timestamp: NOW - 3_600_000,
});
const closedRow = makePosition({
  positionId: "closed-1",
  poolAddress: POOL_A,
  timestamp: NOW - 7_200_000,
  closedAt: NOW - 1_000,
  realizedPnlUsd: 42.5,
  realizedPnlSol: null,
});

function healthyFallbackDb(): DbApi {
  return makeDb({
    getAllPositions: () => Effect.succeed([activeRow]),
    getPendingCloseVerificationPositions: () => Effect.succeed(["pending-1"]),
    getPosition: () => Effect.succeed(pendingRow),
    getClosedPositions: () => Effect.succeed([closedRow]),
  });
}

describe("readPositionSnapshot read-failure signal", () => {
  it("fallback legs all succeed → complete snapshot, readFailed false", async () => {
    const snapshot = await Effect.runPromise(readPositionSnapshot(healthyFallbackDb()));
    expect(snapshot.readFailed).toBe(false);
    expect(snapshot.activePositions.map((r) => r.positionId)).toEqual(["active-1"]);
    expect(snapshot.pendingClosePositions.map((r) => r.positionId)).toEqual(["pending-1"]);
    expect(snapshot.closedRealizedPnlUsd).toBeCloseTo(42.5, 8);
  });

  it("getAllPositions fails → readFailed true, pending + realized legs preserved", async () => {
    const db = makeDb({
      getAllPositions: () => fail("disk read failed"),
      getPendingCloseVerificationPositions: () => Effect.succeed(["pending-1"]),
      getPosition: () => Effect.succeed(pendingRow),
      getClosedPositions: () => Effect.succeed([closedRow]),
    });
    const snapshot = await Effect.runPromise(readPositionSnapshot(db));
    expect(snapshot.readFailed).toBe(true);
    expect(snapshot.activePositions).toEqual([]);
    expect(snapshot.pendingClosePositions.map((r) => r.positionId)).toEqual(["pending-1"]);
    expect(snapshot.closedRealizedPnlUsd).toBeCloseTo(42.5, 8);
  });

  it("pending-id list fails → readFailed true, active + realized preserved", async () => {
    const db = makeDb({
      getAllPositions: () => Effect.succeed([activeRow]),
      getPendingCloseVerificationPositions: () => fail("disk read failed"),
      getClosedPositions: () => Effect.succeed([closedRow]),
    });
    const snapshot = await Effect.runPromise(readPositionSnapshot(db));
    expect(snapshot.readFailed).toBe(true);
    expect(snapshot.activePositions.map((r) => r.positionId)).toEqual(["active-1"]);
    expect(snapshot.pendingClosePositions).toEqual([]);
    expect(snapshot.closedRealizedPnlUsd).toBeCloseTo(42.5, 8);
  });

  it("one pending getPosition fails → readFailed true, the other pending row survives", async () => {
    const otherPending = makePosition({ positionId: "pending-2", poolAddress: POOL_B });
    const db = makeDb({
      getAllPositions: () => Effect.succeed([activeRow]),
      getPendingCloseVerificationPositions: () => Effect.succeed(["pending-1", "pending-2"]),
      getPosition: (positionId: string) =>
        positionId === "pending-1" ? fail("disk read failed") : Effect.succeed(otherPending),
      getClosedPositions: () => Effect.succeed([closedRow]),
    });
    const snapshot = await Effect.runPromise(readPositionSnapshot(db));
    expect(snapshot.readFailed).toBe(true);
    expect(snapshot.pendingClosePositions.map((r) => r.positionId)).toEqual(["pending-2"]);
  });

  it("pending getPosition returns null (close raced the read) → not a failure", async () => {
    const db = makeDb({
      getAllPositions: () => Effect.succeed([activeRow]),
      getPendingCloseVerificationPositions: () => Effect.succeed(["pending-gone"]),
      getPosition: () => Effect.succeed(null),
      getClosedPositions: () => Effect.succeed([closedRow]),
    });
    const snapshot = await Effect.runPromise(readPositionSnapshot(db));
    expect(snapshot.readFailed).toBe(false);
    expect(snapshot.pendingClosePositions).toEqual([]);
  });

  it("getClosedPositions fails → readFailed true, exposure preserved, realized flagged unknown", async () => {
    const db = makeDb({
      getAllPositions: () => Effect.succeed([activeRow]),
      getPendingCloseVerificationPositions: () => Effect.succeed([]),
      getClosedPositions: () => fail("disk read failed"),
    });
    const snapshot = await Effect.runPromise(readPositionSnapshot(db));
    expect(snapshot.readFailed).toBe(true);
    expect(snapshot.activePositions.map((r) => r.positionId)).toEqual(["active-1"]);
    expect(snapshot.closedRealizedPnlUsd).toBe(0);
  });

  it("atomic read fails but fallback fully succeeds → complete data, readFailed false", async () => {
    const db = makeDb({
      readHarnessPositionSnapshot: () => fail("database is locked"),
      getAllPositions: () => Effect.succeed([activeRow]),
      getPendingCloseVerificationPositions: () => Effect.succeed([]),
      getClosedPositions: () => Effect.succeed([closedRow]),
    });
    const snapshot = await Effect.runPromise(readPositionSnapshot(db));
    expect(snapshot.readFailed).toBe(false);
    expect(snapshot.activePositions.map((r) => r.positionId)).toEqual(["active-1"]);
    expect(snapshot.closedRealizedPnlUsd).toBeCloseTo(42.5, 8);
  });

  it("atomic read fails and fallback legs fail → readFailed true (never a healthy empty ledger)", async () => {
    const db = makeDb({
      readHarnessPositionSnapshot: () => fail("database is locked"),
      getAllPositions: () => fail("disk read failed"),
      getPendingCloseVerificationPositions: () => fail("disk read failed"),
      getClosedPositions: () => fail("disk read failed"),
    });
    const snapshot = await Effect.runPromise(readPositionSnapshot(db));
    expect(snapshot.readFailed).toBe(true);
    expect(snapshot.activePositions).toEqual([]);
    expect(snapshot.pendingClosePositions).toEqual([]);
  });

  it("atomic snapshot succeeds → readFailed false without touching fallback legs", async () => {
    const db = makeDb({
      readHarnessPositionSnapshot: () =>
        Effect.succeed({
          activePositions: [activeRow],
          pendingClosePositions: [],
          closedRealizedPnlUsd: 42.5,
          closedRealizedPnlSol: null,
          readFailed: false,
        }),
    });
    const snapshot = await Effect.runPromise(readPositionSnapshot(db));
    expect(snapshot.readFailed).toBe(false);
    expect(snapshot.activePositions.map((r) => r.positionId)).toEqual(["active-1"]);
  });
});

describe("harness read model + HTTP health under position read failure (#628)", () => {
  it("surfaces positionsReadFailed through status/diagnostics and /health cannot report healthy+readable", async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "prism-pos-read-fail-"));
    const dbPath = path.join(home, "prism.db");
    const runtime = ManagedRuntime.make(DbLive(dbPath));
    try {
      const realDb = await runtime.runPromise(
        Effect.gen(function* () {
          return yield* DbService;
        }),
      );
      await runtime.runPromise(
        Effect.gen(function* () {
          yield* realDb.savePosition(activeRow);
          yield* realDb.savePosition(closedRow);
          yield* realDb.setMetadata(
            CYCLE_HEALTH_METADATA_KEY,
            serializeCycleHealth({
              timestamp: Date.now(),
              budgetSkipped: 0,
              rpc429s: 0,
              scanCount: 3,
              walletBalanceUsd: 500,
              solPriceUsd: 150,
            }),
          );
        }),
      );
      const config = defaultAppConfig({ agentInstanceId: "primary", paperTrading: true });

      // Control: the healthy ledger reads clean.
      const healthyModel = await Effect.runPromise(
        readHarnessReadModel({ db: realDb, config, dbPath, now: Date.now() }),
      );
      expect(healthyModel.positionsReadFailed).toBe(false);
      expect(healthyModel.positions.map((p) => p.positionId)).toEqual(["active-1"]);
      expect(healthyModel.portfolio.realizedPnlUsd).toBeCloseTo(42.5, 8);

      // The whole position-ledger read path fails (atomic + fallback legs).
      const brokenDb: DbApi = {
        ...realDb,
        readHarnessPositionSnapshot: () => fail("database is locked"),
        getAllPositions: () => fail("disk read failed"),
        getPendingCloseVerificationPositions: () => fail("disk read failed"),
        getClosedPositions: () => fail("disk read failed"),
      };
      const brokenModel = await Effect.runPromise(
        readHarnessReadModel({ db: brokenDb, config, dbPath, now: Date.now() }),
      );
      expect(brokenModel.positionsReadFailed).toBe(true);
      expect(brokenModel.diagnostics.map((d) => d.code)).toContain("positions-unreadable");

      const state = {
        getSnapshot: () => Effect.succeed(mockSnapshot()),
        updateSnapshot: () => Effect.void,
        setAgentPolicy: () => Effect.void,
      };

      const brokenPort = await probePort();
      const brokenServer = new HttpStatusServer({ ...config, agentHttpPort: brokenPort }, state, {
        db: brokenDb,
      });
      await Effect.runPromise(brokenServer.start());
      try {
        const base = `http://127.0.0.1:${brokenPort}`;
        const health = recordOf(await (await fetch(`${base}/health`)).json());
        expect(health).toMatchObject({
          ok: false,
          healthy: false,
          dbReadable: false,
          readFailed: true,
          positionsReadFailed: true,
          stale: false,
        });
        const status = recordOf(await (await fetch(`${base}/status`)).json());
        expect(status["positionsReadFailed"]).toBe(true);
        const positions = recordOf(await (await fetch(`${base}/positions`)).json());
        expect(positions).toMatchObject({ ok: true, positionsReadFailed: true });
        const diagnostics = recordOf(await (await fetch(`${base}/diagnostics`)).json());
        const codes = arrayOf(diagnostics["diagnostics"]).map((item) => recordOf(item)["code"]);
        expect(codes).toContain("positions-unreadable");
      } finally {
        await Effect.runPromise(brokenServer.stop());
      }

      const healthyPort = await probePort();
      const healthyServer = new HttpStatusServer({ ...config, agentHttpPort: healthyPort }, state, {
        db: realDb,
      });
      await Effect.runPromise(healthyServer.start());
      try {
        const health = recordOf(
          await (await fetch(`http://127.0.0.1:${healthyPort}/health`)).json(),
        );
        expect(health).toMatchObject({
          ok: true,
          healthy: true,
          dbReadable: true,
          positionsReadFailed: false,
        });
      } finally {
        await Effect.runPromise(healthyServer.stop());
      }
    } finally {
      await runtime.dispose();
      fs.rmSync(home, { recursive: true, force: true });
    }
  });
});
