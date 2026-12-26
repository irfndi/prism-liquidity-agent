import { describe, it, expect, vi } from "vitest";
import * as Effect from "effect/Effect";
import { program } from "../engine/program.js";
import type { AppConfig } from "../engine/config-service.js";
import { DbService, type AdapterApi } from "../engine/services.js";
import {
  makeAdapter,
  makeTestLayer,
  makePool,
  makePosition,
  asOwner,
  runProgramCycle,
} from "./helpers.js";

// ─── Wave 8: periodic LM reward claim cycle (full engine loop) ───────────────
// A farm position with pending rewards must see exactly ONE reward CLAIM event
// and one cumulative increment, even across many claim cycles (the adapter
// reports "skipped" once on-chain pending amounts reset). Swap-fee accounting
// must stay fee-pure throughout.

const FARM_POOL = "PoolFarmRewards11111111111111111111111111";
const FARM_POS = "pos-farm-1";
const REWARD_MINT = "RewardMint111111111111111111111111111111111";

function makeLoopAdapter(
  claimRewards: AdapterApi["claimRewards"],
  pendingRewardsUsd?: number | null,
): AdapterApi {
  const adapter = makeAdapter(
    { [FARM_POOL]: makePool({ address: FARM_POOL, activeBinId: 5000, fees24hUsd: 3_000 }) },
    {
      hasWallet: () => true,
      getWalletAddress: () => "Wallet111",
      getWalletHoldings: () => Effect.succeed(new Map()),
      getNativeSolBalance: () => Effect.succeed(10_000_000_000n),
      getPositions: (poolAddress: string) =>
        Effect.succeed(
          poolAddress === FARM_POOL
            ? [
                {
                  id: FARM_POS,
                  poolAddress: FARM_POOL,
                  poolName: "SOL/USDC",
                  lowerBinId: 4980,
                  upperBinId: 5020,
                  liquidityShares: 0n,
                  depositedUsd: 1_000,
                  currentValueUsd: 1_000,
                  unrealizedPnlUsd: 0,
                  feesEarnedUsd: 0,
                  openedAt: Date.now(),
                },
              ]
            : [],
        ),
      getAllWalletPositions: () =>
        Effect.succeed([
          { poolAddress: FARM_POOL, positionPubKey: FARM_POS, lowerBinId: 4980, upperBinId: 5020 },
        ]),
      claimFees: () =>
        Effect.succeed({
          txSignature: "",
          feeX: 0,
          feeY: 0,
          platformFeeX: 0,
          platformFeeY: 0,
          netFeeX: 0,
          netFeeY: 0,
        }),
      claimRewards,
    },
  );
  if (pendingRewardsUsd !== undefined) {
    return Object.assign(adapter, {
      getClaimableRewardsUsd: () => Effect.succeed(pendingRewardsUsd),
    });
  }
  return adapter;
}

function makeLoopLayer(opts: { adapter: AdapterApi; configOverrides?: Partial<AppConfig> }) {
  return makeTestLayer({
    adapter: opts.adapter,
    configOverrides: {
      watchlistPools: [FARM_POOL],
      paperTrading: false,
      scanIntervalMs: 100,
      feeClaimIntervalMs: 0,
      autoUpdate: false,
      agentHttpPort: 0,
      ...opts.configOverrides,
    },
  });
}

describe("periodic reward claim cycle", () => {
  it("(v) zero-fee farm position claims once, then the re-armed gate suppresses further claims within the interval", async () => {
    const claimRewards = vi.fn(() =>
      Effect.succeed({
        skipped: false,
        skipReason: null,
        txSignatures: ["tx-reward-1"],
        rewards: [{ mint: REWARD_MINT, amountAtomic: 250_000_000, amountUsd: 100 }],
      }),
    );
    const layer = makeLoopLayer({
      adapter: makeLoopAdapter(claimRewards),
      // Interval far longer than the test window: after the first successful
      // reward claim re-arms the gate, no later cycle may even ask the SDK.
      configOverrides: { feeClaimIntervalMs: 10_000 },
    });

    const outcome = await Effect.runPromise(
      // SAFETY: This test fixture is constructed to satisfy the asserted service/domain contract and is exercised by the surrounding test.
      Effect.provide(
        Effect.gen(function* () {
          const db = yield* DbService;
          yield* db.savePosition(
            makePosition({
              poolAddress: FARM_POOL,
              positionPubKey: FARM_POS,
              lastFeeClaimAt: 0,
            }),
          );
          yield* runProgramCycle(program, { cycles: 4, fallbackMs: 1_500 });
          const positions = yield* db.getAllPositions();
          const events = yield* db.getPositionEvents(FARM_POOL);
          return { positions, events };
        }),
        layer,
      ) as Effect.Effect<never, Error, never>,
    );

    const { positions, events } = asOwner<{
      positions: ReadonlyArray<{
        cumulativeFeesClaimedUsd: number;
        cumulativeRewardsClaimedUsd: number;
      }>;
      events: ReadonlyArray<{ event: string; feesUsd: number | null; metadata: string | null }>;
    }>(outcome);

    // Exactly one claim across ~15 scheduled cycles: the first claim re-armed
    // lastFeeClaimAt, so the shared gate stayed closed for the interval.
    expect(claimRewards).toHaveBeenCalledTimes(1);

    const pos = positions.find((p) => "cumulativeRewardsClaimedUsd" in p)!;
    expect(pos.cumulativeRewardsClaimedUsd).toBeCloseTo(100, 8);
    // Swap-fee accounting untouched by rewards.
    expect(pos.cumulativeFeesClaimedUsd).toBe(0);

    const rewardEvents = events.filter((e) => e.metadata?.includes("lm_reward"));
    expect(rewardEvents).toHaveLength(1);
    expect(rewardEvents[0]!.event).toBe("CLAIM");
    // fees_usd stays NULL on reward rows — fee queries stay fee-pure.
    expect(rewardEvents[0]!.feesUsd).toBeNull();
    expect(rewardEvents[0]!.metadata).toContain(REWARD_MINT);
    expect(rewardEvents[0]!.metadata).toContain("tx-reward-1");
  });

  it("(v) skips LM reward claims when pending USD is below ATA rent + tx fee floor", async () => {
    const claimRewards = vi.fn(() =>
      Effect.succeed({
        skipped: false,
        skipReason: null,
        txSignatures: ["tx-reward-tiny"],
        rewards: [{ mint: REWARD_MINT, amountAtomic: 1, amountUsd: 0.001 }],
      }),
    );
    const layer = makeLoopLayer({
      adapter: makeLoopAdapter(claimRewards, 0.001),
      configOverrides: { feeClaimIntervalMs: 0 },
    });

    await Effect.runPromise(
      // SAFETY: This test fixture is constructed to satisfy the asserted service/domain contract and is exercised by the surrounding test.
      Effect.provide(
        Effect.gen(function* () {
          const db = yield* DbService;
          yield* db.savePosition(
            makePosition({
              poolAddress: FARM_POOL,
              positionPubKey: FARM_POS,
              lastFeeClaimAt: 0,
            }),
          );
          yield* runProgramCycle(program, { cycles: 2, fallbackMs: 1_000 });
        }),
        layer,
      ) as Effect.Effect<never, Error, never>,
    );

    expect(claimRewards).not.toHaveBeenCalled();
  });

  it("(v) claims resume after feeClaimIntervalMs elapses", async () => {
    const claimRewards = vi.fn(() =>
      Effect.succeed({
        skipped: false,
        skipReason: null,
        txSignatures: ["tx-reward-n"],
        rewards: [{ mint: REWARD_MINT, amountAtomic: 10_000_000, amountUsd: 10 }],
      }),
    );
    const layer = makeLoopLayer({
      adapter: makeLoopAdapter(claimRewards),
      // Short interval: cycles every 100ms re-claim roughly every 400ms.
      configOverrides: { feeClaimIntervalMs: 400 },
    });

    const outcome = await Effect.runPromise(
      // SAFETY: This test fixture is constructed to satisfy the asserted service/domain contract and is exercised by the surrounding test.
      Effect.provide(
        Effect.gen(function* () {
          const db = yield* DbService;
          yield* db.savePosition(
            makePosition({
              poolAddress: FARM_POOL,
              positionPubKey: FARM_POS,
              lastFeeClaimAt: 0,
            }),
          );
          yield* runProgramCycle(program, { cycles: 8, fallbackMs: 2_000 });
          const positions = yield* db.getAllPositions();
          const events = yield* db.getPositionEvents(FARM_POOL);
          return { positions, events };
        }),
        layer,
      ) as Effect.Effect<never, Error, never>,
    );

    const { positions, events } = asOwner<{
      positions: ReadonlyArray<{ cumulativeRewardsClaimedUsd: number }>;
      events: ReadonlyArray<{ event: string; metadata: string | null }>;
    }>(outcome);

    // At least the first (t≈0) and a re-armed (t≈400ms+) claim landed.
    expect(claimRewards.mock.calls.length).toBeGreaterThanOrEqual(2);
    // Each claim produced exactly one event and one cumulative increment.
    const rewardEvents = events.filter((e) => e.metadata?.includes("lm_reward"));
    expect(rewardEvents).toHaveLength(claimRewards.mock.calls.length);
    const pos = positions.find((p) => "cumulativeRewardsClaimedUsd" in p)!;
    expect(pos.cumulativeRewardsClaimedUsd).toBeCloseTo(10 * claimRewards.mock.calls.length, 8);
  });

  it("(v) FARM_REWARDS_ENABLED=false disables reward claims entirely", async () => {
    const claimRewards = vi.fn(() =>
      Effect.succeed({
        skipped: true,
        skipReason: "no pending rewards",
        // SAFETY: The preceding branch or fixture establishes the asserted primitive type before this operation.
        txSignatures: [] as string[],
        rewards: [],
      }),
    );
    const layer = makeLoopLayer({
      adapter: makeLoopAdapter(claimRewards),
      configOverrides: { farmRewardsEnabled: false },
    });

    await Effect.runPromise(
      // SAFETY: This test fixture is constructed to satisfy the asserted service/domain contract and is exercised by the surrounding test.
      Effect.provide(
        Effect.gen(function* () {
          const db = yield* DbService;
          yield* db.savePosition(
            makePosition({
              poolAddress: FARM_POOL,
              positionPubKey: FARM_POS,
              lastFeeClaimAt: 0,
            }),
          );
          yield* runProgramCycle(program, { cycles: 3, fallbackMs: 400 });
        }),
        layer,
      ) as Effect.Effect<never, Error, never>,
    );

    expect(claimRewards).not.toHaveBeenCalled();
  });
});
