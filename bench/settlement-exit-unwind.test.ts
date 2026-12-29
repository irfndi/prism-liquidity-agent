import { describe, expect, it } from "vitest";
import * as Effect from "effect/Effect";
import {
  processSettlementJobs,
  type SettlementProcessorInput,
} from "../engine/autonomous-runtime.js";
import { isTransientSettlementError, retryableJob } from "../engine/autonomous/settlement-retry.js";
import { SOL_MINT } from "../engine/constants.js";
import { SwapValidationError } from "../engine/errors.js";
import type { AdapterApi } from "../engine/services.js";
import type { SettlementJobRecord } from "../engine/types.js";
import { makeAdapter, makeDb, makePosition } from "./helpers.js";
import { ensureFakeShortfallBloodBinary } from "./fake-shortfall-blood-worker.js";

ensureFakeShortfallBloodBinary();

// Issue #1232: field cases (LEAN/SOL $30.18 remainder at 220.9bps full /
// 211.1bps 1/8 chunk; Pilly at 105.4bps) show the static 100bps swap cap
// terminalizes a post-close exit remainder and strands the memecoin bag.

const TOKEN = "exit-unwind-mint";
const DECIMALS = 6;
const TOKEN_PRICE = 0.03;
const SOL_PRICE = 100;
const FULL = 1_000_000_000n; // 1000 tokens at 6dp = $30 spot
const EXPIRES_AT = 100_000_000;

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

interface QuoteAttemptRecord {
  readonly amountAtomic: bigint;
  readonly capBps: number;
}

interface Rig {
  readonly adapter: AdapterApi;
  readonly db: ReturnType<typeof makeDb>;
  readonly saved: Map<string, SettlementJobRecord>;
  readonly submits: Array<{ readonly amountAtomic: bigint }>;
  readonly quoteAttempts: Array<QuoteAttemptRecord>;
}

function priceImpactExceeded(capBps: number): SwapValidationError {
  return new SwapValidationError({
    stage: "quote",
    reason: "price_impact_exceeded",
    message: `Swap price impact exceeds ${capBps}bps`,
  });
}

function makeRig(impactBps: (amountAtomic: bigint) => number): Rig {
  const saved = new Map<string, SettlementJobRecord>();
  const submits: Array<{ readonly amountAtomic: bigint }> = [];
  const quoteAttempts: Array<QuoteAttemptRecord> = [];
  let walletTokens = FULL;
  let solBalance = 1_000_000_000_000n;

  const quoteOut = (amountAtomic: bigint) => {
    const spotUsd = (Number(amountAtomic) / 10 ** DECIMALS) * TOKEN_PRICE;
    const impact = impactBps(amountAtomic) / 10_000;
    const quotedUsd = spotUsd * (1 - impact);
    return BigInt(Math.round((quotedUsd / SOL_PRICE) * 1e9));
  };

  const adapter = makeAdapter(
    {},
    {
      getTokenPrices: () => Effect.succeed({ [TOKEN]: TOKEN_PRICE, [SOL_MINT]: SOL_PRICE }),
      getTokenDecimals: () => Effect.succeed(DECIMALS),
      getTokenBalance: () => Effect.succeed(walletTokens),
      getNativeSolBalance: () => Effect.succeed(solBalance),
      quoteSwap: (request) =>
        Effect.gen(function* () {
          const capBps = request.exitSettlementMaxImpactBps ?? 100;
          quoteAttempts.push({ amountAtomic: request.amountAtomic, capBps });
          if (impactBps(request.amountAtomic) > capBps) {
            return yield* Effect.fail(priceImpactExceeded(capBps));
          }
          return {
            request,
            outAmountAtomic: quoteOut(request.amountAtomic),
            minimumOutAmountAtomic: 1n,
            priceImpactBps: impactBps(request.amountAtomic),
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
    finalizeSettlementGroup: () => Effect.succeed(undefined),
  });

  return { adapter, db, saved, submits, quoteAttempts };
}

async function runProcessorCycle(
  rig: Rig,
  now: number,
  exitSettlementMaxImpactBps?: number,
): Promise<ReadonlyArray<SettlementJobRecord>> {
  const baseInput: SettlementProcessorInput = {
    adapter: rig.adapter,
    db: rig.db,
    jobs: [...rig.saved.values()],
    mode: "live",
    now,
    maxSwapSlippageBps: 50,
    solPriceUsd: SOL_PRICE,
    settlementMaxImpactPct: 5,
    ...(exitSettlementMaxImpactBps === undefined ? undefined : { exitSettlementMaxImpactBps }),
  };
  return Effect.runPromise(processSettlementJobs(baseInput));
}

describe("settlement exit-unwind impact cap (#1232)", () => {
  it("treats price_impact_exceeded as retryable within expiry instead of terminal on attempt 1", async () => {
    expect(isTransientSettlementError(new Error("Swap price impact exceeds 100bps"))).toBe(true);
    expect(
      isTransientSettlementError(new Error('SwapValidationError: reason="price_impact_exceeded"')),
    ).toBe(true);

    const job = settlementJob();
    const unexpired = await retryableJob(
      job,
      10_000,
      new Error("Swap price impact exceeds 100bps"),
    );
    expect(unexpired.status).toBe("retryable");
    expect(unexpired.attempts).toBe(1);
    expect(unexpired.nextRetryAt).not.toBeNull();

    const expired = await retryableJob(
      job,
      EXPIRES_AT,
      new Error("Swap price impact exceeds 100bps"),
    );
    expect(expired.status).toBe("terminal");
  });

  it("keeps the default 100bps cap inert: refusal stays retryable and never terminalizes", async () => {
    const rig = makeRig(() => 220);
    rig.saved.set("settlement-1", settlementJob());

    await runProcessorCycle(rig, 10_000);

    expect(rig.submits).toHaveLength(0);
    expect(rig.quoteAttempts.every((attempt) => attempt.capBps === 100)).toBe(true);
    // Full + ½/¼/⅛ probes all refused at 100bps.
    expect(rig.quoteAttempts).toHaveLength(4);
    const job = rig.saved.get("settlement-1");
    expect(job?.status).toBe("retryable");
    expect(job?.attempts).toBe(1);
    expect(job?.nextRetryAt).not.toBeNull();
    expect(job?.error).toContain("price impact exceeds 100bps");
  });

  it("retries at the bounded exit unwind cap only after the 100bps full + dyadic probes fail", async () => {
    // Field LEAN shape: 220bps full, 211bps at the 1/8 chunk — pool base fee
    // alone exceeds 100bps, so no dyadic split can pass at the strict cap.
    const rig = makeRig((amount) => {
      if (amount === FULL) return 220;
      if (amount === FULL / 2n) return 215;
      if (amount === FULL / 4n) return 212;
      return 211;
    });
    rig.saved.set("settlement-1", settlementJob());

    await runProcessorCycle(rig, 10_000, 300);

    // Strict pass: full + ½/¼/⅛ at 100bps; then one relaxed full quote at 300.
    expect(rig.quoteAttempts.map((attempt) => attempt.capBps)).toEqual([100, 100, 100, 100, 300]);
    expect(rig.submits).toEqual([{ amountAtomic: FULL }]);
    const job = rig.saved.get("settlement-1");
    expect(job?.status).toBe("confirmed");
    expect(job?.error).toBeNull();
  });

  it("does not invoke the unwind cap when the strict path already succeeds", async () => {
    const rig = makeRig(() => 50);
    rig.saved.set("settlement-1", settlementJob());

    await runProcessorCycle(rig, 10_000, 300);

    expect(rig.quoteAttempts.map((attempt) => attempt.capBps)).toEqual([100]);
    expect(rig.submits).toEqual([{ amountAtomic: FULL }]);
    expect(rig.saved.get("settlement-1")?.status).toBe("confirmed");
  });

  it("stays retryable then terminalizes at expiry when even the unwind cap is exceeded", async () => {
    const rig = makeRig(() => 600);
    rig.saved.set("settlement-1", settlementJob());

    await runProcessorCycle(rig, 10_000, 500);

    expect(rig.submits).toHaveLength(0);
    expect(rig.quoteAttempts.map((attempt) => attempt.capBps)).toEqual([
      100, 100, 100, 100, 500, 500, 500, 500,
    ]);
    const retried = rig.saved.get("settlement-1");
    expect(retried?.status).toBe("retryable");
    expect(retried?.error).toContain("price impact exceeds 500bps");

    await runProcessorCycle(rig, EXPIRES_AT, 500);
    expect(rig.saved.get("settlement-1")?.status).toBe("terminal");
  });

  it("clamps the configured unwind cap to the 500bps hard ceiling", async () => {
    const rig = makeRig(() => 450);
    rig.saved.set("settlement-1", settlementJob());

    await runProcessorCycle(rig, 10_000, 900);

    const relaxed = rig.quoteAttempts.filter((attempt) => attempt.capBps > 100);
    expect(relaxed).toHaveLength(1);
    expect(relaxed[0]?.capBps).toBe(500);
    expect(rig.saved.get("settlement-1")?.status).toBe("confirmed");
  });
});
