// oxlint-disable anti-slop/no-unsafe-dictionary-type -- test assertion tables are keyed by request/family.
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { z } from "zod";
import {
  BLOOD_KERNEL_SHADOW_FLAG,
  BLOOD_KERNEL_WORKER_FLAG,
  BloodKernelWorker,
  bloodKernelShadowStats,
  resetBloodKernelShadowStats,
  type BloodKernelBatchItem,
  type BloodKernelBatchOutcome,
} from "../engine/blood-kernels-worker.js";
import {
  binUtilizationRequest,
  downtrendGuardRequest,
  entryBandRequest,
  marketGateRequest,
  minTicketRequest,
  runBloodEntryBatch,
  runnerProvenanceRequest,
  solBidLaneRequest,
  volumeAuthRequest,
  type BloodEntryKernelRequest,
} from "../engine/blood-entry-kernels.js";
import { evaluateDowntrendAndMcapGuard } from "../scripts/blood/oracle-downtrend-guard.js";
import { belowEnterMinTicketEffect } from "../engine/cycle/entry-min-ticket.js";
import * as Effect from "effect/Effect";

class RecordingWorker extends BloodKernelWorker {
  readonly calls: Array<readonly BloodKernelBatchItem[]> = [];
  private readonly responder: (
    items: readonly BloodKernelBatchItem[],
  ) => Promise<BloodKernelBatchOutcome[]>;

  constructor(
    responder: (items: readonly BloodKernelBatchItem[]) => Promise<BloodKernelBatchOutcome[]>,
  ) {
    super({ binary: null });
    this.responder = responder;
  }

  override requestBatch(
    items: readonly BloodKernelBatchItem[],
  ): Promise<BloodKernelBatchOutcome[]> {
    this.calls.push(items);
    return this.responder(items);
  }
}

class FailingWorker extends BloodKernelWorker {
  override requestBatch(): Promise<BloodKernelBatchOutcome[]> {
    return Promise.reject(new Error("simulated worker failure"));
  }
}

const WORKER_ENV = { [BLOOD_KERNEL_WORKER_FLAG]: "1" };
const SHADOW_ENV = { [BLOOD_KERNEL_SHADOW_FLAG]: "1" };

function buildEntryRequests(): Array<BloodEntryKernelRequest<unknown>> {
  return [
    volumeAuthRequest("volume-auth", [
      { name: "below", measured: true, authMilli: 400, floorMilli: 850 },
      { name: "at-floor", measured: true, authMilli: 850, floorMilli: 850 },
      { name: "unmeasured", measured: false, authMilli: 1000, floorMilli: 850 },
    ]),
    binUtilizationRequest("bin-utilization", [
      { name: "thin", binKnown: true, activeCount: 5, totalBins: 100, thresholdBps: 4000 },
      { name: "rich", binKnown: true, activeCount: 80, totalBins: 100, thresholdBps: 4000 },
      { name: "unknown", binKnown: false, activeCount: 0, totalBins: 100, thresholdBps: 4000 },
    ]),
    marketGateRequest("market-gate", [
      {
        name: "pool-a",
        feesMicro: 1_000_000n,
        volumeMicro: 5_000_000n,
        tvlMicro: 100_000_000n,
        minAprPpm: 100_000,
        minTurnoverPpm: 100_000,
        maxTurnoverPpm: 5_000_000,
      },
    ]),
    downtrendGuardRequest("downtrend-guard", [
      {
        name: "leg-0",
        input: {
          isMajor: false,
          tokenSymbol: "AAA",
          tokenMcapUsd: 100_000,
          drawdownFrom24hHighPct: 0.45,
          priceChange1hPct: 0.02,
          priceChange24hPct: -0.2,
          minTokenMcapUsd: 250_000,
        },
      },
    ]),
    entryBandRequest("entry-band", [
      { name: "fits", dipOffset: -13, halfWidth: 5 },
      { name: "too-shallow", dipOffset: -3, halfWidth: 5 },
    ]),
    runnerProvenanceRequest("runner-provenance", [
      {
        name: "launch",
        modeEnabled: true,
        isLaunch: true,
        inLaunchScan: true,
        runner: false,
      },
      { name: "normal", modeEnabled: true, isLaunch: false, inLaunchScan: true, runner: false },
    ]),
    solBidLaneRequest("sol-bid", [
      { name: "paper", enabled: true, paper: true },
      { name: "live", enabled: true, paper: false },
    ]),
    minTicketRequest("min-ticket", [
      {
        name: "entry",
        sizeUsd: 50,
        input: {
          minEntrySizeUsd: 10,
          minEntrySizePct: 0.0001,
          equityUsd: 1_000,
        },
      },
    ]),
  ];
}

// oxlint-disable-next-line complexity -- static fixture expected-value table.
// oxlint-disable-next-line anti-slop/no-known-value-widening -- expected maps cross heterogeneous family row shapes.
function tsExpectations(): Record<string, Record<string, unknown>> {
  // oxlint-disable-next-line anti-slop/no-known-value-widening -- expected maps cross heterogeneous family row shapes.
  return {
    "volume-auth": {
      below: { passes: false, fires: true },
      "at-floor": { passes: true, fires: false },
      unmeasured: { passes: false, fires: false },
    },
    "bin-utilization": {
      thin: { below: true, above: false },
      rich: { below: false, above: true },
      unknown: { below: false, above: false },
    },
    "market-gate": {
      "pool-a": { feeAprBelow: false, turnoverBelow: true, turnoverAbove: false },
    },
    "downtrend-guard": {
      "leg-0": {
        combined: evaluateDowntrendAndMcapGuard({
          isMajor: false,
          tokenSymbol: "AAA",
          tokenMcapUsd: 100_000,
          drawdownFrom24hHighPct: 0.45,
          priceChange1hPct: 0.02,
          priceChange24hPct: -0.2,
          minTokenMcapUsd: 250_000,
        }).verdict,
        chart: 2,
        mcap: 1,
      },
    },
    "entry-band": {
      fits: true,
      "too-shallow": false,
    },
    "runner-provenance": { launch: true, normal: false },
    "sol-bid": { paper: true, live: false },
    "min-ticket": {
      // Blood-primary family: size 50 clears the effective floor (kernel false),
      // which is also the fail-open worker-unavailable policy result.
      entry: {
        belowFixed: false,
        belowMinTicket: false,
        cappedMicro: 50_000_000,
        clamped: false,
        maxCapMicro: 0,
        laneCapMicro: 0,
      },
    },
  };
}

function faithfulResponder(
  items: readonly BloodKernelBatchItem[],
): Promise<BloodKernelBatchOutcome[]> {
  return Promise.resolve(
    items.map((item): BloodKernelBatchOutcome => {
      if (item.family === "volume-auth") {
        return {
          family: item.family,
          ok: true,
          result: JSON.stringify([
            { name: "below", passes: false, fires: true },
            { name: "at-floor", passes: true, fires: false },
            { name: "unmeasured", passes: false, fires: false },
          ]),
        };
      }
      if (item.family === "bin-utilization") {
        return {
          family: item.family,
          ok: true,
          result: JSON.stringify([
            { name: "thin", below: true, above: false },
            { name: "rich", below: false, above: true },
            { name: "unknown", below: false, above: false },
          ]),
        };
      }
      if (item.family === "market-gate") {
        return {
          family: item.family,
          ok: true,
          result: JSON.stringify([
            {
              name: "pool-a",
              fee_apr_below: false,
              turnover_below: true,
              turnover_above: false,
            },
          ]),
        };
      }
      if (item.family === "downtrend-guard") {
        return {
          family: item.family,
          ok: true,
          result: JSON.stringify([
            { family: "combined", name: "leg-0", verdict: 1 },
            { family: "chart", name: "leg-0", verdict: 2 },
            { family: "mcap", name: "leg-0", verdict: 1 },
          ]),
        };
      }
      if (item.family === "entry-band") {
        return {
          family: item.family,
          ok: true,
          result: JSON.stringify([
            { family: "band", name: "fits", fits: true },
            { family: "band", name: "too-shallow", fits: false },
          ]),
        };
      }
      if (item.family === "runner-guards") {
        return {
          family: item.family,
          ok: true,
          result: JSON.stringify([
            { family: "runner_provenance", name: "launch", provenance: true },
            { family: "runner_provenance", name: "normal", provenance: false },
          ]),
        };
      }
      if (item.family === "sol-bid") {
        return {
          family: item.family,
          ok: true,
          result: JSON.stringify([
            { family: "sol_bid_paper_runs", name: "paper", verdict: true },
            { family: "sol_bid_paper_runs", name: "live", verdict: false },
          ]),
        };
      }
      if (item.family === "ticket-sizing") {
        return {
          family: item.family,
          ok: true,
          result: JSON.stringify([
            {
              name: "entry",
              below_fixed: false,
              below_min_ticket: false,
              capped_micro: 50_000_000,
              clamped: false,
              max_cap_micro: 0,
              lane_cap_micro: 0,
            },
          ]),
        };
      }
      return {
        family: item.family,
        ok: false,
        error: { code: "unknown_family", message: "unexpected family" },
      };
    }),
  );
}

const GEOMETRY_PRIMARY_KEYS = new Set(["entry-band", "runner-provenance", "sol-bid"]);
const GEOMETRY_FAIL_CLOSED = {
  "entry-band": { fits: false, "too-shallow": false },
  "runner-provenance": { launch: false, normal: false },
  "sol-bid": { paper: false, live: false },
} as const;

function isGeometryPrimary(request: BloodEntryKernelRequest<unknown>): boolean {
  return GEOMETRY_PRIMARY_KEYS.has(request.key);
}

function geometryFailClosed(request: BloodEntryKernelRequest<unknown>): Record<string, boolean> {
  // SAFETY: geometry-primary requests come from the three fixed builders whose keys map here.
  return GEOMETRY_FAIL_CLOSED[request.key as keyof typeof GEOMETRY_FAIL_CLOSED];
}

describe("Blood entry kernel batch", () => {
  it("flag off keeps non-primary TS decisions and fails primary families closed on worker error", async () => {
    const worker = new FailingWorker({ binary: null });
    const requests = buildEntryRequests();
    const result = await runBloodEntryBatch(requests, { worker, env: {} });
    for (const request of requests) {
      if (request.key === "volume-auth") {
        expect(request.read(result)).toEqual({
          below: { passes: false, fires: true },
          "at-floor": { passes: false, fires: true },
          unmeasured: { passes: false, fires: true },
        });
      } else if (request.key === "bin-utilization") {
        expect(request.read(result)).toEqual({
          thin: { below: true, above: false },
          rich: { below: true, above: false },
          unknown: { below: true, above: false },
        });
      } else if (request.key === "market-gate" || request.key === "downtrend-guard") {
        expect(request.read(result)).toEqual({});
      } else {
        const expected = isGeometryPrimary(request)
          ? geometryFailClosed(request)
          : tsExpectations()[request.key];
        expect(request.read(result), request.key).toEqual(expected);
      }
    }
    expect(worker.isRunning).toBe(false);
    expect(worker.activePid).toBeNull();
  });

  it("geometry primaries dispatch even with both flags off and return the Blood decisions", async () => {
    const worker = new RecordingWorker(faithfulResponder);
    const requests = buildEntryRequests().filter(isGeometryPrimary);
    const result = await runBloodEntryBatch(requests, { worker, env: {} });
    expect(worker.calls).toHaveLength(1);
    expect(worker.calls[0]?.map((item) => item.family)).toEqual([
      "entry-band",
      "runner-guards",
      "sol-bid",
    ]);
    for (const request of requests) {
      expect(request.read(result), request.key).toEqual(tsExpectations()[request.key]);
    }
  });

  it("worker-absent geometry primaries fail closed with the documented policy values", async () => {
    const worker = new BloodKernelWorker({ binary: null });
    const requests = buildEntryRequests().filter(isGeometryPrimary);
    const result = await runBloodEntryBatch(requests, { worker, env: {} });
    for (const request of requests) {
      expect(request.read(result), request.key).toEqual(geometryFailClosed(request));
    }
    expect(worker.isRunning).toBe(false);
  });

  it("sends one batched request with every family in order", async () => {
    const worker = new RecordingWorker(faithfulResponder);
    const requests = buildEntryRequests();
    const result = await runBloodEntryBatch(requests, { worker, env: WORKER_ENV });
    expect(worker.calls).toHaveLength(1);
    const items = worker.calls[0] ?? [];
    expect(items.map((item) => item.family)).toEqual([
      "volume-auth",
      "bin-utilization",
      "market-gate",
      "downtrend-guard",
      "entry-band",
      "runner-guards",
      "sol-bid",
      "ticket-sizing",
    ]);
    for (const request of requests) {
      expect(request.read(result), request.key).toEqual(tsExpectations()[request.key]);
    }
  });

  it("worker failure fails primary families closed and falls back to TS for the rest", async () => {
    const worker = new FailingWorker({ binary: null });
    const requests = buildEntryRequests();
    const result = await runBloodEntryBatch(requests, { worker, env: WORKER_ENV });
    for (const request of requests) {
      if (request.key === "volume-auth") {
        expect(request.read(result)).toEqual({
          below: { passes: false, fires: true },
          "at-floor": { passes: false, fires: true },
          unmeasured: { passes: false, fires: true },
        });
      } else if (request.key === "bin-utilization") {
        expect(request.read(result)).toEqual({
          thin: { below: true, above: false },
          rich: { below: true, above: false },
          unknown: { below: true, above: false },
        });
      } else if (request.key === "market-gate" || request.key === "downtrend-guard") {
        expect(request.read(result)).toEqual({});
      } else {
        const expected =
          request.key === "min-ticket"
            ? tsExpectations()[request.key]
            : isGeometryPrimary(request)
              ? geometryFailClosed(request)
              : tsExpectations()[request.key];
        expect(request.read(result), request.key).toEqual(expected);
      }
    }
  });

  it("shadow mismatch returns the TypeScript value and logs a redacted warning", async () => {
    resetBloodKernelShadowStats();
    const warnings: string[] = [];
    const worker = new RecordingWorker(() =>
      Promise.resolve([
        {
          family: "entry-band",
          ok: true,
          result: JSON.stringify([{ name: "fits", fits: false }]),
        },
      ]),
    );
    const result = await runBloodEntryBatch(
      [
        {
          key: "shadow",
          task: {
            family: "entry-band",
            args: { cases: [{ name: "fits", dip_offset: 1, half_width: 2 }] },
            schema: z.array(z.object({ name: z.string(), fits: z.boolean() })),
            fallback: () => [{ name: "fits", fits: true }],
          },
          read: (out) => out.shadow,
        },
      ],
      {
        worker,
        env: SHADOW_ENV,
        pool: "pool-mismatch",
        warn: (line) => warnings.push(line),
      },
    );
    expect(result.shadow).toEqual([{ name: "fits", fits: true }]);
    expect(bloodKernelShadowStats({})).toMatchObject({
      calls: 1,
      mismatches: 1,
      lastMismatchFamily: "entry-band",
    });
    const mismatchWarnings = warnings.filter((line) => {
      // SAFETY: warning lines are JSON.stringify objects emitted by the worker.
      const parsed = JSON.parse(line) as { event?: string };
      return parsed.event === "blood_kernel_shadow_mismatch";
    });
    expect(mismatchWarnings).toHaveLength(1);
    // SAFETY: the warning line is produced by JSON.stringify in logShadowMismatch.
    const parsed = JSON.parse(mismatchWarnings[0] ?? "{}") as Record<string, unknown>;
    expect(parsed).toMatchObject({
      event: "blood_kernel_shadow_mismatch",
      family: "entry-band",
      pool: "pool-mismatch",
    });
    expect(JSON.stringify(parsed)).not.toContain("dip_offset");
  });
});

describe("primary volume-auth and bin-utilization failure policy", () => {
  it("dispatches even with flags off and records per-family calls", async () => {
    resetBloodKernelShadowStats();
    const worker = new RecordingWorker(() =>
      Promise.resolve([
        {
          family: "volume-auth",
          ok: true,
          result: JSON.stringify([{ name: "row", passes: true, fires: false }]),
        },
        {
          family: "bin-utilization",
          ok: true,
          result: JSON.stringify([{ name: "row", below: false, above: true }]),
        },
      ]),
    );
    const requests = [
      volumeAuthRequest("volume-auth", [
        { name: "row", measured: true, authMilli: 900, floorMilli: 850 },
      ]),
      binUtilizationRequest("bin-utilization", [
        { name: "row", binKnown: true, activeCount: 80, totalBins: 100, thresholdBps: 4000 },
      ]),
    ];
    const result = await runBloodEntryBatch(requests, { worker, env: {} });
    expect(worker.calls).toHaveLength(1);
    expect(requests[0]!.read(result)["row"]).toEqual({ passes: true, fires: false });
    expect(requests[1]!.read(result)["row"]).toEqual({ below: false, above: true });
    const stats = bloodKernelShadowStats({});
    expect(stats.calls).toBe(2);
    expect(stats.fallbacks).toBe(0);
    expect(stats.families?.["volume-auth"]?.calls).toBe(1);
    expect(stats.families?.["bin-utilization"]?.calls).toBe(1);
  });

  it("fails closed when no Blood binary/worker is available", async () => {
    resetBloodKernelShadowStats();
    const env = { PRISM_BLOOD_BIN: "/nonexistent/prism-blood-kernels" };
    const volumeReq = volumeAuthRequest("volume-auth", [
      { name: "below", measured: true, authMilli: 400, floorMilli: 850 },
      { name: "unmeasured", measured: false, authMilli: 1000, floorMilli: 850 },
    ]);
    const binReq = binUtilizationRequest("bin-utilization", [
      { name: "thin", binKnown: true, activeCount: 5, totalBins: 100, thresholdBps: 4000 },
      { name: "unknown", binKnown: false, activeCount: 0, totalBins: 0, thresholdBps: 4000 },
    ]);
    const result = await runBloodEntryBatch([volumeReq, binReq], { env });
    expect(volumeReq.read(result)).toEqual({
      below: { passes: false, fires: true },
      unmeasured: { passes: false, fires: true },
    });
    expect(binReq.read(result)).toEqual({
      thin: { below: true, above: false },
      unknown: { below: true, above: false },
    });
    const stats = bloodKernelShadowStats({});
    expect(stats.fallbacks).toBe(2);
    expect(stats.families?.["volume-auth"]?.fallbacks).toBe(1);
    expect(stats.families?.["bin-utilization"]?.fallbacks).toBe(1);
  });

  it("exit callers opt into fires:false so a missing kernel never liquidates", async () => {
    const env = { PRISM_BLOOD_BIN: "/nonexistent/prism-blood-kernels" };
    const exitReq = volumeAuthRequest(
      "volume-auth-exit",
      [{ name: "exit", measured: true, authMilli: 400, floorMilli: 850 }],
      { unavailableFires: false },
    );
    const result = await runBloodEntryBatch([exitReq], { env });
    expect(exitReq.read(result)).toEqual({ exit: { passes: false, fires: false } });
  });

  it("dispatches ticket-sizing as Blood-primary even with both flags off", async () => {
    resetBloodKernelShadowStats();
    const worker = new RecordingWorker(faithfulResponder);
    const request = minTicketRequest("min-ticket", [
      {
        name: "entry",
        sizeUsd: 50,
        input: { minEntrySizeUsd: 10, minEntrySizePct: 0.0001, equityUsd: 1_000 },
      },
    ]);
    const result = await runBloodEntryBatch([request], { worker, env: {} });
    expect(worker.calls).toHaveLength(1);
    expect(worker.calls[0]?.map((item) => item.family)).toEqual(["ticket-sizing"]);
    expect(request.read(result)).toEqual({
      entry: {
        belowFixed: false,
        belowMinTicket: false,
        cappedMicro: 50_000_000,
        clamped: false,
        maxCapMicro: 0,
        laneCapMicro: 0,
      },
    });
    const stats = bloodKernelShadowStats({});
    expect(stats.families["ticket-sizing"]?.calls).toBe(1);
    expect(stats.families["ticket-sizing"]?.fallbacks).toBe(0);
  });

  it("keeps the gate on the integer effective-min threshold when the worker is unavailable", async () => {
    resetBloodKernelShadowStats();
    const worker = new FailingWorker({ binary: null });
    const request = minTicketRequest("min-ticket", [
      { name: "below", sizeUsd: 5, input: { minEntrySizeUsd: 10 } },
      { name: "missing", sizeUsd: undefined, input: { minEntrySizeUsd: 10 } },
      { name: "zero", sizeUsd: 0, input: { minEntrySizeUsd: 10 } },
    ]);
    const result = await runBloodEntryBatch([request], { worker, env: {} });
    expect(request.read(result)).toEqual({
      below: {
        belowFixed: true,
        belowMinTicket: true,
        cappedMicro: 5_000_000,
        clamped: false,
        maxCapMicro: 0,
        laneCapMicro: 0,
      },
      missing: {
        belowFixed: false,
        belowMinTicket: false,
        cappedMicro: 0,
        clamped: false,
        maxCapMicro: 0,
        laneCapMicro: 0,
      },
      zero: {
        belowFixed: false,
        belowMinTicket: false,
        cappedMicro: 0,
        clamped: false,
        maxCapMicro: 0,
        laneCapMicro: 0,
      },
    });
    const stats = bloodKernelShadowStats({});
    expect(stats.families["ticket-sizing"]?.fallbacks).toBe(1);
  });
});

type MinTicketRuntimeLike = Parameters<typeof belowEnterMinTicketEffect>[0];
type MinTicketFrameLike = Parameters<typeof belowEnterMinTicketEffect>[1];

function minTicketFixture(pct: number, minEntrySizeUsd: number, equityUsd: number) {
  // SAFETY: the min-ticket gate only reads these fields from the Pick contract
  // it declares for the live runtime and pool frame.
  // oxlint-disable-next-line anti-slop/no-chained-type-assertions
  const rt = {
    config: { entrySizeFloorUsd: 0, minEntrySizeUsd, minEntrySizePct: pct },
    entrySolPriceUsd: 0,
    liveCycleSolPriceUsd: null,
  } as unknown as MinTicketRuntimeLike;
  // SAFETY: the gate only reads portfolioValueUsd and poolAddress from the frame.
  // oxlint-disable-next-line anti-slop/no-chained-type-assertions
  const frame = {
    portfolioValueUsd: equityUsd,
    poolAddress: "pool",
  } as unknown as MinTicketFrameLike;
  return { rt, frame };
}

describe("Blood-primary effective min-ticket gate", () => {
  it("keeps an off-ppm-grid percentage on the exact TypeScript path", async () => {
    const { rt, frame } = minTicketFixture(0.0040009, 0, 500);
    const below = await Effect.runPromise(belowEnterMinTicketEffect(rt, frame, 2.00044));
    const above = await Effect.runPromise(belowEnterMinTicketEffect(rt, frame, 2.00047));
    expect(below).toBe(true);
    expect(above).toBe(false);
  });

  it("applies the effective-min threshold policy when the worker is unavailable", async () => {
    const { rt, frame } = minTicketFixture(0.1, 10, 1_000);
    const worker = new FailingWorker({ binary: null });
    const below = await Effect.runPromise(
      belowEnterMinTicketEffect(rt, frame, 5, { worker, env: {} }),
    );
    expect(below).toBe(true);
  });
});

function hasBloodToolchain(): boolean {
  try {
    execFileSync("blood", ["--version"], { encoding: "utf8", timeout: 30_000, stdio: "pipe" });
    return true;
  } catch {
    return false;
  }
}

describe.skipIf(!hasBloodToolchain())("Blood entry kernel batch (real binary)", () => {
  const ROOT = fileURLToPath(new URL("..", import.meta.url));
  const PACKAGE_DIR = join(ROOT, "native/blood");
  let binary = "";
  let dir = "";

  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), "blood-entry-"));
    binary = join(dir, "prism-blood-kernels");
    execFileSync("blood", ["build", "-o", binary], {
      cwd: PACKAGE_DIR,
      stdio: "pipe",
      timeout: 180_000,
    });
  }, 240_000);

  afterAll(() => {
    if (dir.length > 0) rmSync(dir, { recursive: true, force: true });
  });

  it("flag on matches TypeScript across representative fixtures in one batch", async () => {
    resetBloodKernelShadowStats();
    const worker = new BloodKernelWorker({ binary });
    const requests = buildEntryRequests();
    try {
      const env = { [BLOOD_KERNEL_WORKER_FLAG]: "1", [BLOOD_KERNEL_SHADOW_FLAG]: "1" };
      const result = await runBloodEntryBatch(requests, { worker, env });
      for (const request of requests) {
        expect(request.read(result), request.key).toEqual(tsExpectations()[request.key]);
      }
      const stats = bloodKernelShadowStats(env);
      expect(stats.calls).toBe(requests.length);
      expect(stats.fallbacks).toBe(0);
      expect(stats.mismatches).toBe(0);
      expect(worker.activePid).not.toBeNull();
      expect(worker.restarts).toBe(0);
    } finally {
      worker.close();
    }
  });
});
