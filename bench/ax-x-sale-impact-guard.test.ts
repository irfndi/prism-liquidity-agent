import { describe, expect, it } from "vitest";
import * as Effect from "effect/Effect";
import {
  processSettlementJobs,
  settlementQuoteShortfallPct,
  type SettlementProcessorInput,
} from "../engine/autonomous-runtime.js";
import { settlementLegsFixedUsd } from "../engine/autonomous/settlement-execution.js";
import { evaluateShortfallBlocksKernel } from "../engine/cycle/blood-exit-pipeline.js";
import { ensureFakeShortfallBloodBinary } from "./fake-shortfall-blood-worker.js";
import { SOL_MINT } from "../engine/constants.js";
import { isHotLossReentryBlocked } from "../engine/hot-window.js";
import { program } from "../engine/program.js";
import { AuditService, DbService, type AdapterApi } from "../engine/services.js";
import type { SettlementJobRecord } from "../engine/types.js";
import {
  asOwner,
  makeAdapter,
  makeDatapiStats,
  makeDb,
  makePool,
  makePosition,
  makeTestLayer,
  runProgramCycle,
} from "./helpers.js";

ensureFakeShortfallBloodBinary();

interface ShortfallGuardInput {
  readonly amountAtomic: bigint;
  readonly decimals: number;
  readonly inputPriceUsd: number;
  readonly outAmountAtomic: bigint;
  readonly solPriceUsd: number;
  readonly maxBps: number;
}

async function shortfallGuardBlocks(input: ShortfallGuardInput): Promise<boolean> {
  const legs = settlementLegsFixedUsd(input);
  return evaluateShortfallBlocksKernel({
    spot: legs.spot,
    quoted: legs.quoted,
    maxBps: input.maxBps,
  });
}

// ─── Settlement impact-guard rig ─────────────────────────────────────────────
// Field case (2026-12-14): a 1000-token ($30 spot) illiquid leg quoted 15.7%
// below spot; the sale submitted the full amount. The rig models Jupiter's
// quote as spot × (1 − shortfall(chunk)) and measures the submitted singles.

const TOKEN = "weights-mint";
const DECIMALS = 6;
const TOKEN_PRICE = 0.03;
const SOL_PRICE = 100;
const FULL = 1_000_000_000n; // 1000 tokens at 6dp

function settlementJob(overrides: Partial<SettlementJobRecord> = {}): SettlementJobRecord {
  return {
    id: "settlement-1",
    walletAddress: "wallet-1",
    agentInstanceId: "primary",
    positionId: "position-1",
    poolAddress: "pool-1",
    tokenMint: TOKEN,
    amountAtomic: FULL.toString(),
    destinationAsset: "SOL",
    status: "pending",
    attempts: 0,
    nextRetryAt: null,
    txSignature: null,
    confirmedOutputAtomic: null,
    outputUsd: null,
    executionCostUsd: null,
    finalizedAt: null,
    realizedPnlUsd: null,
    expiresAt: 100_000_000,
    error: null,
    createdAt: 1,
    updatedAt: 1,
    ...overrides,
  };
}

interface RigOptions {
  readonly shortfall: (chunkAtomic: bigint) => number;
  readonly tokenPrice?: number;
  readonly failAboveAtomic?: bigint;
  readonly failAllQuotes?: boolean;
}

interface Rig {
  readonly adapter: AdapterApi;
  readonly db: ReturnType<typeof makeDb>;
  readonly saved: Map<string, SettlementJobRecord>;
  readonly submits: Array<{ readonly amountAtomic: bigint }>;
  readonly finalizeCalls: { readonly count: () => number };
  quoteCalls: () => number;
}

function makeRig(options: RigOptions): Rig {
  const tokenPrice = options.tokenPrice ?? TOKEN_PRICE;
  const saved = new Map<string, SettlementJobRecord>();
  const submits: Array<{ readonly amountAtomic: bigint }> = [];
  let quoteCalls = 0;
  let finalizeCount = 0;
  let walletTokens = FULL;
  let solBalance = 1_000_000_000_000n;

  const quoteFor = (amountAtomic: bigint) => {
    const spotPrice = tokenPrice > 0 ? tokenPrice : TOKEN_PRICE;
    const spotUsd = (Number(amountAtomic) / 10 ** DECIMALS) * spotPrice;
    const quotedUsd = spotUsd * (1 - options.shortfall(amountAtomic));
    return BigInt(Math.round((quotedUsd / SOL_PRICE) * 1e9));
  };

  const adapter = makeAdapter(
    {},
    {
      getTokenPrices: () => Effect.succeed({ [TOKEN]: tokenPrice, [SOL_MINT]: SOL_PRICE }),
      getTokenDecimals: () => Effect.succeed(DECIMALS),
      getTokenBalance: () => Effect.succeed(walletTokens),
      getNativeSolBalance: () => Effect.succeed(solBalance),
      quoteSwap: (request) =>
        Effect.gen(function* () {
          quoteCalls++;
          if (options.failAllQuotes === true) {
            return yield* Effect.fail(new Error("Jupiter quote failed: 400"));
          }
          if (
            options.failAboveAtomic !== undefined &&
            request.amountAtomic > options.failAboveAtomic
          ) {
            return yield* Effect.fail(new Error("Swap price impact exceeds 100bps"));
          }
          return {
            request,
            outAmountAtomic: quoteFor(request.amountAtomic),
            minimumOutAmountAtomic: 1n,
            priceImpactBps: 1,
            quotedAt: 1,
            route: [{ inputMint: TOKEN, outputMint: SOL_MINT }],
            rawQuote: {},
          };
        }),
      prepareSwap: (quote) =>
        Effect.succeed({
          quote,
          transactionBase64: "prepared",
          transactionFormat: "versioned" as const,
          preparedAt: 1,
        }),
      simulateSwap: () =>
        Effect.succeed({ successful: true as const, logs: [], unitsConsumed: null }),
      submitSwap: (prepared) =>
        Effect.sync(() => {
          walletTokens -= prepared.quote.request.amountAtomic;
          solBalance += prepared.quote.outAmountAtomic;
          submits.push({ amountAtomic: prepared.quote.request.amountAtomic });
          return `sig-${submits.length}`;
        }),
    },
  );

  const db = makeDb({
    saveSettlementJob: (job) =>
      Effect.sync(() => {
        saved.set(job.id, job);
      }),
    listSettlementJobs: () =>
      Effect.succeed(
        [...saved.values()].filter(
          (job) => job.walletAddress === "wallet-1" && job.agentInstanceId === "primary",
        ),
      ),
    getPosition: () =>
      Effect.succeed(
        makePosition({
          positionId: "position-1",
          poolAddress: "pool-1",
          timestamp: 1,
          depositedUsd: 31.82,
          realizedPnlUsd: -0.39,
          entryOverheadUsd: 0.5,
        }),
      ),
    getPositionEventsByPosition: () => Effect.succeed([]),
    finalizeSettlementGroup: () =>
      Effect.sync(() => {
        finalizeCount++;
      }),
  });

  return {
    adapter,
    db,
    saved,
    submits,
    finalizeCalls: { count: () => finalizeCount },
    quoteCalls: () => quoteCalls,
  };
}

async function runProcessorCycle(
  rig: Rig,
  now: number,
  maxImpactPct?: number,
): Promise<ReadonlyArray<SettlementJobRecord>> {
  const jobs = [...rig.saved.values()];
  const baseInput: SettlementProcessorInput = {
    adapter: rig.adapter,
    db: rig.db,
    jobs,
    mode: "live",
    now,
    maxSwapSlippageBps: 50,
    solPriceUsd: SOL_PRICE,
  };
  if (maxImpactPct !== undefined) {
    return Effect.runPromise(
      processSettlementJobs({ ...baseInput, settlementMaxImpactPct: maxImpactPct }),
    );
  }
  return Effect.runPromise(processSettlementJobs(baseInput));
}

async function runUntilAllConfirmed(rig: Rig, maxImpactPct?: number): Promise<number> {
  let cycles = 0;
  while (cycles < 40) {
    const jobs = [...rig.saved.values()];
    if (jobs.length > 0 && jobs.every((job) => job.status === "confirmed")) break;
    await runProcessorCycle(rig, 10_000 + cycles * 60_000, maxImpactPct);
    cycles++;
  }
  return cycles;
}

/** Proportional-impact model: full $30 sale shorts 15.7%, scaling with size. */
const proportionalShortfall = (chunkAtomic: bigint): number =>
  0.157 * (Number(chunkAtomic) / Number(FULL));

describe("settlement quote shortfall (pure)", () => {
  it("computes the quoted-vs-spot shortfall fraction of the field case", () => {
    // Given: $30.00 spot (1000 tokens × $0.03), quoted $25.29 SOL out.
    // When / Then: shortfall is the WEIGHTS 15.7%.
    const pct = settlementQuoteShortfallPct({
      amountAtomic: FULL,
      decimals: DECIMALS,
      inputPriceUsd: TOKEN_PRICE,
      outAmountAtomic: 252_900_000n, // $25.29 at $100/SOL, 9dp
      solPriceUsd: SOL_PRICE,
    });
    expect(pct).toBeCloseTo(0.157, 6);
  });

  it("returns 0 for an unpriceable spot leg (guard stays blind/fail-open)", () => {
    const pct = settlementQuoteShortfallPct({
      amountAtomic: FULL,
      decimals: DECIMALS,
      inputPriceUsd: 0,
      outAmountAtomic: 252_900_000n,
      solPriceUsd: SOL_PRICE,
    });
    expect(pct).toBe(0);
  });
});

describe("settlement shortfall integer guard (integer-compared)", () => {
  const fieldInput = {
    amountAtomic: FULL,
    decimals: DECIMALS,
    inputPriceUsd: TOKEN_PRICE,
    solPriceUsd: SOL_PRICE,
  };

  it("blocks the 15.7% field quote at the 5% cap and passes an in-cap quote", async () => {
    expect(
      await shortfallGuardBlocks({ ...fieldInput, outAmountAtomic: 252_900_000n, maxBps: 500 }),
    ).toBe(true);
    // $30 spot quoted $29.10 → 3.0% shortfall ≤ 5%.
    expect(
      await shortfallGuardBlocks({ ...fieldInput, outAmountAtomic: 291_000_000n, maxBps: 500 }),
    ).toBe(false);
  });

  it("is exact at the cap boundary: exactly 5% does not block, 5% + 1 cent does", async () => {
    // $30 spot, $28.50 quoted = exactly 5000 bps shortfall → not strictly above 500.
    expect(
      await shortfallGuardBlocks({ ...fieldInput, outAmountAtomic: 285_000_000n, maxBps: 500 }),
    ).toBe(false);
    expect(
      await shortfallGuardBlocks({ ...fieldInput, outAmountAtomic: 284_999_999n, maxBps: 500 }),
    ).toBe(true);
  });

  it("never blocks an unpriceable leg or a quote at or above spot", async () => {
    expect(
      await shortfallGuardBlocks({
        ...fieldInput,
        inputPriceUsd: 0,
        outAmountAtomic: 252_900_000n,
        maxBps: 500,
      }),
    ).toBe(false);
    expect(
      await shortfallGuardBlocks({ ...fieldInput, outAmountAtomic: 400_000_000n, maxBps: 500 }),
    ).toBe(false);
  });

  it("agrees with the float shortfall comparison across a seeded fixture sweep", async () => {
    let state = 0x9e3779b9;
    const next = (): number => {
      state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
      return state / 4294967296;
    };
    const capsPct = [0.5, 1, 2, 3, 5, 10, 25, 50] as const;
    for (let i = 0; i < 600; i++) {
      const decimals = Math.floor(next() * 7);
      const tokens = 1 + Math.floor(next() * 1_000_000);
      const amountAtomic = BigInt(tokens) * 10n ** BigInt(decimals);
      const inputPriceUsd = 10 ** (-6 + next() * 6);
      const solPriceUsd = 80 + next() * 120;
      const shortfall = next() * 0.3;
      const spotUsd = (Number(amountAtomic) / 10 ** decimals) * inputPriceUsd;
      const outAmountAtomic = BigInt(Math.floor(((spotUsd * (1 - shortfall)) / solPriceUsd) * 1e9));
      const pct = settlementQuoteShortfallPct({
        amountAtomic,
        decimals,
        inputPriceUsd,
        outAmountAtomic,
        solPriceUsd,
      });
      for (const cap of capsPct) {
        const floatBlocks = pct > cap / 100;
        const maxBps = Math.round(cap * 100);
        const legs = settlementLegsFixedUsd({
          amountAtomic,
          decimals,
          inputPriceUsd,
          outAmountAtomic,
          solPriceUsd,
        });
        // The Blood kernel takes u64 legs serialized as JSON numbers; the seeded
        // sweep reaches multi-million-dollar tickets outside that domain, which
        // the guard fails closed on (covered in bench/blood-shortfall-guard.test.ts).
        if (
          legs.spot === null ||
          legs.quoted === null ||
          legs.spot > BigInt(Number.MAX_SAFE_INTEGER) ||
          legs.quoted > BigInt(Number.MAX_SAFE_INTEGER) ||
          BigInt(maxBps) * legs.spot > (1n << 64n) - 1n ||
          (legs.spot > legs.quoted && (legs.spot - legs.quoted) * 10_000n > (1n << 64n) - 1n)
        ) {
          continue;
        }
        const intBlocks = await shortfallGuardBlocks({
          amountAtomic,
          decimals,
          inputPriceUsd,
          outAmountAtomic,
          solPriceUsd,
          maxBps,
        });
        expect(intBlocks, `i=${i} cap=${cap} pct=${pct}`).toBe(floatBlocks);
      }
    }
  });
});

describe("settlement sale impact guard", () => {
  it("chunks a 15.7%-impact sale: first chunk within cap, remainder retryable, total sold == full", async () => {
    // Given
    const rig = makeRig({ shortfall: proportionalShortfall });
    rig.saved.set("settlement-1", settlementJob());

    // When: first cycle
    await runProcessorCycle(rig, 10_000, 5);

    // Then: quarter sold first (half shorts 7.85% > 5%, quarter 3.9% ≤ 5%),
    // the 750-token remainder is a fresh pending job on the same position,
    // and finalization has NOT fired (group incomplete).
    expect(rig.submits).toHaveLength(1);
    expect(rig.submits[0]?.amountAtomic).toBe(250_000_000n);
    const remainder = [...rig.saved.values()].find((job) => job.id !== "settlement-1");
    expect(remainder).toMatchObject({
      positionId: "position-1",
      amountAtomic: "750000000",
      status: "pending",
      attempts: 1,
      expiresAt: 100_000_000,
    });
    expect(rig.finalizeCalls.count()).toBe(0);

    // When: driven to completion across cycles
    await runUntilAllConfirmed(rig, 5);

    // Then: every token sold, every submit within the 5% cap, finalized once.
    const totalSold = rig.submits.reduce((sum, sub) => sum + sub.amountAtomic, 0n);
    expect(totalSold).toBe(FULL);
    for (const sub of rig.submits) {
      expect(proportionalShortfall(sub.amountAtomic)).toBeLessThanOrEqual(0.05);
    }
    expect([...rig.saved.values()].every((job) => job.status === "confirmed")).toBe(true);
    expect(rig.finalizeCalls.count()).toBe(1);
  });

  it("sells the full amount in one submit when the quote is spot-fair", async () => {
    // Given
    const rig = makeRig({ shortfall: () => 0.01 });
    rig.saved.set("settlement-1", settlementJob());

    // When
    const processed = await runProcessorCycle(rig, 10_000, 5);

    // Then
    expect(rig.submits).toEqual([{ amountAtomic: FULL }]);
    expect(rig.saved.size).toBe(1);
    expect(processed[0]).toMatchObject({ status: "confirmed" });
  });

  it("fails closed (no sale, deterministic quote failure terminalizes, amount intact) when every probe quote fails", async () => {
    // Given
    const rig = makeRig({ shortfall: proportionalShortfall, failAllQuotes: true });
    rig.saved.set("settlement-1", settlementJob());

    // When
    const processed = await runProcessorCycle(rig, 10_000, 5);

    // Then: full + 3 probes attempted, nothing submitted, deterministic 400
    // terminalizes cleanly with the amount intact.
    expect(rig.quoteCalls()).toBe(4);
    expect(rig.submits).toHaveLength(0);
    expect(processed[0]).toMatchObject({
      status: "terminal",
      attempts: 1,
      nextRetryAt: null,
      amountAtomic: FULL.toString(),
    });
  });

  it("probes below adapter-rejected sizes and sells the 1/8 dust floor when even it breaches", async () => {
    // Given: adapter rejects quotes above 300 tokens (its reported-impact
    // cap), and every quotable size still shorts 20% vs spot.
    const rig = makeRig({ shortfall: () => 0.2, failAboveAtomic: 300_000_000n });
    rig.saved.set("settlement-1", settlementJob());

    // When
    await runProcessorCycle(rig, 10_000, 5);

    // Then: the 1/8 floor (125 tokens) is sold anyway rather than stranding
    // the job; the remainder stays retryable under the same expiry.
    expect(rig.submits).toHaveLength(1);
    expect(rig.submits[0]?.amountAtomic).toBe(125_000_000n);
    const remainder = [...rig.saved.values()].find((job) => job.id !== "settlement-1");
    expect(remainder?.amountAtomic).toBe("875000000");
  });

  it("fails open to a full sale when the spot leg is unpriceable (guard blind)", async () => {
    // Given
    const rig = makeRig({ shortfall: proportionalShortfall, tokenPrice: 0 });
    rig.saved.set("settlement-1", settlementJob());

    // When
    await runProcessorCycle(rig, 10_000, 5);

    // Then: no probe can judge the shortfall, so today’s full sale stands.
    expect(rig.submits).toEqual([{ amountAtomic: FULL }]);
    expect(rig.saved.size).toBe(1);
  });

  it("leaves the sale untouched when the guard input is absent (legacy callers)", async () => {
    // Given
    const rig = makeRig({ shortfall: proportionalShortfall });
    rig.saved.set("settlement-1", settlementJob());

    // When: no settlementMaxImpactPct passed
    await runProcessorCycle(rig, 10_000);

    // Then: the 15.7% full sale submits exactly as before this guard existed.
    expect(rig.submits).toEqual([{ amountAtomic: FULL }]);
    expect(rig.saved.size).toBe(1);
  });
});

describe("hot-window loss re-entry block (pure + db)", () => {
  const NOW = 10_000_000;

  it("blocks after a recent losing hot close, allows after the window, 0 disables", () => {
    // Given / When / Then
    expect(
      isHotLossReentryBlocked({
        blockMs: 3_600_000,
        latestLossCloseAtMs: NOW - 60_000,
        nowMs: NOW,
      }),
    ).toBe(true);
    expect(
      isHotLossReentryBlocked({
        blockMs: 3_600_000,
        latestLossCloseAtMs: NOW - 7_200_000,
        nowMs: NOW,
      }),
    ).toBe(false);
    expect(
      isHotLossReentryBlocked({ blockMs: 3_600_000, latestLossCloseAtMs: null, nowMs: NOW }),
    ).toBe(false);
    expect(
      isHotLossReentryBlocked({ blockMs: 0, latestLossCloseAtMs: NOW - 60_000, nowMs: NOW }),
    ).toBe(false);
  });

  it("reads the latest losing hot-window close per pool at ENTER time (actualized rows included)", async () => {
    // Given: a recent actualized loss, an older loss, a recent win, and a
    // recent NULL-realized close on OTHER pools/legs that must not count.
    const POOL = "PoolHotLoss1111111111111111111111111111111";
    const OTHER = "PoolOther11111111111111111111111111111111";
    const now = Date.now();
    const layer = makeTestLayer({ adapter: makeAdapter({}) });
    const result = await Effect.runPromise(
      asOwner<
        Effect.Effect<
          { latest: number | null; otherPool: number | null; futureOnly: number | null },
          Error,
          never
        >
      >(
        Effect.provide(
          Effect.gen(function* () {
            const db = yield* DbService;
            const required = db.getLatestHotWindowLossCloseAt;
            if (!required) throw new Error("getLatestHotWindowLossCloseAt missing");
            yield* db.savePosition(
              makePosition({
                positionId: "hot-loss-old",
                poolAddress: POOL,
                positionMode: "hot-window",
                closedAt: now - 7_200_000,
                realizedPnlUsd: -1,
              }),
            );
            yield* db.savePosition(
              makePosition({
                positionId: "hot-loss-actualized",
                poolAddress: POOL,
                positionMode: "hot-window",
                closedAt: now - 600_000,
                realizedPnlUsd: -4.9,
              }),
            );
            yield* db.savePosition(
              makePosition({
                positionId: "hot-win-recent",
                poolAddress: POOL,
                positionMode: "hot-window",
                closedAt: now - 60_000,
                realizedPnlUsd: 2,
              }),
            );
            yield* db.savePosition(
              makePosition({
                positionId: "other-pool-loss",
                poolAddress: OTHER,
                positionMode: "hot-window",
                closedAt: now - 60_000,
                realizedPnlUsd: -9,
              }),
            );
            yield* db.savePosition(
              makePosition({
                positionId: "normal-loss",
                poolAddress: POOL,
                positionMode: "normal",
                closedAt: now - 60_000,
                realizedPnlUsd: -9,
              }),
            );
            const latest = yield* required(POOL, now - 3_600_000);
            const otherPool = yield* required(OTHER, now - 3_600_000);
            const futureOnly = yield* required(POOL, now + 1_000);
            return { latest, otherPool, futureOnly };
          }),
          layer,
        ),
      ),
    );

    // Then: only the in-window hot loss on THIS pool counts; the still-open
    // wins/old losses/other lanes do not extend or create a block.
    expect(result.latest).toBe(now - 600_000);
    expect(result.otherPool).toBe(now - 60_000);
    expect(result.futureOnly).toBeNull();
  });
});

describe("hot-window loss re-entry block (program)", () => {
  const POOL = "PoolHotReentry11111111111111111111111111111";

  function hotLayer() {
    return makeTestLayer({
      adapter: makeAdapter({ [POOL]: makePool({ address: POOL }) }),
      datapi: {
        getPoolData: () =>
          Effect.succeed(makeDatapiStats({ address: POOL, tvlUsd: 5_000, feeTvlRatio1h: 2 })),
      },
      configOverrides: {
        watchlistPools: [POOL],
        hotWindowEnabled: true,
        hotWindowEntrySizeUsd: 30,
        // Isolate THIS gate from the pre-existing daily-loss halt ($3
        // default): the seeded -$4.90 loss must not halt the whole lane.
        hotWindowDailyLossHaltUsd: 100,
        minPoolTvlUsd: 50_000,
        paperPortfolioUsd: 10_000,
      },
    });
  }

  it("blocks hot re-entry within 1h of an actualized losing close on the pool", async () => {
    // Given: the second WEIGHTS trade shape — a hot close actualized to a
    // loss ten minutes ago on this pool.
    const layer = hotLayer();
    const test = Effect.gen(function* () {
      const db = yield* DbService;
      yield* db.savePosition(
        makePosition({
          positionId: "hot-actualized-loss",
          poolAddress: POOL,
          positionMode: "hot-window",
          closedAt: Date.now() - 600_000,
          realizedPnlUsd: -4.9,
        }),
      );
      yield* runProgramCycle(program);
      const audit = yield* AuditService;
      const decisions = yield* audit.getRecentDecisions(50);
      const trips = yield* db.getMetadata(`hot_trips:${new Date().toISOString().slice(0, 10)}`);
      return { decisions, trips };
    });
    const { decisions, trips } = await Effect.runPromise(
      asOwner<
        Effect.Effect<
          {
            readonly decisions: ReadonlyArray<{
              action: string;
              executed: boolean;
              reasoning: string;
            }>;
            readonly trips: string | null;
          },
          Error,
          never
        >
      >(Effect.provide(test, layer)),
    );

    // Then: no HOT ENTER executed (a generic-lane decision is out of scope
    // for this block) and no hot trip consumed. The $100 daily halt in
    // hotLayer keeps the pre-existing daily-loss halt from masking this
    // gate — without the re-entry block the same seed enters hot (control).
    expect(
      decisions.some((d) => d.action === "ENTER" && d.executed && d.reasoning.includes("hot")),
    ).toBe(false);
    expect(Number(trips)).toBe(0);
  }, 15_000);

  it("allows hot entry when the last hot close on the pool was a win", async () => {
    // Given
    const layer = hotLayer();
    const test = Effect.gen(function* () {
      const db = yield* DbService;
      yield* db.savePosition(
        makePosition({
          positionId: "hot-win",
          poolAddress: POOL,
          positionMode: "hot-window",
          closedAt: Date.now() - 600_000,
          realizedPnlUsd: 3,
        }),
      );
      yield* runProgramCycle(program);
      const audit = yield* AuditService;
      return yield* audit.getRecentDecisions(50);
    });
    const decisions = await Effect.runPromise(
      asOwner<Effect.Effect<ReadonlyArray<unknown>, Error, never>>(Effect.provide(test, layer)),
    );

    // Then
    // SAFETY: AuditService.getRecentDecisions returns DecisionRow values carrying action/executed/reasoning; the unknown-typed harness array is narrowed to just those read fields.
    const rows = decisions as ReadonlyArray<{
      action: string;
      executed: boolean;
      reasoning: string;
    }>;
    expect(
      rows.some((d) => d.action === "ENTER" && d.executed && d.reasoning.includes("[hot-window")),
    ).toBe(true);
  }, 15_000);
});
