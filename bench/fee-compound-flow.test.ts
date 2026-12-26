/** Auto-compound claim flow: fees below the compound threshold stay pending in
 * the position (skip claim), while fees that clear the threshold are claimed
 * and redeposited up to the remaining per-pool allocation headroom. */
import { describe, expect, it, vi } from "vitest";
import * as Effect from "effect/Effect";
import { compoundAllocationHeadroomUsd, resolveCompoundTargetUsd } from "../engine/fee-capture.js";
import { program } from "../engine/program.js";
import {
  makePool,
  makePosition,
  makeTestLayer,
  makeAdapter,
  makeDatapiStats,
  asOwner,
  runProgramCycle,
} from "./helpers.js";
import { DbService, type AdapterApi } from "../engine/services.js";
import type { PositionRecord } from "../engine/db-service.js";
import type { AppConfig } from "../engine/config-service.js";
import type { PoolState } from "../engine/types.js";
import { SOL_MINT } from "../engine/constants.js";

const POOL = "CompoundPool11111111111111111111111111111111111";
const POS_ID = "compound-pos";

function compoundConfig(overrides: Partial<AppConfig> = {}): Partial<AppConfig> {
  return {
    paperTrading: false,
    paperPortfolioUsd: 10_000,
    scanIntervalMs: 300,
    feeClaimIntervalMs: 10_000_000,
    autoCompoundFees: true,
    feeDestination: "compound",
    minCompoundFeesUsd: 0.5,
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

async function runCompoundCycle(overrides: {
  pendingUsd: number;
  claimFeesUsd: number;
  configOverrides?: Partial<AppConfig>;
  positionOverrides?: Partial<PositionRecord>;
  poolOverrides?: Partial<PoolState>;
  positionMark?: number | null;
}) {
  const claimSpy = vi.fn((..._args: unknown[]) =>
    Effect.succeed({
      feeX: 150,
      feeY: 300,
      platformFeeX: 0,
      platformFeeY: 0,
      netFeeX: 100,
      netFeeY: 200,
      txSignature: "claim-tx",
      netFeesUsd: overrides.claimFeesUsd,
    }),
  );
  const rebalanceSpy = vi.fn((..._args: unknown[]) =>
    Effect.succeed({ positionPubKey: POS_ID, txSignatures: ["compound-tx"] }),
  );
  const adapterOverrides: Partial<AdapterApi> = {
    // Dynamic provider print for price reads on this path.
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
    // SAFETY: The mock mirrors the adapter's claim/compound call surface for this
    // fixture; the test only asserts call counts and the forwarded top-up args.
    claimFees: claimSpy as never,
    getPositionValueUsd: () =>
      Effect.succeed(overrides.positionMark === undefined ? 1_000 : overrides.positionMark),
    // SAFETY: The mock rebalance returns the same preserved position identity
    // the engine's compound path expects, with one synthetic tx signature.
    rebalancePosition: rebalanceSpy as never,
    claimRewards: () =>
      Effect.succeed({
        skipped: true,
        skipReason: null,
        rewards: [],
        txSignatures: [],
      }),
    getClaimableFeesUsd: () => Effect.succeed(overrides.pendingUsd),
  };
  const layer = makeTestLayer({
    adapter: makeAdapter(
      {
        [POOL]: makePool({
          address: POOL,
          tvlUsd: 100_000,
          fees24hUsd: 100,
          ...overrides.poolOverrides,
        }),
      },
      adapterOverrides,
    ),
    configOverrides: compoundConfig(overrides.configOverrides),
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
        // An hour old: the derived [compound-gate] reads exposure over a
        // position age of at least ten minutes, so a just-created position
        // cannot compound whatever its balance.
        timestamp: Date.now() - 3_600_000,
      }),
      ...overrides.positionOverrides,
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
    claimCalls: claimSpy.mock.calls.length,
    rebalanceCalls: rebalanceSpy.mock.calls,
  };
}

interface CompoundEventMetadata {
  readonly compoundedFeesUsd?: number;
  readonly deferredFeesUsd?: number;
}

function parseCompoundMetadata(raw: string | null): CompoundEventMetadata {
  const parsed: unknown = JSON.parse(raw ?? "{}");
  if (Object.prototype.toString.call(parsed) !== "[object Object]") return {};
  // SAFETY: The engine writes this event metadata as a JSON object; missing
  // optional numeric fields are simply undefined on the typed view.
  return parsed as CompoundEventMetadata;
}

describe("compound allocation helpers", () => {
  it("computes remaining headroom and fails closed on unusable inputs", () => {
    expect(
      compoundAllocationHeadroomUsd({
        portfolioValueUsd: 2_000,
        maxPerPoolAllocationPct: 0.15,
        poolExposureUsd: 100,
      }),
    ).toBeCloseTo(200);
    expect(
      compoundAllocationHeadroomUsd({
        portfolioValueUsd: Number.NaN,
        maxPerPoolAllocationPct: 0.15,
        poolExposureUsd: 100,
      }),
    ).toBe(0);
    expect(
      compoundAllocationHeadroomUsd({
        portfolioValueUsd: 2_000,
        maxPerPoolAllocationPct: 0.15,
        poolExposureUsd: 500,
      }),
    ).toBe(0);
  });

  it("caps the compound target at the smaller of fees and headroom", () => {
    expect(resolveCompoundTargetUsd({ netFeesUsd: 5, headroomUsd: 0.8 })).toBe(0.8);
    expect(resolveCompoundTargetUsd({ netFeesUsd: 0.4, headroomUsd: 5 })).toBe(0.4);
    expect(resolveCompoundTargetUsd({ netFeesUsd: Number.NaN, headroomUsd: 5 })).toBe(0);
    expect(resolveCompoundTargetUsd({ netFeesUsd: 5, headroomUsd: 0 })).toBe(0);
  });
});

describe("auto-compound claim flow", () => {
  it("skips the claim while pending fees are below the compound threshold", async () => {
    const out = await runCompoundCycle({ pendingUsd: 0.2, claimFeesUsd: 0.2 });
    expect(out.claimCalls).toBe(0);
    expect(out.rebalanceCalls).toHaveLength(0);
    expect(out.saved?.lastFeeClaimAt).toBe(0);
    expect(out.saved?.cumulativeFeesClaimedUsd).toBe(0);
    expect(out.events.some((e) => e.event === "COMPOUND")).toBe(false);
  });

  it("claims and compounds fees above the threshold and updates cost basis", async () => {
    const out = await runCompoundCycle({ pendingUsd: 5, claimFeesUsd: 5 });
    expect(out.claimCalls).toBe(1);
    expect(out.rebalanceCalls).toHaveLength(1);
    const topUp = out.rebalanceCalls[0]?.[4];
    expect(topUp).toEqual({ amountXAtomic: 100n, amountYAtomic: 200n });
    expect(out.saved?.depositedUsd).toBeCloseTo(1_005);
    expect(out.saved?.highestValueUsd).toBeCloseTo(1_005);
    expect(out.saved?.cumulativeFeesClaimedUsd).toBeCloseTo(5);
    const compoundEvent = out.events.find((e) => e.event === "COMPOUND");
    expect(compoundEvent).toBeDefined();
    expect(compoundEvent?.valueUsd).toBeCloseTo(5);
    const metadata = parseCompoundMetadata(compoundEvent?.metadata ?? null);
    expect(metadata.compoundedFeesUsd).toBeCloseTo(5);
    expect(metadata.deferredFeesUsd).toBeCloseTo(0);
  });

  it("compounds only up to remaining per-pool allocation headroom", async () => {
    // portfolio $10,000 × 0.10008 = $1,000.80 cap; position exposure $1,000
    // -> $0.80 headroom, above the ~$0.55 gate and below the $5 fees.
    const out = await runCompoundCycle({
      pendingUsd: 5,
      claimFeesUsd: 5,
      configOverrides: { maxPerPoolAllocationPct: 0.10008 },
    });
    expect(out.claimCalls).toBe(1);
    expect(out.rebalanceCalls).toHaveLength(1);
    const topUp = out.rebalanceCalls[0]?.[4];
    expect(topUp).toEqual({ amountXAtomic: 16n, amountYAtomic: 32n });
    expect(out.saved?.depositedUsd).toBeCloseTo(1_000.8);
    expect(out.saved?.cumulativeFeesClaimedUsd).toBeCloseTo(5);
    const compoundEvent = out.events.find((e) => e.event === "COMPOUND");
    expect(compoundEvent?.valueUsd).toBeCloseTo(0.8);
    const metadata = parseCompoundMetadata(compoundEvent?.metadata ?? null);
    expect(metadata.compoundedFeesUsd).toBeCloseTo(0.8);
    expect(metadata.deferredFeesUsd).toBeCloseTo(4.2);
  });

  it("skips the claim while the position is out of range (fees stay pending)", async () => {
    const out = await runCompoundCycle({
      pendingUsd: 5,
      claimFeesUsd: 5,
      poolOverrides: { activeBinId: 6000 },
    });
    expect(out.claimCalls).toBe(0);
    expect(out.rebalanceCalls).toHaveLength(0);
    expect(out.saved?.cumulativeFeesClaimedUsd).toBe(0);
    expect(out.events.some((e) => e.event === "COMPOUND")).toBe(false);
  });

  it("skips the claim while the position mark is stale/unknown", async () => {
    const out = await runCompoundCycle({
      pendingUsd: 5,
      claimFeesUsd: 5,
      positionMark: null,
    });
    expect(out.claimCalls).toBe(0);
    expect(out.rebalanceCalls).toHaveLength(0);
    expect(out.saved?.cumulativeFeesClaimedUsd).toBe(0);
    expect(out.events.some((e) => e.event === "COMPOUND")).toBe(false);
  });

  it("claims and converts to SOL when per-pool allocation headroom is exhausted", async () => {
    const out = await runCompoundCycle({
      pendingUsd: 5,
      claimFeesUsd: 5,
      // $10,000 portfolio × 5% = $500 cap < $1,000 exposure -> $0 headroom.
      configOverrides: { maxPerPoolAllocationPct: 0.05 },
    });
    expect(out.claimCalls).toBe(1);
    expect(out.rebalanceCalls).toHaveLength(0);
    expect(out.saved?.cumulativeFeesClaimedUsd).toBeCloseTo(5);
    expect(out.events.some((e) => e.event === "CLAIM")).toBe(true);
    expect(out.events.some((e) => e.event === "COMPOUND")).toBe(false);
  });
});
