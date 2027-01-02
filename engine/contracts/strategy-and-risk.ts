import * as Context from "effect/Context";
import type * as Effect from "effect/Effect";
import type { EntryPrepError } from "../errors.js";
import type { RebalanceCountCapVerdict } from "../rebalance-count-cap.js";
import type {
  AgentDecision,
  BinArray,
  EntryPreparationOutcome,
  EntrySingleSidedSide,
  MemoryEntry,
  PoolMetrics,
  PoolState,
  Position,
  PriceDriftContext,
} from "../types.js";

// ─── Entry Prep Service ───────────────────────────────────────────────────────

export interface EntryPrepApi {
  readonly prepareEntryTokens: (
    poolAddress: string,
    positionSizeUsd: number,
    opts?: {
      readonly onlySide?: EntrySingleSidedSide;
      /**
       * Opt-in single-hop Jupiter routes for the SOL-funded prep swaps
       * (default false = existing multi-hop routing unchanged).
       */
      readonly onlyDirectRoutes?: boolean;
      /**
       * Opt-in prep-swap input buffer in bps (default 100 = existing 1%).
       * Lower values reduce the over-swap dust; 0 asks for the exact deficit.
       */
      readonly prepBufferBps?: number;
    },
  ) => Effect.Effect<EntryPreparationOutcome | undefined, EntryPrepError>;
}

export class EntryPrepService extends Context.Service<EntryPrepService, EntryPrepApi>()(
  "EntryPrepService",
) {}

// ─── Strategy Service ────────────────────────────────────────────────────────

export type EvolvableThresholds = {
  readonly minFeeIlRatio: number;
  readonly volumeAuthThreshold: number;
  readonly minBinUtilization: number;
};

export interface OutcomeRecord {
  readonly feeIlRatio: number;
  readonly volumeAuthenticity: number;
  readonly binUtilization: number;
  readonly pnlUsd: number;
  readonly outcomeRecordedAt: number;
  /**
   * Provenance known-flags (schema v34): whether the matching signal was
   * MEASURED at entry. Evolution consumers exclude the row from THAT signal's
   * lift/quartile when its flag is `false` (modeled/heuristic/unknown values
   * never train). Absent = direct in-memory construction (tests/pure
   * callers asserting known values) — DB-sourced rows always carry explicit
   * booleans, with legacy rows persisted as `false`.
   */
  readonly feeIlKnown?: boolean | undefined;
  readonly volumeAuthKnown?: boolean | undefined;
  readonly binUtilKnown?: boolean | undefined;
}

/** Outcome with its producing lane (AX-I; null/absent = normal lane). */
export interface LaneOutcomeRecord extends OutcomeRecord {
  readonly positionMode?: string | null | undefined;
}

export interface StrategyApi {
  readonly computeMetrics: (
    pool: PoolState,
    binArray: BinArray,
    previousTvlUsd: number,
    priceDrift?: PriceDriftContext,
    previousStatsComparable?: boolean,
    feeRateBand?: { readonly ceilingBps: number; readonly outlier: boolean },
    feesMeasured?: boolean,
  ) => PoolMetrics;
  readonly checkVolumeAuthenticity: (
    pool: PoolState,
    feesMeasured: boolean,
    feeRateBand: { readonly ceilingBps: number; readonly outlier: boolean } | undefined,
  ) => {
    score: number;
    scoreMilli?: number;
    flags: ReadonlyArray<string>;
  };
  readonly computeBinUtilization: (binArray: BinArray) => number;
  readonly computeFeeIlRatio: (
    pool: PoolState,
    binArray: BinArray,
    priceDrift?: PriceDriftContext,
  ) => number;
  readonly recommendBinRange: (
    activeBinId: number,
    binStep: number,
    halfWidthOverride?: number,
    dipOffsetBins?: number,
  ) => { lowerBinId: number; upperBinId: number };
  readonly passesPreFilter: (
    pool: PoolState,
    authScore: number,
    binUtilization: number,
    minTvlUsd: number,
    minAuthScore: number,
    minBinUtilization: number,
    authKnown?: boolean,
    binUtilizationKnown?: boolean,
    authMilli?: number,
    binUtilActive?: number,
    binUtilTotal?: number,
    kernel?: {
      readonly volumeAuthRejected?: boolean | undefined;
      readonly binUtilizationRejected?: boolean | undefined;
    },
  ) => boolean;
}

export class StrategyService extends Context.Service<StrategyService, StrategyApi>()(
  "StrategyService",
) {}

// ─── Memory Service ──────────────────────────────────────────────────────────

export interface MemoryApi {
  readonly initialize: () => Effect.Effect<void, Error>;
  readonly upsert: (
    entry: Omit<MemoryEntry, "id" | "createdAt" | "expiresAt">,
  ) => Effect.Effect<void, Error>;
  readonly getRelevantContext: (
    query: string,
    topK?: number,
    poolAddress?: string,
  ) => Effect.Effect<ReadonlyArray<MemoryEntry>, Error>;
  readonly pruneExpired: () => Effect.Effect<number, Error>;
  readonly recordOutcome: (
    poolAddress: string,
    action: string,
    pnlUsd: number,
    context: string,
  ) => Effect.Effect<void, Error>;
}

export class MemoryService extends Context.Service<MemoryService, MemoryApi>()("MemoryService") {}

// ─── Risk Service ────────────────────────────────────────────────────────────

type RiskTokenCapVerdict =
  | { readonly allowed: true }
  | {
      readonly allowed: false;
      readonly mint: string;
      readonly openCount: number;
      readonly maxPositionsPerToken: number;
      readonly reason: string;
    };

export interface RiskContext {
  readonly openPositions: ReadonlyArray<Position>;
  readonly portfolioValueUsd: number;
  readonly recentPnlUsd: number;
  readonly poolAddress: string;
  readonly originalDecision?: AgentDecision;
  /** Current pool active bin; used to reject REBALANCE ranges that miss the market. */
  readonly activeBinId?: number;
  /**
   * Identity of the position the decision targets (Position.id). When set,
   * position-bound gates (stop-loss) match it instead of falling back to the
   * first position on the pool — required when a pool holds multiple
   * positions.
   */
  readonly positionId?: string | undefined;
  /**
   * Per-call override for the global MAX_OPEN_POSITIONS cap. The launch lane
   * (Launch Mode v2) passes Infinity — its own launchMaxOpenPositions counter
   * governs, and launch entries must not consume normal slots or be blocked
   * by the normal cap. Normal decisions omit it (config default applies).
   */
  readonly maxOpenPositions?: number | undefined;
  /**
   * Per-cycle rolling realized-PnL halt (REALIZED_PNL_HALT_*). When true (and
   * the halt is enabled in config), every new-capital ENTER across ALL lanes
   * (normal, market, runner, launch, fallen-angel, proposals) is
   * rejected at the execution gate — the engine stops deploying capital while
   * its trailing realized PnL nets below the halt threshold. EXIT and REBALANCE
   * are never blocked (capital protection / position management stay free).
   * Recomputed each cycle from the DB; auto-lifts on recovery. Optional so
   * legacy/backtest callers fail open to NOT halted.
   */
  readonly rollingRealizedPnlHalted?: boolean | undefined;
  /**
   * Candidate pool's leg mints (`PoolState.tokenX` / `tokenY`). Read by the
   * opt-in per-token cap (`MAX_POSITIONS_PER_TOKEN`) on ENTER; absent context
   * (legacy callers) leaves the gate off.
   */
  readonly candidateTokenMints?: ReadonlyArray<string | null | undefined> | undefined;
  /**
   * Read-only cross-lane token exposure (open live DLMM Pro position legs).
   * Counted by the same `MAX_POSITIONS_PER_TOKEN` cap as classic positions so
   * two lanes can never double-allocate one meme token; never inserted into
   * the classic position book, sizing or exposure math.
   *
   * `null` = the live book is unhydrated/unreadable (UNKNOWN, not a
   * verified-empty book). While `externalTokenExposureRequired` is true the
   * per-token cap cannot be evaluated, so ENTER is refused fail-closed; EXIT
   * and REBALANCE never reach this gate.
   */
  readonly externalTokenExposure?:
    | ReadonlyArray<{
        readonly tokenXMint?: string | null | undefined;
        readonly tokenYMint?: string | null | undefined;
      }>
    | null
    | undefined;
  /**
   * Precomputed Blood `small-predicates` per-token-cap verdict for this ENTER
   * (or a fail-closed rejection when the kernel is unavailable). The live
   * path dispatches the kernel before `evaluateRisk`; a missing verdict with
   * the cap enabled fails closed rather than trusting host-side matching.
   */
  readonly tokenCapVerdict?: RiskTokenCapVerdict | undefined;
  /**
   * True when the external lane is enabled (`DLMM_PRO_LIVE_ENABLED`). A
   * disabled lane leaves an unknown external book zero-impact; an enabled lane
   * fails cap-controlled ENTERs closed until a trustworthy snapshot exists.
   */
  readonly externalTokenExposureRequired?: boolean | undefined;
  /**
   * Precomputed lifetime rebalance-count-cap verdict
   * (`MAX_REBALANCES_PER_POSITION`, default 0 = off) for this decision. The
   * live decision tail counts the position's recorded REBALANCE rows and
   * dispatches the integer kernel BEFORE `evaluateRisk`; the gate blocks only a
   * REBALANCE whose lifetime count reached the armed cap. Absent (cap
   * disabled, unwired/legacy caller, unreadable ledger) leaves the decision
   * unchanged, and EXIT is never gated.
   */
  readonly rebalanceCapVerdict?: RebalanceCountCapVerdict | undefined;
}

export interface RiskResult {
  readonly approved: boolean;
  readonly reason: string;
  readonly adjustedSizeUsd?: number;
}

export interface RiskWalletReserveOverrides {
  readonly drawdownExceeded: boolean;
  readonly withinAllocationCap: boolean;
  readonly allocationHeadroomUsd: number;
}

/** Blood `capital` kernel stop-loss verdict for the risk gate. */
export interface RiskCapitalExitOverrides {
  readonly stopLossBreached: boolean;
  /** Blood `exit-ta-guards` `capital_exit`: EXIT approval precedence. */
  readonly exitPriorityApproved: boolean;
}

/** Blood `ops-market-guards` kernel verdicts for risk gates 2a and 3a. */
export interface RiskOpsGuardOverrides {
  readonly haltBlocksEnter: boolean;
  readonly poolCountBlocksEnter: boolean;
}

export interface RiskApi {
  readonly evaluate: (
    decision: AgentDecision,
    ctx: RiskContext,
    walletReserve: RiskWalletReserveOverrides,
    capitalExit: RiskCapitalExitOverrides,
    opsGuards: RiskOpsGuardOverrides,
  ) => RiskResult;
}

export class RiskService extends Context.Service<RiskService, RiskApi>()("RiskService") {}

// ─── Blacklist Service ───────────────────────────────────────────────────────

export interface BlacklistApi {
  readonly isDeployerBlacklisted: (deployer: string) => boolean;
  readonly isTokenBlacklisted: (mint: string) => boolean;
  readonly checkPool: (
    poolAddress: string,
    tokenXMint: string,
    tokenYMint: string,
    tokenXDeployer?: string,
    tokenYDeployer?: string,
  ) => Effect.Effect<void, Error>;
}

export class BlacklistService extends Context.Service<BlacklistService, BlacklistApi>()(
  "BlacklistService",
) {}

// ─── Audit Service ───────────────────────────────────────────────────────────

export interface DecisionRecord {
  readonly timestamp: number;
  readonly cycleId: string;
  readonly poolAddress: string;
  readonly action: string;
  readonly confidence: number;
  readonly reasoning: string;
  readonly metrics?: PoolMetrics | undefined;
  readonly riskResult: RiskResult;
  readonly executed: boolean;
  readonly paperTrading: boolean;
  readonly txSignature?: string | undefined;
  readonly error?: string | undefined;
  readonly ruleIds?: readonly string[] | undefined;
  readonly policyVersion?: string | undefined;
  readonly positionId?: string | null | undefined;
}

export interface AuditApi {
  readonly recordDecision: (record: DecisionRecord) => Effect.Effect<void, Error>;
  readonly getRecentDecisions: (
    limit?: number,
  ) => Effect.Effect<ReadonlyArray<DecisionRecord>, Error>;
}

export class AuditService extends Context.Service<AuditService, AuditApi>()("AuditService") {}

// ─── Screener Service ────────────────────────────────────────────────────────

export interface ScreenedPool {
  readonly address: string;
  readonly tvlUsd: number;
  readonly volume24hUsd: number;
  readonly fees24hUsd: number;
  readonly apr: number;
  readonly feeIlRatio: number;
  readonly volumeAuth: number;
  readonly binUtilization: number;
  readonly tokenX: string;
  readonly tokenY: string;
  readonly createdAtMs?: number;
}

export interface ScreenerApi {
  readonly screenPools: (scanOrdinal?: number) => Effect.Effect<ReadonlyArray<ScreenedPool>, Error>;
}

export class ScreenerService extends Context.Service<ScreenerService, ScreenerApi>()(
  "ScreenerService",
) {}
