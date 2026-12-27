import { describe, expect, it } from "vitest";
import * as Effect from "effect/Effect";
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
import type { AppConfig } from "../engine/config-service.js";
import { SOL_MINT } from "../engine/constants.js";
import { pendingFeeClaimMetadataKey } from "../engine/pending-fee-claim.js";

const POOL = "ClaimIntentPool111111111111111111111111111111";
const POS_ID = "claim-intent-pos";

function config(): Partial<AppConfig> {
  return {
    paperTrading: false,
    paperPortfolioUsd: 10_000,
    scanIntervalMs: 300,
    feeClaimIntervalMs: 10_000_000,
    autoCompoundFees: false,
    feeDestination: "accumulate-sol",
    harvestMinNetUsd: 0,
    harvestMaxCostPct: 10,
    harvestTxCostUsdEst: 0.001,
    maxOpenPositions: 5,
    maxPositionsPerPool: 2,
    minPoolTvlUsd: 10_000,
    maxPerPoolAllocationPct: 0.4,
    farmRewardsEnabled: false,
    watchlistPools: [POOL],
    autoUpdate: false,
    solPriceUsd: 150,
  };
}

describe("pending fee-claim intent recovery", () => {
  it("books a confirmed claim from its durable intent when ledger writes were skipped", async () => {
    const adapterOverrides: Partial<AdapterApi> = {
      hasWallet: () => true,
      getWalletAddress: () => "ClaimIntentWallet111111111111111111111111111",
      getWalletBalanceUsd: () => Effect.succeed(10_000),
      getTokenPrices: () => Effect.succeed({ [SOL_MINT]: 150 }),
      getAllWalletPositions: () =>
        Effect.succeed([
          {
            positionPubKey: POS_ID,
            poolAddress: POOL,
            lowerBinId: 4980,
            upperBinId: 5020,
          },
        ]),
      getPositions: () =>
        Effect.succeed([{ id: POS_ID, poolAddress: POOL, lowerBinId: 4980, upperBinId: 5020 }]),
      getPositionValueUsd: () => Effect.succeed(1_000),
      getClaimableFeesUsd: () => Effect.succeed(0),
      claimFees: () =>
        Effect.succeed({
          txSignature: "",
          feeX: 0,
          feeY: 0,
          platformFeeX: 0,
          platformFeeY: 0,
          netFeeX: 0,
          netFeeY: 0,
          netFeesUsd: 0,
        }),
      claimRewards: () =>
        Effect.succeed({
          skipped: true,
          skipReason: "no pending rewards",
          rewards: [],
          txSignatures: [],
        }),
    };
    const layer = makeTestLayer({
      adapter: makeAdapter(
        {
          [POOL]: makePool({
            address: POOL,
            tokenY: "MemeClaimIntentMint111111111111111111111111",
            tvlUsd: 100_000,
            fees24hUsd: 100,
          }),
        },
        adapterOverrides,
      ),
      configOverrides: config(),
      datapi: {
        getPoolData: (addr: string) =>
          Effect.succeed(addr === POOL ? makeDatapiStats({ address: POOL }) : null),
      },
    });
    const test = Effect.gen(function* () {
      const db = yield* DbService;
      yield* db.savePosition(
        makePosition({
          positionId: POS_ID,
          poolAddress: POOL,
          positionPubKey: POS_ID,
          lastFeeClaimAt: Date.now(),
          depositedUsd: 1_000,
          currentValueUsd: 1_000,
        }),
      );
      yield* db.setMetadata(
        pendingFeeClaimMetadataKey(POS_ID),
        JSON.stringify({
          poolAddress: POOL,
          positionPubKey: POS_ID,
          feeX: 12,
          feeY: 34,
          signature: "confirmed-claim-sig",
          createdAtMs: 1_000,
        }),
      );
      yield* runProgramCycle(program, {
        cycles: 2,
        fallbackMs: 4_000,
        requireCycleComplete: true,
      });
      // SAFETY: DbLive's `db.db` is the bun:sqlite handle; the test queries the fee_claims row directly.
      const rawClaims = (db.db as { query: (sql: string) => { all: () => unknown[] } })
        .query("SELECT tx_signature, fee_x, fee_y, net_fee_x, net_fee_y FROM fee_claims")
        .all();
      const events = yield* db.getPositionEvents(POOL);
      const metadata = yield* db.getMetadata(pendingFeeClaimMetadataKey(POS_ID));
      return { rawClaims, events, metadata };
    });
    const out = await Effect.runPromise(
      asOwner<
        Effect.Effect<
          {
            claims: unknown;
            rawClaims: unknown[];
            events: ReadonlyArray<{ event: string; metadata: string | null }>;
            metadata: string | null;
          },
          Error,
          never
        >
      >(Effect.provide(test, layer)),
    );
    expect(out.rawClaims).toHaveLength(1);
    expect(out.rawClaims[0]).toMatchObject({
      tx_signature: "confirmed-claim-sig",
      fee_x: 12,
      fee_y: 34,
      net_fee_x: 12,
      net_fee_y: 34,
    });
    expect(
      out.events.some((e) => e.event === "CLAIM" && e.metadata?.includes("recovered_claim")),
    ).toBe(true);
    expect(out.metadata).toBe("");
  }, 30_000);
});
