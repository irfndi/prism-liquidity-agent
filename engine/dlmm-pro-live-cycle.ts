/**
 * Opt-in Meteora DLMM Pro live cycle coordinator (Issue #521, Slice 4).
 *
 * One cycle over the live adapter (`engine/dlmm-pro-live.ts`):
 *
 * 1. RECONCILE + MONITOR runs FIRST on every cycle for every persisted open
 *    live position — even when `DLMM_PRO_LIVE_ENABLED=false` or the profile is
 *    paper. A confirmed missing position account closes the row with NULL
 *    realized (chain truth); an unreadable read marks the row read-failed and
 *    SKIPS every economic/trailing exit (never a silent soft-close on RPC
 *    error). Verified positions evaluate stop-loss, trailing, take-profit and
 *    the hold-cap timebox.
 * 2. EXIT execution closes through the venue adapter and books
 *    both-legs-or-NULL realized USD/SOL: an unpriced leg, unknown entry
 *    overhead or unmeasured SOL price records NULL, never $0.
 * 3. GATED ENTER runs only with the full live gate (enabled + non-paper +
 *    wallet + execution port) and the canary caps: the absolute
 *    `DLMM_PRO_LIVE_MAX_SIZE_USD` ticket clamp and the
 *    `DLMM_PRO_LIVE_MAX_OPEN_POSITIONS` book cap. Pool eligibility mirrors the
 *    read-only safety screen (blacklist, activation, all three action
 *    switches, unverified freeze-enabled legs) and honours
 *    `MAX_POSITIONS_PER_TOKEN` across the whole live book.
 *
 * The optional native limit-order unwind (`engine/venues/dlmm-pro-limit-orders.ts`)
 * is used only for timebox/take-profit exits on an out-of-range-below
 * position. A loss cap, a timeout or a disabled policy always wins: an
 * existing order is cancelled + closed and the underlying LP position is
 * exited to market (mandatory fallback, never a stranded order).
 *
 * Persistence is one metadata row per position
 * (`dlmm-pro-live-position:<positionId>`); every mutation is written before
 * the next action so a crash can never leave a closed position looking open.
 * The module is Effect-clean (I/O through Effect) and contains no SDK import.
 */
import * as Effect from "effect/Effect";
import { SOL_MINT } from "./constants.js";
import type { DbApi } from "./contracts/db.js";
import type { DlmmProLiveAdapter } from "./dlmm-pro-live.js";
import type { MakerUnwindConfig, MakerUnwindInput } from "./maker-unwind.js";
import { checkPerTokenPositionCap } from "./per-token-position-cap.js";
import { computeRealizedPnlSol } from "./pnl.js";
import type { Signer } from "./signer-policy.js";
import {
  executeDlmmProLimitUnwind,
  planDlmmProLimitUnwind,
  type DlmmProLimitUnwindPlan,
} from "./venues/dlmm-pro-limit-orders.js";
import type {
  DlmmProLimitOrderRead,
  DlmmProPoolRead,
  DlmmProSdkPort,
} from "./venues/dlmm-pro-sdk-port.js";
import { alignedTickRangeForPriceBand, priceBandAround } from "./venues/clmm-paper-kernel.js";
import type {
  VenueEnterResult,
  VenueExitResult,
  VenueLiveGateInput,
  VenueSideEffectResult,
} from "./venue-execution.js";
import type { VenuePoolSafety, VenuePositionRef } from "./venue-model.js";
import { parseAtomicOrNull } from "./venue-model.js";

/** Metadata key prefix: one row per live DLMM Pro position (open or closed). */
const DLMM_PRO_LIVE_POSITION_KEY_PREFIX = "dlmm-pro-live-position:";

interface DlmmProLiveLimitOrderState {
  readonly startedAtMs: number;
  readonly order: DlmmProLimitOrderRead;
}

/**
 * Persisted live DLMM Pro position row. Closed rows are retained for audit;
 * `closedAtMs === null` is the open-book predicate.
 */
export interface DlmmProLivePositionRecord {
  readonly positionId: string;
  readonly reference: VenuePositionRef;
  readonly poolAddress: string;
  readonly tokenXMint: string;
  readonly tokenYMint: string;
  readonly tokenXDecimals: number;
  readonly tokenYDecimals: number;
  readonly entryPriceNative: number | null;
  readonly entrySolPriceUsd: number | null;
  readonly tickSpacing: number;
  readonly lowerTick: number;
  readonly upperTick: number;
  readonly amountXAtomic: string;
  readonly amountYAtomic: string;
  readonly depositedUsd: number;
  readonly entryOverheadUsd: number | null;
  readonly openedAtMs: number;
  /** Peak mark + pending fees equity observed while the mark was known. */
  readonly peakEquityUsd: number | null;
  readonly priorFeesUsd: number;
  readonly priorRewardsUsd: number;
  readonly limitUnwind: DlmmProLiveLimitOrderState | null;
  readonly lastReadFailedAtMs: number | null;
  readonly consecutiveReadFailures: number;
  readonly closedAtMs: number | null;
  readonly closeReason: string | null;
  readonly realizedPnlUsd: number | null;
  readonly realizedPnlSol: number | null;
}

export interface DlmmProLivePositionStore {
  readonly list: () => Effect.Effect<ReadonlyArray<DlmmProLivePositionRecord>, Error>;
  readonly put: (record: DlmmProLivePositionRecord) => Effect.Effect<void, Error>;
}

export interface DlmmProLiveEntryCandidate {
  readonly poolAddress: string;
  readonly tokenXMint: string;
  readonly tokenYMint: string;
  readonly tokenXDecimals: number;
  readonly tokenYDecimals: number;
  readonly tokenXPriceUsd: number | null;
  readonly tokenYPriceUsd: number | null;
  /** tokenY per tokenX (human units). */
  readonly priceNative: number;
  readonly tickSpacing: number;
  readonly currentTick: number;
  readonly expectedFeeAprPct: number | null;
  readonly tvlUsd: number | null;
  readonly poolAgeHours: number | null;
  readonly isActivated: boolean | null;
  readonly actionsDisabled: boolean | null;
  readonly actionFlags: {
    readonly addLiquidity: boolean | null;
    readonly removeLiquidity: boolean | null;
    readonly swap: boolean | null;
  } | null;
  readonly safety: VenuePoolSafety | null;
  readonly supportsNativeLimitOrders: boolean;
}

interface DlmmProLiveLimitUnwindConfig {
  readonly enabled: boolean;
  readonly overrides: Partial<MakerUnwindConfig>;
  readonly estimatedTakerImpactBps: number;
  readonly baseFeeRateBps: number;
  readonly relistGasCostUsd: number;
}

export interface DlmmProLiveCycleConfig {
  /** Full live gate: `enabled`, `paperTrading`, `hasWallet`, port availability. */
  readonly gate: VenueLiveGateInput;
  /** Absolute canary ticket cap (`DLMM_PRO_LIVE_MAX_SIZE_USD`). */
  readonly maxSizeUsd: number;
  /** Live book cap (`DLMM_PRO_LIVE_MAX_OPEN_POSITIONS`). */
  readonly maxOpenPositions: number;
  /** `MAX_POSITIONS_PER_TOKEN`; 0 disables the per-token cap. */
  readonly maxPositionsPerToken: number;
  readonly stablecoinMints: ReadonlySet<string>;
  /** Paper-lane admission floors (live canary keeps the same market bar). */
  readonly minTvlUsd: number;
  readonly minFeeAprPct: number;
  readonly minPoolAgeHours: number;
  readonly takeProfitPct: number;
  readonly stopLossPct: number;
  /** Equity trailing stop; 0 disables it. */
  readonly trailingStopPct: number;
  readonly maxHoldMs: number;
  readonly rangeHalfWidthPct: number;
  /** Integer 1..1000 applied to the non-base ENTER leg. */
  readonly slippageBps: number;
  /** Null disables the optional native limit-order unwind path. */
  readonly limitUnwind: DlmmProLiveLimitUnwindConfig | null;
}

export interface DlmmProLiveCycleDeps {
  readonly nowMs: number;
  readonly config: DlmmProLiveCycleConfig;
  readonly adapter: DlmmProLiveAdapter;
  readonly store: DlmmProLivePositionStore;
  /** Ranked candidate pools; the coordinator only admits eligible ones. */
  readonly candidates: ReadonlyArray<DlmmProLiveEntryCandidate>;
  /** Caller-requested ticket; clamped down to `maxSizeUsd`, never raised. */
  readonly requestedSizeUsd: number;
  /** Engine-wide open positions for the `MAX_POSITIONS_PER_TOKEN` count. */
  readonly existingOpenPositions: ReadonlyArray<{
    readonly tokenXMint?: string | null | undefined;
    readonly tokenYMint?: string | null | undefined;
  }>;
  /** This cycle's USD price snapshot keyed by mint (missing = unpriceable). */
  readonly pricesUsd: ReadonlyMap<string, number>;
  /** This cycle's validated live SOL price; null = unknown. */
  readonly solPriceUsd: number | null;
  /** Modeled close costs (gas + claims + exit swap); 0 when unmodeled. */
  readonly estimateCloseCostsUsd: (record: DlmmProLivePositionRecord, nowMs: number) => number;
  /** Raw SDK port for the optional limit-order unwind (null disables it). */
  readonly limitUnwindPort: DlmmProSdkPort | null;
  readonly limitUnwindSigner: Signer | null;
  readonly ownerAddress: string;
  readonly onWarning: (message: string, detail?: Readonly<Record<string, string>>) => void;
}

interface DlmmProLiveReconcileSummary {
  readonly checked: number;
  readonly present: number;
  readonly absent: number;
  readonly unreadable: number;
}

interface DlmmProLiveExitOutcome {
  readonly positionId: string;
  readonly poolAddress: string;
  readonly reason: string;
  readonly realizedPnlUsd: number | null;
  readonly realizedPnlSol: number | null;
  readonly txSignatures: ReadonlyArray<string>;
  readonly limitOrder: "placed" | "cancelled" | "none";
}

interface DlmmProLiveEnterOutcome {
  readonly positionId: string;
  readonly poolAddress: string;
  readonly requestedSizeUsd: number;
  readonly ticketUsd: number;
}

export interface DlmmProLiveCycleOutcome {
  readonly ran: boolean;
  readonly skipReason: string | null;
  readonly reconcile: DlmmProLiveReconcileSummary;
  readonly exits: ReadonlyArray<DlmmProLiveExitOutcome>;
  readonly enters: ReadonlyArray<DlmmProLiveEnterOutcome>;
  readonly refusedEnters: ReadonlyArray<{ readonly poolAddress: string; readonly reason: string }>;
  readonly warnings: ReadonlyArray<string>;
}

type DlmmProLiveExitReason = "stop-loss" | "trailing-stop" | "take-profit" | "timebox";

// oxlint-disable-next-line anti-slop/no-unknown-parameters -- error boundary: promise rejections are unknown by construction.
function asError(error: unknown): Error {
  return error instanceof Error ? error : new Error(String(error));
}

function attempt<T>(fn: () => Promise<T>): Effect.Effect<T, Error> {
  return Effect.tryPromise({ try: fn, catch: asError });
}

/* oxlint-disable anti-slop/no-runtime-typeof, anti-slop/no-chained-type-assertions, anti-slop/require-safety-comment-for-type-assertion, anti-slop/no-unsafe-dictionary-type -- persisted-JSON I/O boundary: the row shape is validated field by field before the checked cast. */
function isObject(value: unknown): value is Readonly<Record<string, unknown>> {
  return Object.prototype.toString.call(value) === "[object Object]";
}

function finiteNonNegative(value: number): boolean {
  return Number.isFinite(value) && value >= 0;
}

/**
 * Parse one persisted row. A malformed row throws (the cycle fails closed and
 * leaves the raw metadata untouched) rather than silently dropping a live
 * position from the reconcile set.
 */
// oxlint-disable-next-line complexity -- field-by-field persisted-row validation.
function parseDlmmProLivePositionRecord(raw: string): DlmmProLivePositionRecord | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!isObject(parsed)) return null;
  if (typeof parsed["positionId"] !== "string" || parsed["positionId"].length === 0) return null;
  if (typeof parsed["poolAddress"] !== "string" || parsed["poolAddress"].length === 0) return null;
  const reference = parsed["reference"];
  if (!isObject(reference) || typeof reference["kind"] !== "string") return null;
  if (typeof parsed["depositedUsd"] !== "number" || !finiteNonNegative(parsed["depositedUsd"])) {
    return null;
  }
  if (typeof parsed["openedAtMs"] !== "number" || !Number.isFinite(parsed["openedAtMs"])) {
    return null;
  }
  if (parsed["closedAtMs"] !== null && typeof parsed["closedAtMs"] !== "number") return null;
  // SAFETY: rows are written by this module; the structural checks above gate
  // the fields the book logic reads. Unknown extras are ignored.
  return parsed as unknown as DlmmProLivePositionRecord;
}
/* oxlint-enable anti-slop/no-runtime-typeof, anti-slop/no-chained-type-assertions, anti-slop/require-safety-comment-for-type-assertion, anti-slop/no-unsafe-dictionary-type */

function serializeDlmmProLivePositionRecord(record: DlmmProLivePositionRecord): string {
  return JSON.stringify(record);
}

/** Metadata-backed store: one row per position under a stable key prefix. */
export function createMetadataDlmmProLivePositionStore(
  db: Pick<DbApi, "getMetadataByPrefix" | "setMetadata">,
): DlmmProLivePositionStore {
  return {
    list: () =>
      Effect.gen(function* () {
        const rows = yield* db.getMetadataByPrefix(DLMM_PRO_LIVE_POSITION_KEY_PREFIX);
        const records: DlmmProLivePositionRecord[] = [];
        for (const [key, raw] of rows) {
          const record = parseDlmmProLivePositionRecord(raw);
          if (record === null) {
            throw new Error(`[dlmm-pro-live-cycle] persisted row is unreadable: ${key}`);
          }
          records.push(record);
        }
        return records;
      }),
    put: (record) =>
      db.setMetadata(
        `${DLMM_PRO_LIVE_POSITION_KEY_PREFIX}${record.positionId}`,
        serializeDlmmProLivePositionRecord(record),
      ),
  };
}

function openRecords(
  records: ReadonlyArray<DlmmProLivePositionRecord>,
): ReadonlyArray<DlmmProLivePositionRecord> {
  return records.filter((record) => record.closedAtMs === null);
}

function usablePrice(value: number | null | undefined): number | null {
  return value !== null && value !== undefined && Number.isFinite(value) && value > 0
    ? value
    : null;
}

function atomicFromUsd(
  usd: number,
  decimals: number,
  priceUsd: number | null | undefined,
): string | null {
  if (!Number.isFinite(usd) || usd <= 0) return null;
  const price = usablePrice(priceUsd);
  if (price === null) return null;
  if (!Number.isInteger(decimals) || decimals < 0 || decimals > 18) return null;
  const atomic = Math.floor((usd / price) * 10 ** decimals);
  if (!Number.isFinite(atomic) || atomic < 1) return null;
  return BigInt(atomic).toString(10);
}

function candidateOrder(a: DlmmProLiveEntryCandidate, b: DlmmProLiveEntryCandidate): number {
  const apr = (b.expectedFeeAprPct ?? -1) - (a.expectedFeeAprPct ?? -1);
  if (apr !== 0) return apr;
  const tvl = (b.tvlUsd ?? -1) - (a.tvlUsd ?? -1);
  if (tvl !== 0) return tvl;
  return a.poolAddress.localeCompare(b.poolAddress);
}

function actionRefusal(candidate: DlmmProLiveEntryCandidate): string | null {
  const flags = candidate.actionFlags;
  if (flags !== null) {
    if (flags.addLiquidity !== true) return "[access-gate] add-liquidity is disabled/unknown";
    if (flags.removeLiquidity !== true) {
      return "[access-gate] remove-liquidity is disabled/unknown (capital could not exit)";
    }
    if (flags.swap !== true) return "[access-gate] swap is disabled/unknown";
  } else if (candidate.actionsDisabled !== false) {
    return "[access-gate] action switches are unknown or disabled";
  }
  if (candidate.isActivated !== true) return "[access-gate] pool deposits are not activated";
  return null;
}

// oxlint-disable-next-line complexity -- two-leg blacklist/freeze screen.
function freezeRefusal(
  candidate: DlmmProLiveEntryCandidate,
  stablecoinMints: ReadonlySet<string>,
): string | null {
  if (candidate.safety?.blacklisted === true) return "[blacklist] pool is blacklisted";
  const legs: ReadonlyArray<{
    readonly mint: string;
    readonly freezeDisabled: boolean | null | undefined;
    readonly verified: boolean | null | undefined;
  }> = [
    {
      mint: candidate.tokenXMint,
      freezeDisabled: candidate.safety?.freezeDisabledX,
      verified: candidate.safety?.verifiedX,
    },
    {
      mint: candidate.tokenYMint,
      freezeDisabled: candidate.safety?.freezeDisabledY,
      verified: candidate.safety?.verifiedY,
    },
  ];
  for (const leg of legs) {
    if (leg.mint === SOL_MINT || stablecoinMints.has(leg.mint)) continue;
    if (leg.freezeDisabled === false && leg.verified !== true) {
      return `[freeze-screen] ${leg.mint} has a live freeze authority and is unverified`;
    }
  }
  return null;
}

// oxlint-disable-next-line complexity -- ordered ENTER gate chain with an early refusal per leg.
function entryRefusal(
  deps: DlmmProLiveCycleDeps,
  candidate: DlmmProLiveEntryCandidate,
  open: ReadonlyArray<DlmmProLivePositionRecord>,
  exitedPools: ReadonlySet<string>,
): string | null {
  if (open.length >= deps.config.maxOpenPositions) {
    return `[canary-cap] live DLMM Pro book is full (${open.length}/${deps.config.maxOpenPositions})`;
  }
  if (open.some((record) => record.poolAddress === candidate.poolAddress)) {
    return "[pool-held] a live DLMM Pro position is already open on this pool";
  }
  if (exitedPools.has(candidate.poolAddress)) {
    return "[same-cycle-reentry] the pool exited a position in this cycle";
  }
  const access = actionRefusal(candidate);
  if (access !== null) return access;
  const freeze = freezeRefusal(candidate, deps.config.stablecoinMints);
  if (freeze !== null) return freeze;
  if (candidate.tvlUsd === null || candidate.tvlUsd < deps.config.minTvlUsd) {
    return `[admission] TVL ${candidate.tvlUsd ?? "unknown"} is below ${deps.config.minTvlUsd} USD`;
  }
  if (
    candidate.expectedFeeAprPct === null ||
    candidate.expectedFeeAprPct < deps.config.minFeeAprPct
  ) {
    return `[admission] fee APR ${candidate.expectedFeeAprPct ?? "unknown"} is below ${deps.config.minFeeAprPct}%`;
  }
  if (candidate.poolAgeHours === null || candidate.poolAgeHours < deps.config.minPoolAgeHours) {
    return `[admission] pool age ${candidate.poolAgeHours ?? "unknown"}h is below ${deps.config.minPoolAgeHours}h`;
  }
  if (usablePrice(candidate.priceNative) === null) return "[geometry] price is unknown";
  if (!Number.isSafeInteger(candidate.tickSpacing) || candidate.tickSpacing <= 0) {
    return "[geometry] tick spacing is unknown";
  }
  if (!Number.isSafeInteger(candidate.currentTick)) return "[geometry] active tick is unknown";
  if (atomicFromUsd(1, candidate.tokenXDecimals, candidate.tokenXPriceUsd) === null) {
    return "[pricing] token X is unpriceable";
  }
  if (atomicFromUsd(1, candidate.tokenYDecimals, candidate.tokenYPriceUsd) === null) {
    return "[pricing] token Y is unpriceable";
  }
  const tokenCap = checkPerTokenPositionCap({
    candidateTokenMints: [candidate.tokenXMint, candidate.tokenYMint],
    openPositions: [
      ...deps.existingOpenPositions,
      ...open.map((record) => ({
        tokenXMint: record.tokenXMint,
        tokenYMint: record.tokenYMint,
      })),
    ],
    maxPositionsPerToken: deps.config.maxPositionsPerToken,
    stablecoinMints: deps.config.stablecoinMints,
  });
  if (!tokenCap.allowed) return tokenCap.reason;
  return null;
}

function equityOf(valueUsd: number | null, pendingFeesUsd: number | null): number | null {
  if (valueUsd === null) return null;
  return valueUsd + (pendingFeesUsd ?? 0);
}

function decideExit(
  record: DlmmProLivePositionRecord,
  equityUsd: number | null,
  nowMs: number,
  config: DlmmProLiveCycleConfig,
): DlmmProLiveExitReason | null {
  const deposited = record.depositedUsd;
  const ageMs = Math.max(0, nowMs - record.openedAtMs);
  if (equityUsd !== null && deposited > 0) {
    if (equityUsd <= deposited * (1 - config.stopLossPct)) return "stop-loss";
    const peak = record.peakEquityUsd;
    if (
      config.trailingStopPct > 0 &&
      peak !== null &&
      peak > deposited &&
      equityUsd <= peak * (1 - config.trailingStopPct)
    ) {
      return "trailing-stop";
    }
    if (equityUsd >= deposited * (1 + config.takeProfitPct)) return "take-profit";
  }
  if (ageMs >= config.maxHoldMs) return "timebox";
  return null;
}

interface ExitExecutionInput {
  readonly deps: DlmmProLiveCycleDeps;
  readonly record: DlmmProLivePositionRecord;
  readonly reason: DlmmProLiveExitReason;
  readonly equityUsd: number | null;
  readonly lossCapBreached: boolean;
  readonly nowMs: number;
}

type ExitExecution =
  | {
      readonly kind: "closed";
      readonly record: DlmmProLivePositionRecord;
      readonly outcome: DlmmProLiveExitOutcome;
    }
  | {
      readonly kind: "holding";
      readonly record: DlmmProLivePositionRecord;
      readonly limitOrder: "placed" | "none";
    }
  | { readonly kind: "failed"; readonly error: Error };

function closedRecord(input: {
  readonly record: DlmmProLivePositionRecord;
  readonly reason: string;
  readonly exit: VenueExitResult;
  readonly nowMs: number;
  readonly exitSolPriceUsd: number | null;
}): DlmmProLivePositionRecord {
  const realized = input.exit.realizedPnlUsd;
  const proceedsUsd = realized === null ? null : realized + input.record.depositedUsd;
  const realizedPnlSol = computeRealizedPnlSol({
    proceedsUsd,
    basisUsd: input.record.depositedUsd,
    entrySolPriceUsd: input.record.entrySolPriceUsd,
    exitSolPriceUsd: input.exitSolPriceUsd,
  });
  return {
    ...input.record,
    limitUnwind: null,
    closedAtMs: input.nowMs,
    closeReason: input.reason,
    realizedPnlUsd: realized,
    realizedPnlSol,
  };
}

function closeCostsFor(deps: DlmmProLiveCycleDeps, record: DlmmProLivePositionRecord): number {
  return deps.estimateCloseCostsUsd(record, deps.nowMs);
}

function rawMarketExit(
  deps: DlmmProLiveCycleDeps,
  record: DlmmProLivePositionRecord,
): Promise<VenueExitResult> {
  return deps.adapter.closePosition({
    reference: record.reference,
    entryOverheadUsd: record.entryOverheadUsd,
    depositedUsd: record.depositedUsd,
    priorFeesUsd: record.priorFeesUsd,
    priorRewardsUsd: record.priorRewardsUsd,
    closeCostsUsd: closeCostsFor(deps, record),
    amountMinXAtomic: "0",
    amountMinYAtomic: "0",
  });
}

function marketExit(
  deps: DlmmProLiveCycleDeps,
  record: DlmmProLivePositionRecord,
): Effect.Effect<VenueExitResult, Error> {
  return attempt(() => rawMarketExit(deps, record));
}
// oxlint-disable-next-line complexity -- optional maker-unwind projection from the on-chain pool read.
function makerUnwindInput(
  input: ExitExecutionInput,
  pool: DlmmProPoolRead,
  limit: DlmmProLiveLimitUnwindConfig,
): MakerUnwindInput | null {
  const currentTick = pool.tickCurrentId;
  const spacing = pool.tickSpacing;
  if (currentTick === null || spacing === null) return null;
  if (!Number.isSafeInteger(currentTick) || !Number.isSafeInteger(spacing) || spacing <= 0) {
    return null;
  }
  const oorSide =
    currentTick < input.record.lowerTick
      ? "below"
      : currentTick > input.record.upperTick
        ? "above"
        : "in";
  const equity = input.equityUsd ?? input.record.depositedUsd;
  const unrealizedPnlBps =
    input.record.depositedUsd > 0
      ? Math.round(((equity - input.record.depositedUsd) / input.record.depositedUsd) * 10_000)
      : 0;
  const hasTokenX = (parseAtomicOrNull(input.record.amountXAtomic) ?? 0n) > 0n;
  return {
    oorSide,
    activeBinId: currentTick,
    binStep: spacing,
    hasTokenX,
    isQuoteStableOrSolX:
      input.record.tokenXMint === SOL_MINT ||
      input.deps.config.stablecoinMints.has(input.record.tokenXMint),
    positionSizeUsd: input.record.depositedUsd,
    unrealizedPnlBps: Number.isSafeInteger(unrealizedPnlBps) ? unrealizedPnlBps : 0,
    // Unknown via the current read surface: no drift/downtrend evidence is
    // invented. A real drift input is a follow-up once the venue ships it.
    recentDriftBps: 0,
    estimatedTakerImpactBps: limit.estimatedTakerImpactBps,
    baseFeeRateBps: limit.baseFeeRateBps,
    relistGasCostUsd: limit.relistGasCostUsd,
    unwindStartedAtMs: input.record.limitUnwind?.startedAtMs ?? null,
    nowMs: input.nowMs,
    lossCapBreached: input.lossCapBreached,
  };
}

interface LimitExecutionResult {
  readonly execution: Awaited<ReturnType<typeof executeDlmmProLimitUnwind>>;
  readonly marketExitResult: VenueExitResult | null;
}

interface ExitResultHolder {
  value: VenueExitResult | null;
}

function runLimitUnwind(
  deps: DlmmProLiveCycleDeps,
  record: DlmmProLivePositionRecord,
  plan: DlmmProLimitUnwindPlan,
  pool: DlmmProPoolRead,
  order: DlmmProLimitOrderRead | null,
): Effect.Effect<LimitExecutionResult, Error> {
  const port = deps.limitUnwindPort;
  const signer = deps.limitUnwindSigner;
  if (port === null || signer === null) {
    return Effect.fail(new Error("[dlmm-pro-live-cycle] limit-order execution is not configured"));
  }
  return attempt(async () => {
    const holder: ExitResultHolder = { value: null };
    const marketExitCallback = async (_reason: string): Promise<VenueSideEffectResult> => {
      const exit = await rawMarketExit(deps, record);
      holder.value = exit;
      return { txSignatures: exit.txSignatures };
    };
    const execution = await executeDlmmProLimitUnwind(
      {
        port,
        gate: deps.config.gate,
        signer,
        ownerAddress: deps.ownerAddress,
        marketExit: marketExitCallback,
      },
      { plan, pool, existingOrder: order },
    );
    return { execution, marketExitResult: holder.value };
  });
}

// oxlint-disable-next-line complexity -- limit-unwind eligibility branches.
function limitExitMode(
  deps: DlmmProLiveCycleDeps,
  input: ExitExecutionInput,
  pool: DlmmProPoolRead,
): MakerUnwindInput | null {
  const limit = deps.config.limitUnwind;
  if (limit === null || deps.limitUnwindPort === null || deps.limitUnwindSigner === null) {
    return null;
  }
  const capitalProtection = input.reason === "stop-loss" || input.reason === "trailing-stop";
  if (capitalProtection && input.record.limitUnwind === null) return null;
  if (!limit.enabled && input.record.limitUnwind === null) return null;
  if (!capitalProtection && input.reason !== "timebox" && input.reason !== "take-profit") {
    return null;
  }
  return makerUnwindInput(input, pool, limit);
}

function forcedCancelPlan(): DlmmProLimitUnwindPlan {
  return { kind: "cancel-and-market-exit", reason: "loss-cap" };
}

// oxlint-disable-next-line complexity -- exit orchestration: market vs optional limit unwind.
function executeExit(input: ExitExecutionInput): Effect.Effect<ExitExecution, never> {
  const { deps, record, reason } = input;
  const directMarket = marketExit(deps, record).pipe(
    Effect.map((exit): ExitExecution => {
      const closed = closedRecord({
        record,
        reason,
        exit,
        nowMs: input.nowMs,
        exitSolPriceUsd: deps.solPriceUsd,
      });
      return {
        kind: "closed",
        record: closed,
        outcome: {
          positionId: closed.positionId,
          poolAddress: closed.poolAddress,
          reason,
          realizedPnlUsd: closed.realizedPnlUsd,
          realizedPnlSol: closed.realizedPnlSol,
          txSignatures: exit.txSignatures,
          limitOrder: "none",
        },
      };
    }),
    Effect.catch((error) => Effect.succeed({ kind: "failed" as const, error })),
  );

  const limit = deps.config.limitUnwind;
  const port = deps.limitUnwindPort;
  if (limit === null || port === null) return directMarket;

  const capitalProtection = reason === "stop-loss" || reason === "trailing-stop";
  const hasOrder = record.limitUnwind !== null;
  if (capitalProtection && !hasOrder) return directMarket;
  if (!limit.enabled && !hasOrder) return directMarket;

  // oxlint-disable-next-line complexity -- optional limit-unwind branch with mandatory fallback.
  return Effect.gen(function* () {
    const pool = yield* attempt(() => port.readPool(record.poolAddress)).pipe(
      Effect.catch(() => Effect.succeed(null)),
    );
    if (pool === null) {
      deps.onWarning("DLMM Pro limit unwind skipped: pool is unreadable", {
        pool: record.poolAddress,
      });
      return yield* directMarket;
    }
    let plan: DlmmProLimitUnwindPlan;
    if (capitalProtection && hasOrder) {
      plan = forcedCancelPlan();
    } else {
      const makerInput = limitExitMode(deps, input, pool);
      if (makerInput === null) return yield* directMarket;
      plan = planDlmmProLimitUnwind(
        makerInput,
        pool,
        {
          amountXAtomic: record.amountXAtomic,
          existingOrder: record.limitUnwind?.order ?? null,
        },
        limit.overrides,
      );
    }
    if (plan.kind === "place-limit-order") {
      // Placement needs the LP withdrawn and staged first; the canary cycle
      // deliberately does not carry that staging ledger, so it exits to
      // market instead of signing a deposit the wallet may not fund.
      deps.onWarning(
        "DLMM Pro limit-order placement is not wired in the canary cycle; exiting to market",
        { pool: record.poolAddress },
      );
      return yield* directMarket;
    }
    const order = record.limitUnwind?.order ?? null;
    const execution = yield* runLimitUnwind(deps, record, plan, pool, order).pipe(
      Effect.catch((error) =>
        Effect.sync(() => {
          deps.onWarning("DLMM Pro limit unwind failed; falling back to a market exit", {
            pool: record.poolAddress,
            error: error.message,
          });
          return null;
        }),
      ),
    );
    if (execution === null) return yield* directMarket;

    if (execution.execution.kind === "placed") {
      // Defensive: placement is refused above, so a placed execution would be
      // an unexpected side effect. Capital protection still wins.
      deps.onWarning("DLMM Pro limit order was placed unexpectedly; forcing market exit", {
        pool: record.poolAddress,
      });
      return yield* directMarket;
    }

    if (execution.execution.kind === "holding") {
      const result: ExitExecution = {
        kind: "holding",
        record: {
          ...record,
          limitUnwind: {
            startedAtMs: record.limitUnwind?.startedAtMs ?? input.nowMs,
            order: execution.execution.order,
          },
        },
        limitOrder: "none",
      };
      return result;
    }

    if (execution.marketExitResult === null) {
      deps.onWarning("DLMM Pro limit unwind returned no market exit; position stays open", {
        pool: record.poolAddress,
      });
      const failed: ExitExecution = {
        kind: "failed",
        error: new Error("limit unwind produced no market exit"),
      };
      return failed;
    }
    const closed = closedRecord({
      record,
      reason,
      exit: execution.marketExitResult,
      nowMs: input.nowMs,
      exitSolPriceUsd: deps.solPriceUsd,
    });
    const result: ExitExecution = {
      kind: "closed",
      record: closed,
      outcome: {
        positionId: closed.positionId,
        poolAddress: closed.poolAddress,
        reason,
        realizedPnlUsd: closed.realizedPnlUsd,
        realizedPnlSol: closed.realizedPnlSol,
        txSignatures: [
          ...execution.execution.txSignatures,
          ...(execution.execution.kind === "cancelled"
            ? execution.execution.marketExitTxSignatures
            : []),
        ],
        limitOrder: execution.execution.kind === "cancelled" ? "cancelled" : "none",
      },
    };
    return result;
  }).pipe(
    Effect.catch((error) => {
      const failed: ExitExecution = { kind: "failed", error };
      return Effect.succeed(failed);
    }),
  );
}

interface EnterExecution {
  readonly kind: "entered";
  readonly record: DlmmProLivePositionRecord;
  readonly outcome: DlmmProLiveEnterOutcome;
}

function buildEntryRecord(input: {
  readonly candidate: DlmmProLiveEntryCandidate;
  readonly entered: VenueEnterResult;
  readonly ticketUsd: number;
  readonly solPriceUsd: number | null;
  readonly nowMs: number;
  readonly range: { readonly lowerTick: number; readonly upperTick: number };
}): DlmmProLivePositionRecord | null {
  if (input.entered.reference.kind !== "position-nft") return null;
  const range = input.candidate;
  return {
    positionId: input.entered.reference.positionPubKey,
    reference: input.entered.reference,
    poolAddress: input.candidate.poolAddress,
    tokenXMint: input.candidate.tokenXMint,
    tokenYMint: input.candidate.tokenYMint,
    tokenXDecimals: input.candidate.tokenXDecimals,
    tokenYDecimals: input.candidate.tokenYDecimals,
    entryPriceNative: input.candidate.priceNative,
    entrySolPriceUsd: input.solPriceUsd,
    tickSpacing: range.tickSpacing,
    lowerTick: input.range.lowerTick,
    upperTick: input.range.upperTick,
    amountXAtomic: input.entered.amountXAtomic,
    amountYAtomic: input.entered.amountYAtomic,
    depositedUsd: input.ticketUsd,
    entryOverheadUsd: input.entered.entryOverheadUsd,
    openedAtMs: input.nowMs,
    peakEquityUsd: null,
    priorFeesUsd: 0,
    priorRewardsUsd: 0,
    limitUnwind: null,
    lastReadFailedAtMs: null,
    consecutiveReadFailures: 0,
    closedAtMs: null,
    closeReason: null,
    realizedPnlUsd: null,
    realizedPnlSol: null,
  };
}

function runEnter(
  deps: DlmmProLiveCycleDeps,
  candidate: DlmmProLiveEntryCandidate,
  ticketUsd: number,
): Effect.Effect<EnterExecution, Error> {
  const band = priceBandAround(candidate.priceNative, deps.config.rangeHalfWidthPct);
  const range =
    band === null
      ? null
      : alignedTickRangeForPriceBand({
          lowerPrice: band.lowerPrice,
          upperPrice: band.upperPrice,
          tickSpacing: candidate.tickSpacing,
          decimalsX: candidate.tokenXDecimals,
          decimalsY: candidate.tokenYDecimals,
        });
  if (range === null) {
    return Effect.fail(new Error("[geometry] no aligned tick range around the active price"));
  }
  const half = ticketUsd / 2;
  const amountXAtomic = atomicFromUsd(half, candidate.tokenXDecimals, candidate.tokenXPriceUsd);
  const amountYAtomic = atomicFromUsd(half, candidate.tokenYDecimals, candidate.tokenYPriceUsd);
  if (amountXAtomic === null || amountYAtomic === null) {
    return Effect.fail(new Error("[pricing] one leg is unpriceable; refusing ENTER"));
  }
  return attempt(() =>
    deps.adapter.openPosition({
      poolAddress: candidate.poolAddress,
      range: { kind: "ticks", lowerTick: range.lowerTick, upperTick: range.upperTick },
      sizeUsd: ticketUsd,
      amountXAtomic,
      amountYAtomic,
      base: "x",
      slippageBps: deps.config.slippageBps,
    }),
  ).pipe(
    Effect.flatMap((entered) => {
      const record = buildEntryRecord({
        candidate,
        entered,
        ticketUsd,
        solPriceUsd: deps.solPriceUsd,
        nowMs: deps.nowMs,
        range,
      });
      if (record === null) {
        return Effect.fail(
          new Error("[dlmm-pro-live-cycle] the venue returned a non-NFT position reference"),
        );
      }
      return Effect.succeed({
        kind: "entered" as const,
        record,
        outcome: {
          positionId: record.positionId,
          poolAddress: record.poolAddress,
          requestedSizeUsd: deps.requestedSizeUsd,
          ticketUsd,
        },
      });
    }),
  );
}

interface OutcomeAccumulator {
  readonly reconcile: {
    checked: number;
    present: number;
    absent: number;
    unreadable: number;
  };
  readonly exits: DlmmProLiveExitOutcome[];
  readonly enters: DlmmProLiveEnterOutcome[];
  readonly refusedEnters: Array<{ poolAddress: string; reason: string }>;
  readonly warnings: string[];
}

function newOutcomeAccumulator(): OutcomeAccumulator {
  return {
    reconcile: { checked: 0, present: 0, absent: 0, unreadable: 0 },
    exits: [],
    enters: [],
    refusedEnters: [],
    warnings: [],
  };
}

function enterGateRefusal(deps: DlmmProLiveCycleDeps): string | null {
  const gate = deps.config.gate;
  if (gate.enabled !== true) return "live DLMM Pro ENTER is disabled (DLMM_PRO_LIVE_ENABLED=false)";
  if (gate.paperTrading === true) return "live DLMM Pro ENTER is refused in paper mode";
  if (gate.hasWallet !== true) return "live DLMM Pro ENTER refused without a wallet key";
  if (gate.executionPortAvailable !== true) return "live DLMM Pro ENTER refused: no execution port";
  if (!Number.isFinite(deps.requestedSizeUsd) || deps.requestedSizeUsd <= 0) {
    return "requested ticket is not a positive USD amount";
  }
  if (!Number.isFinite(deps.config.maxSizeUsd) || deps.config.maxSizeUsd <= 0) {
    return "DLMM_PRO_LIVE_MAX_SIZE_USD is not a positive USD amount";
  }
  return null;
}

/**
 * Run one live DLMM Pro cycle. Reconcile/EXIT always runs for the persisted
 * open book; ENTER is gated and canary-capped. Never throws for venue-level
 * failures: they are recorded in the outcome (with the position kept open).
 */
// oxlint-disable-next-line complexity -- one cycle coordinator with reconcile, exit and enter phases.
export function runDlmmProLiveCycle(
  deps: DlmmProLiveCycleDeps,
): Effect.Effect<DlmmProLiveCycleOutcome, Error> {
  // oxlint-disable-next-line complexity -- one cycle coordinator: reconcile, exit and enter phases.
  return Effect.gen(function* () {
    const records = yield* deps.store.list();
    const open = [...openRecords(records)];
    // Iterate a stable snapshot: an exit removes the row from `open`, and a
    // live iterator over the same array would skip the next position.
    const reconcileSet = [...open];
    const acc = newOutcomeAccumulator();
    const exitedPools = new Set<string>();

    // ─── 1. EXIT-sovereign reconcile + monitor (always) ─────────────────────
    for (const record of reconcileSet) {
      acc.reconcile.checked += 1;
      const reconcile = yield* attempt(() => deps.adapter.reconcilePosition(record.reference)).pipe(
        Effect.catch((error) =>
          Effect.succeed({ status: "unreadable" as const, reason: error.message }),
        ),
      );
      if (reconcile.status === "unreadable") {
        acc.reconcile.unreadable += 1;
        const failed: DlmmProLivePositionRecord = {
          ...record,
          lastReadFailedAtMs: deps.nowMs,
          consecutiveReadFailures: record.consecutiveReadFailures + 1,
        };
        yield* deps.store.put(failed);
        acc.warnings.push(
          `[read-failed] ${record.positionId}: ${reconcile.reason} — economic exits skipped`,
        );
        deps.onWarning("DLMM Pro position read failed; keeping the position open", {
          positionId: record.positionId,
          error: reconcile.reason,
        });
        continue;
      }
      if (reconcile.status === "absent") {
        acc.reconcile.absent += 1;
        const closed: DlmmProLivePositionRecord = {
          ...record,
          limitUnwind: null,
          closedAtMs: deps.nowMs,
          closeReason: "reconciled-absent",
          realizedPnlUsd: null,
          realizedPnlSol: null,
          lastReadFailedAtMs: null,
          consecutiveReadFailures: 0,
        };
        yield* deps.store.put(closed);
        const index = open.findIndex((row) => row.positionId === record.positionId);
        if (index >= 0) open.splice(index, 1);
        exitedPools.add(record.poolAddress);
        acc.exits.push({
          positionId: closed.positionId,
          poolAddress: closed.poolAddress,
          reason: "reconciled-absent",
          realizedPnlUsd: null,
          realizedPnlSol: null,
          txSignatures: [],
          limitOrder: "none",
        });
        continue;
      }

      acc.reconcile.present += 1;
      const read = reconcile.position;
      const valueUsd = yield* attempt(() =>
        deps.adapter.getPositionValueUsd(record.reference),
      ).pipe(Effect.catch(() => Effect.succeed(null)));
      const pendingFeesUsd = yield* attempt(() =>
        deps.adapter.getClaimableFeesUsd(record.reference),
      ).pipe(Effect.catch(() => Effect.succeed(null)));
      const equityUsd = equityOf(valueUsd, pendingFeesUsd);
      const peakEquityUsd =
        equityUsd === null
          ? record.peakEquityUsd
          : record.peakEquityUsd === null
            ? equityUsd
            : Math.max(record.peakEquityUsd, equityUsd);
      const marked: DlmmProLivePositionRecord = {
        ...record,
        peakEquityUsd,
        lastReadFailedAtMs: null,
        consecutiveReadFailures: 0,
      };
      const reason =
        read.exitBlocked === true ? null : decideExit(marked, equityUsd, deps.nowMs, deps.config);
      if (reason === null) {
        yield* deps.store.put(marked);
        continue;
      }
      const execution = yield* executeExit({
        deps,
        record: marked,
        reason,
        equityUsd,
        lossCapBreached:
          reason === "stop-loss" ||
          (equityUsd !== null &&
            marked.depositedUsd > 0 &&
            equityUsd <= marked.depositedUsd * (1 - deps.config.stopLossPct)),
        nowMs: deps.nowMs,
      });
      if (execution.kind === "failed") {
        yield* deps.store.put(marked);
        acc.warnings.push(`[exit-failed] ${record.positionId}: ${execution.error.message}`);
        deps.onWarning("DLMM Pro exit failed; position stays open", {
          positionId: record.positionId,
          error: execution.error.message,
        });
        continue;
      }
      yield* deps.store.put(execution.record);
      if (execution.kind === "holding") {
        continue;
      }
      const index = open.findIndex((row) => row.positionId === record.positionId);
      if (index >= 0) open.splice(index, 1);
      exitedPools.add(record.poolAddress);
      acc.exits.push(execution.outcome);
    }

    // ─── 2. Gated ENTER (strictly opt-in, canary-capped) ────────────────────
    const enterRefused = enterGateRefusal(deps);
    if (enterRefused !== null) {
      for (const candidate of deps.candidates) {
        acc.refusedEnters.push({ poolAddress: candidate.poolAddress, reason: enterRefused });
      }
      return {
        ran: true,
        skipReason: null,
        reconcile: acc.reconcile,
        exits: acc.exits,
        enters: acc.enters,
        refusedEnters: acc.refusedEnters,
        warnings: acc.warnings,
      };
    }
    const ticketUsd = Math.min(deps.requestedSizeUsd, deps.config.maxSizeUsd);
    for (const candidate of [...deps.candidates].sort(candidateOrder)) {
      const refusal = entryRefusal(deps, candidate, open, exitedPools);
      if (refusal !== null) {
        acc.refusedEnters.push({ poolAddress: candidate.poolAddress, reason: refusal });
        continue;
      }
      const entered = yield* runEnter(deps, candidate, ticketUsd).pipe(
        Effect.catch((error) =>
          Effect.sync(() => {
            acc.refusedEnters.push({
              poolAddress: candidate.poolAddress,
              reason: `[enter-failed] ${error.message}`,
            });
            return null;
          }),
        ),
      );
      if (entered === null) continue;
      yield* deps.store.put(entered.record);
      open.push(entered.record);
      acc.enters.push(entered.outcome);
    }

    return {
      ran: true,
      skipReason: null,
      reconcile: acc.reconcile,
      exits: acc.exits,
      enters: acc.enters,
      refusedEnters: acc.refusedEnters,
      warnings: acc.warnings,
    };
  });
}

/** Empty outcome for a caller that decides the lane has nothing to do. */
export function skippedDlmmProLiveCycle(reason: string): DlmmProLiveCycleOutcome {
  return {
    ran: false,
    skipReason: reason,
    reconcile: { checked: 0, present: 0, absent: 0, unreadable: 0 },
    exits: [],
    enters: [],
    refusedEnters: [],
    warnings: [],
  };
}
