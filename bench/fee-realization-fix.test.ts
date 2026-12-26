/**
 * Regression tests for the #594 fee-realization fix:
 * - any claimed fee that cannot be compounded (headroom remainder, post-claim
 *   gate refusal, failed rebalance, unpriced claim) is converted to SOL instead
 *   of stranding as wallet tokens;
 * - conversion failures fail closed visibly (event + warning memory +
 *   fee-disposition summary) without debiting fees that stayed in the wallet;
 * - accounting continuity (basis, cumulative fees, conversion shortfall) holds.
 */
import { describe, expect, it, vi } from "vitest";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { program } from "../engine/program.js";
import { summarizeFeeDisposition } from "../engine/fee-disposition.js";
import {
  asOwner,
  makeAdapter,
  makeDatapiStats,
  makePool,
  makePosition,
  makeTestLayer,
  runProgramCycle,
} from "./helpers.js";
import { DbService, type AdapterApi } from "../engine/services.js";
import type { PositionRecord } from "../engine/db-service.js";
import type { AppConfig } from "../engine/config-service.js";
import type { PoolState } from "../engine/types.js";
import { SOL_MINT } from "../engine/constants.js";

const POOL = "FeeRealizationPool111111111111111111111111111111";
const POS_ID = "fee-realization-pos";

function config(overrides: Partial<AppConfig> = {}): Partial<AppConfig> {
  return {
    paperTrading: false,
    paperPortfolioUsd: 10_000,
    scanIntervalMs: 300,
    feeClaimIntervalMs: 10_000_000,
    autoCompoundFees: true,
    feeDestination: "compound",
    minCompoundFeesUsd: 0.05,
    compoundGasBufferUsd: 0.05,
    rebalanceGasCostSol: 0.00003,
    solPriceUsd: 150,
    harvestMinNetUsd: 0.02,
    harvestMaxCostPct: 0.15,
    harvestTxCostUsdEst: 0.001,
    maxPerPoolAllocationPct: 0.4,
    farmRewardsEnabled: false,
    watchlistPools: [POOL],
    autoUpdate: false,
    ...overrides,
  };
}

interface ClaimCycleInput {
  readonly configOverrides?: Partial<AppConfig>;
  readonly claimFeesUsd?: number;
  readonly pendingUsd?: number;
  readonly claimNetFeeX?: number;
  readonly claimNetFeeY?: number;
  readonly rebalanceFails?: boolean;
  readonly conversionError?: Error | null;
  readonly conversionOutputUsd?: number | null;
  readonly conversionLegResults?: ReadonlyArray<{
    readonly mint: string;
    readonly amountAtomic: string;
    readonly status: "converted" | "skipped" | "failed" | "unresolved";
    readonly outputAtomic: string | null;
    readonly signature: string | null;
    readonly error: string | null;
    readonly inputUsd?: number | null;
  }>;
  readonly includeConvert?: boolean;
  readonly positionOverrides?: Partial<PositionRecord>;
  readonly poolOverrides?: Partial<PoolState>;
}

async function runClaimCycle(input: ClaimCycleInput = {}) {
  const claimFeesUsd = input.claimFeesUsd ?? 5;
  const conversionCalls: Array<{
    readonly pool: string;
    readonly destination: string;
    readonly feeX: number;
    readonly feeY: number;
  }> = [];
  const claimSpy = vi.fn(() =>
    Effect.succeed({
      feeX: 150,
      feeY: 300,
      platformFeeX: 0,
      platformFeeY: 0,
      netFeeX: input.claimNetFeeX ?? 100,
      netFeeY: input.claimNetFeeY ?? 200,
      txSignature: "claim-tx",
      netFeesUsd: claimFeesUsd,
    }),
  );
  const rebalanceSpy = vi.fn(() =>
    input.rebalanceFails === true
      ? Effect.fail(new Error("rebalance simulation failed"))
      : Effect.succeed({ positionPubKey: POS_ID, txSignatures: ["compound-tx"] }),
  );
  const convert = (
    pool: string,
    destination: "accumulate-quote" | "accumulate-sol",
    feeX: number,
    feeY: number,
  ) => {
    conversionCalls.push({ pool, destination, feeX, feeY });
    if (input.conversionError != null) {
      return Effect.fail(input.conversionError);
    }
    const outputUsd =
      input.conversionOutputUsd === undefined
        ? feeX + feeY > 0
          ? (feeX / (input.claimNetFeeX ?? 100)) * claimFeesUsd
          : 0
        : input.conversionOutputUsd;
    const converted = {
      destination,
      outputAtomic: outputUsd === null ? null : 1n,
      outputUsd,
      txSignatures: ["convert-tx"],
    };
    if (input.conversionLegResults !== undefined) {
      return Effect.succeed({ ...converted, legResults: input.conversionLegResults });
    }
    return Effect.succeed(converted);
  };
  const baseOverrides: Partial<AdapterApi> = {
    getTokenPrices: () => Effect.succeed({ [SOL_MINT]: 200 }),
    getAllWalletPositions: () =>
      Effect.succeed([
        {
          positionPubKey: POS_ID,
          poolAddress: POOL,
          lowerBinId: 4980,
          upperBinId: 5020,
        },
      ]),
    // SAFETY: the mock mirrors the adapter claim surface for this fixture.
    claimFees: claimSpy as never,
    getPositionValueUsd: () => Effect.succeed(1_000),
    // SAFETY: the mock mirrors the adapter rebalance surface for this fixture.
    rebalancePosition: rebalanceSpy as never,
    claimRewards: () =>
      Effect.succeed({ skipped: true, skipReason: null, rewards: [], txSignatures: [] }),
    getClaimableFeesUsd: () => Effect.succeed(input.pendingUsd ?? claimFeesUsd),
  };
  const adapterOverrides: Partial<AdapterApi> =
    input.includeConvert === false
      ? baseOverrides
      : {
          ...baseOverrides,
          convertClaimedFees: (
            pool: string,
            destination: "accumulate-quote" | "accumulate-sol",
            feeX: number,
            feeY: number,
          ) => convert(pool, destination, feeX, feeY),
        };
  const layer = makeTestLayer({
    adapter: makeAdapter(
      {
        [POOL]: makePool({
          address: POOL,
          tvlUsd: 100_000,
          fees24hUsd: 100,
          ...input.poolOverrides,
        }),
      },
      adapterOverrides,
    ),
    configOverrides: config(input.configOverrides),
    datapi: {
      getPoolData: (addr: string) =>
        Effect.succeed(addr === POOL ? makeDatapiStats({ address: POOL }) : null),
    },
  });
  const test = Effect.gen(function* () {
    const db = yield* DbService;
    yield* db.savePosition({
      ...makePosition({
        poolAddress: POOL,
        positionPubKey: POS_ID,
        lastFeeClaimAt: 0,
        depositedUsd: 1_000,
        currentValueUsd: 1_000,
        timestamp: Date.now() - 3_600_000,
      }),
      ...input.positionOverrides,
    });
    yield* runProgramCycle(program, { cycles: 2, fallbackMs: 2_500 });
    const saved = yield* db.getPosition(POS_ID);
    const events = yield* db.getPositionEvents(POOL);
    return { saved, events };
  });
  const outcome = await Effect.runPromise(
    asOwner<
      Effect.Effect<
        {
          saved: PositionRecord | undefined;
          events: ReadonlyArray<{
            event: string;
            valueUsd: number | null;
            feesUsd: number | null;
            metadata: string | null;
          }>;
        },
        Error,
        never
      >
    >(Effect.provide(test, layer)),
  );
  return {
    ...outcome,
    conversionCalls,
    claimCalls: claimSpy.mock.calls.length,
    rebalanceCalls: rebalanceSpy.mock.calls.length,
  };
}

const TestMetadataSchema = Schema.Struct({
  kind: Schema.optional(Schema.String),
  disposition: Schema.optional(Schema.String),
  error: Schema.optional(Schema.String),
  pendingIdle: Schema.optional(Schema.Boolean),
  deferredFeesUsd: Schema.optional(Schema.Number),
  bookedNetFeesUsd: Schema.optional(Schema.Number),
  conversionShortfallUsd: Schema.optional(Schema.Number),
});

type TestMetadata = typeof TestMetadataSchema.Type;

function metadataOf(raw: string | null): Partial<TestMetadata> {
  try {
    return Schema.decodeUnknownSync(TestMetadataSchema)(JSON.parse(raw ?? "{}"));
  } catch {
    return {};
  }
}

describe("fee-realization fix (#594)", () => {
  it("converts the un-compounded remainder to SOL when headroom caps the compound", async () => {
    // Portfolio $10,000 × 0.10008 = $1,000.80 cap; exposure $1,000 -> $0.80
    // headroom, so $0.80 of the $5 claim compounds and $4.20 must convert.
    const out = await runClaimCycle({
      configOverrides: { maxPerPoolAllocationPct: 0.10008 },
    });
    expect(out.claimCalls).toBe(1);
    expect(out.rebalanceCalls).toBe(1);
    expect(out.conversionCalls).toEqual([
      { pool: POOL, destination: "accumulate-sol", feeX: 84, feeY: 168 },
    ]);
    expect(out.saved?.depositedUsd).toBeCloseTo(1_000.8);
    expect(out.saved?.cumulativeFeesClaimedUsd).toBeCloseTo(5);
    const compound = out.events.find((event) => event.event === "COMPOUND");
    expect(compound?.valueUsd).toBeCloseTo(0.8);
    const compoundMeta = metadataOf(compound?.metadata ?? null);
    expect(compoundMeta.disposition).toBe("compounded");
    expect(compoundMeta.deferredFeesUsd).toBeCloseTo(4.2);
    const accumulation = out.events.find(
      (event) => event.event === "CLAIM" && metadataOf(event.metadata).kind === "fee_accumulation",
    );
    expect(accumulation?.valueUsd).toBeCloseTo(4.2);
    const accumulationMeta = metadataOf(accumulation?.metadata ?? null);
    expect(accumulationMeta.disposition).toBe("converted_sol");
    expect(accumulationMeta.bookedNetFeesUsd).toBeCloseTo(4.2);
    const summary = summarizeFeeDisposition(out.events);
    expect(summary.idleFeeTokensUsd).toBeCloseTo(0);
    expect(summary.compoundedFeesUsd).toBeCloseTo(0.8);
    expect(summary.convertedToSolUsd).toBeCloseTo(4.2);
  });

  it("falls back to SOL conversion when the compound rebalance fails", async () => {
    const out = await runClaimCycle({ rebalanceFails: true });
    expect(out.claimCalls).toBe(1);
    expect(out.rebalanceCalls).toBe(1);
    expect(out.conversionCalls).toEqual([
      { pool: POOL, destination: "accumulate-sol", feeX: 100, feeY: 200 },
    ]);
    expect(out.events.some((event) => event.event === "COMPOUND")).toBe(false);
    expect(out.saved?.depositedUsd).toBeCloseTo(1_000);
    expect(out.saved?.cumulativeFeesClaimedUsd).toBeCloseTo(5);
    const accumulation = out.events.find(
      (event) => event.event === "CLAIM" && metadataOf(event.metadata).kind === "fee_accumulation",
    );
    expect(metadataOf(accumulation?.metadata ?? null).disposition).toBe("converted_sol");
    const summary = summarizeFeeDisposition(out.events);
    expect(summary.idleFeeTokensUsd).toBeCloseTo(0);
    expect(summary.convertedToSolUsd).toBeCloseTo(5);
  });

  it("records a failed conversion visibly and leaves fees un-debited (fail closed)", async () => {
    const out = await runClaimCycle({
      configOverrides: { autoCompoundFees: false, feeDestination: "compound" },
      conversionError: new Error("jupiter route unavailable"),
    });
    expect(out.claimCalls).toBe(1);
    expect(out.saved?.cumulativeFeesClaimedUsd).toBeCloseTo(5);
    const failure = out.events.find(
      (event) =>
        event.event === "CLAIM" && metadataOf(event.metadata).kind === "fee_conversion_failure",
    );
    expect(failure).toBeDefined();
    const meta = metadataOf(failure?.metadata ?? null);
    expect(meta.disposition).toBe("idle_fee_tokens");
    expect(meta.pendingIdle).toBe(true);
    expect(meta.bookedNetFeesUsd).toBeCloseTo(5);
    expect(String(meta.error)).toContain("jupiter route unavailable");
    const summary = summarizeFeeDisposition(out.events);
    expect(summary.idleFeeTokensUsd).toBeCloseTo(5);
    expect(summary.conversionFailureEvents).toBe(1);
    expect(summary.feeEfficiencyPct).toBeCloseTo(0);
  });

  it("books a conversion shortfall against cumulative fees without double-counting", async () => {
    const out = await runClaimCycle({
      configOverrides: { autoCompoundFees: false, feeDestination: "accumulate-sol" },
      conversionOutputUsd: 4.75,
    });
    expect(out.saved?.cumulativeFeesClaimedUsd).toBeCloseTo(4.75);
    const accumulation = out.events.find(
      (event) => event.event === "CLAIM" && metadataOf(event.metadata).kind === "fee_accumulation",
    );
    const meta = metadataOf(accumulation?.metadata ?? null);
    expect(meta.conversionShortfallUsd).toBeCloseTo(0.25);
    expect(meta.bookedNetFeesUsd).toBeCloseTo(5);
    expect(meta.disposition).toBe("converted_sol");
    const summary = summarizeFeeDisposition(out.events);
    expect(summary.claimedFeesUsd).toBeCloseTo(5);
    expect(summary.convertedToSolUsd).toBeCloseTo(4.75);
    expect(summary.conversionShortfallUsd).toBeCloseTo(0.25);
    expect(summary.feeRetentionPct).toBeCloseTo(95);
    expect(summary.idleFeeTokensUsd).toBeCloseTo(0);
  });

  it("records a visible failure when a live adapter lacks the conversion seam", async () => {
    const out = await runClaimCycle({
      configOverrides: { autoCompoundFees: false, feeDestination: "compound" },
      includeConvert: false,
    });
    expect(out.claimCalls).toBe(1);
    const failure = out.events.find(
      (event) =>
        event.event === "CLAIM" && metadataOf(event.metadata).kind === "fee_conversion_failure",
    );
    expect(failure).toBeDefined();
    expect(String(metadataOf(failure?.metadata ?? null).error)).toContain(
      "does not support claimed-fee conversion",
    );
    expect(summarizeFeeDisposition(out.events).idleFeeTokensUsd).toBeCloseTo(5);
  });
});
