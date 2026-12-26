import { describe, expect, it } from "vitest";
import * as Effect from "effect/Effect";
import { HttpStatusServer } from "../engine/http-status-server.js";
import { AUTONOMOUS_TOKEN_CONFIG_DEFAULTS, type AppConfig } from "../engine/config-service.js";
import type { HarnessReadModel } from "../engine/harness-read-model.js";
import { NO_EPOCH_REGRESSION } from "../engine/deploy-epochs.js";
import {
  COMPANION_EVENT_MAX_CLIENTS,
  COMPANION_EVENT_SCHEMA_VERSION,
  companionEventsAfter,
  emitCompanionEvent,
  emitSafetyPauseTransition,
  formatSseEvent,
  subscribeCompanionEvents,
  type CompanionEvent,
} from "../engine/companion-events.js";
import type { AgentStateApi } from "../engine/services.js";
import type { PrismStateSnapshot } from "../engine/state-service.js";

/**
 * Versioned companion API + SSE stream.
 *
 * Covers the shipped read-only contract bots build against: envelope shapes,
 * fail-closed methods, ledger-read honesty, secret/path hygiene, SSE live
 * delivery/replay/capacity/cleanup, subscriber isolation, and backward
 * compatibility of the pre-existing status endpoints.
 */

/** Probe port 0 so parallel suites never collide on a fixed port. */
function ephemeralPort(): number {
  const probe = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch: () => new Response("ok"),
  });
  const port = probe.port;
  void probe.stop(true);
  if (port === undefined) throw new Error("ephemeral port probe failed");
  return port;
}

function baseConfig(overrides: Partial<AppConfig> = {}): AppConfig {
  return {
    tokenFailureBlockMs: 3_600_000,
    rugTokenBlockMs: 604_800_000,
    stablecoinMints: new Set<string>(),
    walletPrivateKey: "",
    heliusApiKey: "",
    solanaRpcUrl: "",
    solanaRpcFallbackUrl: "",
    paperTrading: true,
    ...AUTONOMOUS_TOKEN_CONFIG_DEFAULTS,
    rpcMinIntervalMs: 250,
    churnMaxEntriesPerPoolPerDay: 4,
    feeCaptureHarvestCostUsd: 0.01,
    runnerSwapCostPct: 0.005,
    harvestTxCostUsdEst: 0.001,
    harvestMinNetUsd: 0.02,
    marketScanMinTvlUsd: 50_000,
    marketScanMinTurnover: 0.02,
    marketScanMaxTurnover: 50,
    marketScanMinFeeApr: 100,
    marketScanMajorMinFeeApr: 200,
    marketScanMinHolders: 1000,
    marketScanMinPoolAgeHours: 24,
    marketScanMinBinStep: 2,
    marketScanMaxBinStep: 200,
    marketScanMaxPoolsPerPair: 2,
    harvestMaxCostPct: 0.15,
    feeCaptureConversionCostPct: 0.05,
    rugExitLossPct: 0.5,
    depegAbsoluteUsd: 0.02,
    depegRelativePct: 0.02,
    liquidityDrainPct: 0.9,
    entrySizeFloorUsd: 10,
    minReentryCooldownMs: 7_200_000,
    fallenAngelMinTvlUsd: 50_000,
    liquidityDrainLookbackSnapshots: 12,
    maxPositionAgeMs: 604_800_000,
    feeStarvationAgeMs: 259_200_000,
    scanIntervalMs: 600_000,
    minPoolTvlUsd: 50_000,
    minFeeIlRatio: 1.2,
    tvlDropExitPct: 0.3,
    volumeAuthThreshold: 0.7,
    entryVolumeAuthMin: 0.85,
    minRebalanceIntervalMs: 86_400_000,
    minRebalanceNetBenefitUsd: 10,
    confidenceThreshold: 0.65,
    paperPortfolioUsd: 10_000,
    minBinUtilization: 0.3,
    maxRebalanceRangeBins: 50,
    watchlistPools: [],
    stopLossPct: 0.15,
    trailingStopPct: 0.1,
    trailingStopConfirmCycles: 2,
    oorGracePeriodCycles: 3,
    feeClaimIntervalMs: 86_400_000,
    enablePoolDiscovery: false,
    discoveryMinTvlUsd: 100_000,
    discoveryMinFeeRatio: 1.5,
    deployerBlacklistPath: "",
    tokenBlacklistPath: "",
    sqliteDbPath: "",
    enableSnapshotCapture: false,
    autoUpdate: true,
    updateCheckIntervalMs: 21_600_000,
    updateChannel: "stable",
    updateGithubRepo: "",
    forceUpdateEnabled: false,
    forceUpdateAfterDays: 14,
    githubToken: "",
    feedbackOptOut: false,
    paperModeExitLive: false,
    meteoraPoolsUrl: "",
    meteoraDatapiBaseUrl: "",
    rebalanceGasCostSol: 0.01,
    solPriceUsd: 150,
    gasAwareMinDaysOfFeesPaidAhead: 3,
    volatilityExitStddev: 5,
    volatilityLookbackSnapshots: 12,
    volatilityWideHalfWidthBins: 50,
    entryRangeHalfWidthBins: 0,
    volatilityAdaptiveRanges: false,
    minRangeHalfWidthPct: 0,
    autoCompoundFees: false,
    minCompoundFeesUsd: 0.5,
    compoundGasBufferUsd: 0.05,
    oorRecoveryLookbackCycles: 10,
    oorRecoveryHoldThreshold: 0.6,
    oorRecoveryForceRebalanceThreshold: 0.2,
    maxPerPoolAllocationPct: 0.4,
    maxOpenPositions: 3,
    maxPositionsPerPool: 2,
    maxEntrySizeUsd: 500,
    paperValidationMinDays: 7,
    paperValidationEnforce: false,
    agentHttpPort: 0,
    agentProposalMode: "autonomous",
    agentProposalMaxQueueSize: 50,
    agentProposalStaleMs: 300_000,
    agentProposalMaxPositionSizePct: 0.4,
    agentProposalMinConfidence: 0.65,
    oorCooldownMs: 4 * 60 * 60 * 1000,
    repeatOorCooldownMs: 12 * 60 * 60 * 1000,
    maxOorCooldownExits: 3,
    feeDensityCooldowns: true,
    feeDensityCooldownMinMs: 60 * 60 * 1000,
    feeDensityHighPct: 0.005,
    feeDensityLowPct: 0.0005,
    evolutionInterval: 5,
    evolutionMaxChangePct: 0.2,
    signalWeightWindowDays: 60,
    signalWeightMinOutcomes: 10,
    signalWeightBoostFactor: 1.05,
    signalWeightDecayFactor: 0.95,
    signalWeightFloor: 0.3,
    signalWeightCeiling: 2.5,
    weightedEntryScoreThreshold: 1.8,
    autoSwapEntry: false,
    entryStrategyType: "spot",
    farmRewardsEnabled: true,
    snapshotRetentionDays: 14,
    alertsEnabled: true,
    alertCooldownMinutes: 120,
    alertFeeMilestoneUsd: 10,
    ...overrides,
  };
}

function snapshot(overrides: Partial<PrismStateSnapshot> = {}): PrismStateSnapshot {
  return {
    programStartTime: Date.now(),
    scanCount: 3,
    lastCycleAt: Date.now(),
    portfolio: {
      totalValueUsd: 1_000,
      unrealizedPnlUsd: 5,
      realizedPnlUsd: 7.5,
      openPositions: 2,
      maxPositions: 3,
      walletBalanceUsd: 845,
    },
    positions: [],
    recentDecisions: [],
    agentPolicy: {
      mode: "autonomous",
      proposalsQueued: 0,
      lastProposalAt: null,
      hardCaps: {
        maxPositionSizePct: 0.4,
        maxRebalanceRangeBins: 50,
        minProposalConfidence: 0.65,
        proposalStaleMs: 300_000,
      },
    },
    pendingProposals: [],
    ...overrides,
  };
}

function mockState(value: PrismStateSnapshot = snapshot()): AgentStateApi {
  return {
    getSnapshot: () => Effect.succeed(value),
    updateSnapshot: () => Effect.void,
    setAgentPolicy: () => Effect.void,
  };
}

function readModel(overrides: Partial<HarnessReadModel> = {}): HarnessReadModel {
  const now = Date.now();
  const model: HarnessReadModel = {
    ok: true,
    instanceId: "paper:primary:test",
    paperTrading: true,
    running: true,
    stale: false,
    dbPath: "/home/prism-secret/prism.db",
    timestamp: new Date(now).toISOString(),
    proposals: { mode: "autonomous", pending: 0, approved: 0, pendingSummary: [] },
    portfolio: {
      totalDepositedUsd: 150,
      totalCurrentValueUsd: 155,
      totalUnrealizedPnlUsd: 5,
      totalUnrealizedPnlPct: 3.33,
      totalFeesClaimedUsd: 2,
      totalRewardsClaimedUsd: 0,
      positionCount: 2,
      walletBalanceUsd: 845,
      totalEquityUsd: 1_000,
      walletKnown: true,
      totalRealizedPnlSol: 0.05,
      realizedPnlUsd: 7.5,
      netIfClosedUsd: 12.5,
    },
    capitalEfficiency: {
      deployedUsd: 155,
      idleCashUsd: 845,
      totalEquityUsd: 1_000,
      deploymentPct: 15.5,
      slotsUsed: 2,
      slotsMax: 3,
      slotUtilizationPct: 66.67,
      largestPositionSharePct: 11,
    },
    solEquity: {
      priceUsd: 150,
      equitySol: 6.67,
      baselineDay: new Date(now).toISOString().slice(0, 10),
      baselineSol: 6.7,
      dailyDrawdownPctSol: 0.4,
      gateEnabled: false,
      maxDailyDrawdownPctSol: 0,
    },
    paperFidelity: {
      isParity: false,
      mode: "idealized-sandbox",
      banner: "Paper fidelity: idealized sandbox",
    },
    positions: [
      {
        poolAddress: "PoolLaunch111111111111111111111111111111",
        poolName: "SOL/USDC",
        tokenXSymbol: "SOL",
        tokenYSymbol: "USDC",
        lane: "launch",
        positionId: "paper-launch-1",
        positionPubKey: null,
        closePendingVerificationAt: null,
        pendingClose: false,
        depositedUsd: 100,
        currentValueUsd: 110,
        unrealizedPnlUsd: 10,
        unrealizedPnlPct: 10,
        entryPriceUsd: 150,
        feesClaimedUsd: 2,
        rewardsClaimedUsd: 0,
        hodlValueUsd: 108,
        ilVsHodlUsd: -2,
        timeInRangePct: 95,
        feeAprPct: 120,
        activeBinId: 100,
        lowerBinId: 90,
        upperBinId: 110,
        timestamp: now - 90 * 60_000,
        outOfRangeSince: null,
        age: "1h 30m",
      },
      {
        poolAddress: "PoolNormal2222222222222222222222222222222",
        poolName: "BONK/SOL",
        tokenXSymbol: "BONK",
        tokenYSymbol: "SOL",
        lane: "normal",
        positionId: "paper-normal-2",
        positionPubKey: null,
        closePendingVerificationAt: null,
        pendingClose: false,
        depositedUsd: 50,
        currentValueUsd: 45,
        unrealizedPnlUsd: -5,
        unrealizedPnlPct: -10,
        entryPriceUsd: 0.00002,
        feesClaimedUsd: 1,
        rewardsClaimedUsd: 0,
        hodlValueUsd: 47,
        ilVsHodlUsd: 2,
        timeInRangePct: 60,
        feeAprPct: 40,
        activeBinId: 50,
        lowerBinId: 60,
        upperBinId: 70,
        timestamp: now - 30 * 60_000,
        outOfRangeSince: now - 5 * 60_000,
        age: "30m",
      },
    ],
    recentDecisions: [
      {
        timestamp: new Date(now).toISOString(),
        cycleId: "cycle-1",
        action: "ENTER",
        pool: "PoolNormal2222222222222222222222222222222",
        poolAddress: "PoolNormal2222222222222222222222222222222",
        confidence: 0.8,
        reasoning: "[fee-il-gate] fees 0.4 < 1.2 required — entry blocked",
        executed: false,
        paperTrading: true,
        positionId: null,
        error: null,
        ruleIds: ["fee-il"],
      },
    ],
    diagnostics: [],
    safetyPause: null,
    safetyPauseReadFailed: false,
    positionsReadFailed: false,
    walletAddressError: null,
    settlements: {
      pendingCount: 0,
      pendingNotionalUsd: 0,
      pendingUnpricedCount: 0,
      totalCount: 0,
      readFailed: false,
    },
    lastCycle: {
      timestamp: new Date(now).toISOString(),
      timestampMs: now,
      budgetSkipped: 0,
      rpc429s: 0,
      rpcFailovers: 0,
      rpcBudgetExhausted: 0,
      rpcDegraded: false,
      stale: false,
      staleAfterMs: 1_200_000,
      scanCount: 7,
      source: "heartbeat",
    },
    marketStage: null,
    managedPools: [],
    autonomous: {
      mode: "off",
      walletAddress: null,
      agentInstanceId: "primary",
      candidates: [],
      operations: [],
      settlements: [],
      safetyPause: null,
    },
    realizedPnlUsd: 7.5,
    netIfClosedUsd: 12.5,
    currentEpochRegression: NO_EPOCH_REGRESSION,
  };
  return { ...model, ...overrides };
}

async function withServer<T>(
  model: HarnessReadModel,
  fn: (base: string) => Promise<T>,
): Promise<T> {
  const port = ephemeralPort();
  const server = new HttpStatusServer(baseConfig({ agentHttpPort: port }), mockState(), {
    readModel: () => Effect.succeed(model),
  });
  await Effect.runPromise(server.start());
  try {
    return await fn(`http://127.0.0.1:${port}`);
  } finally {
    await Effect.runPromise(server.stop());
  }
}

async function fetchJson(base: string, path: string, init?: RequestInit): Promise<Response> {
  return fetch(`${base}${path}`, init);
}

function fillSubscribers(): Array<() => void> {
  const unsubscribers: Array<() => void> = [];
  for (;;) {
    const unsubscribe = subscribeCompanionEvents(() => {});
    if (unsubscribe === null) return unsubscribers;
    unsubscribers.push(unsubscribe);
  }
}

async function waitForFreeSubscribers(expected: number, timeoutMs = 2_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const unsubscribers = fillSubscribers();
    const freed = unsubscribers.length + 1; // +1 probes the null boundary
    for (const unsubscribe of unsubscribers) unsubscribe();
    if (freed >= expected + 1) return;
    if (Date.now() > deadline) {
      throw new Error(
        `subscriber slot was not released: expected ${expected}, observed ${unsubscribers.length}`,
      );
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

interface SseClient {
  readonly response: Response;
  readonly buffer: () => string;
  readonly waitFor: (needle: string, timeoutMs?: number) => Promise<string>;
  readonly cancel: () => Promise<void>;
}

interface SummaryBody {
  schemaVersion: number;
  version: string;
  paperTrading: boolean;
  running: boolean;
  healthy: boolean;
  dbReadable: boolean;
  positionsReadFailed: boolean;
  safetyPause: null | {
    active: boolean;
    reason: string;
    triggeredAt: string;
    resolvedAt: string | null;
  };
  walletUsd: number | null;
  deployedUsd: number;
  equityUsd: number;
  realizedPnlUsd: number;
  realizedPnlSol: number | null;
  openCount: number;
  maxOpenPositions: number;
}

interface PositionItemBody {
  positionId: string;
  poolAddress: string;
  pair: string;
  lane: string;
  inRange: boolean | null;
  oorSide: "above" | "below" | null;
  openedAt: string | null;
  ageMinutes: number | null;
  entryUsd: number;
  currentUsd: number;
  accruedFeesUsd: number;
  unrealizedPnlUsd: number;
  unrealizedPnlPct: number;
  lowerBinId: number | null;
  upperBinId: number | null;
  activeBinId: number | null;
}

interface PositionsBody {
  schemaVersion: number;
  dbReadable: boolean;
  positionsReadFailed: boolean;
  count: number;
  totalValueUsd: number;
  totalUnrealizedPnlUsd: number;
  totalAccruedFeesUsd: number;
  positions: PositionItemBody[];
}

interface ScanLatestBody {
  schemaVersion: number;
  lastCycleAt: string | null;
  slots: {
    open: number;
    max: number;
    byLane: Record<"normal" | "hot-window" | "launch" | "fallen-angel", number>;
  };
  pools: Array<{
    poolAddress: string;
    action: string;
    confidence: number;
    executed: boolean;
    cycleId: string;
    timestamp: string;
    reasoning: string;
    gates: string[];
    ruleIds: string[];
    error: string | null;
  }>;
}

interface HealthBody {
  healthy: boolean;
  dbReadable: boolean;
  positionsReadFailed: boolean;
}

interface StatusBody {
  portfolio: { totalValueUsd: number; openPositions: number };
  scanCount: number;
  positions: Array<{ poolAddress: string; poolName: string }>;
}

interface SseErrorBody {
  code?: string;
}

async function openSse(
  base: string,
  options: { readonly lastEventId?: number; readonly signal?: AbortSignal } = {},
): Promise<SseClient> {
  const headers = new Headers({ Accept: "text/event-stream" });
  if (options.lastEventId !== undefined) headers.set("Last-Event-ID", String(options.lastEventId));
  const init: RequestInit = { headers };
  if (options.signal !== undefined) init.signal = options.signal;
  const response = await fetch(`${base}/v1/events/stream`, init);
  const reader = response.body?.getReader();
  if (reader === undefined) throw new Error("SSE response has no body");
  const decoder = new TextDecoder();
  let text = "";
  const waitFor = async (needle: string, timeoutMs = 2_000): Promise<string> => {
    const deadline = Date.now() + timeoutMs;
    while (!text.includes(needle)) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        throw new Error(`timed out waiting for ${JSON.stringify(needle)}; got ${text}`);
      }
      let timer: ReturnType<typeof setTimeout> | undefined;
      const read = reader.read();
      const timeout = new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new Error(`timed out reading SSE for ${JSON.stringify(needle)}`)),
          remaining,
        );
      });
      let chunk: Awaited<typeof read>;
      try {
        chunk = await Promise.race([read, timeout]);
      } finally {
        if (timer !== undefined) clearTimeout(timer);
      }
      if (chunk.done) throw new Error(`SSE closed before ${JSON.stringify(needle)}; got ${text}`);
      text += decoder.decode(chunk.value, { stream: true });
    }
    return text;
  };
  return {
    response,
    buffer: () => text,
    waitFor,
    cancel: async () => {
      await reader.cancel().catch(() => {});
    },
  };
}

function sseDataPayloads(buffer: string): CompanionEvent[] {
  return buffer
    .split("\n\n")
    .filter((frame) => frame.includes("event: "))
    .map((frame) => {
      const data = frame.split("\n").find((line) => line.startsWith("data: "));
      if (data === undefined) throw new Error(`missing data line in SSE frame: ${frame}`);
      // SAFETY: the SSE handler serializes CompanionEvent payloads with JSON.stringify; this parses our own frame back into that contract.
      return JSON.parse(data.slice("data: ".length)) as CompanionEvent;
    });
}

describe("Companion v1 API and SSE", () => {
  it("serializes SSE frames with the versioned envelope and isolates throwing subscribers", () => {
    const event = emitCompanionEvent("scan.completed", { scanned: 3 });
    const frame = formatSseEvent(event);
    expect(frame).toContain(`id: ${event.id}\n`);
    expect(frame).toContain("event: scan.completed\n");
    expect(frame.endsWith("\n\n")).toBe(true);
    expect(event.schemaVersion).toBe(COMPANION_EVENT_SCHEMA_VERSION);
    expect(event.timestamp).toMatch(/^\d{4}-\d{2}-\d{2}T/);

    const seen: CompanionEvent[] = [];
    const unsubscribeThrowing = subscribeCompanionEvents(() => {
      throw new Error("boom");
    });
    const unsubscribeRecording = subscribeCompanionEvents((value) => {
      seen.push(value);
    });
    expect(unsubscribeThrowing).not.toBeNull();
    expect(unsubscribeRecording).not.toBeNull();
    try {
      expect(() => emitCompanionEvent("position.oor", { positionId: "isolated" })).not.toThrow();
      expect(seen.some((value) => value.payload.positionId === "isolated")).toBe(true);
    } finally {
      unsubscribeThrowing!();
      unsubscribeRecording!();
    }
  });

  it("emits safety-pause transitions once per edge", () => {
    const triggeredAt = Date.now() - 60_000;
    const resolvedAt = triggeredAt + 30_000;
    const transitions = (type: string) =>
      companionEventsAfter(0).filter((event) => event.type === type);

    emitSafetyPauseTransition({ reason: "daily_drawdown", triggeredAt, resolvedAt: null });
    expect(transitions("safety_pause.triggered")).toHaveLength(1);
    // A latched pause re-observed every cycle is not re-emitted.
    emitSafetyPauseTransition({ reason: "daily_drawdown", triggeredAt, resolvedAt: null });
    expect(transitions("safety_pause.triggered")).toHaveLength(1);

    emitSafetyPauseTransition({ reason: "daily_drawdown", triggeredAt, resolvedAt });
    const resolved = transitions("safety_pause.resolved");
    expect(resolved).toHaveLength(1);
    expect(resolved[0]!.payload.resolvedAt).toBe(new Date(resolvedAt).toISOString());
    // The same resolved latch observed again is not re-emitted.
    emitSafetyPauseTransition({ reason: "daily_drawdown", triggeredAt, resolvedAt });
    expect(transitions("safety_pause.resolved")).toHaveLength(1);
  });

  it("returns the versioned summary envelope", async () => {
    await withServer(readModel(), async (base) => {
      const response = await fetchJson(base, "/v1/summary");
      expect(response.status).toBe(200);
      // SAFETY: the server builds this body from the frozen v1SummaryResponse contract asserted field-by-field below.
      const body = (await response.json()) as SummaryBody;
      expect(body.schemaVersion).toBe(COMPANION_EVENT_SCHEMA_VERSION);
      expect(body.paperTrading).toBe(true);
      expect(body.running).toBe(true);
      expect(body.healthy).toBe(true);
      expect(body.dbReadable).toBe(true);
      expect(body.positionsReadFailed).toBe(false);
      expect(body.walletUsd).toBe(845);
      expect(body.deployedUsd).toBe(155);
      expect(body.equityUsd).toBe(1_000);
      expect(body.realizedPnlUsd).toBe(7.5);
      expect(body.realizedPnlSol).toBe(0.05);
      expect(body.openCount).toBe(2);
      expect(body.maxOpenPositions).toBe(3);
      expect(body.safetyPause).toBeNull();
      expect(body.version.length).toBeGreaterThan(0);
    });
  });

  it("returns bot-ready positions with lane, range, and totals", async () => {
    await withServer(readModel(), async (base) => {
      const response = await fetchJson(base, "/v1/positions");
      expect(response.status).toBe(200);
      // SAFETY: the server builds this body from the frozen v1PositionsResponse contract; item fields are asserted below.
      const body = (await response.json()) as PositionsBody;
      expect(body.schemaVersion).toBe(COMPANION_EVENT_SCHEMA_VERSION);
      expect(body.dbReadable).toBe(true);
      expect(body.positionsReadFailed).toBe(false);
      expect(body.count).toBe(2);
      expect(body.totalValueUsd).toBe(155);
      expect(body.totalUnrealizedPnlUsd).toBe(5);
      expect(body.totalAccruedFeesUsd).toBe(3);

      const launch = body.positions.find((position) => position.positionId === "paper-launch-1");
      expect(launch).toBeDefined();
      expect(launch).toMatchObject({
        pair: "SOL/USDC",
        lane: "launch",
        inRange: true,
        oorSide: null,
        activeBinId: 100,
        lowerBinId: 90,
        upperBinId: 110,
        entryUsd: 100,
        currentUsd: 110,
        accruedFeesUsd: 2,
        unrealizedPnlUsd: 10,
        unrealizedPnlPct: 10,
      });
      expect(launch!.openedAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);
      expect(launch!.ageMinutes).toBe(90);

      const normal = body.positions.find((position) => position.positionId === "paper-normal-2");
      expect(normal).toMatchObject({
        pair: "BONK/SOL",
        lane: "normal",
        inRange: false,
        oorSide: "below",
      });
    });
  });

  it("summarizes the latest scanned pools with structured gate tags", async () => {
    await withServer(readModel(), async (base) => {
      const response = await fetchJson(base, "/v1/scan/latest");
      expect(response.status).toBe(200);
      // SAFETY: the server builds this body from the frozen v1ScanLatestResponse contract; the gate/pool fields are asserted below.
      const body = (await response.json()) as ScanLatestBody;
      expect(body.schemaVersion).toBe(COMPANION_EVENT_SCHEMA_VERSION);
      expect(body.lastCycleAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);
      expect(body.slots).toEqual({
        open: 2,
        max: 3,
        byLane: { normal: 1, "hot-window": 0, launch: 1, "fallen-angel": 0 },
      });
      expect(body.pools).toHaveLength(1);
      expect(body.pools[0]).toMatchObject({
        action: "ENTER",
        poolAddress: "PoolNormal2222222222222222222222222222222",
      });
      expect(body.pools[0]!.gates).toContain("fee-il-gate");
      expect(body.pools[0]!.reasoning).toContain("[fee-il-gate]");
    });
  });

  it("keeps ledger-read failure honest instead of reporting a flat book", async () => {
    await withServer(
      readModel({
        positionsReadFailed: true,
        positions: [],
        portfolio: {
          ...readModel().portfolio,
          positionCount: 0,
          totalCurrentValueUsd: 0,
          totalUnrealizedPnlUsd: 0,
        },
      }),
      async (base) => {
        // SAFETY: the server builds this body from the frozen v1SummaryResponse contract; the read-failure flags are asserted below.
        const summary = (await (await fetchJson(base, "/v1/summary")).json()) as SummaryBody;
        expect(summary.dbReadable).toBe(false);
        expect(summary.positionsReadFailed).toBe(true);
        expect(summary.healthy).toBe(false);
        expect(summary.openCount).toBe(0);

        // SAFETY: the server builds this body from the frozen v1PositionsResponse contract; the read-failure flags are asserted below.
        const positions = (await (await fetchJson(base, "/v1/positions")).json()) as PositionsBody;
        expect(positions.dbReadable).toBe(false);
        expect(positions.positionsReadFailed).toBe(true);
        expect(positions.count).toBe(0);
      },
    );
  });

  it("rejects writes with 405 and allows HEAD only for non-stream reads", async () => {
    await withServer(readModel(), async (base) => {
      for (const path of ["/v1/summary", "/v1/positions", "/v1/scan/latest", "/v1/events/stream"]) {
        for (const method of ["POST", "PUT", "DELETE"]) {
          const response = await fetchJson(base, path, { method });
          expect(response.status, `${method} ${path}`).toBe(405);
        }
      }
      const head = await fetchJson(base, "/v1/summary", { method: "HEAD" });
      expect(head.status).toBe(200);
      expect(await head.text()).toBe("");
      const headStream = await fetchJson(base, "/v1/events/stream", { method: "HEAD" });
      expect(headStream.status).toBe(405);
    });
  });

  it("never leaks configured secrets, wallet keys, RPC URLs, or DB paths", async () => {
    const heliusMarker = ["test", "helius", "val", "0001"].join("-");
    const walletMarker = ["test", "wallet", "val", "0002"].join("-");
    const rpcMarker = `https://rpc.example.invalid/?api-key=${["companion", "probe"].join("-")}`;
    const previousHelius = process.env.HELIUS_API_KEY;
    process.env.HELIUS_API_KEY = heliusMarker;
    const model = readModel({
      recentDecisions: [
        {
          ...readModel().recentDecisions[0]!,
          reasoning: `[fee-il-gate] failing because ${heliusMarker} and ${rpcMarker}`,
          error: `rpc error: ${rpcMarker}`,
        },
      ],
    });
    try {
      await withServer(model, async (base) => {
        for (const path of ["/v1/summary", "/v1/positions", "/v1/scan/latest"]) {
          const text = await (await fetchJson(base, path)).text();
          for (const secret of [
            heliusMarker,
            walletMarker,
            rpcMarker,
            "/home/prism-secret",
            ".env",
            "prism.db",
            "walletPrivateKey",
            "sqliteDbPath",
          ]) {
            expect(text, `${path} leaked ${secret}`).not.toContain(secret);
          }
        }
      });
    } finally {
      if (previousHelius === undefined) delete process.env.HELIUS_API_KEY;
      else process.env.HELIUS_API_KEY = previousHelius;
    }
  });

  it("keeps the legacy /health and /status endpoints backward-compatible", async () => {
    await withServer(readModel(), async (base) => {
      const health = await fetchJson(base, "/health");
      expect(health.status).toBe(200);
      // SAFETY: the server builds this body from the frozen /health envelope contract; the assertions below read only those fields.
      const healthBody = (await health.json()) as HealthBody;
      expect(healthBody.healthy).toBe(true);
      expect(healthBody.dbReadable).toBe(true);
      expect(healthBody.positionsReadFailed).toBe(false);

      const status = await fetchJson(base, "/status");
      expect(status.status).toBe(200);
      // SAFETY: the server builds this body from the frozen /status envelope contract; the assertions below read only those fields.
      const statusBody = (await status.json()) as StatusBody;
      expect(statusBody.portfolio.totalValueUsd).toBe(1_000);
      expect(statusBody.portfolio.openPositions).toBe(2);
      expect(statusBody.scanCount).toBe(3);
      expect(statusBody.positions[0]!.poolName).toBe("SOL/USDC");
    });
  });

  it("streams live SSE events with the required headers", async () => {
    await withServer(readModel(), async (base) => {
      const client = await openSse(base);
      try {
        expect(client.response.status).toBe(200);
        expect(client.response.headers.get("content-type")).toContain("text/event-stream");
        expect(client.response.headers.get("cache-control")).toContain("no-cache");
        await client.waitFor(": connected\n\n");
        const event = emitCompanionEvent("position.opened", {
          positionId: "sse-live-1",
          poolAddress: "PoolSSE",
          pair: "SOL/USDC",
          lane: "normal",
        });
        await client.waitFor(`event: position.opened`);
        const frames = sseDataPayloads(client.buffer());
        const delivered = frames.find((frame) => frame.id === event.id);
        expect(delivered).toBeDefined();
        expect(delivered!.payload.positionId).toBe("sse-live-1");
        expect(delivered!.schemaVersion).toBe(COMPANION_EVENT_SCHEMA_VERSION);
      } finally {
        await client.cancel();
      }
    });
  });

  it("replays only missed ring-buffer events for Last-Event-ID", async () => {
    await withServer(readModel(), async (base) => {
      const first = emitCompanionEvent("position.closed", { positionId: "replay-1" });
      const second = emitCompanionEvent("position.closed", { positionId: "replay-2" });
      const client = await openSse(base, { lastEventId: first.id - 1 });
      try {
        await client.waitFor(": connected\n\n");
        await client.waitFor(`id: ${second.id}\n`);
        const frames = sseDataPayloads(client.buffer());
        expect(frames.map((frame) => frame.id)).toEqual([first.id, second.id]);
      } finally {
        await client.cancel();
      }
    });
  });

  it("answers 503 when the SSE client cap is reached, then recovers", async () => {
    await withServer(readModel(), async (base) => {
      const subscribers = fillSubscribers();
      expect(subscribers).toHaveLength(COMPANION_EVENT_MAX_CLIENTS);
      try {
        const rejected = await fetchJson(base, "/v1/events/stream", {
          headers: { Accept: "text/event-stream" },
        });
        expect(rejected.status).toBe(503);
        // SAFETY: the server builds this 503 body from the shared JSON error envelope; the code field is asserted below.
        const body = (await rejected.json()) as SseErrorBody;
        expect(body.code).toBe("sse_capacity_exceeded");
      } finally {
        for (const unsubscribe of subscribers) unsubscribe();
      }
      const accepted = await openSse(base);
      try {
        await accepted.waitFor(": connected\n\n");
      } finally {
        await accepted.cancel();
      }
    });
  });

  it("releases the bus slot when a client disconnects", async () => {
    await withServer(readModel(), async (base) => {
      const controller = new AbortController();
      const client = await openSse(base, { signal: controller.signal });
      await client.waitFor(": connected\n\n");
      controller.abort();
      await client.cancel();
      await waitForFreeSubscribers(COMPANION_EVENT_MAX_CLIENTS);
    });
  });

  it("releases every SSE subscription on server shutdown", async () => {
    const port = ephemeralPort();
    const server = new HttpStatusServer(baseConfig({ agentHttpPort: port }), mockState(), {
      readModel: () => Effect.succeed(readModel()),
    });
    await Effect.runPromise(server.start());
    const client = await openSse(`http://127.0.0.1:${port}`);
    await client.waitFor(": connected\n\n");
    await Effect.runPromise(server.stop());
    await client.cancel();
    await waitForFreeSubscribers(COMPANION_EVENT_MAX_CLIENTS);
  });

  it("does not let a slow client block the emitter or other clients", async () => {
    await withServer(readModel(), async (base) => {
      const slow = await openSse(base);
      const fast = await openSse(base);
      try {
        await slow.waitFor(": connected\n\n");
        await fast.waitFor(": connected\n\n");
        const startedAt = Date.now();
        let lastId = 0;
        for (let index = 0; index < 20; index += 1) {
          lastId = emitCompanionEvent("scan.completed", { scanned: index }).id;
        }
        // Emission is synchronous and bounded: it must not wait on the
        // non-reading slow client's socket.
        expect(Date.now() - startedAt).toBeLessThan(1_000);
        await fast.waitFor(`id: ${lastId}\n`);
        expect(sseDataPayloads(fast.buffer()).some((event) => event.id === lastId)).toBe(true);
      } finally {
        await slow.cancel();
        await fast.cancel();
      }
    });
  });

  it("bounds the replay ring instead of retaining unbounded history", () => {
    const oldest = companionEventsAfter(-1);
    const initialId = oldest.length > 0 ? oldest[0]!.id : 1;
    for (let index = 0; index < 60; index += 1) {
      emitCompanionEvent("scan.completed", { scanned: index });
    }
    const retained = companionEventsAfter(0);
    expect(retained.length).toBeLessThanOrEqual(50);
    const lastId = retained[retained.length - 1]!.id;
    expect(companionEventsAfter(lastId)).toHaveLength(0);
    expect(companionEventsAfter(lastId - 1).map((event) => event.id)).toEqual([lastId]);
    expect(lastId).toBeGreaterThan(initialId);
  });
});
