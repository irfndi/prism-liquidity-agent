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
import {
  closeTxSignaturesOrNull,
  computeDlmmProCloseAccounting,
} from "./dlmm-pro-close-accounting.js";
import {
  DlmmProCloseProgressError,
  type DlmmProLiveAdapter,
  type DlmmProLiveEntryIntent,
} from "./dlmm-pro-live.js";
import {
  candidateOrder,
  computeStableDailyFeesUsd,
  evaluateOverheadPaybackGate,
  nextAboveRangeSinceMs,
} from "./dlmm-pro-capital-efficiency.js";
import type { MakerUnwindConfig, MakerUnwindInput } from "./maker-unwind.js";
import { checkPerTokenCapRefusal } from "./per-token-position-cap.js";
import { failOpenPromise } from "./promise-seam.js";
import { createLogger } from "./logger.js";
import { PolicyGuardedSigner, type Signer } from "./signer-policy.js";
import {
  executeDlmmProLimitUnwind,
  planDlmmProLimitUnwind,
  type DlmmProLimitUnwindPlan,
} from "./venues/dlmm-pro-limit-orders.js";
import type {
  DlmmProBuiltTransaction,
  DlmmProLimitOrderRead,
  DlmmProPoolRead,
  DlmmProSdkPort,
} from "./venues/dlmm-pro-sdk-port.js";
import { alignedTickRangeForPriceBand, priceBandAround } from "./venues/clmm-paper-kernel.js";
import {
  priceAtomicLegUsd,
  type VenueEnterResult,
  type VenueExitResult,
  type VenueLiveGateInput,
  type VenueSideEffectResult,
} from "./venue-execution.js";
import type { VenuePoolSafety, VenuePositionRef } from "./venue-model.js";
import { parseAtomicOrNull } from "./venue-model.js";

/** Metadata key prefix: one row per live DLMM Pro position (open or closed). */
const DLMM_PRO_LIVE_POSITION_KEY_PREFIX = "dlmm-pro-live-position:";
/** Metadata key prefix: one row per recoverable pre-submit entry intent. */
const DLMM_PRO_LIVE_ENTRY_INTENT_KEY_PREFIX = "dlmm-pro-live-entry-intent:";
/**
 * Conservative wall-clock validity window for a submitted open transaction
 * (a Solana blockhash expires after ~150 slots — well under two minutes on
 * mainnet). An `absent` read inside this window is NOT proof that the
 * submitted transaction never landed, so the unfinished intent is kept (and
 * ENTER stays blocked) until the window expires.
 */
const DLMM_PRO_ENTRY_INTENT_VALIDITY_MS = 150_000;

const logger = createLogger("dlmm-pro-live-cycle");

interface DlmmProLiveLimitOrderState {
  readonly startedAtMs: number;
  readonly order: DlmmProLimitOrderRead;
}

/** A native order the cycle still owes a cancel/close after an LP market exit. */
interface DlmmProLiveLimitOrderCleanup {
  readonly order: DlmmProLimitOrderRead;
  readonly recordedAtMs: number;
}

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
  /**
   * Last observed PRINCIPAL-ONLY USD mark (`getPositionValueUsd`; pending
   * fees excluded). Null until the first successful mark read; portfolio
   * equity consumers fall back to `depositedUsd` so a just-opened position
   * still counts at cost, and an unreadable mark never emits NaN.
   */
  readonly currentValueUsd: number | null;
  /** Last observed priced pending fees (`getClaimableFeesUsd`); null = unknown. */
  readonly unclaimedFeesUsd: number | null;
  readonly entryOverheadUsd: number | null;
  readonly openedAtMs: number;
  /** Peak mark + pending fees equity observed while the mark was known. */
  readonly peakEquityUsd: number | null;
  readonly priorFeesUsd: number;
  readonly priorRewardsUsd: number;
  readonly limitUnwind: DlmmProLiveLimitOrderState | null;
  /**
   * A native limit order that could not be cancelled/closed before the LP was
   * exited to market. Retried every cycle (open or closed row) until the
   * order is confirmed gone; the LP market exit never waits on it.
   */
  readonly pendingLimitOrderCleanup: DlmmProLiveLimitOrderCleanup | null;
  /**
   * True when a close could not fully price what already left the position:
   * a claim was unpriceable/ambiguous, or a confirmed liquidity removal moved
   * the principal into the wallet before a later close phase failed (the retry
   * baseline no longer sees it). The eventual realized PnL is recorded NULL
   * rather than understating the proceeds.
   */
  readonly priorClaimUnpriced: boolean;
  readonly lastReadFailedAtMs: number | null;
  readonly consecutiveReadFailures: number;
  /**
   * First cycle the active tick sat strictly ABOVE `upperTick` (above-range
   * idle); null when price is inside/below or the row predates this field.
   */
  readonly outOfRangeAboveSinceMs?: number | null;
  readonly closedAtMs: number | null;
  readonly closeReason: string | null;
  readonly realizedPnlUsd: number | null;
  readonly realizedPnlSol: number | null;
  /**
   * Auditable close components. Optional/nullable because legacy persisted
   * rows predate them; a reconciled-absent close leaves them all null.
   * `grossWithdrawnUsd` is TOTAL gross proceeds (pool legs + native SOL delta),
   * `directLegProceedsUsd` the settlement-composition subset of it, and
   * `closeCostsUsd` the modeled close cost debited from realized.
   */
  readonly grossWithdrawnUsd?: number | null;
  readonly directLegProceedsUsd?: number | null;
  readonly closeCostsUsd?: number | null;
  readonly closeTxSignatures?: ReadonlyArray<string> | null;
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
  /** Raw windowed fee prints from the DLMM Pro API; absent = unmeasured. */
  readonly fees1hUsd?: number | null;
  readonly fees4hUsd?: number | null;
  readonly fees12hUsd?: number | null;
  readonly fees24hUsd?: number | null;
  /** Measured per-pool base fee percent; absent = unknown. */
  readonly baseFeePct?: number | null;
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
  /**
   * Opt-in live admission/capital-efficiency knobs; all default 0 (off),
   * which disables the new gates and the range/timebox/above-range overrides.
   * Measured stable-yield candidate ordering is unconditional whenever windowed
   * fee data is present (falling back to `expectedFeeAprPct` when unmeasured),
   * so candidates rank by measured yield even with every knob at 0.
   */
  readonly minBaseFeePct?: number;
  readonly maxTvlUsd?: number;
  readonly overheadPaybackMult?: number;
  readonly estimatedRoundTripCostUsd?: number;
  readonly aboveRangeGraceMs?: number;
  /** Integer 1..1000 applied to the non-base ENTER leg. */
  readonly slippageBps: number;
  /** Null disables the optional native limit-order unwind path. */
  readonly limitUnwind: DlmmProLiveLimitUnwindConfig | null;
  /**
   * Active wallet safety pause reason (null = none). Blocks ENTER only;
   * reconcile, cleanup and EXIT stay available (EXIT sovereignty).
   */
  readonly enterPauseReason: string | null;
}

export interface DlmmProLiveCycleDeps {
  readonly nowMs: number;
  readonly config: DlmmProLiveCycleConfig;
  readonly adapter: DlmmProLiveAdapter;
  readonly store: DlmmProLivePositionStore;
  /** Recoverable pre-submit entry intents, reconciled before any ENTER. */
  readonly entryIntents: DlmmProLiveEntryIntentStore;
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
  /**
   * FINAL open live book leg mints after this cycle's cleanup/closes/opens.
   * Published by the hook as the classic lane's cross-lane
   * `MAX_POSITIONS_PER_TOKEN` exposure once the coordinator has run, so a
   * same-cycle ENTER/EXIT is visible to classic decisions in the same pass.
   */
  readonly openPositions: ReadonlyArray<{
    readonly tokenXMint: string;
    readonly tokenYMint: string;
  }>;
  /**
   * FINAL open live book equity in USD (marks + priced pending fees, cost
   * basis while a mark is unknown; 0 in paper mode). Published by the hook so
   * the classic portfolio value counts open DLMM Pro capital instead of
   * reading a funded position as a wallet drawdown.
   */
  readonly openEquityUsd: number;
}

type DlmmProLiveExitReason =
  | "stop-loss"
  | "trailing-stop"
  | "take-profit"
  | "timebox"
  | "above-range-idle"
  | "limit-unwind";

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

/** Finite non-negative USD figure, or null for unknown/invalid/negative. */
function finiteNonNegativeOrNull(value: number | null | undefined): number | null {
  return value !== null && value !== undefined && Number.isFinite(value) && value >= 0
    ? value
    : null;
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
  // the fields the book logic reads. Unknown extras are ignored, and rows
  // written before a field existed are normalized to its fail-safe default.
  const record = parsed as unknown as DlmmProLivePositionRecord;
  return {
    ...record,
    // Rows written before the mark fields existed normalize to NULL rather
    // than leaking `undefined` into equity arithmetic.
    currentValueUsd: finiteNonNegativeOrNull(record.currentValueUsd),
    unclaimedFeesUsd: finiteNonNegativeOrNull(record.unclaimedFeesUsd),
    // Close-audit components are optional on legacy closed rows: normalize
    // them to NULL so every consumer reads a stable shape.
    grossWithdrawnUsd: finiteNonNegativeOrNull(record.grossWithdrawnUsd),
    directLegProceedsUsd: finiteNonNegativeOrNull(record.directLegProceedsUsd),
    closeCostsUsd: finiteNonNegativeOrNull(record.closeCostsUsd),
    closeTxSignatures: closeTxSignaturesOrNull(record.closeTxSignatures),
    pendingLimitOrderCleanup: record.pendingLimitOrderCleanup ?? null,
    priorClaimUnpriced: record.priorClaimUnpriced === true,
    outOfRangeAboveSinceMs: finiteNonNegativeOrNull(record.outOfRangeAboveSinceMs),
  };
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
            // Typed failure (never a generator `throw`, which Effect would
            // surface as a DEFECT): the hook's Effect.catch must see it so the
            // book read stays retryable instead of crashing the whole lane.
            return yield* Effect.fail(
              new Error(`[dlmm-pro-live-cycle] persisted row is unreadable: ${key}`),
            );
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

/**
 * Pre-submit entry intents. One metadata row per unfinished entry, keyed by
 * the derived position address, so a crash between the on-chain open and the
 * position-record write is reconciled (closed) on the next cycle instead of
 * leaving an untracked funded position.
 */
export interface DlmmProLiveEntryIntentStore {
  readonly list: () => Effect.Effect<ReadonlyArray<DlmmProLiveEntryIntent>, Error>;
  readonly put: (intent: DlmmProLiveEntryIntent) => Effect.Effect<void, Error>;
  readonly remove: (positionAddress: string) => Effect.Effect<void, Error>;
}

/* oxlint-disable anti-slop/no-runtime-typeof, anti-slop/no-chained-type-assertions -- persisted-JSON intent boundary: the shape is validated field by field before the checked cast. */
// oxlint-disable-next-line complexity -- field-by-field persisted-intent validation.
function parseDlmmProLiveEntryIntent(raw: string): DlmmProLiveEntryIntent | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!isObject(parsed)) return null;
  const fields = ["poolAddress", "nftMint", "positionAddress", "nftAccount"] as const;
  for (const field of fields) {
    if (typeof parsed[field] !== "string" || parsed[field].length === 0) return null;
  }
  if (typeof parsed["recordedAtMs"] !== "number" || !Number.isFinite(parsed["recordedAtMs"])) {
    return null;
  }
  const recentBlockhash = parsed["recentBlockhash"];
  if (
    recentBlockhash !== undefined &&
    recentBlockhash !== null &&
    typeof recentBlockhash !== "string"
  ) {
    return null;
  }
  const submittedAtMs = parsed["submittedAtMs"];
  if (
    submittedAtMs !== undefined &&
    submittedAtMs !== null &&
    (typeof submittedAtMs !== "number" || !Number.isFinite(submittedAtMs))
  ) {
    return null;
  }
  // SAFETY: the field-by-field checks above prove every read field is present.
  return parsed as unknown as DlmmProLiveEntryIntent;
}
/* oxlint-enable anti-slop/no-runtime-typeof, anti-slop/no-chained-type-assertions */

export function createMetadataDlmmProLiveEntryIntentStore(
  db: Pick<DbApi, "getMetadataByPrefix" | "setMetadata" | "deleteMetadata">,
): DlmmProLiveEntryIntentStore {
  return {
    list: () =>
      Effect.gen(function* () {
        const rows = yield* db.getMetadataByPrefix(DLMM_PRO_LIVE_ENTRY_INTENT_KEY_PREFIX);
        const intents: DlmmProLiveEntryIntent[] = [];
        for (const [key, raw] of rows) {
          const intent = parseDlmmProLiveEntryIntent(raw);
          if (intent === null) {
            // Typed failure, not `throw`: the hook and the cycle's
            // recoverEntryIntents catch it, block ENTER and keep reconciling
            // exits. A defect would skip the whole live cycle.
            return yield* Effect.fail(
              new Error(`[dlmm-pro-live-cycle] persisted entry intent is unreadable: ${key}`),
            );
          }
          intents.push(intent);
        }
        return intents;
      }),
    put: (intent) =>
      db.setMetadata(
        `${DLMM_PRO_LIVE_ENTRY_INTENT_KEY_PREFIX}${intent.positionAddress}`,
        JSON.stringify(intent),
      ),
    remove: (positionAddress) =>
      db.deleteMetadata(`${DLMM_PRO_LIVE_ENTRY_INTENT_KEY_PREFIX}${positionAddress}`),
  };
}

function openRecords(
  records: ReadonlyArray<DlmmProLivePositionRecord>,
): ReadonlyArray<DlmmProLivePositionRecord> {
  return records.filter((record) => record.closedAtMs === null);
}

/**
 * Total OPEN live DLMM Pro equity in USD, for the classic portfolio value
 * (`wallet + classic open marks + this`) and therefore the daily drawdown.
 *
 * Each open row contributes its principal mark plus priced pending fees,
 * falling back to the cost basis while the mark is unknown (immediately after
 * an open, or an unreadable read). Non-finite/negative figures are treated as
 * unknown, so this never emits NaN or subtracts a corrupt row.
 *
 * Paper mode returns 0: the DLMM Pro paper book is a separate virtual ledger
 * that never spends real wallet SOL, so a paper profile must not fold
 * persisted live rows into its classic equity (nor vice versa).
 */
export function dlmmProLiveOpenEquityUsd(
  records: ReadonlyArray<DlmmProLivePositionRecord>,
  paperTrading = false,
): number {
  if (paperTrading) return 0;
  let total = 0;
  for (const record of records) {
    if (record.closedAtMs !== null) continue;
    const markUsd = finiteNonNegativeOrNull(record.currentValueUsd);
    if (markUsd !== null) {
      total += markUsd + (finiteNonNegativeOrNull(record.unclaimedFeesUsd) ?? 0);
      continue;
    }
    // Unknown mark (just opened, RPC miss): count the cost basis rather than
    // zero, which would fabricate a drawdown equal to the whole position.
    const basisUsd = finiteNonNegativeOrNull(record.depositedUsd);
    if (basisUsd !== null) total += basisUsd;
  }
  return total;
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

interface AlignedTickRange {
  readonly lowerTick: number;
  readonly upperTick: number;
}

interface ProgramTickBounds {
  readonly minTick: number;
  readonly maxTick: number;
}

/** Program tick bounds aligned INWARD to a positive tick spacing; null when invalid. */
function programAlignedTickBounds(spacing: number): ProgramTickBounds | null {
  if (!Number.isSafeInteger(spacing) || spacing <= 0) return null;
  const minTick = Math.ceil(-443_636 / spacing) * spacing;
  const maxTick = Math.floor(443_636 / spacing) * spacing;
  if (!Number.isSafeInteger(minTick) || !Number.isSafeInteger(maxTick)) return null;
  return { minTick, maxTick };
}

/** Floor `tick` to a multiple of `spacing`; null for non-safe integers. */
function alignedDownTick(tick: number, spacing: number): number | null {
  if (!Number.isSafeInteger(tick)) return null;
  const aligned = Math.floor(tick / spacing) * spacing;
  return Number.isSafeInteger(aligned) ? aligned : null;
}

/** Spacing-aligned tick bounds enclosing a symmetric price band around entry. */
function straddlingTickRange(
  candidate: DlmmProLiveEntryCandidate,
  rangeHalfWidthPct: number,
): AlignedTickRange | null {
  const band = priceBandAround(candidate.priceNative, rangeHalfWidthPct);
  if (band === null) return null;
  return alignedTickRangeForPriceBand({
    lowerPrice: band.lowerPrice,
    upperPrice: band.upperPrice,
    tickSpacing: candidate.tickSpacing,
    decimalsX: candidate.tokenXDecimals,
    decimalsY: candidate.tokenYDecimals,
  });
}

/**
 * Spacing-aligned range STRICTLY BELOW the active tick, used for a
 * SOL-funded single-sided Y deposit (100% quote). The upper bound is the last
 * full spacing step below the active tick, so the SDK's
 * `getLiquidityFromAmounts` derives liquidity from token Y alone (its
 * `tickCurrentId >= tickUpperId` branch) and the program never requires token
 * X. The band keeps the straddling entry's full tick width and is placed
 * downward from that upper bound, giving the same total price span on the dip
 * side. A position holds up to `POSITION_MAX_RANGE` (45) tick-range slots; this
 * plan consumes exactly one.
 */
function belowMarketSingleSidedYRange(
  candidate: DlmmProLiveEntryCandidate,
  rangeHalfWidthPct: number,
): AlignedTickRange | null {
  const spacing = candidate.tickSpacing;
  const bounds = programAlignedTickBounds(spacing);
  if (bounds === null) return null;
  const activeAligned = alignedDownTick(candidate.currentTick, spacing);
  if (activeAligned === null) return null;
  const straddle = straddlingTickRange(candidate, rangeHalfWidthPct);
  const widthTicks = straddle === null ? 0 : straddle.upperTick - straddle.lowerTick;
  if (!Number.isSafeInteger(widthTicks) || widthTicks <= 0) return null;
  const upperTick = activeAligned - spacing;
  if (upperTick > bounds.maxTick || upperTick <= bounds.minTick) return null;
  const lowerTick = Math.max(upperTick - widthTicks, bounds.minTick);
  return lowerTick < upperTick ? { lowerTick, upperTick } : null;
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
  ticketUsd: number,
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
  const minBaseFeePct = deps.config.minBaseFeePct ?? 0;
  if (minBaseFeePct > 0) {
    const baseFeePct = candidate.baseFeePct ?? null;
    if (baseFeePct === null || baseFeePct < minBaseFeePct) {
      return `[base-fee-floor] base fee ${baseFeePct ?? "unknown"} is below ${minBaseFeePct}%`;
    }
  }
  const maxTvlUsd = deps.config.maxTvlUsd ?? 0;
  if (maxTvlUsd > 0 && (candidate.tvlUsd === null || candidate.tvlUsd > maxTvlUsd)) {
    return `[max-tvl] TVL ${candidate.tvlUsd ?? "unknown"} is above ${maxTvlUsd} USD`;
  }
  const overheadPaybackMult = deps.config.overheadPaybackMult ?? 0;
  if (overheadPaybackMult > 0) {
    const verdict = evaluateOverheadPaybackGate({
      stableDailyFeesUsd: computeStableDailyFeesUsd(candidate),
      tvlUsd: candidate.tvlUsd,
      ticketUsd,
      maxHoldMs: deps.config.maxHoldMs,
      estimatedRoundTripCostUsd: deps.config.estimatedRoundTripCostUsd ?? 0.35,
      minPaybackMultiple: overheadPaybackMult,
    });
    if (!verdict.pass) return verdict.reason ?? "[overhead-payback] refused";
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
  return null;
}

function equityOf(valueUsd: number | null, pendingFeesUsd: number | null): number | null {
  // Unknown is not zero: `getClaimableFeesUsd` returns null for an unreadable
  // or unpriceable read. Treating it as $0 would understate equity by the
  // pending fees and could fire a false stop-loss/trailing exit.
  if (valueUsd === null || pendingFeesUsd === null) return null;
  return valueUsd + pendingFeesUsd;
}

// oxlint-disable-next-line complexity -- ordered exit reasons with the opt-in above-range grace branch.
function decideExit(
  record: DlmmProLivePositionRecord,
  equityUsd: number | null,
  currentTick: number | null,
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
  const aboveRangeGraceMs = config.aboveRangeGraceMs ?? 0;
  if (
    aboveRangeGraceMs > 0 &&
    currentTick !== null &&
    Number.isSafeInteger(currentTick) &&
    currentTick > record.upperTick
  ) {
    const since = record.outOfRangeAboveSinceMs ?? null;
    if (since !== null && nowMs - since >= aboveRangeGraceMs) return "above-range-idle";
  }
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
  | { readonly kind: "failed"; readonly error: Error; readonly record: DlmmProLivePositionRecord };

function closedRecord(input: {
  readonly record: DlmmProLivePositionRecord;
  readonly reason: string;
  readonly exit: VenueExitResult;
  readonly closeCostsUsd: number | null;
  readonly nowMs: number;
  readonly exitSolPriceUsd: number | null;
  /**
   * Native-order cleanup still owed after the LP close: retained when the
   * order could not be confirmed cancelled/closed, cleared on a completed
   * cancel+close exit.
   */
  readonly pendingLimitOrderCleanup: DlmmProLiveLimitOrderCleanup | null;
}): DlmmProLivePositionRecord {
  return {
    ...input.record,
    limitUnwind: null,
    pendingLimitOrderCleanup: input.pendingLimitOrderCleanup,
    outOfRangeAboveSinceMs: null,
    closedAtMs: input.nowMs,
    closeReason: input.reason,
    ...computeDlmmProCloseAccounting({
      depositedUsd: input.record.depositedUsd,
      entrySolPriceUsd: input.record.entrySolPriceUsd,
      exitSolPriceUsd: input.exitSolPriceUsd,
      tokenXMint: input.record.tokenXMint,
      tokenYMint: input.record.tokenYMint,
      priorFeesUsd: input.record.priorFeesUsd,
      priorRewardsUsd: input.record.priorRewardsUsd,
      priorClaimUnpriced: input.record.priorClaimUnpriced,
      closeCostsUsd: input.closeCostsUsd,
      exit: input.exit,
    }),
  };
}

/** Native-order cleanup owed when a market exit replaces an unconfirmed unwind. */
function cleanupForMarketFallback(
  record: DlmmProLivePositionRecord,
  nowMs: number,
): DlmmProLiveLimitOrderCleanup | null {
  if (record.limitUnwind === null) return record.pendingLimitOrderCleanup;
  return { order: record.limitUnwind.order, recordedAtMs: nowMs };
}

/**
 * Credit completed close phases (fees/rewards claimed before a later phase
 * failed) exactly once. The retry sees no pending on-chain fees and would
 * otherwise drop them from the withdrawal delta; the persisted prior totals
 * keep them in the realized identity.
 */
function withCloseProgress(
  record: DlmmProLivePositionRecord,
  error: Error,
): DlmmProLivePositionRecord {
  if (!(error instanceof DlmmProCloseProgressError)) return record;
  const progress = error.progress;
  const claimedFees = progress.claimedFeesUsd;
  const claimedRewards = progress.claimedRewardsUsd;
  // Rebuild the signature list defensively: the persisted record carries no
  // tx log, so the signatures stay on the error/outcome only.
  const feesAdded = claimedFees !== null && Number.isFinite(claimedFees) ? claimedFees : 0;
  const rewardsAdded =
    claimedRewards !== null && Number.isFinite(claimedRewards) ? claimedRewards : 0;
  return {
    ...record,
    priorFeesUsd: record.priorFeesUsd + feesAdded,
    priorRewardsUsd: record.priorRewardsUsd + rewardsAdded,
    priorClaimUnpriced: record.priorClaimUnpriced || progress.unpricedClaims,
  };
}

function closeCostsFor(deps: DlmmProLiveCycleDeps, record: DlmmProLivePositionRecord): number {
  return deps.estimateCloseCostsUsd(record, deps.nowMs);
}

/** One measured market close: the venue result plus the modeled close cost it debited. */
interface MeasuredMarketExit {
  readonly exit: VenueExitResult;
  readonly closeCostsUsd: number;
}

function rawMarketExit(
  deps: DlmmProLiveCycleDeps,
  record: DlmmProLivePositionRecord,
): Promise<MeasuredMarketExit> {
  const closeCostsUsd = closeCostsFor(deps, record);
  return deps.adapter
    .closePosition({
      reference: record.reference,
      entryOverheadUsd: record.entryOverheadUsd,
      depositedUsd: record.depositedUsd,
      priorFeesUsd: record.priorFeesUsd,
      priorRewardsUsd: record.priorRewardsUsd,
      closeCostsUsd,
      amountMinXAtomic: "0",
      amountMinYAtomic: "0",
    })
    .then((exit) => ({ exit, closeCostsUsd }));
}

function marketExit(
  deps: DlmmProLiveCycleDeps,
  record: DlmmProLivePositionRecord,
): Effect.Effect<MeasuredMarketExit, Error> {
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
  readonly marketExitResult: MeasuredMarketExit | null;
}

interface ExitResultHolder {
  value: MeasuredMarketExit | null;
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
      const measured = await rawMarketExit(deps, record);
      holder.value = measured;
      return { txSignatures: measured.exit.txSignatures };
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
  if (
    !capitalProtection &&
    input.reason !== "timebox" &&
    input.reason !== "take-profit" &&
    input.reason !== "limit-unwind"
  ) {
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
  // Market-fallback exit for a GIVEN record: a failed native unwind may have
  // already completed a fee claim, so the fallback must book the progress-
  // updated record rather than the pre-exit snapshot.
  const directMarketFor = (base: DlmmProLivePositionRecord): Effect.Effect<ExitExecution, never> =>
    marketExit(deps, base).pipe(
      Effect.map((measured): ExitExecution => {
        const closed = closedRecord({
          record: base,
          reason,
          exit: measured.exit,
          closeCostsUsd: measured.closeCostsUsd,
          nowMs: input.nowMs,
          exitSolPriceUsd: deps.solPriceUsd,
          // The LP closed, but any native order that could not be confirmed
          // cancelled/closed stays owed: persist the cleanup independent of the
          // LP row and retry it every cycle (never strand an active order).
          pendingLimitOrderCleanup: cleanupForMarketFallback(base, input.nowMs),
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
            txSignatures: measured.exit.txSignatures,
            limitOrder: "none",
          },
        };
      }),
      Effect.catch((error) =>
        Effect.succeed({ kind: "failed" as const, error, record: withCloseProgress(base, error) }),
      ),
    );
  const directMarket = directMarketFor(record);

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
      plan = yield* attempt(() =>
        planDlmmProLimitUnwind(
          makerInput,
          pool,
          {
            amountXAtomic: record.amountXAtomic,
            existingOrder: record.limitUnwind?.order ?? null,
          },
          limit.overrides,
        ),
      ).pipe(
        Effect.catch(() =>
          Effect.succeed<DlmmProLimitUnwindPlan>({
            kind: "fallback-market-exit",
            reason: "invalid-input",
          }),
        ),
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
    const unwind = yield* runLimitUnwind(deps, record, plan, pool, order).pipe(
      Effect.map((value) => ({ ok: true as const, value })),
      Effect.catch((error) => Effect.succeed({ ok: false as const, error })),
    );
    if (!unwind.ok) {
      deps.onWarning("DLMM Pro limit unwind failed; falling back to a market exit", {
        pool: record.poolAddress,
        error: unwind.error.message,
      });
      // A failed unwind may have completed a claim before its later phase
      // failed: book the progress-updated record on the fallback close too.
      return yield* directMarketFor(withCloseProgress(record, unwind.error));
    }
    const execution = unwind.value;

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
        record,
      };
      return failed;
    }
    const closed = closedRecord({
      record,
      reason,
      exit: execution.marketExitResult.exit,
      closeCostsUsd: execution.marketExitResult.closeCostsUsd,
      nowMs: input.nowMs,
      exitSolPriceUsd: deps.solPriceUsd,
      // The executor confirmed cancel + close before the market exit.
      pendingLimitOrderCleanup: null,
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
      const failed: ExitExecution = { kind: "failed", error, record };
      return Effect.succeed(failed);
    }),
  );
}

interface EnterExecution {
  readonly kind: "entered";
  readonly record: DlmmProLivePositionRecord;
  readonly outcome: DlmmProLiveEnterOutcome;
}

/**
 * Value the adapter's EXECUTED principal as the cost basis. A spot deposit can
 * leave part of the non-base budget unused, so the requested ticket is only an
 * upper bound; monitoring/settlement must use what actually landed. An
 * unpriceable leg falls back to the requested ticket (never a fabricated 0).
 */
function executedDepositUsd(
  candidate: DlmmProLiveEntryCandidate,
  entered: VenueEnterResult,
  ticketUsd: number,
): number {
  const x = priceAtomicLegUsd(
    entered.amountXAtomic,
    candidate.tokenXDecimals,
    candidate.tokenXPriceUsd,
  );
  const y = priceAtomicLegUsd(
    entered.amountYAtomic,
    candidate.tokenYDecimals,
    candidate.tokenYPriceUsd,
  );
  if (x === null || y === null) return ticketUsd;
  const total = x + y;
  return Number.isFinite(total) && total > 0 ? total : ticketUsd;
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
    depositedUsd: executedDepositUsd(input.candidate, input.entered, input.ticketUsd),
    currentValueUsd: null,
    unclaimedFeesUsd: null,
    entryOverheadUsd: input.entered.entryOverheadUsd,
    openedAtMs: input.nowMs,
    peakEquityUsd: null,
    priorFeesUsd: 0,
    priorRewardsUsd: 0,
    limitUnwind: null,
    pendingLimitOrderCleanup: null,
    priorClaimUnpriced: false,
    lastReadFailedAtMs: null,
    consecutiveReadFailures: 0,
    outOfRangeAboveSinceMs: null,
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
  // A SOL-quoted pool is funded from the native SOL wallet, so a two-sided
  // 50/50 deposit would demand token X the wallet has never held (it is a
  // newly discovered memecoin). Enter single-sided Y instead: 100% SOL in a
  // band strictly below the active tick, which fills as the price dips.
  const singleSidedY = candidate.tokenYMint === SOL_MINT;
  const range = singleSidedY
    ? belowMarketSingleSidedYRange(candidate, deps.config.rangeHalfWidthPct)
    : straddlingTickRange(candidate, deps.config.rangeHalfWidthPct);
  if (range === null) {
    return Effect.fail(
      new Error(
        singleSidedY
          ? "[geometry] no aligned below-market tick range for the single-sided Y entry"
          : "[geometry] no aligned tick range around the active price",
      ),
    );
  }
  const quotePriceUsd = singleSidedY
    ? (candidate.tokenYPriceUsd ?? deps.solPriceUsd)
    : candidate.tokenYPriceUsd;
  const amountXAtomic = singleSidedY
    ? "0"
    : atomicFromUsd(ticketUsd / 2, candidate.tokenXDecimals, candidate.tokenXPriceUsd);
  const amountYAtomic = atomicFromUsd(
    singleSidedY ? ticketUsd : ticketUsd / 2,
    candidate.tokenYDecimals,
    quotePriceUsd,
  );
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
      base: singleSidedY ? "y" : "x",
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
  // Wallet safety pause: ENTER only. Reconcile, cleanup and EXIT are never
  // blocked (capital protection stays sovereign while the pause is active).
  if (deps.config.enterPauseReason !== null) {
    return `[safety-pause] ${deps.config.enterPauseReason}`;
  }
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

type EntryIntentCleanup =
  /** Nothing is on-chain (or the cleanup close confirmed): drop the intent. */
  | { readonly kind: "cleared" }
  /**
   * The intent's open transaction was submitted inside its blockhash validity
   * window: an `absent` read is not yet proof of non-execution. Keep the intent
   * (and block ENTER) and retry until the window expires.
   */
  | { readonly kind: "awaiting-validity" }
  /** Present/unreadable/close-failed: keep the intent and block ENTER. */
  | { readonly kind: "unresolved" };

/** True while a submitted open transaction could still land on-chain. */
function submissionMayStillLand(intent: DlmmProLiveEntryIntent, nowMs: number): boolean {
  const submittedAtMs = intent.submittedAtMs;
  if (submittedAtMs === null || submittedAtMs === undefined) return false;
  if (!Number.isFinite(submittedAtMs)) return false;
  return nowMs < submittedAtMs + DLMM_PRO_ENTRY_INTENT_VALIDITY_MS;
}

/**
 * Close a partial entry left by a crash/failure between the on-chain open and
 * the position-record write. `absent` means nothing landed ONCE the intent's
 * submission window has passed; inside that window a submitted transaction can
 * still land, so the intent is kept. `unreadable` also keeps the intent (a
 * transport failure is not proof the position is gone).
 */
function cleanupEntryIntent(
  deps: DlmmProLiveCycleDeps,
  intent: DlmmProLiveEntryIntent,
): Effect.Effect<EntryIntentCleanup, never> {
  const reference: VenuePositionRef = {
    kind: "position-nft",
    venue: "meteora-dlmm-pro",
    poolAddress: intent.poolAddress,
    positionPubKey: intent.positionAddress,
    nftMint: intent.nftMint,
    nftTokenAccount: intent.nftAccount,
  };
  return Effect.gen(function* () {
    const reconcile = yield* attempt(() => deps.adapter.reconcilePosition(reference)).pipe(
      Effect.catch(() => Effect.succeed(null)),
    );
    if (reconcile === null) return { kind: "unresolved" } as const;
    if (reconcile.status === "unreadable") return { kind: "unresolved" } as const;
    if (reconcile.status === "absent") {
      if (submissionMayStillLand(intent, deps.nowMs)) {
        return { kind: "awaiting-validity" } as const;
      }
      return { kind: "cleared" } as const;
    }
    const closed = yield* attempt(() =>
      deps.adapter.closePosition({
        reference,
        entryOverheadUsd: null,
        depositedUsd: 0,
        priorFeesUsd: 0,
        priorRewardsUsd: 0,
        closeCostsUsd: 0,
        amountMinXAtomic: "0",
        amountMinYAtomic: "0",
      }),
    ).pipe(
      Effect.catch((error) =>
        Effect.sync(() => {
          // Reconciliation must stay diagnosable: a zero-liquidity orphan can
          // permanently block ENTERs, and a silent null hid the 2026-12
          // `PoolError 6037` reason in live production.
          logger.warn("[dlmm-pro-live] failed to close orphaned entry intent position", {
            position: intent.positionAddress,
            pool: intent.poolAddress,
            error: asError(error).message,
          });
          return null;
        }),
      ),
    );
    return closed !== null ? ({ kind: "cleared" } as const) : ({ kind: "unresolved" } as const);
  });
}

/**
 * Reconcile every persisted pre-submit entry intent: clear intents whose
 * position record already exists, and close/clear the rest. An unresolved
 * intent blocks further ENTERs (a funded position must never be invisible)
 * while EXIT/cleanup keep running.
 */
function recoverEntryIntents(
  deps: DlmmProLiveCycleDeps,
  knownPositionIds: ReadonlySet<string>,
  acc: OutcomeAccumulator,
): Effect.Effect<string | null, never> {
  return Effect.gen(function* () {
    const intents = yield* deps.entryIntents.list().pipe(Effect.catch(() => Effect.succeed(null)));
    if (intents === null) {
      acc.warnings.push("[entry-intent] persisted entry intents are unreadable — ENTER blocked");
      return "[entry-intent] persisted entry intents are unreadable";
    }
    let blocked: string | null = null;
    for (const intent of intents) {
      if (knownPositionIds.has(intent.positionAddress)) {
        yield* deps.entryIntents
          .remove(intent.positionAddress)
          .pipe(Effect.catch(() => Effect.void));
        continue;
      }
      const cleanup = yield* cleanupEntryIntent(deps, intent);
      if (cleanup.kind === "cleared") {
        yield* deps.entryIntents
          .remove(intent.positionAddress)
          .pipe(Effect.catch(() => Effect.void));
        acc.warnings.push(`[entry-intent] recovered unfinished entry ${intent.positionAddress}`);
        continue;
      }
      if (cleanup.kind === "awaiting-validity") {
        // The open transaction was submitted and its blockhash can still land:
        // clearing on an immediate `absent` read could orphan the position and
        // its rent once it executes.
        blocked =
          `[entry-intent] unfinished entry ${intent.positionAddress} on pool ${intent.poolAddress} ` +
          `was submitted inside its blockhash validity window — awaiting non-execution, ENTER blocked`;
        acc.warnings.push(blocked);
        deps.onWarning("DLMM Pro entry intent awaits submitted-tx validity; ENTER blocked", {
          position: intent.positionAddress,
          pool: intent.poolAddress,
        });
        continue;
      }
      blocked = `[entry-intent] unfinished entry ${intent.positionAddress} on pool ${intent.poolAddress} is not reconcilable — ENTER blocked`;
      acc.warnings.push(blocked);
      deps.onWarning("DLMM Pro entry intent could not be reconciled; ENTER blocked", {
        position: intent.positionAddress,
        pool: intent.poolAddress,
      });
    }
    return blocked;
  });
}

/**
 * Retry the cancel/close of a native limit order left behind by a market
 * fallback. Runs for open AND closed LP rows: the LP exit is never blocked on
 * order cleanup. Fail-closed: an unreadable order keeps the cleanup state for
 * the next cycle; only a confirmed missing/closed order clears it.
 */
function cleanupNativeLimitOrder(
  deps: DlmmProLiveCycleDeps,
  record: DlmmProLivePositionRecord,
): Effect.Effect<boolean, never> {
  const cleanup = record.pendingLimitOrderCleanup;
  if (cleanup === null) return Effect.succeed(true);
  const port = deps.limitUnwindPort;
  const signer = deps.limitUnwindSigner;
  if (port === null || signer === null) return Effect.succeed(false);
  return Effect.gen(function* () {
    const pool = yield* attempt(() => port.readPool(record.poolAddress)).pipe(
      Effect.catch(() => Effect.succeed(null)),
    );
    if (pool === null) return false;
    const read = yield* attempt(() =>
      port.readLimitOrder({
        poolAddress: record.poolAddress,
        nftMint: cleanup.order.nftMint,
        ownerAddress: deps.ownerAddress,
      }),
    ).pipe(
      Effect.map((order) => ({ ok: true as const, order })),
      Effect.catch(() => Effect.succeed({ ok: false as const, order: null })),
    );
    if (!read.ok) return false;
    if (read.order === null) return true;
    const order = read.order;
    // A cancelled order still holds its NFT rent: close the account so the
    // cleanup is confirmed complete on-chain.
    if (order.cancelled) {
      return yield* attempt(async () => {
        const built = await port.buildCloseLimitOrder({ order });
        await sendSovereignBuilt(port, signer, built);
        return true;
      }).pipe(Effect.catch(() => Effect.succeed(false)));
    }
    return yield* attempt(() =>
      executeDlmmProLimitUnwind(
        {
          port,
          gate: deps.config.gate,
          signer,
          ownerAddress: deps.ownerAddress,
          // CLEANUP ONLY: the LP position is already closed; the native order
          // is cancelled/closed and nothing is traded here.
          marketExit: async () => ({ txSignatures: [] }),
        },
        {
          plan: { kind: "cancel-and-market-exit", reason: "loss-cap" },
          pool,
          existingOrder: order,
        },
      ),
    ).pipe(
      Effect.map(() => true),
      Effect.catch(() => Effect.succeed(false)),
    );
  });
}

async function sendSovereignBuilt(
  port: DlmmProSdkPort,
  signer: Signer,
  built: DlmmProBuiltTransaction,
): Promise<string> {
  const { PublicKey, Transaction } = await import("@solana/web3.js");
  const transaction = new Transaction({
    feePayer: new PublicKey(built.feePayer),
    recentBlockhash: await port.getLatestBlockhash(),
  });
  transaction.add(...built.instructions);
  const guarded = new PolicyGuardedSigner(signer, { allowDlmmProPrograms: true });
  const signed = await Effect.runPromise(guarded.signTransaction(transaction));
  return port.sendAndConfirmTransaction(signed);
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
    const records = [...(yield* deps.store.list())];
    const acc = newOutcomeAccumulator();

    // ─── 0a. Native-order cleanup owed from a prior market fallback ─────────
    // Independent of LP state: a closed row can still owe a cancel/close.
    for (let index = 0; index < records.length; index += 1) {
      const record = records[index];
      if (record === undefined || record.pendingLimitOrderCleanup === null) continue;
      const cleaned = yield* cleanupNativeLimitOrder(deps, record);
      if (!cleaned) {
        acc.warnings.push(
          `[limit-cleanup] ${record.positionId}: native order cleanup is unresolved — retrying next cycle`,
        );
        deps.onWarning("DLMM Pro native order cleanup failed; will retry next cycle", {
          positionId: record.positionId,
        });
        continue;
      }
      const updated: DlmmProLivePositionRecord = {
        ...record,
        pendingLimitOrderCleanup: null,
        limitUnwind: null,
      };
      yield* deps.store.put(updated);
      records[index] = updated;
    }

    // ─── 0b. Recover unfinished pre-submit entry intents BEFORE any ENTER ───
    const knownPositionIds = new Set(records.map((record) => record.positionId));
    let entryIntentBlock = yield* recoverEntryIntents(deps, knownPositionIds, acc);

    const open = [...openRecords(records)];
    // Iterate a stable snapshot: an exit removes the row from `open`, and a
    // live iterator over the same array would skip the next position.
    const reconcileSet = [...open];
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
          // Chain truth closed the LP; a native order still owes its own
          // cancel/close and must keep a persisted cleanup reference. No local
          // close was measured, so every close-audit component stays NULL.
          pendingLimitOrderCleanup: cleanupForMarketFallback(record, deps.nowMs),
          closedAtMs: deps.nowMs,
          closeReason: "reconciled-absent",
          realizedPnlUsd: null,
          realizedPnlSol: null,
          grossWithdrawnUsd: null,
          directLegProceedsUsd: null,
          closeCostsUsd: null,
          closeTxSignatures: null,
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
      // Above-range idle tracking is opt-in: with the grace knob at 0 no pool
      // read is added and the persisted stamp (if any) is carried unchanged.
      const aboveRangeGraceMs = deps.config.aboveRangeGraceMs ?? 0;
      let currentTick: number | null = null;
      if (aboveRangeGraceMs > 0) {
        const pool = yield* attempt(() => deps.adapter.getPool(record.poolAddress)).pipe(
          Effect.catch(() => Effect.succeed(null)),
        );
        currentTick =
          pool !== null && pool.liquidity.kind === "ticks" ? pool.liquidity.currentTick : null;
      }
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
        currentValueUsd: finiteNonNegativeOrNull(valueUsd),
        unclaimedFeesUsd: finiteNonNegativeOrNull(pendingFeesUsd),
        peakEquityUsd,
        lastReadFailedAtMs: null,
        consecutiveReadFailures: 0,
        outOfRangeAboveSinceMs:
          aboveRangeGraceMs > 0
            ? nextAboveRangeSinceMs({
                currentTick,
                upperTick: record.upperTick,
                priorSinceMs: record.outOfRangeAboveSinceMs ?? null,
                nowMs: deps.nowMs,
              })
            : (record.outOfRangeAboveSinceMs ?? null),
      };
      const decided =
        read.exitBlocked === true
          ? null
          : decideExit(marked, equityUsd, currentTick, deps.nowMs, deps.config);
      // A persisted unwind is managed on EVERY readable cycle, not only when a
      // fresh exit signal fires: its fill/timeout/cancel rules still apply
      // while equity sits between the profit and loss thresholds.
      const unwindOnly =
        decided === null &&
        marked.limitUnwind !== null &&
        deps.config.limitUnwind !== null &&
        deps.limitUnwindPort !== null &&
        deps.limitUnwindSigner !== null;
      const reason: DlmmProLiveExitReason | null = decided ?? (unwindOnly ? "limit-unwind" : null);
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
        // Persist completed close phases (claimed fees/rewards) with the row
        // so a retried close never loses them from the realized identity.
        yield* deps.store.put(execution.record);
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
    const enterRefused = enterGateRefusal(deps) ?? entryIntentBlock;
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
        openPositions: open.map((record) => ({
          tokenXMint: record.tokenXMint,
          tokenYMint: record.tokenYMint,
        })),
        openEquityUsd: dlmmProLiveOpenEquityUsd(open, deps.config.gate.paperTrading === true),
      };
    }
    const ticketUsd = Math.min(deps.requestedSizeUsd, deps.config.maxSizeUsd);
    for (const candidate of [...deps.candidates].sort(candidateOrder)) {
      const refusal =
        entryIntentBlock ?? entryRefusal(deps, candidate, open, exitedPools, ticketUsd);
      if (refusal !== null) {
        acc.refusedEnters.push({ poolAddress: candidate.poolAddress, reason: refusal });
        continue;
      }
      const tokenCapRefusal = yield* failOpenPromise(
        "dlmm-pro-live.token-cap-blood",
        () =>
          checkPerTokenCapRefusal({
            candidateTokenMints: [candidate.tokenXMint, candidate.tokenYMint],
            openPositions: [...deps.existingOpenPositions, ...open],
            maxPositionsPerToken: deps.config.maxPositionsPerToken,
            stablecoinMints: deps.config.stablecoinMints,
          }),
        () => "[token-position-cap] Blood per-token cap kernel unavailable — refusing ENTER",
      );
      if (tokenCapRefusal !== null) {
        acc.refusedEnters.push({ poolAddress: candidate.poolAddress, reason: tokenCapRefusal });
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
      if (entered === null) {
        // A failed open may still have created the position NFT (an intent is
        // persisted pre-submit): reconcile it before admitting another ENTER.
        entryIntentBlock =
          (yield* recoverEntryIntents(deps, new Set(open.map((row) => row.positionId)), acc)) ??
          entryIntentBlock;
        continue;
      }
      yield* deps.store.put(entered.record);
      // The full row now exists, so the intent is no longer the recovery
      // reference. A failed delete is harmless: recovery clears intents whose
      // position record exists.
      yield* deps.entryIntents
        .remove(entered.record.positionId)
        .pipe(Effect.catch(() => Effect.void));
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
      openPositions: open.map((record) => ({
        tokenXMint: record.tokenXMint,
        tokenYMint: record.tokenYMint,
      })),
      openEquityUsd: dlmmProLiveOpenEquityUsd(open, deps.config.gate.paperTrading === true),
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
    openPositions: [],
    openEquityUsd: 0,
  };
}
