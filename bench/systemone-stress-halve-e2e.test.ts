// oxlint-disable anti-slop/no-shape-in-symbol-names -- contract fixes deposit_shape_clear.
/**
 * System One stress-halve PROGRAM wiring E2E.
 *
 * Catches: the paper-only soft gate being wired to the wrong lane/mode, not
 * carried into the executed decision/ledger, or halving on an unusable
 * judgment (fail-open contract). Exercises the full scan loop, not the pure
 * helper, asserting the executed ENTER's audited reasoning and the persisted
 * position's deposited basis.
 */
import { describe, expect, it, vi, afterEach, beforeEach } from "vitest";
import { Effect } from "effect";
import { program } from "../engine/program.js";
import { SOL_MINT, USDC_MINT } from "../engine/constants.js";
import {
  AuditService,
  DbService,
  type AdapterApi,
  type DecisionRecord,
  type DiscoveredPool,
  type MeteoraDatapiApi,
} from "../engine/services.js";
import type { JsonValue } from "../engine/services.js";
import type { PositionRecord } from "../engine/db-service.js";
import type { AppConfig } from "../engine/config-service.js";
import {
  resetSystemOneGateForTest,
  resetSystemOneVerdictCacheForTest,
} from "../engine/systemone-gate.js";
import {
  isolateSystemOneEnv,
  makeAdapter,
  makeDatapiStats,
  makePool,
  makeTestLayer,
  asOwner,
} from "./helpers.js";

// Unique addresses per scenario: the System One verdict cache is process-wide
// and keyed by pool address, so sharing one address would leak a prior
// scenario's verdict into the next test.
function poolId(tag: string): string {
  return `Stress${tag}Pool1111111111111111111111111111111`.slice(0, 44);
}

interface CycleOutcome {
  readonly decisions: ReadonlyArray<DecisionRecord>;
  readonly positions: ReadonlyArray<PositionRecord>;
}

function workersAiResponse(stress: number | null, ok = true): Response {
  return new Response(
    JSON.stringify({
      success: ok,
      result: {
        model: "clef-2",
        answers: {
          deposit_pick: { type: "choice", choice: "curve", confidence: 0.9 },
          deposit_shape_clear: { type: "noul", noul: 0.8 },
          toxic_flow: { type: "noul", noul: 0.05 },
          recovery_hold: { type: "noul", noul: 0.8 },
          oor_mean_revert: { type: "noul", noul: 0.7 },
          drain_risk: { type: "noul", noul: stress },
          wash_manipulation: { type: "noul", noul: 0 },
          spike_exhaustion: { type: "noul", noul: 0 },
          rotation_worth_churn: { type: "noul", noul: 0.2 },
          token_legit_ambiguous: { type: "noul", noul: 0.7 },
          proposal_sanity: { type: "noul", noul: 0.8 },
          alert_severity: { type: "choice", choice: "info" },
        },
      },
    }),
    { status: 200, headers: { "Content-Type": "application/json" } },
  );
}

function batchWorkersAiResponse(prefixes: ReadonlyArray<string>, stress: number): Response {
  const answers: Record<string, JsonValue> = {};
  for (const prefix of prefixes) {
    answers[`${prefix}__deposit_pick`] = { type: "choice", choice: "curve", confidence: 0.9 };
    answers[`${prefix}__deposit_shape_clear`] = { type: "noul", noul: 0.8 };
    answers[`${prefix}__toxic_flow`] = { type: "noul", noul: 0.05 };
    answers[`${prefix}__recovery_hold`] = { type: "noul", noul: 0.8 };
    answers[`${prefix}__oor_mean_revert`] = { type: "noul", noul: 0.7 };
    answers[`${prefix}__drain_risk`] = { type: "noul", noul: stress };
    answers[`${prefix}__wash_manipulation`] = { type: "noul", noul: 0 };
    answers[`${prefix}__spike_exhaustion`] = { type: "noul", noul: 0 };
    answers[`${prefix}__rotation_worth_churn`] = { type: "noul", noul: 0.2 };
    answers[`${prefix}__token_legit_ambiguous`] = { type: "noul", noul: 0.7 };
    answers[`${prefix}__proposal_sanity`] = { type: "noul", noul: 0.8 };
    answers[`${prefix}__alert_severity`] = { type: "choice", choice: "info" };
  }
  return new Response(JSON.stringify({ success: true, result: { model: "clef-2", answers } }), {
    status: 200,
    headers: { "Content-Type": "application/json" },
  });
}

interface RunOptions {
  readonly fetchImpl?: () => Promise<Response>;
  readonly halveEnabled?: boolean;
  readonly threshold?: number;
  readonly paperTrading?: boolean;
  readonly adapterOverrides?: Partial<AdapterApi>;
  readonly extraConfig?: Partial<AppConfig>;
}

async function runPaperPool(
  poolAddress: string,
  opts: RunOptions = {},
): Promise<{ outcome: CycleOutcome; fetchSpy: () => number }> {
  const datapi: MeteoraDatapiApi = {
    getPoolData: () => Effect.succeed(makeDatapiStats({ address: poolAddress })),
  };
  const layer = makeTestLayer({
    adapter: makeAdapter(
      { [poolAddress]: makePool({ address: poolAddress }) },
      opts.adapterOverrides,
    ),
    datapi,
    configOverrides: {
      watchlistPools: [poolAddress],
      paperTrading: opts.paperTrading ?? true,
      paperPortfolioUsd: 10_000,
      systemOneEnabled: true,
      cloudflareAccountId: "acct",
      cloudflareApiToken: "token",
      systemOneStressHalveEnabled: opts.halveEnabled ?? true,
      systemOneStressHalveThreshold: opts.threshold ?? 0.35,
      ...opts.extraConfig,
    },
  });
  let fetchCalls = 0;
  vi.spyOn(globalThis, "fetch").mockImplementation(async () => {
    fetchCalls += 1;
    return opts.fetchImpl ? opts.fetchImpl() : workersAiResponse(0.8);
  });
  const fetchSpy = () => fetchCalls;
  const test = Effect.gen(function* () {
    yield* Effect.raceFirst(program, Effect.sleep(2_000));
    const audit = yield* AuditService;
    const db = yield* DbService;
    const decisions = yield* audit.getRecentDecisions(100);
    const positions = yield* db.getAllPositions();
    return { decisions, positions };
  });
  const outcome = await Effect.runPromise(
    asOwner<Effect.Effect<CycleOutcome, Error, never>>(Effect.provide(test, layer)),
  );
  return { outcome, fetchSpy };
}

function executedEnter(outcome: CycleOutcome, poolAddress: string): DecisionRecord | undefined {
  return outcome.decisions.find(
    (d) => d.poolAddress === poolAddress && d.action === "ENTER" && d.executed,
  );
}

function makeLaunchCandidate(address: string): DiscoveredPool {
  const now = Date.now();
  return {
    address,
    tvlUsd: 300_000,
    volume24hUsd: 900_000,
    fees24hUsd: 2_400,
    apr: 60,
    binStep: 100,
    volume1hUsd: 100_000,
    feeYield1hPct: 5,
    baseFeePct: 2,
    createdAtMs: now - 3_600_000,
    tokenX: SOL_MINT,
    tokenY: USDC_MINT,
    tokenXSymbol: "SOL",
    tokenYSymbol: "USDC",
    tokenXVerified: true,
    tokenYVerified: true,
    tokenXFreezeDisabled: true,
    tokenYFreezeDisabled: true,
  };
}

async function runLaunchPool(
  poolAddress: string,
  stress: number,
): Promise<{ outcome: CycleOutcome; fetchSpy: () => number }> {
  const datapi: MeteoraDatapiApi = {
    getPoolData: () =>
      Effect.succeed(
        makeDatapiStats({
          address: poolAddress,
          tvlUsd: 300_000,
          volume24hUsd: 900_000,
          fees24hUsd: 2_400,
          apr: 60,
          feeTvlRatio1h: 0.05,
        }),
      ),
  };
  const layer = makeTestLayer({
    adapter: makeAdapter(
      {
        [poolAddress]: makePool({
          address: poolAddress,
          binStep: 100,
          tvlUsd: 300_000,
        }),
      },
      { discoverHotPools: () => Effect.succeed([makeLaunchCandidate(poolAddress)]) },
    ),
    datapi,
    configOverrides: {
      watchlistPools: [poolAddress],
      paperTrading: true,
      paperPortfolioUsd: 10_000,
      launchScanEnabled: true,
      launchExecutionEnabled: true,
      systemOneEnabled: true,
      cloudflareAccountId: "acct",
      cloudflareApiToken: "token",
      systemOneStressHalveEnabled: true,
      systemOneStressHalveThreshold: 0.35,
    },
  });
  let fetchCalls = 0;
  vi.spyOn(globalThis, "fetch").mockImplementation(async () => {
    fetchCalls += 1;
    return workersAiResponse(stress);
  });
  const fetchSpy = () => fetchCalls;
  const test = Effect.gen(function* () {
    yield* Effect.raceFirst(program, Effect.sleep(2_000));
    const audit = yield* AuditService;
    const db = yield* DbService;
    const decisions = yield* audit.getRecentDecisions(100);
    const positions = yield* db.getAllPositions();
    return { decisions, positions };
  });
  const outcome = await Effect.runPromise(
    asOwner<Effect.Effect<CycleOutcome, Error, never>>(Effect.provide(test, layer)),
  );
  return { outcome, fetchSpy };
}

let restoreSystemOneEnv: (() => void) | undefined;

beforeEach(() => {
  restoreSystemOneEnv = isolateSystemOneEnv();
});

afterEach(() => {
  restoreSystemOneEnv?.();
  restoreSystemOneEnv = undefined;
  vi.restoreAllMocks();
  resetSystemOneGateForTest();
});

describe("System One stress-halve program wiring", () => {
  it("halves an executed paper normal-lane ENTER and books the halved basis", async () => {
    const pool = poolId("PaperHigh");
    const { outcome, fetchSpy } = await runPaperPool(pool);
    expect(fetchSpy()).toBeGreaterThan(0);
    const enter = executedEnter(outcome, pool);
    expect(enter, "expected executed paper ENTER").toBeDefined();
    expect(enter!.reasoning).toContain("[systemOne-stress-halve stress=0.80]");
    const pos = outcome.positions.find((p) => p.poolAddress === pool);
    expect(pos, "executed paper ENTER must persist a position row").toBeDefined();
    // Default maxEntrySizeUsd=$500 on a $10k paper book: halved to $250.
    expect(pos!.depositedUsd).toBe(250);
    expect(pos!.positionMode ?? "normal").toBe("normal");
  }, 15_000);

  it("does not halve below the stress threshold (control, same fixture)", async () => {
    const pool = poolId("PaperLow");
    const { outcome } = await runPaperPool(pool, {
      fetchImpl: async () => workersAiResponse(0.1),
    });
    const enter = executedEnter(outcome, pool);
    expect(enter).toBeDefined();
    expect(enter!.reasoning).not.toContain("[systemOne-stress-halve");
    expect(outcome.positions.find((p) => p.poolAddress === pool)!.depositedUsd).toBe(500);
  }, 15_000);

  it("disabled-by-default halve (shadow-only System One) executes the full size", async () => {
    const pool = poolId("Disabled");
    const { outcome, fetchSpy } = await runPaperPool(pool, {
      halveEnabled: false,
      fetchImpl: async () => workersAiResponse(0.9),
    });
    expect(fetchSpy()).toBeGreaterThan(0);
    const enter = executedEnter(outcome, pool);
    expect(enter).toBeDefined();
    expect(enter!.reasoning).not.toContain("[systemOne-stress-halve");
    expect(outcome.positions.find((p) => p.poolAddress === pool)!.depositedUsd).toBe(500);
  }, 15_000);

  it("fails open on an unusable judgment (transport failure) and executes full size", async () => {
    const pool = poolId("Transport");
    const { outcome } = await runPaperPool(pool, {
      fetchImpl: async () => {
        throw new Error("Workers AI down");
      },
    });
    const enter = executedEnter(outcome, pool);
    expect(enter).toBeDefined();
    expect(enter!.reasoning).not.toContain("[systemOne-stress-halve");
    expect(outcome.positions.find((p) => p.poolAddress === pool)!.depositedUsd).toBe(500);
  }, 15_000);

  it("fails open on an explicit API error envelope and executes full size", async () => {
    const pool = poolId("ApiError");
    const { outcome } = await runPaperPool(pool, {
      fetchImpl: async () =>
        new Response(JSON.stringify({ success: false, errors: [{ message: "nope" }] }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        }),
    });
    const enter = executedEnter(outcome, pool);
    expect(enter).toBeDefined();
    expect(enter!.reasoning).not.toContain("[systemOne-stress-halve");
    expect(outcome.positions.find((p) => p.poolAddress === pool)!.depositedUsd).toBe(500);
  }, 15_000);

  it("never halves a launch-lane ENTER even with stress above threshold", async () => {
    const highPool = poolId("LaunchHigh");
    const lowPool = poolId("LaunchLow");
    const high = await runLaunchPool(highPool, 0.95);
    const low = await runLaunchPool(lowPool, 0.05);
    expect(
      high.fetchSpy(),
      "System One must actually be consulted for the launch pool",
    ).toBeGreaterThan(0);
    const highEnter = executedEnter(high.outcome, highPool);
    const lowEnter = executedEnter(low.outcome, lowPool);
    expect(highEnter, "expected executed launch ENTER").toBeDefined();
    expect(lowEnter).toBeDefined();
    expect(highEnter!.reasoning).not.toContain("[systemOne-stress-halve");
    const highPos = high.outcome.positions.find((p) => p.poolAddress === highPool);
    const lowPos = low.outcome.positions.find((p) => p.poolAddress === lowPool);
    expect(highPos?.positionMode).toBe("launch");
    expect(highPos!.depositedUsd).toBe(lowPos!.depositedUsd);
  }, 25_000);

  it("batches two uncached eligible pools into one request with shared request identity", async () => {
    resetSystemOneVerdictCacheForTest();
    const poolA = poolId("BatchA");
    const poolB = poolId("BatchB");
    const datapi: MeteoraDatapiApi = {
      getPoolData: (address: string) =>
        Effect.succeed(makeDatapiStats({ address: address || poolA })),
    };
    const layer = makeTestLayer({
      adapter: makeAdapter({
        [poolA]: makePool({ address: poolA }),
        [poolB]: makePool({ address: poolB }),
      }),
      datapi,
      configOverrides: {
        watchlistPools: [poolA, poolB],
        paperTrading: true,
        paperPortfolioUsd: 10_000,
        systemOneEnabled: true,
        cloudflareAccountId: "acct",
        cloudflareApiToken: "token",
        systemOneStressHalveEnabled: false,
      },
    });
    let fetchCalls = 0;
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = input instanceof Request ? input.url : input instanceof URL ? input.href : input;
      if (!url.includes("api.cloudflare.com")) {
        return new Response(JSON.stringify({ message: "not found" }), { status: 404 });
      }
      fetchCalls += 1;
      // SAFETY: System One sends a serialized JSON string body.
      const body = JSON.parse(init?.body as string) as {
        readonly state?: { readonly pools?: { readonly [key: string]: JsonValue } };
      };
      return batchWorkersAiResponse(Object.keys(body.state?.pools ?? {}), 0.8);
    });
    const test = Effect.gen(function* () {
      yield* Effect.raceFirst(program, Effect.sleep(2_000));
      const db = yield* DbService;
      const verdicts = yield* db.getSystemOneVerdicts
        ? db.getSystemOneVerdicts(0)
        : Effect.succeed([]);
      const stats = yield* db.getSystemOneDailyStats
        ? db.getSystemOneDailyStats(0)
        : Effect.succeed({ calls: 0, estimatedSpendUsd: 0 });
      const reservations = yield* db.getSystemOneBudgetReservations
        ? db.getSystemOneBudgetReservations(0)
        : Effect.succeed([]);
      return { verdicts, stats, reservations };
    });
    const outcome = await Effect.runPromise(
      asOwner<
        Effect.Effect<
          {
            verdicts: ReadonlyArray<{
              readonly poolAddress: string;
              readonly fromCache: boolean;
              readonly requestId?: string | null;
              readonly budgetReservedAtMs?: number | null;
            }>;
            stats: { calls: number };
            reservations: ReadonlyArray<{
              readonly requestId: string;
              readonly estimatedCostUsd: number | null;
            }>;
          },
          Error,
          never
        >
      >(Effect.provide(test, layer)),
    );
    expect(fetchCalls).toBe(1);
    const freshVerdicts = outcome.verdicts.filter((verdict) => !verdict.fromCache);
    expect(freshVerdicts).toHaveLength(2);
    expect(new Set(freshVerdicts.map((v) => v.poolAddress))).toEqual(new Set([poolA, poolB]));
    const requestId = freshVerdicts[0]?.requestId;
    expect(requestId).toBeTruthy();
    expect(freshVerdicts.every((v) => v.requestId === requestId)).toBe(true);
    expect(
      freshVerdicts.every(
        (v) => v.budgetReservedAtMs !== null && v.budgetReservedAtMs !== undefined,
      ),
    ).toBe(true);
    expect(outcome.stats.calls).toBe(1);
    // The full request cost is durably reserved for the same request before
    // per-pool verdict rows exist.
    expect(outcome.reservations).toHaveLength(1);
    expect(outcome.reservations[0]?.requestId).toBe(requestId);
    expect(outcome.reservations[0]?.estimatedCostUsd ?? null).not.toBeNull();
  }, 20_000);

  it("never halves a live (paperTrading=false) normal-lane ENTER", async () => {
    const pool = poolId("Live");
    const enterCalls: number[] = [];
    let onChainPositions: Array<{
      poolAddress: string;
      positionPubKey: string;
      lowerBinId: number;
      upperBinId: number;
    }> = [];
    const adapterOverrides: Partial<AdapterApi> = {
      hasWallet: () => true,
      getWalletAddress: () => "WalletStressHalve111111111111111111111111111",
      getWalletHoldings: () => Effect.succeed(new Map()),
      getTokenPrices: () => Effect.succeed({ [SOL_MINT]: 150 }),
      getNativeSolBalance: () => Effect.succeed(2_000_000_000n),
      getPositions: () =>
        Effect.suspend(() =>
          Effect.succeed(
            onChainPositions.map((p) => ({
              id: p.positionPubKey,
              poolAddress: p.poolAddress,
            })),
          ),
        ),
      getAllWalletPositions: () => Effect.suspend(() => Effect.succeed(onChainPositions)),
      enterPosition: (_pool, _lower, _upper, positionSizeUsd) => {
        enterCalls.push(positionSizeUsd);
        onChainPositions = [
          {
            poolAddress: pool,
            positionPubKey: "live-stress-pos",
            lowerBinId: 4980,
            upperBinId: 5020,
          },
        ];
        return Effect.succeed({
          positionPubKey: "live-stress-pos",
          txSignature: "tx-live-stress",
          depositMode: "two-sided" as const,
          amountXUsd: positionSizeUsd / 2,
          amountYUsd: positionSizeUsd / 2,
          entryOverheadUsd: 2.96,
        });
      },
    };
    const { outcome, fetchSpy } = await runPaperPool(pool, {
      paperTrading: false,
      adapterOverrides,
      extraConfig: { autonomousTokenMode: "canary" },
      fetchImpl: async () => workersAiResponse(0.95),
    });
    expect(fetchSpy()).toBeGreaterThan(0);
    const enter = executedEnter(outcome, pool);
    expect(enter).toBeDefined();
    expect(enter!.reasoning).not.toContain("[systemOne-stress-halve");
    expect(enter!.paperTrading).toBe(false);
    expect(enterCalls).toHaveLength(1);
    expect(enterCalls[0]).toBeGreaterThan(0);
    const pos = outcome.positions.find((p) => p.poolAddress === pool);
    expect(pos?.positionPubKey).toBe("live-stress-pos");
    expect(pos!.depositedUsd).toBeCloseTo(enterCalls[0]!, 6);
  }, 25_000);
});
