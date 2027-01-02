import { dlmmClass } from "./lazy-dlmm.js";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { AdapterService, type AdapterApi } from "./services.js";
import { ConfigService } from "./config-service.js";
import { DbService } from "./services.js";
import {
  wrapSdkRebalancePosition,
  type DlmmCreate,
  type DlmmCreateMultiple,
} from "./adapter/types-and-constants.js";
import { createAdapterRuntimeContext } from "./adapter/live/context.js";
import { createPricesAndMetadata } from "./adapter/live/prices-and-metadata.js";
import { createBinSlices } from "./adapter/live/bin-slices.js";
import { createMarketAndPool } from "./adapter/live/market-and-pool.js";
import { createWalletAndPositions } from "./adapter/live/wallet-and-positions.js";
import { createSwaps } from "./adapter/live/swaps-and-quotes.js";
import { createEntryPosition } from "./adapter/live/position-entry.js";
import { createExitPosition } from "./adapter/live/position-exit.js";
import { createClaimsAndRewards } from "./adapter/live/claims-and-rewards.js";

/**
 * Live `AdapterApi` composition.
 *
 * Phase 4 of the god-file modularization moved every capability out of this
 * file into `engine/adapter/live/*`. Each capability is an explicit factory
 * over an `AdapterRuntimeContext` (RPC pool/pacing, DLMM LRU, wallet,
 * transaction landing, cache invalidation) plus the capability runtimes it
 * declares as dependencies — no capability reaches into another's closure.
 *
 * This module owns only: the public re-export surface, the SDK default
 * constructors, and the factory wiring order.
 */

// Public adapter surface re-exported from the extracted leaves.

export {
  ATA_RENT_EXEMPT_LAMPORTS,
  type MeteoraDlmmPositionData,
  type MeteoraDlmmPosition,
  type MeteoraDlmmBinsAround,
  type MeteoraDlmmClient,
  type PoolImmutableMeta,
  type RevenueShareResult,
  calculateRevenueShare,
  type DlmmCreate,
  type DlmmCreateMultiple,
  resolveDlmmBaseFeeRate,
  wrapSdkRebalancePosition,
} from "./adapter/types-and-constants.js";
export {
  buildAtomicRebalancePlan,
  requirePositiveDepositAmounts,
  type FilledAmounts,
  type FillVerdict,
} from "./adapter/entry-planning.js";
export {
  atomicToUnits,
  measureWithdrawalDelta,
  excludeSameMintRewards,
  getUnpricedWalletMintCount,
  computeEntryOverheadUsd,
  netWithdrawnUsd,
  type ExitOverheadApplication,
  priceExitLegs,
  nonSolNativeExitExtraUsd,
  type DirectLegProceedsInput,
  computeDirectLegProceedsUsd,
} from "./adapter/withdrawal-settlement.js";
export {
  firstRealSymbolMeta,
  firstDefinedDecimals,
  fallbackTokenMeta,
  MAJOR_PRICE_MISS_CACHE_TTL_MS,
  priceMissTtlForMint,
  parseMajorSpotPrices,
  resolveMetadataPriceLayer,
} from "./adapter/live/prices-and-metadata.js";
export { resolveBinsAroundMemoTtlMs } from "./adapter/live/bin-slices.js";
export {
  hasParsedMintAuthorities,
  parsedMintHasTransferFee,
  type ParsedMintInfo,
} from "./adapter/live/market-and-pool.js";

export const makeAdapterLive = (
  createDlmm: DlmmCreate = async (connection, publicKey, options) => {
    const DLMM = dlmmClass();
    const client = await DLMM.create(connection, publicKey, options);
    return wrapSdkRebalancePosition(client);
  },
  createDlmmMultiple: DlmmCreateMultiple = async (connection, poolAddresses) => {
    const DLMM = dlmmClass();
    const clients = await DLMM.createMultiple(connection, poolAddresses);
    return clients.map((client) => wrapSdkRebalancePosition(client));
  },
) =>
  Layer.effect(
    AdapterService,
    Effect.gen(function* () {
      const config = yield* ConfigService;
      const db = yield* DbService;

      const ctx = yield* createAdapterRuntimeContext(config, db, createDlmm, createDlmmMultiple);
      const prices = yield* createPricesAndMetadata(ctx);
      const bins = createBinSlices(ctx);
      const market = createMarketAndPool(ctx, prices, bins);
      const wallet = yield* createWalletAndPositions(ctx, prices, bins);
      const swaps = createSwaps(ctx, wallet);
      const entry = createEntryPosition(ctx, prices, market, wallet);
      const exit = createExitPosition(ctx, prices, wallet);
      const claims = createClaimsAndRewards(ctx, prices, wallet, swaps);

      const api: AdapterApi = {
        ...wallet,
        ...market,
        ...swaps,
        ...entry,
        ...exit,
        ...claims,
        getTokenPrices: prices.getTokenPrices,
        getTokenPriceEvidence: prices.getTokenPriceEvidence,
        getTokenDecimals: prices.getTokenDecimals,
        hydrateTokenMetadata: prices.hydrateTokenMetadata,
        prefetchActiveSlices: bins.prefetchActiveSlices,
        prefetchDlmms: ctx.prefetchDlmms,
        getRpcBudgetRemainingFraction: ctx.rpcBudgetRemainingFraction,
        getRpcPoolMetrics: ctx.rpcPoolMetrics,
      };
      return api;
    }),
  );

export const AdapterLive = makeAdapterLive();
