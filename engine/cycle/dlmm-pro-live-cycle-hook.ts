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
import { parseRpcPoolUrls, type AppConfig } from "../config-service.js";
import { createAdapterConnection } from "../adapter/live/chunked-connection.js";
import { SOL_MINT } from "../constants.js";
import type { AdapterApi } from "../contracts/adapter.js";
import type { DbApi } from "../contracts/db.js";
import type { DlmmProMarketApi, DlmmProPoolObservation } from "../contracts/market-and-external.js";
import { safetyPauseBlockReason } from "../autonomous/safety-pauses.js";
import {
  estimateDlmmProRoundTripCostUsd,
  resolveLiveMaxHoldMs,
  resolveLiveRangeHalfWidthPct,
  takeProfitBelowRoundTripCost,
} from "../dlmm-pro-capital-efficiency.js";
import {
  createMetadataDlmmProLiveEntryIntentStore,
  createMetadataDlmmProLivePositionStore,
  dlmmProLiveOpenEquityUsd,
  runDlmmProLiveCycle,
  skippedDlmmProLiveCycle,
  type DlmmProLiveCycleOutcome,
  type DlmmProLiveEntryCandidate,
  type DlmmProLivePositionRecord,
} from "../dlmm-pro-live-cycle.js";
import { createMetadataDlmmProLiveEnterBackoffStore } from "../dlmm-pro-live-enter-backoff.js";
import { dlmmProLive } from "../dlmm-pro-live.js";
import { liveCloseCostsUsd } from "../fee-capture.js";
import { createLogger } from "../logger.js";
import { LocalKeypairSigner } from "../signer-service.js";
import type { VenuePoolSafety } from "../venue-model.js";
import type { DlmmProSdkPort } from "../venues/dlmm-pro-sdk-port.js";
import { createPacedRpcFetch } from "../venues/dlmm-pro-rpc-fetch.js";
import type { LiveProgramRuntime } from "./live-program-types.js";

const logger = createLogger("dlmm-pro-live-cycle");

/** Maximum unique warning strings echoed per cycle (the full list stays in the outcome). */
const MAX_LOGGED_CYCLE_WARNINGS = 5;

/**
 * Strip URLs from an operator-facing warning. Warning text can embed an RPC or
 * provider URL whose query string carries credentials; the logger redacts
 * secret VALUES but a plain URL is still noisy and leaky, so the whole URL is
 * replaced with a marker.
 */
function redactWarningUrls(text: string): string {
  return text.replace(/https?:\/\/\S+/g, "[redacted-url]");
}

/**
 * Echo the cycle's warning reasons (deduped, URL-redacted, capped) so
 * `engine.log` shows WHY entries/exits were refused instead of only
 * `warnings: <count>`. The outcome keeps the full list for callers/tests.
 */
function logCycleWarnings(warnings: ReadonlyArray<string>): void {
  const unique = [...new Set(warnings.map(redactWarningUrls))];
  for (const warning of unique.slice(0, MAX_LOGGED_CYCLE_WARNINGS)) {
    logger.warn("DLMM Pro live cycle warning", { warning });
  }
  if (unique.length > MAX_LOGGED_CYCLE_WARNINGS) {
    logger.warn("DLMM Pro live cycle warnings truncated", {
      omitted: unique.length - MAX_LOGGED_CYCLE_WARNINGS,
      unique: unique.length,
    });
  }
}

/**
 * Echo executed-ENTER failures (not policy/cap refusals, which are expected
 * per cycle) with the same dedupe/redaction/cap. `openPosition` failures land
 * in `refusedEnters` as `[enter-failed] …`; without this an operator sees the
 * count but never the cause (the 2026-12-27 SOL-wallet incident).
 */
function logCycleEnterFailures(
  refusedEnters: ReadonlyArray<{ readonly poolAddress: string; readonly reason: string }>,
): void {
  const unique = [
    ...new Set(
      refusedEnters
        .filter((row) => row.reason.startsWith("[enter-failed]"))
        .map((row) => redactWarningUrls(row.reason)),
    ),
  ];
  if (unique.length === 0) return;
  for (const reason of unique.slice(0, MAX_LOGGED_CYCLE_WARNINGS)) {
    logger.warn("DLMM Pro live cycle ENTER failed", { reason });
  }
  if (unique.length > MAX_LOGGED_CYCLE_WARNINGS) {
    logger.warn("DLMM Pro live cycle ENTER failures truncated", {
      omitted: unique.length - MAX_LOGGED_CYCLE_WARNINGS,
      unique: unique.length,
    });
  }
}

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
  /**
   * Optional SDK port override (tests inject a deterministic fake). Production
   * builds the live port from a Connection only after the book/gate check.
   */
  readonly sdkPort?: DlmmProSdkPort | null | undefined;
  /**
   * Publish a VERIFIED open book (empty = verified empty). An unreadable book
   * read publishes nothing so the previous snapshot (or `null` at startup)
   * stays in place rather than masquerading as an empty book.
   */
  readonly onOpenExposure: (legs: ReadonlyArray<DlmmProLiveExposureLegs>) => void;
  /**
   * Publish the VERIFIED open book's equity in USD (0 in paper mode). Optional
   * so existing fixtures keep working; production wires it to the runtime so
   * the classic portfolio value counts open DLMM Pro capital and a funded
   * live entry is not read as a wallet drawdown.
   */
  readonly onOpenEquityUsd?: ((equityUsd: number) => void) | undefined;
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
    onOpenEquityUsd: (equityUsd) => {
      runtime.dlmmProLiveOpenEquityUsd = equityUsd;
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

// oxlint-disable-next-line complexity -- one projection branch per optional observation field.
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
    fees1hUsd: observation.fees1hUsd ?? null,
    fees4hUsd: observation.fees4hUsd ?? null,
    fees12hUsd: observation.fees12hUsd ?? null,
    fees24hUsd: observation.fees24hUsd,
    baseFeePct: observation.baseFeePct ?? null,
    poolAgeHours: observation.poolAgeHours,
    isActivated: observation.isActive,
    actionsDisabled: observation.actionsDisabled,
    actionFlags: observation.actionFlags ?? null,
    safety: safetyOf(observation),
    supportsNativeLimitOrders: observation.supportsNativeLimitOrders,
  };
}

const EMPTY_OBSERVATIONS: ReadonlyArray<DlmmProPoolObservation> = [];

/**
 * TP targets already warned as below their round-trip cost. Value-keyed so a
 * profile change re-warns while a steady misconfiguration logs once, not once
 * per scan cycle.
 */
const warnedTakeProfitHurdles = new Set<string>();
const MAX_WARNED_TAKE_PROFIT_HURDLES = 16;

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
  const store = createMetadataDlmmProLivePositionStore(input.db);
  const intentStore = createMetadataDlmmProLiveEntryIntentStore(input.db);
  const enterBackoffStore = createMetadataDlmmProLiveEnterBackoffStore(input.db);
  const publishOpenBook = (records: ReadonlyArray<DlmmProLivePositionRecord>): void => {
    input.onOpenExposure(
      records
        .filter((record) => record.closedAtMs === null)
        .map((record) => ({ tokenXMint: record.tokenXMint, tokenYMint: record.tokenYMint })),
    );
    input.onOpenEquityUsd?.(dlmmProLiveOpenEquityUsd(records, input.config.paperTrading === true));
  };
  // Partial progress (a failed/mid-cycle coordinator error) may have changed
  // the book: republish the persisted rows. A failed re-read keeps the previous
  // snapshot instead of replacing it with an empty list.
  const refreshExposureFromStore: Effect.Effect<void, never> = Effect.gen(function* () {
    const rows = yield* store.list().pipe(Effect.catch(() => Effect.succeed(null)));
    if (rows !== null) publishOpenBook(rows);
  });
  // oxlint-disable-next-line complexity -- one hook wiring book/gate/prices/adapter.
  return Effect.gen(function* () {
    const config = input.config;
    const liveEnabled = config.dlmmProLiveEnabled === true;
    if ((!liveEnabled || config.paperTrading === true) && emptyBookCache.get(config) === true) {
      input.onOpenExposure([]);
      input.onOpenEquityUsd?.(0);
      return null;
    }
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
    // An UNREADABLE persisted book is NOT a verified-empty book: publish
    // nothing so the previous snapshot (or `null` at startup) stays, and the
    // classic per-token cap keeps failing closed while the lane is enabled.
    if (persisted === null) return null;
    const open = persisted.filter((record) => record.closedAtMs === null);
    // Cross-lane exposure from the pre-operation snapshot: a coordinator that
    // fails before returning still leaves a coherent (conservative) snapshot.
    // The FINAL book is republished below once the coordinator has run.
    publishOpenBook(persisted);
    // Paper mode can never ENTER; with an empty book, a SUCCESSFULLY read
    // empty intent list AND no native-order cleanup owed the whole hook stays a
    // no-op (no signer, no SDK port, no RPC). An open book, a recoverable
    // intent, an UNREADABLE intent list (may hide a funded partial entry) or a
    // cleanup obligation still runs the coordinator (capital protection and
    // chain cleanup), even with the entry flag off. Only a successful empty
    // read may cache the empty book — caching on a failed one would stop the
    // retry the recovery depends on.
    const intentsVerifiedEmpty = persistedIntents !== null && persistedIntents.length === 0;
    const cleanupOwed = persisted.some((record) => record.pendingLimitOrderCleanup !== null);
    if (
      (!liveEnabled || config.paperTrading === true) &&
      open.length === 0 &&
      intentsVerifiedEmpty &&
      !cleanupOwed
    ) {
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

    const injectedPort = input.sdkPort ?? null;
    const port =
      injectedPort !== null
        ? injectedPort
        : yield* Effect.tryPromise({
            try: async () => {
              const rpcPoolUrls = parseRpcPoolUrls(
                config.solanaRpcUrl,
                config.solanaRpcFallbackUrl,
              );
              const primaryUrl = rpcPoolUrls[0];
              if (primaryUrl === undefined) {
                throw new Error("[dlmm-pro-live] no Solana RPC endpoint is configured");
              }
              // The SDK reads sequentially on this Connection. Pace every
              // request at the configured interval and retry throttled
              // responses with real backoff, so the DLMM Pro lane can never
              // burst past the provider limit the scan loop shares (a burst
              // aborted a live ENTER after five HTTP 429s on v0.28.1).
              const pacedFetch = createPacedRpcFetch({
                primaryUrl,
                fallbackUrls: rpcPoolUrls.slice(1),
                minIntervalMs: config.rpcMinIntervalMs,
                onRetry: (event) => {
                  logger.debug("DLMM Pro RPC retrying after a throttled response", {
                    attempt: event.attempt,
                    status: event.status,
                    waitMs: event.waitMs,
                    leg: event.leg,
                  });
                },
              });
              return dlmmProLive.createSdkPort({
                connection: createAdapterConnection(primaryUrl, {
                  commitment: "confirmed",
                  // web3.js must never retry on its own: it would ignore the
                  // paced fetch's budget, retry five times with raw stderr
                  // `Server responded with 429` lines, and race the wrapper's
                  // backoff. The paced fetch owns every retry.
                  disableRetryOnRateLimit: true,
                  // The paced wrapper's default transport applies the same
                  // RPC_REQUEST_TIMEOUT_MS deadline as the adapter RPC pool, so
                  // a stalled RPC never hangs runScanCycle.
                  fetch: pacedFetch,
                }),
                ownerAddress,
              });
            },
            catch: (error) => (error instanceof Error ? error : new Error(String(error))),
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

    const maxSizeUsd = config.dlmmProLiveMaxSizeUsd ?? 25;
    const requestedSizeUsd = config.dlmmProPaperEntrySizeUsd ?? maxSizeUsd;
    const roundTripTicketUsd = Math.min(requestedSizeUsd, maxSizeUsd);
    const takeProfitPct = config.dlmmProPaperTakeProfitPct ?? 0.1;
    const estimatedRoundTripCostUsd = estimateDlmmProRoundTripCostUsd({
      solPriceUsd,
      ticketUsd: roundTripTicketUsd,
      swapCostPct: config.runnerSwapCostPct ?? 0,
      txCostUsd: config.harvestTxCostUsdEst ?? 0.001,
    });
    // TP cost hurdle: a target that does not clear the modeled round trip
    // sells winners net of costs, but it is still the right EXIT once reached.
    // Warn (value-keyed, redacted detail) without blocking capital protection.
    const tpHurdle = takeProfitBelowRoundTripCost({
      takeProfitPct,
      estimatedRoundTripCostUsd,
      ticketUsd: roundTripTicketUsd,
    });
    if (tpHurdle.belowCost && tpHurdle.roundTripCostPct !== null) {
      const hurdleKey = `${takeProfitPct}|${roundTripTicketUsd}|${estimatedRoundTripCostUsd}`;
      if (
        !warnedTakeProfitHurdles.has(hurdleKey) &&
        warnedTakeProfitHurdles.size < MAX_WARNED_TAKE_PROFIT_HURDLES
      ) {
        warnedTakeProfitHurdles.add(hurdleKey);
        logger.warn(
          "DLMM Pro take-profit target is below the estimated round-trip cost; a TP exit cannot pay for itself",
          {
            takeProfitPct,
            roundTripCostPct: Number((tpHurdle.roundTripCostPct * 100).toFixed(2)),
            ticketUsd: roundTripTicketUsd,
            estimatedRoundTripCostUsd,
          },
        );
      }
    }
    const outcome = yield* runDlmmProLiveCycle({
      nowMs: Date.now(),
      config: {
        gate,
        maxSizeUsd,
        maxOpenPositions: Math.floor(config.dlmmProLiveMaxOpenPositions ?? 1),
        maxPositionsPerToken: config.maxPositionsPerToken ?? 0,
        stablecoinMints: config.stablecoinMints,
        minTvlUsd: config.dlmmProPaperMinTvlUsd ?? 20_000,
        minFeeAprPct: config.dlmmProPaperMinFeeAprPct ?? 50,
        minPoolAgeHours: config.dlmmProPaperMinPoolAgeHours ?? 24,
        takeProfitPct,
        stopLossPct: config.dlmmProPaperStopLossPct ?? 0.15,
        trailingStopPct: config.trailingStopPct ?? 0,
        maxHoldMs: resolveLiveMaxHoldMs(
          config.dlmmProLiveMaxHoldHours ?? 0,
          config.dlmmProPaperMaxHoldHours ?? 12,
        ),
        rangeHalfWidthPct: resolveLiveRangeHalfWidthPct(
          config.dlmmProLiveRangeHalfWidthPct ?? 0,
          config.dlmmProPaperRangeHalfWidthPct ?? 0.15,
        ),
        minBaseFeePct: config.dlmmProLiveMinBaseFeePct ?? 0,
        maxTvlUsd: config.dlmmProLiveMaxTvlUsd ?? 0,
        overheadPaybackMult: config.dlmmProLiveOverheadPaybackMult ?? 0,
        estimatedRoundTripCostUsd,
        aboveRangeGraceMs: config.dlmmProLiveAboveRangeGraceMs ?? 0,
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
      enterBackoff: enterBackoffStore,
      candidates,
      requestedSizeUsd,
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
        // Warning detail is operator-facing too: redact any embedded URL
        // (RPC/provider URLs can carry credentials in a query string).
        const safeDetail =
          detail === undefined
            ? {}
            : Object.fromEntries(
                Object.entries(detail).map(([key, value]) => [key, redactWarningUrls(value)]),
              );
        logger.warn(redactWarningUrls(message), safeDetail);
      },
    });

    // Publish the FINAL book now that the coordinator has opened/closed/
    // reconciled: a same-cycle DLMM Pro ENTER must be immediately visible to
    // the classic MAX_POSITIONS_PER_TOKEN gate later in this cycle, and a
    // closed position must drop out of the snapshot. The equity figure keeps
    // a funded open position inside classic portfolio value in the SAME cycle
    // (the wallet read later excludes the just-deposited SOL).
    input.onOpenExposure(outcome.openPositions);
    input.onOpenEquityUsd?.(outcome.openEquityUsd);
    logCycleEnterFailures(outcome.refusedEnters);
    const activity = outcome.exits.length + outcome.enters.length;
    if (activity > 0 || outcome.warnings.length > 0) {
      logCycleWarnings(outcome.warnings);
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
      Effect.gen(function* () {
        // A failed cycle may still have opened/closed positions before it
        // failed: republish the persisted book so classic decisions never
        // under-count unresolved exposure. A failed re-read keeps the last
        // snapshot.
        yield* refreshExposureFromStore;
        logger.warn("DLMM Pro live cycle failed; the scan cycle continues", {
          error: String(cause),
        });
        return null;
      }),
    ),
  );
}
