/**
 * Issue #1232: bounded post-close exit settlement unwind ceiling
 * (`EXIT_SETTLEMENT_MAX_IMPACT_BPS`) + transient `price_impact_exceeded`
 * settlement retry.
 *
 * Failure modes enumerated before assertions:
 *  - the 100 bps hard cap leaks into normal swaps / entries (unwind override
 *    accepted without explicit settlement request);
 *  - the unwind override exceeds 500 bps or lowers the configured cap;
 *  - settlement invokes the unwind cap when a standard 100 bps full or dyadic
 *    chunk already succeeds;
 *  - settlement relaxes impact on RPC / malformed / verification errors;
 *  - `price_impact_exceeded` terminalizes an unexpired job on attempt 1, or
 *    keeps retrying past `expiresAt`;
 *  - other `SwapValidationError` reasons become transient;
 *  - config defaults/clamps/hot-reload/DB sidecar drift.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import * as Effect from "effect/Effect";
import { processSettlementJobs } from "../engine/autonomous-runtime.js";
import { isTransientSettlementError, retryableJob } from "../engine/autonomous/settlement-retry.js";
import {
  ConfigLive,
  ConfigService,
  KNOWN_CONFIG_KEYS,
  clearConfigWarnings,
  configWarnings,
} from "../engine/config-service.js";
import { applyConfigReload, planConfigReload } from "../engine/config/hot-reload.js";
import { HOT_RELOADABLE_CONFIG_FIELD_NAMES } from "../engine/config/fields.js";
import { numericConfigLimitFor } from "../engine/config/limits.js";
import {
  applyDbConfigOverrides,
  dbConfigKey,
  findDbConfigSpec,
  parseDbConfigValue,
} from "../engine/db-config.js";
import { SwapValidationError, isPriceImpactExceededError } from "../engine/errors.js";
import {
  HARD_MAX_EXIT_SETTLEMENT_PRICE_IMPACT_BPS,
  HARD_MAX_SWAP_PRICE_IMPACT_BPS,
} from "../engine/adapter/types-and-constants.js";
import { SOL_MINT } from "../engine/constants.js";
import type {
  AdapterApi,
  DbApi,
  PreparedSwap,
  SwapQuote,
  SwapRequest,
  SwapSimulation,
} from "../engine/services.js";
import type { SettlementJobRecord } from "../engine/types.js";
import { venueById, type VenueSwapQuote, type VenueSwapRequest } from "../engine/venue.js";
import { defaultAppConfig, makeAdapter, makeDb, makePosition } from "./helpers.js";

const TOKEN = "UnwindToken1111111111111111111111111111111";
const DECIMALS = 6;
const TOKEN_PRICE_USD = 1;
const SOL_PRICE_USD = 100;
const FULL = 100_000_000n; // 100 tokens = $100 at spot
const BASE_NOW = 1_000_000;
const EXPIRES_AT = BASE_NOW + 3_600_000;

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
    expiresAt: EXPIRES_AT,
    error: null,
    createdAt: 1,
    updatedAt: 1,
    ...overrides,
  };
}

interface UnwindRigOptions {
  /** Reported Jupiter price impact in bps for a quoted chunk size. */
  readonly impactBps: (chunkAtomic: bigint) => number;
  /** Quoted shortfall vs spot as a fraction (0.05 = 5%). Default 0.01. */
  readonly shortfall?: (chunkAtomic: bigint) => number;
  /** Optional explicit quote failure (RPC/malformed/verification models). */
  readonly quoteError?: (chunkAtomic: bigint, request: SwapRequest) => Error | null;
  /** Optional explicit simulation failure (slippage/RPC/verifier models). */
  readonly simulateError?: (prepared: PreparedSwap) => Error | null;
  /** Token spot price (0 models an unpriceable/blind guard). Default $1. */
  readonly tokenPrice?: number;
}

interface UnwindRig {
  readonly adapter: AdapterApi;
  readonly db: DbApi;
  readonly saved: Map<string, SettlementJobRecord>;
  readonly submits: Array<{ readonly amountAtomic: bigint; readonly priceImpactBps: number }>;
  readonly quoteRequests: SwapRequest[];
}

function makeUnwindRig(options: UnwindRigOptions): UnwindRig {
  const saved = new Map<string, SettlementJobRecord>();
  const submits: Array<{ readonly amountAtomic: bigint; readonly priceImpactBps: number }> = [];
  const quoteRequests: SwapRequest[] = [];
  const tokenPrice = options.tokenPrice ?? TOKEN_PRICE_USD;
  let walletTokens = FULL;
  let solBalance = 1_000_000_000_000n;

  const quoteOutAtomic = (amountAtomic: bigint): bigint => {
    const shortfall = options.shortfall?.(amountAtomic) ?? 0.01;
    const spotUsd = (Number(amountAtomic) / 10 ** DECIMALS) * tokenPrice;
    const quotedUsd = spotUsd * (1 - shortfall);
    return BigInt(Math.max(1, Math.floor((quotedUsd / SOL_PRICE_USD) * 1e9)));
  };

  const adapter = makeAdapter(
    {},
    {
      getTokenPrices: () => Effect.succeed({ [TOKEN]: tokenPrice, [SOL_MINT]: SOL_PRICE_USD }),
      getTokenDecimals: () => Effect.succeed(DECIMALS),
      getTokenBalance: () => Effect.sync(() => walletTokens),
      getNativeSolBalance: () => Effect.sync(() => solBalance),
      quoteSwap: (request) =>
        Effect.gen(function* () {
          quoteRequests.push(request);
          const explicitError = options.quoteError?.(request.amountAtomic, request) ?? null;
          if (explicitError !== null) return yield* Effect.fail(explicitError);
          const impactBps = options.impactBps(request.amountAtomic);
          const effectiveCap = request.exitSettlementMaxImpactBps ?? 100;
          if (impactBps > effectiveCap) {
            return yield* Effect.fail(
              new SwapValidationError({
                stage: "quote",
                reason: "price_impact_exceeded",
                message: `Swap price impact exceeds ${effectiveCap}bps`,
              }),
            );
          }
          const outAmountAtomic = quoteOutAtomic(request.amountAtomic);
          return {
            request,
            outAmountAtomic,
            minimumOutAmountAtomic: outAmountAtomic,
            priceImpactBps: impactBps,
            quotedAt: 1,
            route: [{ inputMint: TOKEN, outputMint: SOL_MINT }],
            rawQuote: {},
          } satisfies SwapQuote;
        }),
      prepareSwap: (quote) =>
        Effect.succeed({
          quote,
          transactionBase64: "prepared",
          transactionFormat: "versioned",
          preparedAt: 1,
        } satisfies PreparedSwap),
      simulateSwap: (prepared) => {
        const explicitError = options.simulateError?.(prepared) ?? null;
        return explicitError === null
          ? Effect.succeed({
              successful: true,
              logs: [],
              unitsConsumed: null,
            } satisfies SwapSimulation)
          : Effect.fail(explicitError);
      },
      submitSwap: (prepared: PreparedSwap) =>
        Effect.sync(() => {
          walletTokens -= prepared.quote.request.amountAtomic;
          solBalance += prepared.quote.outAmountAtomic;
          submits.push({
            amountAtomic: prepared.quote.request.amountAtomic,
            priceImpactBps: prepared.quote.priceImpactBps,
          });
          return `sig-${submits.length}`;
        }),
    },
  );

  const db = makeDb({
    saveSettlementJob: (job) =>
      Effect.sync(() => {
        saved.set(job.id, job);
      }),
    listSettlementJobs: () => Effect.succeed([...saved.values()]),
    getPosition: () =>
      Effect.succeed(
        makePosition({
          positionId: "position-1",
          poolAddress: "pool-1",
          positionPubKey: "pubkey-1",
          depositedUsd: 100,
          cumulativeFeesClaimedUsd: 0,
          cumulativeRewardsClaimedUsd: 0,
          realizedPnlUsd: null,
          realizedPnlSol: null,
          entryOverheadUsd: 0.5,
          entrySolPriceUsd: SOL_PRICE_USD,
          settlementCloseSolProceedsUsd: 0,
          settlementDirectLegProceedsUsd: 0,
          timestamp: 1,
          entrySignalSnapshotId: null,
        }),
      ),
    getPositionEventsByPosition: () => Effect.succeed([]),
    finalizeSettlementGroup: () => Effect.void,
  });

  return { adapter, db, saved, submits, quoteRequests };
}

async function runCycle(
  rig: UnwindRig,
  overrides: {
    readonly now?: number;
    readonly exitSettlementMaxImpactBps?: number;
    /** `null` omits the guard (legacy caller); absent defaults to 5. */
    readonly settlementMaxImpactPct?: number | null;
  } = {},
): Promise<ReadonlyArray<SettlementJobRecord>> {
  const now = overrides.now ?? BASE_NOW;
  const settlementMaxImpactPct =
    overrides.settlementMaxImpactPct === null ? undefined : (overrides.settlementMaxImpactPct ?? 5);
  return Effect.runPromise(
    processSettlementJobs({
      adapter: rig.adapter,
      db: rig.db,
      jobs: [...rig.saved.values()],
      mode: "live",
      now,
      maxSwapSlippageBps: 50,
      ...(settlementMaxImpactPct !== undefined ? { settlementMaxImpactPct } : undefined),
      ...(overrides.exitSettlementMaxImpactBps !== undefined
        ? { exitSettlementMaxImpactBps: overrides.exitSettlementMaxImpactBps }
        : undefined),
      solPriceUsd: SOL_PRICE_USD,
    }),
  );
}

function captureWarnings(): string[] {
  const lines: string[] = [];
  vi.spyOn(console, "warn").mockImplementation((...args: unknown[]) => {
    lines.push(
      args.map((arg) => (arg instanceof Object ? JSON.stringify(arg) : String(arg))).join(" "),
    );
  });
  return lines;
}

function expectUnwindLog(
  lines: ReadonlyArray<string>,
  expected: {
    readonly jobId: string;
    readonly mint: string;
    readonly unwindCapBps: number;
    readonly chunkAtomic: string;
    readonly reportedImpactBps: number;
  },
): void {
  expect(
    lines.some(
      (line) =>
        line.includes("[settlement-exit-impact-unwind]") &&
        line.includes(`"jobId":"${expected.jobId}"`) &&
        line.includes(`"mint":"${expected.mint}"`) &&
        line.includes(`"unwindCapBps":${expected.unwindCapBps}`) &&
        line.includes(`"chunkAtomic":"${expected.chunkAtomic}"`) &&
        line.includes(`"reportedImpactBps":${expected.reportedImpactBps}`),
    ),
  ).toBe(true);
}

const LEAN_IMPACT_BPS = (chunkAtomic: bigint): number => {
  if (chunkAtomic === FULL) return 220.9;
  if (chunkAtomic === FULL / 2n) return 215.5;
  if (chunkAtomic === FULL / 4n) return 213.2;
  return 211.1;
};

describe("settlement bounded exit impact unwind", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("does not invoke the unwind cap when the standard 100 bps full quote succeeds", async () => {
    const warnings = captureWarnings();
    const rig = makeUnwindRig({ impactBps: () => 50 });
    rig.saved.set("settlement-1", settlementJob());

    const processed = await runCycle(rig, { exitSettlementMaxImpactBps: 350 });

    expect(processed[0]).toMatchObject({ status: "confirmed", attempts: 1 });
    expect(rig.submits).toEqual([{ amountAtomic: FULL, priceImpactBps: 50 }]);
    expect(rig.quoteRequests).toHaveLength(1);
    expect(rig.quoteRequests[0]?.exitSettlementMaxImpactBps).toBeUndefined();
    expect(warnings.filter((line) => line.includes("[settlement-exit-impact-unwind]"))).toEqual([]);
  });

  it("does not invoke the unwind cap when a standard 100 bps dyadic chunk succeeds", async () => {
    const warnings = captureWarnings();
    const impactByChunk = (chunkAtomic: bigint): number => {
      if (chunkAtomic === FULL) return 150;
      if (chunkAtomic === FULL / 2n) return 80;
      if (chunkAtomic === FULL / 4n) return 60;
      return 40;
    };
    const rig = makeUnwindRig({ impactBps: impactByChunk });
    rig.saved.set("settlement-1", settlementJob());

    const processed = await runCycle(rig, { exitSettlementMaxImpactBps: 350 });

    expect(processed[0]).toMatchObject({ status: "confirmed", attempts: 1 });
    expect(rig.submits).toEqual([{ amountAtomic: FULL / 2n, priceImpactBps: 80 }]);
    // Full failed at 100 bps, then the 1/2 probe succeeded at 100 bps: the
    // unwind cap was never requested.
    expect(rig.quoteRequests).toHaveLength(2);
    expect(
      rig.quoteRequests.every((request) => request.exitSettlementMaxImpactBps === undefined),
    ).toBe(true);
    const remainder = rig.saved.get("settlement-1:remainder");
    expect(remainder).toMatchObject({ status: "pending", amountAtomic: (FULL / 2n).toString() });
    expect(warnings.filter((line) => line.includes("[settlement-exit-impact-unwind]"))).toEqual([]);
  });

  const guardModes: ReadonlyArray<{
    readonly name: string;
    readonly settlementMaxImpactPct: number | null;
  }> = [
    { name: "disabled (100%)", settlementMaxImpactPct: 100 },
    { name: "omitted (undefined)", settlementMaxImpactPct: null },
  ];
  it.each(guardModes)(
    "standard-cap dyadic probe runs before the unwind cap when the spot guard is $name",
    async ({ settlementMaxImpactPct }) => {
      const warnings = captureWarnings();
      const impactByChunk = (chunkAtomic: bigint): number => {
        if (chunkAtomic === FULL) return 220;
        if (chunkAtomic === FULL / 2n) return 80;
        if (chunkAtomic === FULL / 4n) return 60;
        return 40;
      };
      const rig = makeUnwindRig({ impactBps: impactByChunk });
      rig.saved.set("settlement-1", settlementJob());

      const processed = await runCycle(rig, {
        exitSettlementMaxImpactBps: 350,
        settlementMaxImpactPct,
      });

      expect(processed[0]).toMatchObject({ status: "confirmed", attempts: 1 });
      expect(rig.submits).toEqual([{ amountAtomic: FULL / 2n, priceImpactBps: 80 }]);
      expect(rig.quoteRequests).toHaveLength(2);
      expect(
        rig.quoteRequests.every((request) => request.exitSettlementMaxImpactBps === undefined),
      ).toBe(true);
      expect(warnings.filter((line) => line.includes("[settlement-exit-impact-unwind]"))).toEqual(
        [],
      );
    },
  );

  it("standard-cap dyadic probe runs before the unwind cap when the token is unpriced (guard blind)", async () => {
    const warnings = captureWarnings();
    const impactByChunk = (chunkAtomic: bigint): number => {
      if (chunkAtomic === FULL) return 220;
      if (chunkAtomic === FULL / 2n) return 80;
      if (chunkAtomic === FULL / 4n) return 60;
      return 40;
    };
    const rig = makeUnwindRig({ impactBps: impactByChunk, tokenPrice: 0 });
    rig.saved.set("settlement-1", settlementJob());

    const processed = await runCycle(rig, {
      exitSettlementMaxImpactBps: 350,
      settlementMaxImpactPct: 5,
    });

    expect(processed[0]).toMatchObject({ status: "confirmed", attempts: 1 });
    expect(rig.submits).toEqual([{ amountAtomic: FULL / 2n, priceImpactBps: 80 }]);
    expect(rig.quoteRequests).toHaveLength(2);
    expect(
      rig.quoteRequests.every((request) => request.exitSettlementMaxImpactBps === undefined),
    ).toBe(true);
    expect(warnings.filter((line) => line.includes("[settlement-exit-impact-unwind]"))).toEqual([]);
  });

  it.each([
    { name: "disabled (100%)", settlementMaxImpactPct: 100, tokenPrice: 1 },
    { name: "unpriced (guard blind)", settlementMaxImpactPct: 5, tokenPrice: 0 },
  ])(
    "unwinds under the bounded cap only after all standard dyadic probes fail ($name)",
    async ({ settlementMaxImpactPct, tokenPrice }) => {
      const warnings = captureWarnings();
      const rig = makeUnwindRig({ impactBps: LEAN_IMPACT_BPS, tokenPrice });
      rig.saved.set("settlement-1", settlementJob());

      const processed = await runCycle(rig, {
        exitSettlementMaxImpactBps: 350,
        settlementMaxImpactPct,
      });

      expect(processed[0]).toMatchObject({ status: "confirmed", attempts: 1 });
      expect(rig.submits).toEqual([{ amountAtomic: FULL, priceImpactBps: 220.9 }]);
      expect(rig.quoteRequests).toHaveLength(5);
      expect(
        rig.quoteRequests.slice(0, 4).every((r) => r.exitSettlementMaxImpactBps === undefined),
      ).toBe(true);
      expect(rig.quoteRequests[4]?.exitSettlementMaxImpactBps).toBe(350);
      expectUnwindLog(warnings, {
        jobId: "settlement-1",
        mint: TOKEN,
        unwindCapBps: 350,
        chunkAtomic: FULL.toString(),
        reportedImpactBps: 220.9,
      });
    },
  );

  it("LEAN-like 211–221 bps pool: retries once under 350 bps after all 100 bps attempts fail", async () => {
    const warnings = captureWarnings();
    const rig = makeUnwindRig({ impactBps: LEAN_IMPACT_BPS });
    rig.saved.set("settlement-1", settlementJob());

    const processed = await runCycle(rig, { exitSettlementMaxImpactBps: 350 });

    expect(processed[0]).toMatchObject({ status: "confirmed", attempts: 1 });
    expect(rig.submits).toEqual([{ amountAtomic: FULL, priceImpactBps: 220.9 }]);
    // 4 standard attempts (full, 1/2, 1/4, 1/8) without override + 1 unwind
    // full quote with the explicit bounded 350 bps ceiling.
    expect(rig.quoteRequests).toHaveLength(5);
    expect(
      rig.quoteRequests.slice(0, 4).every((r) => r.exitSettlementMaxImpactBps === undefined),
    ).toBe(true);
    expect(rig.quoteRequests[4]?.exitSettlementMaxImpactBps).toBe(350);
    expectUnwindLog(warnings, {
      jobId: "settlement-1",
      mint: TOKEN,
      unwindCapBps: 350,
      chunkAtomic: FULL.toString(),
      reportedImpactBps: 220.9,
    });
  });

  it("bounded unwind still enforces the spot-shortfall guard and dyadic chunking", async () => {
    const warnings = captureWarnings();
    const rig = makeUnwindRig({
      impactBps: () => 220,
      shortfall: (chunkAtomic) => 0.12 * (Number(chunkAtomic) / Number(FULL)),
    });
    rig.saved.set("settlement-1", settlementJob());

    await runCycle(rig, { exitSettlementMaxImpactBps: 350 });

    // Standard 100 bps: 4 impact failures. Unwind 350 bps: full (12%) and
    // 1/2 (6%) breach the 5% spot-shortfall guard, 1/4 (3%) is accepted.
    expect(rig.quoteRequests).toHaveLength(7);
    expect(
      rig.quoteRequests.slice(0, 4).every((r) => r.exitSettlementMaxImpactBps === undefined),
    ).toBe(true);
    expect(rig.quoteRequests.slice(4).map((r) => r.exitSettlementMaxImpactBps)).toEqual([
      350, 350, 350,
    ]);
    expect(rig.submits).toEqual([{ amountAtomic: FULL / 4n, priceImpactBps: 220 }]);
    const remainder = rig.saved.get("settlement-1:remainder");
    expect(remainder).toMatchObject({
      status: "pending",
      amountAtomic: ((FULL * 3n) / 4n).toString(),
    });
    expectUnwindLog(warnings, {
      jobId: "settlement-1",
      mint: TOKEN,
      unwindCapBps: 350,
      chunkAtomic: (FULL / 4n).toString(),
      reportedImpactBps: 220,
    });
  });

  it("bounded unwind sells the 1/8 dust floor when even 1/8 breaches spot shortfall", async () => {
    const warnings = captureWarnings();
    const rig = makeUnwindRig({
      impactBps: () => 220,
      shortfall: () => 0.2,
    });
    rig.saved.set("settlement-1", settlementJob());

    await runCycle(rig, { exitSettlementMaxImpactBps: 350 });

    expect(rig.submits).toEqual([{ amountAtomic: FULL / 8n, priceImpactBps: 220 }]);
    const remainder = rig.saved.get("settlement-1:remainder");
    expect(remainder).toMatchObject({
      status: "pending",
      amountAtomic: ((FULL * 7n) / 8n).toString(),
    });
    expectUnwindLog(warnings, {
      jobId: "settlement-1",
      mint: TOKEN,
      unwindCapBps: 350,
      chunkAtomic: (FULL / 8n).toString(),
      reportedImpactBps: 220,
    });
  });

  it("is inert at default 100 bps: leaves price_impact_exceeded retryable within expiry", async () => {
    const rig = makeUnwindRig({ impactBps: LEAN_IMPACT_BPS });
    rig.saved.set("settlement-1", settlementJob());

    const processed = await runCycle(rig, { now: BASE_NOW });

    expect(rig.submits).toHaveLength(0);
    expect(rig.quoteRequests).toHaveLength(4);
    expect(
      rig.quoteRequests.every((request) => request.exitSettlementMaxImpactBps === undefined),
    ).toBe(true);
    expect(processed[0]).toMatchObject({
      status: "retryable",
      attempts: 1,
      amountAtomic: FULL.toString(),
    });
    expect(processed[0]?.nextRetryAt).not.toBeNull();
    expect(processed[0]?.nextRetryAt ?? 0).toBeGreaterThan(BASE_NOW);
    expect(processed[0]?.error).toContain("Swap price impact exceeds 100bps");
  });

  it("clamps the execution unwind ceiling to 500 bps even when configured higher", async () => {
    const warnings = captureWarnings();
    const rig = makeUnwindRig({ impactBps: () => 480 });
    rig.saved.set("settlement-1", settlementJob());

    const processed = await runCycle(rig, { exitSettlementMaxImpactBps: 900 });

    expect(processed[0]).toMatchObject({ status: "confirmed" });
    expect(rig.submits).toEqual([{ amountAtomic: FULL, priceImpactBps: 480 }]);
    expect(rig.quoteRequests).toHaveLength(5);
    expect(rig.quoteRequests[4]?.exitSettlementMaxImpactBps).toBe(
      HARD_MAX_EXIT_SETTLEMENT_PRICE_IMPACT_BPS,
    );
    expectUnwindLog(warnings, {
      jobId: "settlement-1",
      mint: TOKEN,
      unwindCapBps: 500,
      chunkAtomic: FULL.toString(),
      reportedImpactBps: 480,
    });
  });

  it("never triggers the unwind cap on RPC or mixed non-impact errors", async () => {
    const rig = makeUnwindRig({
      impactBps: LEAN_IMPACT_BPS,
      quoteError: (chunkAtomic) =>
        chunkAtomic === FULL / 2n ? new Error("Jupiter quote failed: 503") : null,
    });
    rig.saved.set("settlement-1", settlementJob());

    const processed = await runCycle(rig, { exitSettlementMaxImpactBps: 350 });

    expect(rig.submits).toHaveLength(0);
    expect(rig.quoteRequests).toHaveLength(4);
    expect(
      rig.quoteRequests.every((request) => request.exitSettlementMaxImpactBps === undefined),
    ).toBe(true);
    // Last attempt was price_impact_exceeded (transient), but not ALL attempts
    // were impact refusals (one was an RPC 503), so the cap was never relaxed.
    expect(processed[0]?.status).toBe("retryable");
  });

  it("never triggers the unwind cap on malformed/verification failures (terminal)", async () => {
    const verificationFailure = new SwapValidationError({
      stage: "quote",
      reason: "malformed_payload",
      message: "Jupiter swap transaction failed verification: route mismatch",
    });
    const rig = makeUnwindRig({
      impactBps: LEAN_IMPACT_BPS,
      quoteError: () => verificationFailure,
    });
    rig.saved.set("settlement-1", settlementJob());

    const processed = await runCycle(rig, { exitSettlementMaxImpactBps: 350 });

    expect(rig.submits).toHaveLength(0);
    expect(rig.quoteRequests).toHaveLength(4);
    expect(
      rig.quoteRequests.every((request) => request.exitSettlementMaxImpactBps === undefined),
    ).toBe(true);
    expect(processed[0]).toMatchObject({
      status: "terminal",
      attempts: 1,
      nextRetryAt: null,
    });
    expect(processed[0]?.error).toContain("failed verification");
  });

  it("retries an unwind failure within expiry and terminalizes it at expiresAt", async () => {
    // Unwind cap 150 still below the pool's 220 bps impact: the fallback runs
    // once, fails impact, and the job backs off until expiry.
    const rig = makeUnwindRig({ impactBps: () => 220 });
    rig.saved.set("settlement-1", settlementJob({ expiresAt: BASE_NOW + 10_000 }));

    const first = await runCycle(rig, { now: BASE_NOW, exitSettlementMaxImpactBps: 150 });
    expect(first[0]).toMatchObject({ status: "retryable", attempts: 1 });
    expect(first[0]?.nextRetryAt).not.toBeNull();
    // 4 standard attempts + 4 unwind attempts (full, 1/2, 1/4, 1/8 at cap 150).
    expect(rig.quoteRequests).toHaveLength(8);
    expect(rig.quoteRequests.slice(4).every((r) => r.exitSettlementMaxImpactBps === 150)).toBe(
      true,
    );

    const expired = await runCycle(rig, {
      now: BASE_NOW + 10_000,
      exitSettlementMaxImpactBps: 150,
    });
    expect(expired[0]).toMatchObject({ status: "terminal", attempts: 2, nextRetryAt: null });
    expect(expired[0]?.error).toContain("expired during outage; terminal");
  });
});

describe("price_impact_exceeded settlement retry classification", () => {
  const impactError = new SwapValidationError({
    stage: "quote",
    reason: "price_impact_exceeded",
    message: "Swap price impact exceeds 100bps",
  });
  const malformedImpactError = new SwapValidationError({
    stage: "quote",
    reason: "malformed_payload",
    message: "Swap price impact is missing or invalid",
  });
  const verificationError = new SwapValidationError({
    stage: "prepare",
    reason: "malformed_payload",
    message: "Jupiter swap transaction failed verification: route mismatch",
  });

  it("recognizes typed and message-shaped impact refusals only", () => {
    expect(isPriceImpactExceededError(impactError)).toBe(true);
    expect(isPriceImpactExceededError(new Error("Swap price impact exceeds 350bps"))).toBe(true);
    expect(
      isPriceImpactExceededError(
        new Error("wrapped", { cause: new Error("Swap price impact exceeds 500bps") }),
      ),
    ).toBe(true);
    expect(isPriceImpactExceededError(malformedImpactError)).toBe(false);
    expect(isPriceImpactExceededError(verificationError)).toBe(false);
    expect(isPriceImpactExceededError(new Error("Jupiter quote failed: 503"))).toBe(false);
  });

  it("treats price_impact_exceeded as transient and keeps other validation reasons terminal", () => {
    expect(isTransientSettlementError(impactError)).toBe(true);
    expect(isTransientSettlementError(new Error("Swap price impact exceeds 350bps"))).toBe(true);
    expect(
      isTransientSettlementError(
        new Error("wrapped", { cause: new Error("Swap price impact exceeds 500bps") }),
      ),
    ).toBe(true);
    expect(isTransientSettlementError(malformedImpactError)).toBe(false);
    expect(isTransientSettlementError(verificationError)).toBe(false);
    expect(isTransientSettlementError(new Error("Swap price impact is missing or invalid"))).toBe(
      false,
    );
    expect(
      isTransientSettlementError(
        new SwapValidationError({
          stage: "quote",
          reason: "slippage_exceeded",
          message: "Swap slippage 60bps exceeds 50bps",
        }),
      ),
    ).toBe(false);
    expect(
      isTransientSettlementError(
        new SwapValidationError({
          stage: "submit",
          reason: "stale_quote",
          message: "Jupiter quote age 31000ms is invalid",
        }),
      ),
    ).toBe(true);
  });

  it("retryableJob marks price_impact_exceeded retryable within expiresAt and terminal past it", async () => {
    const job = settlementJob({ expiresAt: 1_000_000, attempts: 0 });

    const unexpired = await retryableJob(job, 999_999, impactError);
    expect(unexpired.status).toBe("retryable");
    expect(unexpired.attempts).toBe(1);
    expect(unexpired.nextRetryAt).not.toBeNull();
    expect(unexpired.nextRetryAt ?? 0).toBeGreaterThan(999_999);
    expect(unexpired.error).toBe("Swap price impact exceeds 100bps");

    const expired = await retryableJob(job, 1_000_000, impactError);
    expect(expired.status).toBe("terminal");
    expect(expired.nextRetryAt).toBeNull();
    expect(expired.error).toContain("expired during outage; terminal");

    const malformed = await retryableJob(job, 999_999, verificationError);
    expect(malformed.status).toBe("terminal");
    expect(malformed.nextRetryAt).toBeNull();
  });
});

describe("issue #1253 Jupiter simulation slippage retry", () => {
  const JUPITER_V6 = "JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4";
  const jupiterSlippageError = (): Error =>
    new SwapValidationError({
      stage: "simulate",
      reason: "simulation_failed",
      message: `Swap simulation failed: {"InstructionError":[3,{"Custom":6001}]}; logs: Program ${JUPITER_V6} failed: custom program error: 0x1771`,
      cause: { InstructionError: [3, { Custom: 6001 }] },
    });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("retries an unexpired 6rwfXKDF-style 0x1771 receipt instead of terminalizing", async () => {
    captureWarnings();
    const rig = makeUnwindRig({
      impactBps: () => 10,
      simulateError: () => jupiterSlippageError(),
    });
    rig.saved.set(
      "exit:6rwfXKDFYjQTox1PqweczKSGNjZUuEkh9TZmmuhxVrAT:Hu7o93UsaRNPFR6VYwBTZKbthdd9Yw3GgcWwZbCtpump:36643515754:remainder",
      settlementJob({
        id: "exit:6rwfXKDFYjQTox1PqweczKSGNjZUuEkh9TZmmuhxVrAT:Hu7o93UsaRNPFR6VYwBTZKbthdd9Yw3GgcWwZbCtpump:36643515754:remainder",
      }),
    );

    const processed = await runCycle(rig);

    expect(processed[0]).toMatchObject({ status: "retryable", attempts: 1 });
    expect(processed[0]?.nextRetryAt ?? 0).toBeGreaterThan(BASE_NOW);
    expect(processed[0]?.error).toContain("0x1771");
    expect(rig.submits).toHaveLength(0);
  });

  it("terminalizes the same failure once the job expires", async () => {
    captureWarnings();
    const rig = makeUnwindRig({
      impactBps: () => 10,
      simulateError: () => jupiterSlippageError(),
    });
    rig.saved.set("settlement-1", settlementJob());

    const processed = await runCycle(rig, { now: EXPIRES_AT });

    expect(processed[0]).toMatchObject({ status: "terminal" });
    expect(processed[0]?.nextRetryAt).toBeNull();
    expect(processed[0]?.error).toContain("expired during outage; terminal");
  });

  it("keeps deterministic simulation failures immediately terminal", async () => {
    captureWarnings();
    const rig = makeUnwindRig({
      impactBps: () => 10,
      simulateError: () =>
        new SwapValidationError({
          stage: "simulate",
          reason: "simulation_failed",
          message: "Swap simulation failed: InsufficientFunds",
          cause: { InstructionError: [1, { Custom: 1 }] },
        }),
    });
    rig.saved.set("settlement-1", settlementJob());

    const processed = await runCycle(rig);

    expect(processed[0]).toMatchObject({ status: "terminal", attempts: 1 });
    expect(processed[0]?.nextRetryAt).toBeNull();
  });
});

describe("venue.quoteExit exitSettlementMaxImpactBps forwarding", () => {
  const descriptor = venueById("meteora-dlmm");

  function captureSwap() {
    const calls: VenueSwapRequest[] = [];
    const quoteSwap = (request: VenueSwapRequest): Effect.Effect<VenueSwapQuote, Error, never> =>
      Effect.sync(() => {
        calls.push(request);
        return {
          request,
          outAmountAtomic: 1_000_000n,
          minimumOutAmountAtomic: 1_000_000n,
          priceImpactBps: 0,
          quotedAt: 1,
          route: [{ inputMint: request.inputMint, outputMint: request.outputMint }],
          rawQuote: {},
        };
      });
    return { calls, quoteSwap };
  }

  const baseRequest = {
    inputMint: TOKEN,
    outputMint: SOL_MINT,
    inputAmountAtomic: 1_000_000n,
    inputDecimals: 6,
    outputDecimals: 9,
    inputPriceUsd: 1,
    outputPriceUsd: 100,
    slippageBps: 50,
  } as const;

  it("forwards the bounded unwind cap only when explicitly provided", async () => {
    const withCap = captureSwap();
    await Effect.runPromise(
      descriptor.quoteExit(
        { quoteSwap: withCap.quoteSwap },
        { ...baseRequest, exitSettlementMaxImpactBps: 350 },
      ),
    );
    expect(withCap.calls[0]?.exitSettlementMaxImpactBps).toBe(350);

    const withoutCap = captureSwap();
    await Effect.runPromise(descriptor.quoteExit({ quoteSwap: withoutCap.quoteSwap }, baseRequest));
    expect(withoutCap.calls[0]).toBeDefined();
    expect(withoutCap.calls[0] && "exitSettlementMaxImpactBps" in withoutCap.calls[0]).toBe(false);
  });
});

describe("EXIT_SETTLEMENT_MAX_IMPACT_BPS config registration", () => {
  async function loadConfig() {
    return Effect.runPromise(
      Effect.provide(
        Effect.gen(function* () {
          return yield* ConfigService;
        }),
        ConfigLive,
        { local: true },
      ),
    );
  }

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    clearConfigWarnings();
  });

  it("registers the key as known, hot-reloadable and bounded 100–500", async () => {
    expect(KNOWN_CONFIG_KEYS).toContain("EXIT_SETTLEMENT_MAX_IMPACT_BPS");
    expect([...KNOWN_CONFIG_KEYS]).toEqual([...KNOWN_CONFIG_KEYS].sort());
    expect(HOT_RELOADABLE_CONFIG_FIELD_NAMES.has("exitSettlementMaxImpactBps")).toBe(true);
    expect(HARD_MAX_SWAP_PRICE_IMPACT_BPS).toBe(100);
    expect(HARD_MAX_EXIT_SETTLEMENT_PRICE_IMPACT_BPS).toBe(500);
    expect(numericConfigLimitFor("EXIT_SETTLEMENT_MAX_IMPACT_BPS")).toEqual({
      min: 100,
      max: 500,
      fallback: 100,
      integer: true,
    });

    vi.stubEnv("EXIT_SETTLEMENT_MAX_IMPACT_BPS", undefined);
    clearConfigWarnings();
    const defaults = await loadConfig();
    expect(defaults.exitSettlementMaxImpactBps).toBe(100);
    expect(configWarnings.some((w) => w.name === "EXIT_SETTLEMENT_MAX_IMPACT_BPS")).toBe(false);

    vi.stubEnv("EXIT_SETTLEMENT_MAX_IMPACT_BPS", "350");
    expect((await loadConfig()).exitSettlementMaxImpactBps).toBe(350);

    clearConfigWarnings();
    vi.stubEnv("EXIT_SETTLEMENT_MAX_IMPACT_BPS", "0");
    expect((await loadConfig()).exitSettlementMaxImpactBps).toBe(100);
    expect(configWarnings).toContainEqual({
      name: "EXIT_SETTLEMENT_MAX_IMPACT_BPS",
      raw: "0",
      applied: "100",
    });

    clearConfigWarnings();
    vi.stubEnv("EXIT_SETTLEMENT_MAX_IMPACT_BPS", "600");
    expect((await loadConfig()).exitSettlementMaxImpactBps).toBe(500);
    expect(configWarnings).toContainEqual({
      name: "EXIT_SETTLEMENT_MAX_IMPACT_BPS",
      raw: "600",
      applied: "500",
    });

    clearConfigWarnings();
    vi.stubEnv("EXIT_SETTLEMENT_MAX_IMPACT_BPS", "350.2");
    expect((await loadConfig()).exitSettlementMaxImpactBps).toBe(351);
  });

  it("is hot-reloadable without rejecting the reload", () => {
    const current = defaultAppConfig({ exitSettlementMaxImpactBps: 100 });
    const next = defaultAppConfig({ exitSettlementMaxImpactBps: 350 });
    const plan = planConfigReload(current, next);
    expect(plan).toEqual({ kind: "apply", changed: ["exitSettlementMaxImpactBps"] });
    applyConfigReload(current, next);
    expect(current.exitSettlementMaxImpactBps).toBe(350);
  });

  it("registers the DB sidecar spec with matching bounds and integer normalization", () => {
    const spec = findDbConfigSpec("EXIT_SETTLEMENT_MAX_IMPACT_BPS");
    expect(spec).toMatchObject({
      field: "exitSettlementMaxImpactBps",
      min: 100,
      max: 500,
      default: 100,
      integer: true,
    });
    if (spec === undefined) throw new Error("EXIT_SETTLEMENT_MAX_IMPACT_BPS spec missing");
    expect(parseDbConfigValue(spec, "350")).toBe(350);
    expect(parseDbConfigValue(spec, "0")).toBe(100);
    expect(parseDbConfigValue(spec, "600")).toBe(500);
    expect(parseDbConfigValue(spec, "350.2")).toBe(351);
    expect(dbConfigKey("EXIT_SETTLEMENT_MAX_IMPACT_BPS")).toBe(
      "config.EXIT_SETTLEMENT_MAX_IMPACT_BPS",
    );

    const applied = applyDbConfigOverrides(
      defaultAppConfig(),
      new Map([[dbConfigKey("EXIT_SETTLEMENT_MAX_IMPACT_BPS"), "350"]]),
      undefined,
      {},
    );
    expect(applied.exitSettlementMaxImpactBps).toBe(350);

    const clamped = applyDbConfigOverrides(
      defaultAppConfig(),
      new Map([[dbConfigKey("EXIT_SETTLEMENT_MAX_IMPACT_BPS"), "600"]]),
      undefined,
      {},
    );
    expect(clamped.exitSettlementMaxImpactBps).toBe(500);
  });
});
