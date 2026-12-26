/**
 * Live DLMM Pro cycle hook (Issue #521, Slice 4).
 *
 * Wires the pure live-cycle coordinator (`engine/dlmm-pro-live-cycle.ts`) into
 * the scan loop behind `DLMM_PRO_LIVE_ENABLED`:
 *
 * - `DLMM_PRO_LIVE_ENABLED=false` with an empty persisted book is a strict
 *   no-op: no SDK import, no RPC call, no signer construction, no venue call.
 * - With an open live book the hook reconciles and exits EVEN when the flag is
 *   off or the profile is paper (EXIT sovereignty); only ENTER is gated.
 * - ENTER additionally requires `PAPER_TRADING=false`, a wallet key and a
 *   built SDK port; every ticket is clamped by `DLMM_PRO_LIVE_MAX_SIZE_USD`
 *   and the book by `DLMM_PRO_LIVE_MAX_OPEN_POSITIONS`.
 *
 * Persistence uses one metadata row per position through `DbService`, so a
 * restart re-reads the live book before any venue call.
 */
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { RPC_REQUEST_TIMEOUT_MS } from "../adapter/types-and-constants.js";
import type { AppConfig } from "../config-service.js";
import { SOL_MINT } from "../constants.js";
import type { AdapterApi } from "../contracts/adapter.js";
import type { DbApi } from "../contracts/db.js";
import type { DlmmProMarketApi, DlmmProPoolObservation } from "../contracts/market-and-external.js";
import { safetyPauseBlockReason } from "../autonomous/safety-pauses.js";
import {
  createMetadataDlmmProLiveEntryIntentStore,
  createMetadataDlmmProLivePositionStore,
  runDlmmProLiveCycle,
  skippedDlmmProLiveCycle,
  type DlmmProLiveCycleOutcome,
  type DlmmProLiveEntryCandidate,
} from "../dlmm-pro-live-cycle.js";
import { dlmmProLive } from "../dlmm-pro-live.js";
import { liveCloseCostsUsd } from "../fee-capture.js";
import { createLogger } from "../logger.js";
import { rpcFetchWithDeadline } from "../rpc-request-deadline.js";
import { LocalKeypairSigner } from "../signer-service.js";
import type { VenuePoolSafety } from "../venue-model.js";
import type { LiveProgramRuntime } from "./live-program-types.js";

const logger = createLogger("dlmm-pro-live-cycle");

/**
 * A disabled/paper profile with an empty persisted book can never create a
 * live position inside this process, so the first empty read is cached per
 * config object: subsequent cycles skip even the metadata query. Restart-only
 * gate changes arrive as a fresh config object.
 */
const emptyBookCache = new WeakMap<object, boolean>();

/** Open-position leg mints exposed to the classic per-token cap (read-only). */
interface DlmmProLiveExposureLegs {
  readonly tokenXMint: string;
  readonly tokenYMint: string;
}

export interface DlmmProLiveCycleHookInput {
  readonly config: AppConfig;
  readonly db: Pick<DbApi, "getMetadataByPrefix" | "setMetadata" | "deleteMetadata">;
  readonly prices: Pick<AdapterApi, "getTokenPrices">;
  readonly market: DlmmProMarketApi | null;
  readonly trackedPositions: ReadonlyArray<{
    readonly tokenXMint?: string | null | undefined;
    readonly tokenYMint?: string | null | undefined;
  }>;
  /**
   * Active wallet safety pause rejection for ENTER (null = none). Blocked
   * ENTER only: an open book still reconciles, cleans up and exits.
   */
  readonly enterPauseReason: string | null;
  /** Read-only cross-lane exposure for the classic `MAX_POSITIONS_PER_TOKEN` cap. */
  readonly onOpenExposure: (legs: ReadonlyArray<DlmmProLiveExposureLegs>) => void;
}

/** Narrow the live runtime to the hook's inputs at the call site. */
export function dlmmProLiveCycleHookInput(runtime: LiveProgramRuntime): DlmmProLiveCycleHookInput {
  return {
    config: runtime.config,
    db: runtime.db,
    prices: runtime.adapter,
    market: Option.getOrNull(runtime.dlmmProMarketOption),
    trackedPositions: [...runtime.trackedPositions.values()],
    enterPauseReason: safetyPauseBlockReason(
      runtime.autonomousExecution?.mode,
      runtime.activeSafetyPause,
      "ENTER",
    ),
    onOpenExposure: (legs) => {
      runtime.dlmmProLiveOpenLegs = legs;
    },
  };
}

function safetyOf(observation: DlmmProPoolObservation): VenuePoolSafety | null {
  const safety = observation.safety;
  if (safety === undefined) return null;
  return {
    blacklisted: safety.blacklisted,
    verifiedX: safety.verifiedX,
    verifiedY: safety.verifiedY,
    freezeDisabledX: safety.freezeDisabledX,
    freezeDisabledY: safety.freezeDisabledY,
    hasWarning: null,
  };
}

function candidateFromObservation(
  observation: DlmmProPoolObservation,
): DlmmProLiveEntryCandidate | null {
  if (observation.priceNative === null) return null;
  if (observation.tickSpacing === null || observation.currentTick === null) return null;
  if (observation.tokenX.decimals === null || observation.tokenY.decimals === null) return null;
  return {
    poolAddress: observation.poolAddress,
    tokenXMint: observation.tokenX.mint,
    tokenYMint: observation.tokenY.mint,
    tokenXDecimals: observation.tokenX.decimals,
    tokenYDecimals: observation.tokenY.decimals,
    tokenXPriceUsd: observation.tokenXPriceUsd,
    tokenYPriceUsd: observation.tokenYPriceUsd,
    priceNative: observation.priceNative,
    tickSpacing: observation.tickSpacing,
    currentTick: observation.currentTick,
    expectedFeeAprPct: observation.expectedFeeAprPct,
    tvlUsd: observation.tvlUsd,
    poolAgeHours: observation.poolAgeHours,
    isActivated: observation.isActive,
    actionsDisabled: observation.actionsDisabled,
    actionFlags: observation.actionFlags ?? null,
    safety: safetyOf(observation),
    supportsNativeLimitOrders: observation.supportsNativeLimitOrders,
  };
}

const EMPTY_OBSERVATIONS: ReadonlyArray<DlmmProPoolObservation> = [];

function uniqueMints(values: ReadonlyArray<string>): string[] {
  return [...new Set(values)];
}

function modelCloseCosts(config: AppConfig, positionSizeUsd: number, ageDays: number): number {
  return liveCloseCostsUsd({
    positionSizeUsd,
    ageDays,
    swapCostPct: config.runnerSwapCostPct ?? 0,
    harvestCostUsd: config.harvestTxCostUsdEst ?? 0,
    txCostUsd: config.harvestTxCostUsdEst ?? 0,
  });
}

/**
 * Build the live-cycle dependencies and run one cycle. The SDK port and signer
 * are constructed ONLY after the book/gate check, so a default-off profile
 * never imports the DLMM Pro SDK graph.
 */
export function runDlmmProLiveCycleHook(
  input: DlmmProLiveCycleHookInput,
): Effect.Effect<DlmmProLiveCycleOutcome | null, never> {
  // oxlint-disable-next-line complexity -- one hook wiring book/gate/prices/adapter.
  return Effect.gen(function* () {
    const config = input.config;
    const liveEnabled = config.dlmmProLiveEnabled === true;
    if ((!liveEnabled || config.paperTrading === true) && emptyBookCache.get(config) === true) {
      input.onOpenExposure([]);
      return null;
    }
    const store = createMetadataDlmmProLivePositionStore(input.db);
    const intentStore = createMetadataDlmmProLiveEntryIntentStore(input.db);
    const persisted = yield* store.list().pipe(
      Effect.catch((error) =>
        Effect.sync(() => {
          logger.warn("DLMM Pro live book is unreadable; skipping the lane this cycle", {
            error: error.message,
          });
          return null;
        }),
      ),
    );
    const persistedIntents = yield* intentStore.list().pipe(
      Effect.catch((error) =>
        Effect.sync(() => {
          // Unreadable intents block ENTER in the cycle but never block the
          // EXIT-sovereign reconcile below (a corrupt intent row must not
          // strand an open live position).
          logger.warn("DLMM Pro entry intents are unreadable; reconcile continues, ENTER blocked", {
            error: error.message,
          });
          return null;
        }),
      ),
    );
    if (persisted === null) return null;
    const open = persisted.filter((record) => record.closedAtMs === null);
    // Cross-lane exposure: the classic lane's MAX_POSITIONS_PER_TOKEN reads
    // these legs (read-only; the rows never enter `trackedPositions`).
    input.onOpenExposure(
      open.map((record) => ({ tokenXMint: record.tokenXMint, tokenYMint: record.tokenYMint })),
    );
    // Paper mode can never ENTER; with an empty book AND no unfinished entry
    // intent the whole hook stays a no-op (no signer, no SDK port, no RPC).
    // An open book or a recoverable intent still reconciles and exits
    // (capital protection), even with the entry flag off.
    const noPendingIntents = persistedIntents === null || persistedIntents.length === 0;
    if ((!liveEnabled || config.paperTrading === true) && open.length === 0 && noPendingIntents) {
      emptyBookCache.set(config, true);
      return null;
    }
    emptyBookCache.set(config, false);

    const hasWallet = config.walletPrivateKey.trim().length > 0;
    const gate = {
      enabled: config.dlmmProLiveEnabled === true,
      paperTrading: config.paperTrading === true,
      hasWallet,
      executionPortAvailable: true,
    } as const;
    const enterGate = dlmmProLive.gateFromConfig(config, true);
    // ENTER authorization: live gate + wallet + no active wallet safety pause.
    // The pause never touches reconcile/cleanup/EXIT below.
    const enterAllowed = enterGate.allowed && hasWallet && input.enterPauseReason === null;
    if (!hasWallet) {
      const skipped = skippedDlmmProLiveCycle("no wallet key: live reads/exits are unavailable");
      logger.error("Live DLMM Pro positions cannot be reconciled without a wallet key", {
        openPositions: open.length,
      });
      return { ...skipped, ran: true, warnings: ["no wallet key to reconcile live DLMM Pro"] };
    }

    // Discovery is read-only and only needed when ENTER is actually possible.
    const observations = enterAllowed
      ? yield* Effect.suspend(() => {
          if (input.market === null) return Effect.succeed(EMPTY_OBSERVATIONS);
          const topK = Math.min(Math.max(Math.floor(config.dlmmProPaperTopK ?? 20), 1), 100);
          return input.market.getTopPools(topK).pipe(
            Effect.catch(() =>
              Effect.sync(() => {
                logger.warn("DLMM Pro market discovery failed; no live ENTER this cycle");
                return EMPTY_OBSERVATIONS;
              }),
            ),
          );
        })
      : [];
    const candidates = observations.flatMap((observation) => {
      const candidate = candidateFromObservation(observation);
      return candidate === null ? [] : [candidate];
    });

    const signer = yield* LocalKeypairSigner.fromSecretKeyBase58(config.walletPrivateKey).pipe(
      Effect.catch((error) =>
        Effect.sync(() => {
          logger.warn("DLMM Pro live signer could not be loaded; skipping the lane", {
            error: error instanceof Error ? error.message : String(error),
          });
          return null;
        }),
      ),
    );
    if (signer === null) return null;
    const ownerAddress = signer.address;

    const mints = uniqueMints([
      SOL_MINT,
      ...open.flatMap((record) => [record.tokenXMint, record.tokenYMint]),
      ...candidates.flatMap((candidate) => [candidate.tokenXMint, candidate.tokenYMint]),
    ]);
    const priceRecord = yield* input.prices
      .getTokenPrices(mints, { useFallback: false })
      .pipe(Effect.catch(() => Effect.succeed<Record<string, number>>({})));
    const pricesUsd = new Map<string, number>();
    for (const mint of mints) {
      const price = priceRecord[mint];
      if (price !== undefined && Number.isFinite(price) && price > 0) pricesUsd.set(mint, price);
    }
    const solPriceUsd = pricesUsd.get(SOL_MINT) ?? null;

    const { Connection } = yield* Effect.tryPromise({
      try: () => import("@solana/web3.js"),
      catch: (error) => (error instanceof Error ? error : new Error(String(error))),
    });
    const port = dlmmProLive.createSdkPort({
      connection: new Connection(config.solanaRpcUrl, {
        commitment: "confirmed",
        // Explicit application-level deadline (matches the adapter RPC pool's
        // RPC_REQUEST_TIMEOUT_MS): a stalled RPC never hangs runScanCycle.
        fetch: rpcFetchWithDeadline(RPC_REQUEST_TIMEOUT_MS),
      }),
      ownerAddress,
    });
    const adapter = dlmmProLive.createAdapter({
      port,
      gate,
      signer,
      ownerAddress,
      priceUsd: async (mint) => pricesUsd.get(mint) ?? null,
      solPriceUsd: async () => solPriceUsd,
      stablecoinMints: config.stablecoinMints,
      onEntryIntent: (intent) => Effect.runPromise(intentStore.put(intent)),
    });

    const outcome = yield* runDlmmProLiveCycle({
      nowMs: Date.now(),
      config: {
        gate,
        maxSizeUsd: config.dlmmProLiveMaxSizeUsd ?? 25,
        maxOpenPositions: Math.floor(config.dlmmProLiveMaxOpenPositions ?? 1),
        maxPositionsPerToken: config.maxPositionsPerToken ?? 0,
        stablecoinMints: config.stablecoinMints,
        minTvlUsd: config.dlmmProPaperMinTvlUsd ?? 20_000,
        minFeeAprPct: config.dlmmProPaperMinFeeAprPct ?? 50,
        minPoolAgeHours: config.dlmmProPaperMinPoolAgeHours ?? 24,
        takeProfitPct: config.dlmmProPaperTakeProfitPct ?? 0.1,
        stopLossPct: config.dlmmProPaperStopLossPct ?? 0.15,
        trailingStopPct: config.trailingStopPct ?? 0,
        maxHoldMs: (config.dlmmProPaperMaxHoldHours ?? 12) * 3_600_000,
        rangeHalfWidthPct: config.dlmmProPaperRangeHalfWidthPct ?? 0.15,
        slippageBps: 100,
        limitUnwind: {
          enabled: config.makerUnwindEnabled === true,
          overrides: {
            enabled: config.makerUnwindEnabled === true,
            widthBins: config.makerUnwindWidthBins ?? 6,
            maxTimeoutMs: config.makerUnwindTimeoutMs ?? 30 * 60_000,
            maxLossBps: -Math.round((config.makerUnwindMaxLossPct ?? 0.05) * 10_000),
          },
          estimatedTakerImpactBps: Math.round((config.runnerSwapCostPct ?? 0) * 10_000),
          baseFeeRateBps: 0,
          relistGasCostUsd: config.harvestTxCostUsdEst ?? 0.001,
        },
        enterPauseReason: input.enterPauseReason,
      },
      adapter,
      store,
      entryIntents: intentStore,
      candidates,
      requestedSizeUsd: config.dlmmProPaperEntrySizeUsd ?? config.dlmmProLiveMaxSizeUsd ?? 25,
      existingOpenPositions: input.trackedPositions,
      pricesUsd,
      solPriceUsd,
      estimateCloseCostsUsd: (record, nowMs) =>
        modelCloseCosts(
          config,
          record.depositedUsd,
          Math.max(0, nowMs - record.openedAtMs) / 86_400_000,
        ),
      limitUnwindPort: port,
      limitUnwindSigner: signer,
      ownerAddress,
      onWarning: (message, detail) => {
        logger.warn(message, detail ?? {});
      },
    });

    const activity = outcome.exits.length + outcome.enters.length;
    if (activity > 0 || outcome.warnings.length > 0) {
      logger.info("DLMM Pro live cycle", {
        openBefore: open.length,
        exits: outcome.exits.length,
        enters: outcome.enters.length,
        refusedEnters: outcome.refusedEnters.length,
        readUnavailable: outcome.reconcile.unreadable,
        absent: outcome.reconcile.absent,
        warnings: outcome.warnings.length,
      });
    } else {
      logger.debug("DLMM Pro live cycle: no action", {
        open: open.length,
        checked: outcome.reconcile.checked,
        refusedEnters: outcome.refusedEnters.length,
      });
    }
    return outcome;
  }).pipe(
    Effect.catchCause((cause) =>
      Effect.sync(() => {
        logger.warn("DLMM Pro live cycle failed; the scan cycle continues", {
          error: String(cause),
        });
        return null;
      }),
    ),
  );
}
