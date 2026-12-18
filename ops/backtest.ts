/**
 * Backtest — replays historical pool data through the DLMM strategy
 * to evaluate decision quality without spending real capital.
 *
 * Two sources:
 *   - synthetic: stochastic mock generator (stress-test baseline)
 *   - replay:    snapshots stored in SQLite by a live paper run
 *                (set ENABLE_SNAPSHOT_CAPTURE=true on the agent)
 *
 * Usage:
 *   bun run backtest                                          # default: synthetic, 7d
 *   bun run backtest -- --seed 42                             # repeatable synthetic run
 *   bun run ops/backtest.ts --days 30 --pools <addr1,addr2>
 *   bun run ops/backtest.ts --source replay --db ./prism.db
 */
import { Effect } from "effect";
import { createLogger } from "../engine/logger.js";
import {
  DLMMStrategy,
  computeBinVolatilityStddev,
  halfWidthForPriceCoveragePct,
} from "../engine/strategy-service.js";
import { DbLive } from "../engine/db-service.js";
import { DbService } from "../engine/services.js";
import type { BacktestResult, BinArray, PoolSnapshot, PoolState } from "../engine/types.js";
import { hasMeasuredVolume } from "../engine/types.js";
import {
  binRangePrices,
  clmmPositionValue,
  computeHodlValueUsd,
  type BinRangePrices,
  type ClmmPositionValue,
} from "../engine/pnl.js";
import { evaluateReplayPool } from "../engine/cycle/evaluate-pool.js";
import { resolveHotWindowSizeBand, trailingEquityUsd } from "../engine/cycle/launch-helpers.js";
import {
  evaluateHotWindowEnter,
  hotWindowDayKey,
  type HotWindowConfig,
} from "../engine/hot-window.js";
import { clampEvolvedThresholds, type EvolvableThresholds } from "../engine/strategy-service.js";
import {
  liveCloseCostsUsd,
  paperCloseCostsUsd,
  resolveEnterDailyFeesUsd,
  resolvePaperAccrualShare,
  stableDailyFeesUsd,
  type ValuedBinUsd,
} from "../engine/fee-capture.js";
import { resolveTaExhaustionPolicy } from "../engine/ta-exhaustion.js";
import { resolveExitMaturityMs, resolveTaMaturityFloorMs } from "../engine/hold-policy.js";
import { snapshotPriceDrift } from "../engine/scan-set.js";
import { exitReasonTag } from "../engine/exit-reason.js";
import { dynamicMinEntrySizeUsd, isBelowMinTicket } from "../engine/entry-sizing.js";
import { estimateEmpiricalTimeInRange } from "../engine/range-stats.js";

export { binRangePrices, clmmPositionValue, type BinRangePrices, type ClmmPositionValue };

const log = createLogger("Backtest");

// ─── CLI parsing ─────────────────────────────────────────────────────────────

interface CliArgs {
  days: number;
  pools: ReadonlyArray<string>;
  source: "synthetic" | "replay";
  dbPath: string;
  seed?: number;
  seeds?: ReadonlyArray<number>;
  entryCostBps?: number | undefined;
  exitCostBps?: number | undefined;
  fixedActionCostUsd?: number | undefined;
  feeShareDilutionRefWidth?: number;
  trailingStopPct?: number;
  trailingStopConfirmCycles?: number;
  /** AX-P: enable the hot-window lane in replay (default off — golden-safe). */
  hotWindow?: boolean;
}

export const MAX_SYNTHETIC_SWEEP_SEEDS = 32;
const MAX_EXECUTION_COST_BPS = 10_000;
const MAX_FIXED_ACTION_COST_USD = 100_000;

function parseUnsignedSeed(value: string, flag: "--seed" | "--seeds"): number {
  const parsed = Number(value);
  if (!value.trim() || !Number.isInteger(parsed) || parsed < 0 || parsed > 0xffffffff) {
    throw new Error(`Invalid ${flag} value: ${value}. Must be an unsigned 32-bit integer.`);
  }
  return parsed;
}

function parseBoundedNonnegative(
  value: string | undefined,
  flag: string,
  max: number,
  unit: string,
): number {
  const parsed = value === undefined ? Number.NaN : Number(value);
  if (!value?.trim() || !Number.isFinite(parsed) || parsed < 0 || parsed > max) {
    throw new Error(
      `Invalid ${flag} value: ${value ?? ""}. Must be finite, nonnegative, and at most ${max} ${unit}.`,
    );
  }
  return parsed;
}

export function parseSeedList(value: string): number[] {
  const parts = value.split(",").map((part) => part.trim());
  if (parts.length === 0 || parts.some((part) => part.length === 0)) {
    throw new Error(
      "Invalid --seeds value: expected a comma-separated list of unsigned 32-bit integers.",
    );
  }
  if (parts.length > MAX_SYNTHETIC_SWEEP_SEEDS) {
    throw new Error(
      `Invalid --seeds value: at most ${MAX_SYNTHETIC_SWEEP_SEEDS} seeds are allowed per sweep.`,
    );
  }

  const seeds = parts.map((part) => parseUnsignedSeed(part, "--seeds"));
  if (new Set(seeds).size !== seeds.length) {
    throw new Error("Invalid --seeds value: duplicate seeds are not allowed.");
  }
  return seeds;
}

function parseDays(value: string): number {
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed <= 0 || parsed > 3650) {
    throw new Error(`Invalid --days value: ${value}. Must be a finite number between 1 and 3650.`);
  }
  return parsed;
}

function splitPoolList(value: string): ReadonlyArray<string> {
  return value
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
}

/** The four bounded-cost flags share this value-presence guard and message. */
function requireCostValue(next: string | undefined, flag: string): string {
  if (!next || next.startsWith("--")) {
    throw new Error(`Invalid ${flag} value: expected a finite nonnegative number.`);
  }
  return next;
}

/** Consume-count handler for one CLI flag; returns 0 when the flag did not match. */
type ArgHandler = (out: CliArgs, next: string | undefined) => number;

/** Owner contract: every backtest CLI flag maps to exactly one handler. */
interface ArgHandlerTable {
  [flag: string]: ArgHandler;
}

const ARG_HANDLERS: ArgHandlerTable = {
  "--days": (out, next) => {
    if (!next) return 0;
    out.days = parseDays(next);
    return 1;
  },
  "--pools": (out, next) => {
    if (!next) return 0;
    out.pools = splitPoolList(next);
    return 1;
  },
  "--source": (out, next) => {
    if (next !== "synthetic" && next !== "replay") return 0;
    out.source = next;
    return 1;
  },
  "--db": (out, next) => {
    if (!next) return 0;
    out.dbPath = next;
    return 1;
  },
  "--seed": (out, next) => {
    if (!next) return 0;
    if (out.seeds !== undefined) {
      throw new Error("The --seed and --seeds options are mutually exclusive.");
    }
    out.seed = parseUnsignedSeed(next, "--seed");
    return 1;
  },
  "--seeds": (out, next) => {
    if (!next || next.startsWith("--")) {
      throw new Error(
        "Invalid --seeds value: expected a comma-separated list of unsigned 32-bit integers.",
      );
    }
    if (out.seed !== undefined) {
      throw new Error("The --seed and --seeds options are mutually exclusive.");
    }
    out.seeds = parseSeedList(next);
    return 1;
  },
  "--entry-cost-bps": (out, next) => {
    out.entryCostBps = parseBoundedNonnegative(
      requireCostValue(next, "--entry-cost-bps"),
      "--entry-cost-bps",
      MAX_EXECUTION_COST_BPS,
      "bps",
    );
    return 1;
  },
  "--exit-cost-bps": (out, next) => {
    out.exitCostBps = parseBoundedNonnegative(
      requireCostValue(next, "--exit-cost-bps"),
      "--exit-cost-bps",
      MAX_EXECUTION_COST_BPS,
      "bps",
    );
    return 1;
  },
  "--fixed-action-cost-usd": (out, next) => {
    out.fixedActionCostUsd = parseBoundedNonnegative(
      requireCostValue(next, "--fixed-action-cost-usd"),
      "--fixed-action-cost-usd",
      MAX_FIXED_ACTION_COST_USD,
      "USD",
    );
    return 1;
  },
  "--fee-share-ref-width": (out, next) => {
    out.feeShareDilutionRefWidth = parseBoundedNonnegative(
      requireCostValue(next, "--fee-share-ref-width"),
      "--fee-share-ref-width",
      10_000,
      "bins",
    );
    return 1;
  },
  "--trailing-stop-pct": (out, next) => {
    out.trailingStopPct = parseBoundedNonnegative(
      requireCostValue(next, "--trailing-stop-pct"),
      "--trailing-stop-pct",
      0.5,
      "fraction",
    );
    return 1;
  },
  "--trailing-stop-confirm-cycles": (out, next) => {
    const flag = "--trailing-stop-confirm-cycles";
    const value = parseBoundedNonnegative(requireCostValue(next, flag), flag, 10, "cycles");
    if (!Number.isInteger(value) || value < 1) {
      throw new Error(`${flag} value: ${value}. Must be an integer in [1, 10].`);
    }
    out.trailingStopConfirmCycles = value;
    return 1;
  },
  // Bare boolean flag: `--hot-window` alone enables; `--hot-window=false`
  // (equals/inline form) sets explicitly. A following value token is only
  // consumed when it is exactly "true"/"false" (never a sibling flag).
  "--hot-window": (out, next) => {
    if (next === "false") {
      out.hotWindow = false;
      return 1;
    }
    if (next === "true") {
      out.hotWindow = true;
      return 1;
    }
    if (next !== undefined && !next.startsWith("--")) {
      throw new Error(`Invalid --hot-window value: ${next}. Expected a boolean flag.`);
    }
    out.hotWindow = true;
    return 0;
  },
};

export function parseArgs(argv: ReadonlyArray<string>): CliArgs {
  const out: CliArgs = {
    days: 7,
    pools: ["5rCf1DM8LjKTw4YqhnoLcngyZYeNnQqztScTogYHAS6"],
    source: "synthetic",
    dbPath: "./prism.db",
    // Cost flags absent by default: unset means modeled paper close costs
    // (see resolveCloseCostUsd); pass --entry-cost-bps/--exit-cost-bps/
    // --fixed-action-cost-usd (including explicit 0) for the legacy path.
  };
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (token === undefined) continue;
    // Equals form (`--seed=42`): split the inline value at the first `=`.
    const eq = token.indexOf("=");
    const flag = eq > 0 ? token.slice(0, eq) : token;
    const inlineValue = eq > 0 ? token.slice(eq + 1) : undefined;
    if (Object.hasOwn(ARG_HANDLERS, flag)) {
      i += ARG_HANDLERS[flag]!(out, inlineValue ?? argv[i + 1]);
    }
  }
  if (out.seeds !== undefined && out.source !== "synthetic") {
    throw new Error("The --seeds option is only supported with the synthetic source.");
  }
  return out;
}

/** Small deterministic PRNG for repeatable synthetic research runs. */
export function createSeededRandom(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let value = state;
    value = Math.imul(value ^ (value >>> 15), value | 1);
    value ^= value + Math.imul(value ^ (value >>> 7), value | 61);
    return ((value ^ (value >>> 14)) >>> 0) / 4_294_967_296;
  };
}

// ─── Synthetic data (regression baseline) ────────────────────────────────────

function summarizeCounts(
  rec: Readonly<Record<string, number>> | undefined,
  fmt: (v: number) => string = (v) => `${v}`,
): string {
  if (!rec) return "-";
  const entries = Object.entries(rec);
  if (entries.length === 0) return "-";
  return entries.map(([k, v]) => `${k}:${fmt(v)}`).join(" ");
}

export interface HistoryTick {
  pool: PoolState;
  binArray: BinArray;
}

/**
 * Synthetic history is a STRESS TEST, not a realistic market:
 * - TVL changes by roughly ±1% per tick, so it is time-varying but still
 *   quasi-constant; TVL-dependent gates see almost no sustained drain.
 * - Every bin's liquiditySupply is random BigInt (all >0), so binUtil is always
 *   1.0; the binUtil pre-filter can never reject synthetic ticks. Together these
 *   make reported win rates / Sharpe a lower-bound stress-test only.
 * - Randomness is intentionally unseeded, so repeated synthetic runs are not
 *   reproducible. Use replay for repeatable analysis of captured snapshots.
 */
export function generateMockHistory(
  poolAddress: string,
  days: number,
  startTvl: number,
  random: () => number = Math.random,
  endMs: number = Date.now(),
): HistoryTick[] {
  const history: HistoryTick[] = [];
  const intervalMs = 10 * 60 * 1000; // 10 min
  const ticks = (days * 24 * 60 * 60 * 1000) / intervalMs;

  let tvl = startTvl;
  let price = 100;
  let activeBin = 5000;
  let trend = 0;
  let volatility = 0.015;

  for (let i = 0; i < ticks; i++) {
    const timestamp = endMs - (ticks - i) * intervalMs;

    if (i % 720 === 0) {
      volatility = 0.005 + random() * 0.025;
      trend = (random() - 0.5) * 0.004;
    }

    if (random() < 0.02) {
      const jump = (random() - 0.5) * 0.08;
      price *= 1 + jump;
      activeBin += Math.floor(jump * 200);
    }

    const shock = (random() - 0.5) * volatility * 2;
    tvl *= 1 + (random() - 0.49) * 0.02;
    price *= 1 + trend + shock;
    activeBin += Math.floor(trend * 200 + shock * 100 + (random() - 0.5) * 10);

    const pool: PoolState = {
      address: poolAddress,
      tokenX: "So11111111111111111111111111111111111111112",
      tokenY: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v",
      tokenXSymbol: "SOL",
      tokenYSymbol: "USDC",
      tvlUsd: Math.max(tvl, 1000),
      volume24hUsd: tvl * (0.3 + random() * 0.5),
      fees24hUsd: tvl * 0.003 * (0.5 + random() * 0.5),
      apr: 40 + random() * 80,
      activeBinId: activeBin,
      binStep: 10,
      currentPrice: price,
      timestamp,
      // Synthetic ticks simulate a datapi-MEASURED world for gate parity:
      // tagging them heuristic would exempt every synthetic position from the
      // candidate/confidence gates live enforces (kernel parity PR2), making
      // synthetic sweeps measure a strategy live cannot run. The generated
      // fee/volume values are still modeled numbers (banner disclaims) —
      // provenance here marks which GATE TRUST MODEL applies, not data truth.
      statsSource: "datapi",
    };

    const bins = Array.from({ length: 40 }, (_, j) => ({
      binId: activeBin - 20 + j,
      price: price * (1 + (j - 20) * 0.001),
      reserveX: BigInt(Math.floor(random() * 1e9)),
      reserveY: BigInt(Math.floor(random() * 1e9)),
      liquiditySupply: BigInt(Math.floor(random() * 1e12)),
    }));

    const binArray: BinArray = {
      lowerBinId: activeBin - 20,
      upperBinId: activeBin + 20,
      bins,
      activeBinId: activeBin,
    };

    history.push({ pool, binArray });
  }

  return history;
}

// ─── Snapshot loading (replay source) ─────────────────────────────────────────

async function loadSnapshots(
  dbPath: string,
  pool: string,
  endMs: number,
  days: number,
): Promise<ReadonlyArray<PoolSnapshot>> {
  const layer = DbLive(dbPath);
  const startMs = endMs - days * 24 * 60 * 60 * 1000;
  const effect = Effect.gen(function* () {
    const db = yield* DbService;
    return yield* db.getSnapshots(pool, startMs, endMs);
  });
  try {
    return await Effect.runPromise(Effect.provide(effect, layer));
  } catch (err) {
    log.error("Failed to load snapshots", {
      pool,
      dbPath,
      err: err instanceof Error ? err.message : String(err),
    });
    return [];
  }
}

/**
 * Resolved hot-window lane config for replay (AX-P), mirroring live
 * buildHotWindowConfig (program.ts) exactly minus the flash volume spike:
 * size band via resolveHotWindowSizeBand, then the same operator defaults.
 * Null when the lane is off (default) so every consumer stays on the
 * pre-lane path — the synthetic golden cannot move.
 */
export function resolveReplayHotWindowConfig(cfg: BacktestConfig): HotWindowConfig | null {
  if (cfg.hotWindowEnabled !== true) return null;
  return {
    enabled: true,
    ...resolveHotWindowSizeBand(
      cfg.hotWindowEntrySizeUsd,
      cfg.hotWindowMaxPoolTvlUsd,
      cfg.hotWindowMinPoolTvlUsd,
      cfg.hotWindowPrintingRatio1h,
    ),
    minSharePct: cfg.hotWindowMinSharePct ?? 0.005,
    maxSharePct: cfg.hotWindowMaxSharePct ?? 0.05,
    holdMaxMs: cfg.hotWindowHoldMaxMs ?? 1_800_000,
    maxTripsPerDay: cfg.hotWindowMaxTripsPerDay ?? 30,
    dailyLossHaltUsd: cfg.hotWindowDailyLossHaltUsd ?? 3,
    maxOpen: cfg.hotWindowMaxOpen ?? 2,
  };
}

/**
 * Fill unset cfg threshold fields from evolved values (AX-P): explicit cfg
 * wins (the sweep/CLI passthrough pattern), evolved fills the rest, absent
 * evolved leaves the static defaults to apply downstream. Pure.
 */
export function applyEvolvedThresholds(
  cfg: BacktestConfig,
  evolved: EvolvableThresholds | null,
): BacktestConfig {
  if (evolved === null) return cfg;
  return {
    ...cfg,
    minFeeIlRatio: cfg.minFeeIlRatio ?? evolved.minFeeIlRatio,
    volumeAuthThreshold: cfg.volumeAuthThreshold ?? evolved.volumeAuthThreshold,
    minBinUtilization: cfg.minBinUtilization ?? evolved.minBinUtilization,
  };
}

/**
 * Load evolved thresholds from a replay DB's metadata (AX-P), clamped into
 * the live evolution bands exactly like live loadEvolvedThresholds (a
 * pre-band row — auth 1.01 / fee-IL 5.21 observed live — must not wedge
 * replay gates either). Fail-open null on any read error (static defaults).
 */
export async function loadEvolvedReplayThresholds(
  dbPath: string,
): Promise<EvolvableThresholds | null> {
  const layer = DbLive(dbPath);
  const effect = Effect.gen(function* () {
    const db = yield* DbService;
    return yield* db.getEvolvedThresholds();
  });
  try {
    const stored = await Effect.runPromise(Effect.provide(effect, layer));
    return stored === null ? null : clampEvolvedThresholds(stored);
  } catch (err) {
    log.warn("Failed to load evolved thresholds — static defaults apply", {
      dbPath,
      err: err instanceof Error ? err.message : String(err),
    });
    return null;
  }
}

// ─── Strategy params + run loop (shared by both sources) ─────────────────────

export interface BacktestConfig {
  halfWidth: number;
  driftThreshold: number;
  minHoldTicks: number;
  minNetBenefitUsd: number;
  maxRebalances: number;
  maxPositionsPerPool: number;
  /** Optional round-trip execution costs; omitted values preserve zero-cost behavior. */
  entryCostBps?: number | undefined;
  exitCostBps?: number | undefined;
  fixedActionCostUsd?: number | undefined;
  /**
   * Trailing-stop distance as a fraction (0.07 = 7% below peak). Omitted
   * preserves the historical replay default of 0.10. The live engine reads
   * TRAILING_STOP_PCT from config; this exists so offline replay can sweep
   * the stop distance against real snapshots before a paper/live change.
   */
  trailingStopPct?: number;
  /**
   * Consecutive breach cycles the equity trailing stop must persist before
   * firing (live TRAILING_STOP_CONFIRM_CYCLES). Omitted = live default 2.
   * Set 1 for the pre-confirm immediate-fire replay behavior.
   */
  trailingStopConfirmCycles?: number;
  /**
   * TA-exhaustion EXIT knobs mirroring live config defaults (all optional;
   * absent = live defaults: enabled, RSI>90, no static hold, maturity floor
   * on with 12h fallback, profit-only P&L gate, round-trip costs swap 0.005
   * / harvest $0.01 / tx $0.001 as config-service populates them).
   */
  taExhaustionEnabled?: boolean;
  taRsiThreshold?: number;
  taMinHoldMs?: number;
  taMaturityFloor?: boolean;
  minYieldExitAgeMs?: number | undefined;
  taRoundTripSwapCostPct?: number;
  taRoundTripHarvestCostUsd?: number;
  taRoundTripTxCostUsd?: number;
  taConversionCostPct?: number;
  /** Yield-regression EXIT (BR9): decay threshold fraction (live default 0.5). */
  yieldRegressionPct?: number | undefined;
  /**
   * Volume-authenticity threshold (BR11 EXIT + AX-P pre-filter ENTER): absent
   * = static default 0.7. The replay `--source replay` path fills this (and
   * minFeeIlRatio/minBinUtilization) from DB evolved metadata when present.
   */
  volumeAuthThreshold?: number | undefined;
  /**
   * Entry pre-filter bin-utilization floor (AX-P): absent = static default
   * 0.3. Mirrors live gatePoolQuality's laneT.minBinUtilization. The measured
   * candidate gate's hardcoded 0.4 (passesMeasuredCandidateGates, live-identical)
   * is NOT affected by evolved values — documented divergence boundary.
   */
  minBinUtilization?: number | undefined;
  /** Expected-profit ENTER gate (BR10): holding override ms + min-net allowance. */
  expectedProfitHoldingMs?: number | undefined;
  expectedProfitMinNetUsd?: number | undefined;
  /** Cold-start time-in-range prior for the expected-profit gate (fraction < 1). */
  expectedProfitColdStartInRangePct?: number | undefined;
  minRebalanceIntervalMs?: number | undefined;
  /** Hold-bias suppression for fee/IL + yield-regression exits (live default off). */
  holdBiasEnabled?: boolean;
  /**
   * Price-coverage floor for the entry range half-width (percent each side),
   * mirroring the engine's MIN_RANGE_HALF_WIDTH_PCT. When > 0, the effective
   * half-width is max(halfWidth, halfWidthForPriceCoveragePct(binStep, pct)) —
   * so a fine-binStep pool (SOL/USDC binStep 4) is never stuck at ±1% price
   * coverage no matter how the fixed bin-count halfWidth is set. 0 = off
   * (fixed bin-count behavior). Lets the backtest prove out whether a
   * price-coverage floor actually curbs the out-of-range IL bleed.
   */
  minPriceCoveragePct?: number;
  /**
   * When a snapshot's bin array is empty, bin utilization is UNKNOWN (not 0).
   * Default true: the pre-filter skips the bin-util requirement so the replay
   * admits (paper DB stores bins:[] for every row). False degrades the unknown
   * to 0 and rejects exactly as before — parity with the pre-fix replay.
   */
  backtestTolerateEmptyBins?: boolean;
  /**
   * IL-dominance fast EXIT (W15 seam), mirroring the live engine's
   * IL_PROTECTION_ENABLED=true default. When on, an out-of-range position exits
   * as soon as its range-aware IL (HODL − LP value) exceeds cumulative fees ×
   * factor and the USD floor — capping the unbounded out-of-range IL bleed.
   */
  ilProtectionEnabled?: boolean;
  ilDominanceExitFactor?: number;
  ilDominanceMinUsd?: number;
  /**
   * Concentration-aware fee share. The default fee model returns a
   * width-independent share (position size ÷ pool TVL) whenever the range is
   * in-range — a real DLMM position that spreads its liquidity over many bins
   * captures a SMALLER fraction of active-bin fees per dollar. When this is set
   * to the baseline (narrow) half-width, the per-tick share is scaled by
   * min(1, refWidth ÷ effectiveWidth), so a range diluted k× captures ~1/k of
   * the fee income the width-independent model assigns. Puts a conservative
   * floor on the fee side of any range-widening profitability claim.
   */
  feeShareDilutionRefWidth?: number;
  /**
   * Accrue fees from non-datapi ticks (modeled gecko / fabricated heuristic).
   * Default false — replay parity with live paper accrual, which is
   * datapi-only: fabricated fees booked as PnL flattered every replay sweep
   * (and heuristic snapshots dominate during Data API outages). The
   * synthetic source sets this true explicitly: its ticks are fixtures, not
   * parity claims, and its goldens depend on the accrual.
   */
  accrueUnmeasuredFees?: boolean;
  /**
   * ENTER-chain knobs mirroring live config defaults (all optional; absent =
   * live defaults — minFeeIlRatio 1.2, score threshold 1.8, confidence 0.65,
   * maxEntrySize $500, entry floor $10, drift floor −8, min TVL $50k,
   * momentum ref 20 / boost 0.05). Evolved thresholds join via these same
   * fields (AX-P: DB metadata on the replay-source path, clamped like live);
   * evolved signal WEIGHTS are still not replayed — documented divergence.
   */
  minFeeIlRatio?: number | undefined;
  weightedEntryScoreThreshold?: number | undefined;
  confidenceThreshold?: number | undefined;
  maxEntrySizeUsd?: number | undefined;
  /** Dynamic max ceiling as a fraction of equity (0/absent = off). */
  maxEntrySizePct?: number | undefined;
  /**
   * Deposit (USD) for the passive benchmarks (computePassiveBenchmarks):
   * both lanes enter at the first tick with this size. Absent falls back to
   * maxEntrySizeUsd, then to the replay proposed-size default ($2,000).
   */
  benchmarkDepositUsd?: number | undefined;
  entrySizeFloorUsd?: number | undefined;
  /** AX-X min ticket (0/absent = off), mirrored from MIN_ENTRY_SIZE_USD. */
  minEntrySizeUsd?: number | undefined;
  /** Dynamic min floor as a fraction of equity (0/absent = off). */
  minEntrySizePct?: number | undefined;
  maxNegativeDriftBins?: number | undefined;
  minPoolTvlUsd?: number | undefined;
  momentumReferenceBins?: number | undefined;
  momentumConfBoost?: number | undefined;
  /**
   * Hot-window lane (AX-P). Default false (absent = off): normal-lane replay
   * — and the synthetic golden — are byte-identical. When enabled, a flat
   * pool meeting the live evaluateHotWindowEnter printing/depth conditions
   * (measured datapi 1h fee/TVL ratio from the tick's captured fee windows,
   * depth band) enters at the lane's fixed size with positionMode
   * "hot-window", BYPASSING the normal TVL pre-filter/candidate gates (live
   * lane ownership: gatePoolQuality keeps the pool alive for the lane even
   * when the normal pre-filter fails). Held hot positions exit ONLY via the
   * live lifecycle halt > oor > timebox (kernel). Absent fields = live
   * config-service defaults (entry $30, TVL band $500–$25k, printing floor
   * 1%/h, share 0.5%–5%, hold 30m, 30 trips/day, $3 daily-loss halt, max
   * 2 open — the last trivially satisfied by the driver's single position).
   * NOT mirrored: the flash volume-spike trigger B (needs the live flash
   * config + DB snapshot baseline window; tick volumes alone can't
   * reproduce its measured-source window semantics faithfully), the
   * wallet/cooldown/wash/token-risk ENTER gates live still runs on hot
   * entries, and per-lane evolved thresholds (replay has one lane input set).
   */
  hotWindowEnabled?: boolean;
  hotWindowEntrySizeUsd?: number | undefined;
  hotWindowMaxPoolTvlUsd?: number | undefined;
  hotWindowMinPoolTvlUsd?: number | undefined;
  hotWindowPrintingRatio1h?: number | undefined;
  hotWindowMinSharePct?: number | undefined;
  hotWindowMaxSharePct?: number | undefined;
  hotWindowHoldMaxMs?: number | undefined;
  hotWindowMaxTripsPerDay?: number | undefined;
  hotWindowDailyLossHaltUsd?: number | undefined;
  hotWindowMaxOpen?: number | undefined;
}

export interface NamedBacktestResult {
  readonly name: string;
  readonly result: BacktestResult;
  /**
   * Passive benchmarks (manualLp / pairHodl) for this result's pool(s),
   * populated by runBacktestFromTicks call sites. Optional so hand-built
   * fixtures and legacy constructors keep typechecking.
   */
  readonly passiveBenchmarks?: PassiveBenchmarksByPool;
}

/**
 * BacktestResult as returned by runBacktestFromTicks: always carries the
 * passive benchmarks beside the strategy result. The engine BacktestResult
 * type is unchanged (this module cannot widen it), so the intersection is
 * declared here; it stays assignable to BacktestResult for every consumer.
 */
export type BacktestResultWithPassiveBenchmarks = BacktestResult & {
  readonly passiveBenchmarks: PassiveBenchmarksByPool;
};

export interface SeededBacktestResult extends NamedBacktestResult {
  readonly seed: number;
}

export interface BacktestSweepAggregate {
  readonly name: string;
  readonly seedCount: number;
  readonly meanNetPnlUsd: number;
  readonly netPnlStdDevUsd: number;
  readonly minNetPnlUsd: number;
  readonly maxNetPnlUsd: number;
  readonly meanWinRate: number;
  readonly winRateStdDev: number;
  readonly minWinRate: number;
  readonly maxWinRate: number;
  readonly profitableRuns: number;
}

function mean(values: ReadonlyArray<number>): number {
  return values.reduce((sum, value) => sum + value, 0) / values.length;
}

function populationStdDev(values: ReadonlyArray<number>, average: number): number {
  const variance = mean(values.map((value) => (value - average) ** 2));
  return Math.sqrt(Math.max(variance, 0));
}

/** Aggregate deterministic synthetic runs by configuration. */
export function aggregateBacktestResults(
  results: ReadonlyArray<SeededBacktestResult>,
): BacktestSweepAggregate[] {
  const byConfig = new Map<string, SeededBacktestResult[]>();
  for (const result of results) {
    const group = byConfig.get(result.name) ?? [];
    group.push(result);
    byConfig.set(result.name, group);
  }

  return [...byConfig.entries()].map(([name, group]) => {
    const netPnl = group.map(({ result }) => result.netPnlUsd);
    const winRates = group.map(({ result }) => result.winRate);
    const meanNetPnlUsd = mean(netPnl);
    const meanWinRate = mean(winRates);
    return {
      name,
      seedCount: group.length,
      meanNetPnlUsd,
      netPnlStdDevUsd: populationStdDev(netPnl, meanNetPnlUsd),
      minNetPnlUsd: Math.min(...netPnl),
      maxNetPnlUsd: Math.max(...netPnl),
      meanWinRate,
      winRateStdDev: populationStdDev(winRates, meanWinRate),
      minWinRate: Math.min(...winRates),
      maxWinRate: Math.max(...winRates),
      profitableRuns: netPnl.filter((value) => value > 0).length,
    };
  });
}

function descendingMetric(value: number): number {
  return Number.isFinite(value) ? value : Number.NEGATIVE_INFINITY;
}

function ascendingMetric(value: number): number {
  return Number.isFinite(value) ? value : Number.POSITIVE_INFINITY;
}

/**
 * Rank configurations by economic outcome first. The remaining metrics only
 * break exact net-PnL ties, and the name makes the result stable even when all
 * numeric metrics are equal.
 */
export function rankBacktestResults(
  results: ReadonlyArray<NamedBacktestResult>,
): NamedBacktestResult[] {
  return [...results].sort((a, b) => {
    const netPnl = descendingMetric(b.result.netPnlUsd) - descendingMetric(a.result.netPnlUsd);
    if (netPnl !== 0) return netPnl;

    const winRate = descendingMetric(b.result.winRate) - descendingMetric(a.result.winRate);
    if (winRate !== 0) return winRate;

    const sharpe = descendingMetric(b.result.sharpeRatio) - descendingMetric(a.result.sharpeRatio);
    if (sharpe !== 0) return sharpe;

    const il = ascendingMetric(a.result.totalIlUsd) - ascendingMetric(b.result.totalIlUsd);
    if (il !== 0) return il;

    const rebalances = a.result.totalRebalances - b.result.totalRebalances;
    if (rebalances !== 0) return rebalances;

    return a.name < b.name ? -1 : a.name > b.name ? 1 : 0;
  });
}

/** Detect data frequency for Sharpe annualization: first positive adjacent
 *  timestamp diff (duplicate/out-of-order timestamps guarded); 10-minute
 *  default when none is found. */
function inferTickIntervalMs(ticks: ReadonlyArray<HistoryTick>): number {
  for (let i = 1; i < ticks.length; i++) {
    const diff = ticks[i]!.pool.timestamp - ticks[i - 1]!.pool.timestamp;
    if (diff > 0) return diff;
  }
  return 10 * 60 * 1000;
}

/** Price-coverage floor (MIN_RANGE_HALF_WIDTH_PCT): when set, the effective
 *  half-width is never narrower than the bins needed to span that percent of
 *  price each side on this pool's binStep. For a fine-binStep pool (SOL/USDC
 *  binStep 4) this lifts a fixed halfWidth of 25 (~±1%) up to a range that
 *  actually holds the price path, curbing out-of-range IL. 0 = fixed bin-count. */
function resolveEffectiveHalfWidth(binStep: number, cfg: BacktestConfig): number {
  if (cfg.minPriceCoveragePct === undefined || cfg.minPriceCoveragePct <= 0) {
    return cfg.halfWidth;
  }
  return Math.max(cfg.halfWidth, halfWidthForPriceCoveragePct(binStep, cfg.minPriceCoveragePct));
}

/** Guard the replay kernel against an empty tick strip. */
function requireNonEmptyTicks(tickCount: number): void {
  if (tickCount === 0) {
    throw new Error("Empty history");
  }
}

/** Opening anchor for range-aware IL marking: price and bin of the first tick. */
function initialReferencePoint(ticks: ReadonlyArray<HistoryTick>): readonly [number, number] {
  return [ticks[0]?.pool.currentPrice ?? 1, ticks[0]?.pool.activeBinId ?? 0];
}

/** Whether an active bin sits inside a [lower, upper] position range. */
function isBinInRange(activeBinId: number, lowerBinId: number, upperBinId: number): boolean {
  return activeBinId >= lowerBinId && activeBinId <= upperBinId;
}

/** Append one tick's normalized portfolio return to the Sharpe series. */
function appendTickReturn(returns: number[], prevValue: number, nextValue: number): void {
  returns.push(prevValue > 0 ? (nextValue - prevValue) / prevValue : 0);
}

/** Annualized Sharpe of the replay return series (population std-dev). */
function computeSharpeRatio(returns: ReadonlyArray<number>, ticksPerYear: number): number {
  const avg = mean(returns);
  const std = populationStdDev(returns, avg);
  return std > 0 ? (avg / std) * Math.sqrt(ticksPerYear) : 0;
}

/** Per-exit-reason win-rate and hold-time summaries. */
interface ExitReasonSummaries {
  readonly winrateByExitReason: Record<string, number>;
  readonly avgHoldHoursByExitReason: Record<string, number>;
}

/** Collapse the exit census into per-reason win rates and hold times. */
function summarizeExitStats(
  exitCounts: Record<string, number>,
  exitWins: Record<string, number>,
  exitHoldHours: Record<string, number[]>,
): ExitReasonSummaries {
  const winrateByExitReason: Record<string, number> = {};
  const avgHoldHoursByExitReason: Record<string, number> = {};
  for (const reason of Object.keys(exitCounts)) {
    winrateByExitReason[reason] = (exitWins[reason] ?? 0) / exitCounts[reason]!;
    const hours = exitHoldHours[reason] ?? [];
    avgHoldHoursByExitReason[reason] =
      hours.length > 0 ? hours.reduce((a, b) => a + b, 0) / hours.length : 0;
  }
  return { winrateByExitReason, avgHoldHoursByExitReason };
}

/** EXIT notional: the live position value, or the deployed size when unknown. */
function resolveExitNotional(currentValueUsd: number | undefined, positionSizeUsd: number): number {
  return currentValueUsd ?? positionSizeUsd;
}

/**
 * HOLD bookkeeping: ratchet the position peak to the EQUITY value (mark +
 * banked fees net of recompounded — live highestValueUsd semantics). The
 * fee-blind mark peak understated drawdown protection on fee earners.
 */
export function trackPositionPeak(peakUsd: number, currentValueUsd: number | undefined): number {
  return Math.max(peakUsd, currentValueUsd ?? 0);
}

// Census tags come from engine/exit-reason.ts exitReasonTag (shared with
// live ledger slicing) — no local reimplementation to drift.

/**
 * Median tick delta over the trailing ≤70 ticks ENDING at tickIndex
 * (BR8 review): prefix-only by construction — appending future ticks can
 * never change the cadence (and thus the TA closes window) of an earlier
 * decision. Exported for a direct no-look-ahead unit test.
 */
export function trailingMedianTickDeltaMs(
  ticks: ReadonlyArray<{ readonly pool: { readonly timestamp: number } }>,
  tickIndex: number,
): number {
  const deltas: number[] = [];
  for (let j = Math.max(1, tickIndex - 69); j <= tickIndex; j++) {
    const d = ticks[j]!.pool.timestamp - ticks[j - 1]!.pool.timestamp;
    if (d > 0) deltas.push(d);
  }
  if (deltas.length === 0) return 600_000;
  deltas.sort((a, b) => a - b);
  return deltas[Math.floor(deltas.length / 2)]!;
}

/** Half of a symmetric bin range, never zero so drift stays finite. */
function positionHalfWidthOf(lowerBinId: number, upperBinId: number): number {
  return (upperBinId - lowerBinId) / 2 || 1;
}

/** Economic-rebalance gate: held long enough and drifted past the threshold. */
function shouldRebalancePosition(
  hasPosition: boolean,
  rebalances: number,
  maxRebalances: number,
  tickIndex: number,
  lastRebalanceTick: number,
  minHoldTicks: number,
  binDrift: number,
  driftThreshold: number,
): boolean {
  return (
    hasPosition &&
    rebalances < maxRebalances &&
    tickIndex - lastRebalanceTick >= minHoldTicks &&
    binDrift > driftThreshold
  );
}

/** Drift-exit gate: the active bin has left the position range. */
function shouldExitOnDrift(binDrift: number, hasPosition: boolean): boolean {
  return binDrift > 0.9 && hasPosition;
}

/** Calm-pool re-entry gate: flat after an exit and the drift has settled. */
function shouldReenterAfterDrift(hasPosition: boolean, binDrift: number): boolean {
  return !hasPosition && binDrift < 0.3;
}

/**
 * Replay fee share + daily fee base for one tick (#324 parity). Parity mode
 * (real replay ticks) resolves through the SAME chain as live paper accrual
 * (`resolvePaperAccrualShare`): measured per-bin share when valued bins are
 * supplied, else stable-window fees × capped concentration, else the legacy
 * uncapped path. Ticks today carry no token decimals/prices, so `feesForTick`
 * passes valuedBins null and replay lands on the stable-capped tier whenever
 * the tick has fee windows. Synthetic fixtures (accrueUnmeasuredFees) and the
 * opt-in dilution knob keep the legacy flat share on the trailing-24h base.
 */
/** Replay fee resolution for one tick: accrual share × daily fee base. */
export interface ReplayFeeShareResolution {
  readonly share: number;
  readonly baseFeesUsd: number;
}

export function resolveReplayFeeShare(input: {
  readonly cfg: BacktestConfig;
  readonly sizeUsd: number;
  readonly tvlUsd: number;
  readonly fees24hUsd: number;
  readonly effectiveHalfWidth: number;
  readonly binStep: number;
  readonly lowerBinId?: number | undefined;
  readonly upperBinId?: number | undefined;
  readonly activeBinId?: number | undefined;
  readonly stableDailyFeesUsd?: number | null | undefined;
  readonly valuedBins?: ReadonlyArray<ValuedBinUsd> | null | undefined;
}): ReplayFeeShareResolution {
  if (input.cfg.accrueUnmeasuredFees === true || input.cfg.feeShareDilutionRefWidth) {
    return {
      share: Math.min(input.sizeUsd / input.tvlUsd, 1),
      baseFeesUsd: input.fees24hUsd,
    };
  }
  const activeBinId = input.activeBinId ?? 0;
  const lowerBinId = input.lowerBinId ?? activeBinId - input.effectiveHalfWidth;
  const upperBinId = input.upperBinId ?? activeBinId + input.effectiveHalfWidth;
  const resolution = resolvePaperAccrualShare({
    fees24hUsd: input.fees24hUsd,
    stableDailyFeesUsd: input.stableDailyFeesUsd ?? null,
    tvlUsd: input.tvlUsd,
    positionSizeUsd: input.sizeUsd,
    lowerBinId,
    upperBinId,
    activeBinId,
    rangeHalfWidthBins: input.effectiveHalfWidth,
    binStep: input.binStep,
    valuedBins: input.valuedBins ?? null,
  });
  return { share: resolution.share, baseFeesUsd: resolution.baseFeesUsd };
}

/** Owner contract for the resolved pre-filter floors. */
interface PreFilterThresholds {
  readonly authThreshold: number;
  readonly binUtilThreshold: number;
}

/** Pre-filter auth/bin-util floors (AX-P): cfg (evolved-filled) or statics. */
function resolvePreFilterThresholds(cfg: BacktestConfig): PreFilterThresholds {
  return {
    authThreshold: cfg.volumeAuthThreshold ?? 0.7,
    binUtilThreshold: cfg.minBinUtilization ?? 0.3,
  };
}

/** Pre-filter rejection tag (branch order mirrors passesPreFilter's chain). */
function tagPreFilterRejection(
  tvlUsd: number,
  authKnown: boolean,
  authScore: number,
  authThreshold: number,
): string {
  if (tvlUsd < 50_000) return "[tvl-gate]";
  return authKnown && authScore < authThreshold ? "[auth-gate]" : "[bin-util-gate]";
}

// ─── Passive benchmarks (manual LP vs pair HODL) ─────────────────────────────
//
// HawkFi-Laboratory-style value-only baselines beside the strategy result:
// what a passive holder earned over the same tick strip, entered at the
// FIRST tick and held to the last, at the configured deposit size.
//
// - `manualLp`: a static 69-bin Spot range (entry active bin ±34 bins)
//   centered on the first tick, never rebalanced or exited; marked to
//   market with the same CLMM math replay uses (`clmmPositionValue`).
//   Fees are 0 BY DESIGN — this is a value-only benchmark with NO fee
//   accrual modeling, so manualLp is deliberately pessimistic versus a
//   real fee-earning LP and the comparison isolates price/IL movement.
// - `pairHodl`: the deposit split 50/50 between the two legs at entry
//   prices and held (X leg revalued by the price ratio, Y leg flat — the
//   `computeHodlValueUsd` definition in engine/pnl.ts). Tick strips carry
//   no funded-leg split for a passive hold, so 50/50 is the documented
//   assumption; single-sided-aware splits are not derivable from ticks.

/** Terminal mark of the static manual LP lane. `feesUsd` is pinned to 0 (value-only). */
export interface ManualLpBenchmark {
  readonly endValueUsd: number;
  readonly pnlUsd: number;
  /** Always 0: no fee accrual is modeled for the passive lane (see above). */
  readonly feesUsd: 0;
}

/** Terminal mark of the 50/50 pair-HODL lane. */
export interface PairHodlBenchmark {
  readonly endValueUsd: number;
  readonly pnlUsd: number;
}

/** Both passive lanes for one pool over one tick strip. */
export interface PassiveBenchmarks {
  readonly poolAddress: string;
  readonly depositUsd: number;
  readonly manualLp: ManualLpBenchmark;
  readonly pairHodl: PairHodlBenchmark;
}

/** Passive benchmarks keyed by pool address (empty when no pool has ticks). */
export type PassiveBenchmarksByPool = Readonly<Record<string, PassiveBenchmarks>>;

/**
 * Deposit resolution inputs for computePassiveBenchmarks. Precedence:
 * depositUsd > benchmarkDepositUsd (the BacktestConfig field) >
 * positionSizeUsd > maxEntrySizeUsd > the replay proposed-size default.
 * A BacktestConfig satisfies this structurally.
 */
export interface PassiveBenchmarkConfig {
  readonly depositUsd?: number | undefined;
  readonly benchmarkDepositUsd?: number | undefined;
  readonly positionSizeUsd?: number | undefined;
  readonly maxEntrySizeUsd?: number | undefined;
}

/** 69-bin inclusive range: entry active bin ±34 (mirrors the replay range shape). */
const MANUAL_LP_HALF_WIDTH_BINS = 34;
/** Mirrors replay's proposedSize default: min($10k portfolio × 0.2, $2,000) = $2,000. */
const DEFAULT_PASSIVE_BENCHMARK_DEPOSIT_USD = 2_000;

/** First finite, nonnegative deposit candidate wins; an explicit 0 is honored. */
function resolvePassiveBenchmarkDepositUsd(config: PassiveBenchmarkConfig): number {
  const candidates = [
    config.depositUsd,
    config.benchmarkDepositUsd,
    config.positionSizeUsd,
    config.maxEntrySizeUsd,
  ];
  for (const candidate of candidates) {
    if (candidate !== undefined && Number.isFinite(candidate) && candidate >= 0) {
      return candidate;
    }
  }
  return DEFAULT_PASSIVE_BENCHMARK_DEPOSIT_USD;
}

/** Benchmarks for one pool's strip (input order = replay order); null when empty. */
function computePassiveBenchmarksForPool(
  poolAddress: string,
  ticks: ReadonlyArray<HistoryTick>,
  depositUsd: number,
): PassiveBenchmarks | null {
  const first = ticks[0];
  const last = ticks[ticks.length - 1];
  if (first === undefined || last === undefined) return null;
  const entryPriceUsd = first.pool.currentPrice;
  const exitPriceUsd = last.pool.currentPrice;
  const manualValue = clmmPositionValue({
    sizeUsd: depositUsd,
    anchorPrice: entryPriceUsd,
    anchorBinId: first.pool.activeBinId,
    currentPrice: exitPriceUsd,
    lowerBinId: first.pool.activeBinId - MANUAL_LP_HALF_WIDTH_BINS,
    upperBinId: first.pool.activeBinId + MANUAL_LP_HALF_WIDTH_BINS,
    binStep: first.pool.binStep,
  });
  const halfDepositUsd = depositUsd / 2;
  // computeHodlValueUsd is null only for a non-positive entry price, where
  // the CLMM mark above also falls back to the deposit — flat is consistent.
  const pairHodlEndValueUsd =
    computeHodlValueUsd(halfDepositUsd, halfDepositUsd, entryPriceUsd, exitPriceUsd) ?? depositUsd;
  return {
    poolAddress,
    depositUsd,
    manualLp: {
      endValueUsd: manualValue.lpValueUsd,
      pnlUsd: manualValue.lpValueUsd - depositUsd,
      feesUsd: 0,
    },
    pairHodl: {
      endValueUsd: pairHodlEndValueUsd,
      pnlUsd: pairHodlEndValueUsd - depositUsd,
    },
  };
}

/**
 * Pure passive benchmarks over tick strips, per pool (manualLp + pairHodl).
 * Accepts a flat tick array (grouped by pool address, strips in input
 * order), a Map, or a Record keyed by pool address. Pools with no ticks
 * are omitted, so empty input returns {} — unlike runBacktestFromTicks,
 * which keeps its existing empty-history throw.
 */
export function computePassiveBenchmarks(
  ticksOrTicksByPool:
    | ReadonlyArray<HistoryTick>
    | ReadonlyMap<string, ReadonlyArray<HistoryTick>>
    | Readonly<Record<string, ReadonlyArray<HistoryTick>>>,
  config: PassiveBenchmarkConfig = {},
): PassiveBenchmarksByPool {
  const depositUsd = resolvePassiveBenchmarkDepositUsd(config);
  const byPool = new Map<string, PassiveBenchmarks>();
  const addPool = (poolAddress: string, ticks: ReadonlyArray<HistoryTick>): void => {
    const benchmarks = computePassiveBenchmarksForPool(poolAddress, ticks, depositUsd);
    if (benchmarks !== null) byPool.set(poolAddress, benchmarks);
  };
  if (Array.isArray(ticksOrTicksByPool)) {
    const grouped = new Map<string, HistoryTick[]>();
    for (const tick of ticksOrTicksByPool) {
      const poolTicks = grouped.get(tick.pool.address);
      if (poolTicks !== undefined) poolTicks.push(tick);
      else grouped.set(tick.pool.address, [tick]);
    }
    for (const [poolAddress, poolTicks] of grouped) addPool(poolAddress, poolTicks);
  } else if (ticksOrTicksByPool instanceof Map) {
    for (const [poolAddress, poolTicks] of ticksOrTicksByPool) addPool(poolAddress, poolTicks);
  } else {
    for (const [poolAddress, poolTicks] of Object.entries(ticksOrTicksByPool)) {
      addPool(poolAddress, poolTicks);
    }
  }
  return Object.fromEntries(byPool);
}

export function runBacktestFromTicks(
  ticks: ReadonlyArray<HistoryTick>,
  cfg: BacktestConfig,
): BacktestResultWithPassiveBenchmarks {
  const strategy = DLMMStrategy;
  const initialValue = 10_000;
  let portfolioValue = initialValue;
  let rebalances = 0;
  let totalFees = 0;
  let totalIl = 0;

  requireNonEmptyTicks(ticks.length);

  const tickIntervalMs = inferTickIntervalMs(ticks);
  const ticksPerYear = (365 * 24 * 60 * 60 * 1000) / tickIntervalMs;

  const effectiveHalfWidth = resolveEffectiveHalfWidth(ticks[0]!.pool.binStep, cfg);

  let previousTvl = ticks[0]!.pool.tvlUsd;
  // Sliding 26h window anchor for price-drift metrics (live parity: the
  // engine anchors fee/IL drift to the oldest snapshot in its 26h window;
  // replay previously passed no drift context, so IL ran on the binStep
  // proxy forever — fine pools got a permanent free pass).
  let driftWindowAnchorIdx = 0;
  const DRIFT_WINDOW_MS = 26 * 60 * 60 * 1000;
  // TA closes window (BR8 review): live uses max(1h, 2×35 × scanInterval).
  // Replay cadence is estimated from TRAILING ticks only (no look-ahead:
  // a full-history median would let future ticks resize earlier windows).
  const TA_WINDOW_TICKS = 70;
  let currentLowerBinId = ticks[0]!.pool.activeBinId - effectiveHalfWidth;
  let currentUpperBinId = ticks[0]!.pool.activeBinId + effectiveHalfWidth;
  let hasPosition = false;
  // Set on any EXIT this tick: live forbids exit-and-reenter in one pass;
  // the drift-reenter below must not resurrect the position same-tick.
  let exitedThisTick = false;
  let positionSizeUsd = 0;
  let positionPeakUsd = 0;
  // Consecutive trailing-stop breach cycles (live trailingStopBreachCount):
  // the kernel computes the next count; the driver persists it across ticks.
  let trailingBreachCount = 0;
  let lastRebalanceTick = -cfg.minHoldTicks;

  // ── Admit/reject census + exit stats (backtest fidelity telemetry) ────────
  // enterAttempts === admitted + sum(rejectionsByReason): every no-position
  // tick is exactly one of {pre-filter reject, risk reject, admit}.
  let enterAttempts = 0;
  let admitted = 0;
  const rejections: Record<string, number> = {};
  const exitCounts: Record<string, number> = {};
  const exitWins: Record<string, number> = {};
  const exitHoldHours: Record<string, number[]> = {};
  let entryTimestamp = 0;
  let entryDepositedUsd = 0;
  let positionFeesUsd = 0;
  // BR8 review: lifetime debits the TA projection must carry to predict
  // settlement — paid entry charge + prior rebalance debits (IL + swap;
  // the mark re-bases after a rebalance, so both legs must be retained).
  let positionRebalanceCostsUsd = 0;
  let positionEntryCostUsd = 0;
  // BR9: measured entry APR baseline (datapi prints only; 0 = unrecorded).
  let entryAprPct = 0;
  // AX-P hot-window lane state: null config = lane off (default, golden-safe).
  // Trips/day + realized-by-day mirror live's hot_trips:<day> metadata counter
  // and its closed-hot realized sum (readHotWindowDayState), at tick granularity.
  const hotCfg = resolveReplayHotWindowConfig(cfg);
  let positionMode: "normal" | "hot-window" = "normal";
  const hotTripsByDay = new Map<string, number>();
  const hotRealizedByDay = new Map<string, number>();

  /** Daily-loss halt verdict for a tick instant (live: today's hot realized < −halt). */
  function isHotHalted(atMs: number): boolean {
    if (hotCfg === null) return false;
    return (hotRealizedByDay.get(hotWindowDayKey(atMs)) ?? 0) < -hotCfg.dailyLossHaltUsd;
  }

  /** Whether the currently open position is a hot-window hold. */
  function isHotHeld(): boolean {
    const mode: "normal" | "hot-window" = positionMode;
    return mode === "hot-window";
  }

  /** Book a closed hot position's realized PnL into its close-day ledger. */
  function bookHotRealized(atMs: number, realizedUsd: number): void {
    const key = hotWindowDayKey(atMs);
    hotRealizedByDay.set(key, (hotRealizedByDay.get(key) ?? 0) + realizedUsd);
  }
  let [referencePrice, referenceBinId] = initialReferencePoint(ticks);
  let emptyBinBypassNoted = false;

  // Rejected tick: flatten the return and advance the TVL baseline.
  function skipTick(tick: HistoryTick): void {
    previousTvl = tick.pool.tvlUsd;
    strategyReturns.push(0);
  }

  // Admit/reject census: every no-position tick is exactly one of
  // {pre-filter reject, risk reject, admit}; enterAttempts never counts
  // ticks while a position is held.
  function recordRejection(tag: string): void {
    if (hasPosition) return;
    enterAttempts++;
    rejections[tag] = (rejections[tag] ?? 0) + 1;
  }

  /**
   * Pre-filter verdict handling (live parity): the pre-filter gates ENTER
   * only. With no position the tick is skipped; held positions proceed
   * through accrual + kernel so deteriorating TVL/auth cannot suppress the
   * exits that protect them (Policy.tla SafetyPrecedence). Returns true
   * when the tick must be skipped.
   */
  function handlePrefilterRejection(tick: HistoryTick, tag: string | null): boolean {
    if (tag === null) return false;
    recordRejection(tag);
    if (hasPosition) return false;
    skipTick(tick);
    return true;
  }

  function recordExit(reason: string, atTick: number, realizedValueUsd: number): void {
    exitCounts[reason] = (exitCounts[reason] ?? 0) + 1;
    // A win = the hold realized (position value at exit + fees earned during
    // the hold) at least the deposited amount.
    if (realizedValueUsd >= entryDepositedUsd) exitWins[reason] = (exitWins[reason] ?? 0) + 1;
    const holdHours =
      entryTimestamp > 0 ? (ticks[atTick]!.pool.timestamp - entryTimestamp) / 3_600_000 : 0;
    (exitHoldHours[reason] ??= []).push(Math.max(0, holdHours));
    entryTimestamp = 0;
    entryDepositedUsd = 0;
    positionFeesUsd = 0;
    positionRebalanceCostsUsd = 0;
    entryAprPct = 0;
    positionMode = "normal";
  }

  /**
   * Close-cost debit for an EXIT. Default (no explicit bps/fixed flags):
   * the live PAPER modeled close costs (`paperCloseCostsUsd` at measured
   * defaults — round-trip swaps, txs, harvest/day, conversion on gross
   * fees) so replay realized PnL is net like live paper, never gross.
   * Explicit `--exit-cost-bps`/`--fixed-action-cost-usd` keep the legacy
   * bps-of-notional sweep override.
   */
  function resolveCloseCostUsd(args: {
    readonly positionSizeUsd: number;
    readonly exitNotionalUsd: number;
    readonly grossFeesUsd: number;
    readonly tickTimestampMs: number;
  }): number {
    if (cfg.exitCostBps !== undefined || cfg.fixedActionCostUsd !== undefined) {
      return executionCostUsd(args.exitNotionalUsd, cfg.exitCostBps);
    }
    const ageDays =
      entryTimestamp > 0 ? Math.max(0, (args.tickTimestampMs - entryTimestamp) / 86_400_000) : 0;
    return paperCloseCostsUsd({
      positionSizeUsd: args.positionSizeUsd,
      ageDays,
      cumulativeGrossFeesUsd: args.grossFeesUsd,
      swapCostPct: 0.005,
      harvestCostUsd: 0.01,
      conversionCostPct: 0.05,
      txCostUsd: 0.001,
    });
  }

  function executionCostUsd(notionalUsd: number, costBps: number | undefined): number {
    const rateBps = costBps !== undefined && Number.isFinite(costBps) && costBps >= 0 ? costBps : 0;
    const fixedCost =
      cfg.fixedActionCostUsd !== undefined &&
      Number.isFinite(cfg.fixedActionCostUsd) &&
      cfg.fixedActionCostUsd >= 0
        ? cfg.fixedActionCostUsd
        : 0;
    return Math.max(0, notionalUsd) * (rateBps / 10_000) + fixedCost;
  }

  const strategyReturns: number[] = [0];
  let prevPortfolioValue = initialValue;

  // Pre-filter evaluation for one tick: bin-util unknown handling (empty-bin
  // tolerance) plus the strategy gate. Returns the rejection tag or null.
  function evaluateTickPreFilter(
    tick: HistoryTick,
    metrics: ReturnType<typeof strategy.computeMetrics>,
    auth: ReturnType<typeof strategy.checkVolumeAuthenticity>,
  ): string | null {
    // Empty bin array => bin utilization is UNKNOWN, not 0. The paper DB stores
    // bins:[] for every snapshot row, so treating it as 0 rejects every tick
    // and the replay measures nothing. Tolerate by default (mirrors the live
    // "unknown metrics skip their gate" rule); with tolerance OFF the unknown
    // degrades to 0 and the gate rejects exactly as the pre-fix replay did.
    const binsEmpty = tick.binArray.bins.length === 0;
    const tolerateEmptyBins = cfg.backtestTolerateEmptyBins ?? true;
    const binUtilKnown = binsEmpty ? !tolerateEmptyBins : metrics.binUtilizationKnown;
    if (binsEmpty && tolerateEmptyBins && !emptyBinBypassNoted) {
      emptyBinBypassNoted = true;
      log.debug(
        "Empty bin array — bin utilization UNKNOWN, skipping the bin-util pre-filter gate",
        { pool: tick.pool.address, timestamp: tick.pool.timestamp },
      );
    }
    // AX-P: auth/bin-util floors come from cfg (evolved DB values fill them
    // on the replay-source path); absent = the static literals this replay
    // always used, so default-config outcomes (incl. the golden) are
    // unchanged. The TVL floor stays the static 50k literal — the evolved
    // threshold set has no TVL member (candidate-gate TVL is cfg.minPoolTvlUsd).
    const { authThreshold, binUtilThreshold } = resolvePreFilterThresholds(cfg);
    const preFilterPass = strategy.passesPreFilter(
      tick.pool,
      auth.score,
      metrics.binUtilization,
      50_000,
      authThreshold,
      binUtilThreshold,
      // Mirror the live call: unknown metrics skip their gate instead of
      // auto-failing on a fabricated 0 (hasMeasuredVolume(metrics)).
      hasMeasuredVolume(metrics),
      binUtilKnown,
    );
    if (preFilterPass) return null;
    return tagPreFilterRejection(
      tick.pool.tvlUsd,
      hasMeasuredVolume(metrics),
      auth.score,
      authThreshold,
    );
  }

  // Helper: compute position's share of pool fees for this tick.
  // fees24hUsd is a 24h aggregate; scale it by the actual elapsed time since
  // the preceding snapshot, then apply the position share of pool TVL.
  function feesForTick(tickIndex: number): number {
    const tick = ticks[tickIndex]!;
    const tvl = tick.pool.tvlUsd;
    if (tvl <= 0) return 0;
    // Honest accrual (default): only datapi-measured fees book as PnL —
    // modeled/heuristic fees are the binStep fiction the live gates exclude.
    if (tick.pool.statsSource !== "datapi" && cfg.accrueUnmeasuredFees !== true) return 0;
    const elapsedMs =
      tickIndex > 0 ? ticks[tickIndex]!.pool.timestamp - ticks[tickIndex - 1]!.pool.timestamp : 0;
    // Live paper cap (resolvePaperAccrualWindowMs): first cycle one scan
    // interval, later gaps capped at 2× — a recording gap must not credit
    // hours of fees live paper never books (BR9 review).
    const intervalMs = elapsedMs > 0 ? Math.min(elapsedMs, 2 * tickIntervalMs) : tickIntervalMs;
    const ticksPerYearForInterval = (365 * 24 * 60 * 60 * 1000) / intervalMs;
    // Fee share is the deployed position size, not the whole portfolio; fall
    // back to the portfolio value when no position size is recorded yet.
    const size = positionSizeUsd > 0 ? positionSizeUsd : portfolioValue;
    // #324 parity: same resolution chain as live accrual. Ticks carry no
    // token decimals/prices, so valuedBins stays null (stable-capped tier
    // when the tick has fee windows, legacy otherwise).
    const { share: positionShare, baseFeesUsd } = resolveReplayFeeShare({
      cfg,
      sizeUsd: size,
      tvlUsd: tvl,
      fees24hUsd: tick.pool.fees24hUsd,
      effectiveHalfWidth,
      binStep: tick.pool.binStep,
      lowerBinId: currentLowerBinId,
      upperBinId: currentUpperBinId,
      activeBinId: tick.pool.activeBinId,
      stableDailyFeesUsd: stableDailyFeesUsd(tick.pool.feeYieldWindows, tvl),
      valuedBins: null,
    });
    // Concentration-aware dilution: a position spread over `effectiveHalfWidth`
    // bins captures ~(refWidth ÷ effectiveWidth) of the fee income the
    // width-independent model assigns, because the same capital is thinned
    // across more bins and only bins near the active market earn fees. Only
    // applies when the caller opts in with a (narrow) reference width.
    const dilution =
      cfg.feeShareDilutionRefWidth && cfg.feeShareDilutionRefWidth > 0 && effectiveHalfWidth > 0
        ? Math.min(1, cfg.feeShareDilutionRefWidth / effectiveHalfWidth)
        : 1;
    return (baseFeesUsd / ticksPerYearForInterval) * 365 * positionShare * dilution;
  }

  // In-range fee accrual for the tick: portfolio + held-position fees.
  function accrueFees(tickIndex: number, inRange: boolean): number {
    const feesThisTick = hasPosition && inRange ? feesForTick(tickIndex) : 0;
    totalFees += feesThisTick;
    portfolioValue += feesThisTick;
    if (hasPosition) positionFeesUsd += feesThisTick;
    return feesThisTick;
  }

  // Mark the open position to the current DLMM value (correct range-aware IL,
  // includes token depreciation — NOT a flat floor). Falls back to full size
  // when the anchor is unknown.
  function markPositionValue(tick: HistoryTick): number {
    return clmmPositionValue({
      sizeUsd: positionSizeUsd,
      anchorPrice: referencePrice,
      anchorBinId: referenceBinId,
      currentPrice: tick.pool.currentPrice,
      lowerBinId: currentLowerBinId,
      upperBinId: currentUpperBinId,
      binStep: tick.pool.binStep,
    }).lpValueUsd;
  }

  /**
   * Ratchet the equity peak on PRE-accrual equity (live refreshPositionValue
   * order: the peak update runs before paper fee accrual). Replay banks fees
   * without redepositing, so legs stay null and recompounded nets to 0 —
   * exactly the live-paper equity stock.
   */
  /** Post-accrual view: same mark/peak, cumulative fees including this tick. */
  function withAccruedFees(position: ReturnType<typeof buildReplayPosition>) {
    if (position === undefined) return undefined;
    return { ...position, cumulativeFeesClaimedUsd: positionFeesUsd };
  }

  function ratchetPeakPreAccrual(position: ReturnType<typeof buildReplayPosition>) {
    if (!hasPosition || position === undefined) return;
    positionPeakUsd = trackPositionPeak(
      positionPeakUsd,
      trailingEquityUsd({
        currentValueUsd: position.currentValueUsd,
        cumulativeFeesClaimedUsd: position.cumulativeFeesClaimedUsd ?? 0,
        cumulativeRewardsClaimedUsd: 0,
        depositedUsd: positionSizeUsd,
        entryAmountXUsd: null,
        entryAmountYUsd: null,
      }),
    );
  }

  // Build the replay kernel's view of the open position: range-aware CLMM
  // valuation (LP value + the HODL benchmark buried in the same model) so the
  // IL-dominance fast EXIT can mark real IL. Undefined when no position.
  function buildReplayPosition(tick: HistoryTick, inRange: boolean) {
    if (!hasPosition) return undefined;
    const val = clmmPositionValue({
      sizeUsd: positionSizeUsd,
      anchorPrice: referencePrice,
      anchorBinId: referenceBinId,
      currentPrice: tick.pool.currentPrice,
      lowerBinId: currentLowerBinId,
      upperBinId: currentUpperBinId,
      binStep: tick.pool.binStep,
    });
    return {
      poolAddress: tick.pool.address,
      positionPubKey: `replay-${tick.pool.address}`,
      lowerBinId: currentLowerBinId,
      upperBinId: currentUpperBinId,
      depositedUsd: positionSizeUsd,
      currentValueUsd: val.lpValueUsd,
      highestValueUsd: positionPeakUsd,
      // IL-dominance inputs (the live engine's W15 seam): the position is
      // OOR once the active bin leaves the range, HODL comes from the same
      // CLMM model, and fees accrued reflect what fees would dominate.
      outOfRange: !inRange,
      hodlValueUsd: val.hodlValueUsd,
      cumulativeFeesClaimedUsd: positionFeesUsd,
      positionMode,
    };
  }

  // Feed one tick through the shared decision/risk kernel.
  /**
   * TA-exhaustion inputs for one tick (BR8): measured-source closes ring
   * (live filters datapi/geckoterminal snapshots; window = last 70 ticks ≈
   * live's 2×35-point window), position age, and the EFFECTIVE policy
   * (base + dynamic maturity floor via hold-policy, mirroring program
   * taPolicy composition; accrued = replay paper fees).
   */
  /**
   * Measured-source closes in the live time window: max(1h, 70 × median
   * tick cadence) ending at this tick (count-based windows stretch stale
   * closes across gaps and diverge from live seeding).
   */
  function collectTaCloses(tickIndex: number): number[] {
    const taWindowMs = Math.max(
      3_600_000,
      TA_WINDOW_TICKS * trailingMedianTickDeltaMs(ticks, tickIndex),
    );
    const windowStart = ticks[tickIndex]!.pool.timestamp - taWindowMs;
    const taCloses: number[] = [];
    for (let j = tickIndex; j >= 0; j--) {
      const t = ticks[j]!;
      if (t.pool.timestamp < windowStart) break;
      if (t.pool.statsSource === "datapi" || t.pool.statsSource === "geckoterminal") {
        taCloses.push(t.pool.currentPrice);
      }
    }
    taCloses.reverse();
    return taCloses;
  }

  function buildTaInputs(
    tickIndex: number,
    replayPosition: ReturnType<typeof buildReplayPosition>,
  ) {
    const ageMs = hasPosition ? Math.max(ticks[tickIndex]!.pool.timestamp - entryTimestamp, 0) : 0;
    const base = resolveTaExhaustionPolicy({
      enabled: cfg.taExhaustionEnabled,
      rsiThreshold: cfg.taRsiThreshold,
      minHoldMs: cfg.taMinHoldMs,
    });
    // Defaults mirror the LIVE populated config values (config-service
    // always populates them): swap 0.005, harvest 0.01, tx 0.001. Defaulting
    // to 0 here would collapse the maturity floor to the static fallback and
    // never let the dynamic break-even bind (BR8 review HIGH).
    const roundTripCostUsd = liveCloseCostsUsd({
      positionSizeUsd,
      ageDays: ageMs / 86_400_000,
      swapCostPct: cfg.taRoundTripSwapCostPct ?? 0.005,
      harvestCostUsd: cfg.taRoundTripHarvestCostUsd ?? 0.01,
      txCostUsd: cfg.taRoundTripTxCostUsd ?? 0.001,
    });
    const minHoldMs = resolveTaMaturityFloorMs({
      enabled: cfg.taMaturityFloor ?? true,
      ageMs,
      accruedFeesUsd: positionFeesUsd,
      roundTripCostUsd,
      fallbackMs:
        cfg.minYieldExitAgeMs !== undefined && Number.isFinite(cfg.minYieldExitAgeMs)
          ? cfg.minYieldExitAgeMs
          : 43_200_000,
      staticMinHoldMs: base.minHoldMs,
    });
    // Settlement-aligned projection cost (BR8 review): the exact amount
    // resolveCloseCostUsd would debit if the position closed at this tick's
    // mark — projection and settlement can never disagree.
    const taProjectionCloseCostUsd = resolveCloseCostUsd({
      positionSizeUsd,
      exitNotionalUsd: replayPosition?.currentValueUsd ?? positionSizeUsd,
      grossFeesUsd: positionFeesUsd,
      tickTimestampMs: ticks[tickIndex]!.pool.timestamp,
    });
    return {
      taCloses: collectTaCloses(tickIndex),
      positionAgeMs: ageMs,
      taPolicy: { ...base, minHoldMs },
      taProjectionCloseCostUsd,
    };
  }

  /**
   * Measured entry APR baseline (BR9): datapi prints only, captured at
   * ENTER settle on both entry paths (live records yieldbase at execution;
   * replay's tick-fresh capture is the documented analogue — live's
   * idle-redeploy path can read a staler APR-map entry, a pre-existing
   * live mechanism replay deliberately does not reproduce).
   */
  function captureEntryAprPct(tick: HistoryTick): number {
    return tick.pool.statsSource === "datapi" && tick.pool.tvlUsd > 0
      ? (tick.pool.fees24hUsd * 365 * 100) / tick.pool.tvlUsd
      : 0;
  }

  /**
   * AX-P hot-window ENTER (driver-side, live lane ownership): when flat and
   * the lane qualifies + budgets allow, open at the lane's fixed size and
   * return the post-entry portfolio value; null = lane does not enter this
   * tick (normal path proceeds). Budgets mirror live resolveHotEnter: halt
   * and trip-budget block; already-holding / non-hot-held / open-cap are
   * structurally satisfied while flat in the single-position driver
   * (maxOpen ≥ 1 assumed — a 0 cap blocks). Trigger A only: measured datapi
   * 1h ratio from the tick's captured windows (live datapiStats analogue);
   * flash spike trigger B is NOT mirrored (see BacktestConfig docs).
   */
  /** Hot ENTER budgets (live resolveHotEnter): halt + trip budget + open cap. */
  function hotEnterBudgetsAllow(tick: HistoryTick): boolean {
    if (hotCfg === null || hotCfg.maxOpen <= 0) return false;
    if (isHotHalted(tick.pool.timestamp)) return false;
    const dayKey = hotWindowDayKey(tick.pool.timestamp);
    return (hotTripsByDay.get(dayKey) ?? 0) < hotCfg.maxTripsPerDay;
  }

  type HotWindowEnterResult =
    | { readonly kind: "entered"; readonly portfolioValueUsd: number }
    | { readonly kind: "min-ticket" };

  function tryHotWindowEnter(
    tick: HistoryTick,
    portfolioValueUsd: number,
  ): HotWindowEnterResult | null {
    if (hotCfg === null || hasPosition || !hotEnterBudgetsAllow(tick)) return null;
    const ratio =
      tick.pool.statsSource === "datapi" ? (tick.pool.feeYieldWindows?.["1h"] ?? null) : null;
    const verdict = evaluateHotWindowEnter({
      config: hotCfg,
      feeTvlRatio1h: ratio,
      tvlUsd: tick.pool.tvlUsd,
    });
    if (!verdict.qualify) return null;
    const openedValue = openHotPosition(
      tick,
      verdict.sizeUsd,
      hotWindowDayKey(tick.pool.timestamp),
      portfolioValueUsd,
    );
    if (openedValue === null) {
      recordRejection("[min-ticket]");
      return { kind: "min-ticket" };
    }
    return { kind: "entered", portfolioValueUsd: openedValue };
  }

  /** Open a hot-window position: ENTER settlement mirroring the kernel path. */
  function openHotPosition(
    tick: HistoryTick,
    sizeUsd: number,
    dayKey: string,
    portfolioValueUsd: number,
  ): number | null {
    const minTicketUsd = dynamicMinEntrySizeUsd({
      equityUsd: portfolioValueUsd,
      minEntrySizeUsd: cfg.minEntrySizeUsd,
      minEntrySizePct: cfg.minEntrySizePct,
    });
    if (isBelowMinTicket(sizeUsd, minTicketUsd)) return null;
    hasPosition = true;
    positionMode = "hot-window";
    positionSizeUsd = sizeUsd;
    positionPeakUsd = sizeUsd;
    trailingBreachCount = 0;
    currentLowerBinId = tick.pool.activeBinId - effectiveHalfWidth;
    currentUpperBinId = tick.pool.activeBinId + effectiveHalfWidth;
    const entryCostUsd = executionCostUsd(positionSizeUsd, cfg.entryCostBps);
    positionEntryCostUsd = entryCostUsd;
    entryAprPct = captureEntryAprPct(tick);
    admitted++;
    enterAttempts++;
    hotTripsByDay.set(dayKey, (hotTripsByDay.get(dayKey) ?? 0) + 1);
    entryTimestamp = tick.pool.timestamp;
    entryDepositedUsd = positionSizeUsd + entryCostUsd;
    positionFeesUsd = 0;
    positionRebalanceCostsUsd = 0;
    referencePrice = tick.pool.currentPrice;
    referenceBinId = tick.pool.activeBinId;
    return portfolioValueUsd - entryCostUsd;
  }

  /** BR9: economic maturity (live economicExitMature composition). */
  function buildYieldMature(positionAgeMs: number): boolean {
    const roundTripCostUsd = liveCloseCostsUsd({
      positionSizeUsd,
      ageDays: positionAgeMs / 86_400_000,
      swapCostPct: cfg.taRoundTripSwapCostPct ?? 0.005,
      harvestCostUsd: cfg.taRoundTripHarvestCostUsd ?? 0.01,
      txCostUsd: cfg.taRoundTripTxCostUsd ?? 0.001,
    });
    return (
      positionAgeMs >=
      resolveExitMaturityMs({
        ageMs: positionAgeMs,
        accruedFeesUsd: positionFeesUsd,
        roundTripCostUsd,
        // Mirror live validatedNumber: non-finite → 12h default (never 0).
        fallbackMs:
          cfg.minYieldExitAgeMs !== undefined && Number.isFinite(cfg.minYieldExitAgeMs)
            ? cfg.minYieldExitAgeMs
            : 43_200_000,
      })
    );
  }

  /**
   * Expected-profit inputs (BR10): stable daily fees from the tick's fee
   * windows (live resolveEnterDailyFeesUsd composition), holding period
   * (override or max(minYieldAge, minRebalanceInterval) proxy), bin
   * volatility over the trailing ≤12-tick ring (live ring semantics).
   */
  function buildExpectedProfitInputs(tick: HistoryTick, tickIndex: number) {
    const windows = tick.pool.feeYieldWindows ?? {};
    const dailyFeesUsd = resolveEnterDailyFeesUsd(
      {
        feeTvlRatio30m: windows["30m"],
        feeTvlRatio1h: windows["1h"],
        feeTvlRatio2h: windows["2h"],
        feeTvlRatio4h: windows["4h"],
        feeTvlRatio12h: windows["12h"],
        feeTvlRatio24h: windows["24h"],
      },
      tick.pool.tvlUsd,
      tick.pool.statsSource,
      tick.pool.fees24hUsd,
    );
    // Mirror live validatedNumber: non-finite knobs fall back to defaults
    // (a NaN here would poison holdingDays and silently fail the gate open).
    const finiteOr = (v: number | undefined, fallback: number): number =>
      v !== undefined && Number.isFinite(v) ? v : fallback;
    const holdingMs =
      cfg.expectedProfitHoldingMs !== undefined &&
      Number.isFinite(cfg.expectedProfitHoldingMs) &&
      cfg.expectedProfitHoldingMs > 0
        ? cfg.expectedProfitHoldingMs
        : Math.max(
            finiteOr(cfg.minYieldExitAgeMs, 43_200_000),
            finiteOr(cfg.minRebalanceIntervalMs, 86_400_000),
          );
    const recentBins: number[] = [];
    for (let j = Math.max(0, tickIndex - 11); j <= tickIndex; j++) {
      recentBins.push(ticks[j]!.pool.activeBinId);
    }
    const empiricalTimeInRange = estimateEmpiricalTimeInRange({
      activeBinSeries: recentBins,
      halfWidthBins: effectiveHalfWidth,
      coldStartPrior: cfg.expectedProfitColdStartInRangePct,
    });
    return {
      dailyFeesUsd,
      holdingDays: holdingMs / 86_400_000,
      rangeHalfWidthBins: effectiveHalfWidth,
      volatilityStddev: computeBinVolatilityStddev(recentBins),
      timeInRangePct: empiricalTimeInRange.timeInRangePct,
      swapCostPct: cfg.taRoundTripSwapCostPct,
      harvestCostUsd: cfg.taRoundTripHarvestCostUsd,
      conversionCostPct: cfg.taConversionCostPct,
      txCostUsd: cfg.taRoundTripTxCostUsd,
      minNetUsd: cfg.expectedProfitMinNetUsd,
    };
  }

  function runReplayKernel(
    tick: HistoryTick,
    metrics: ReturnType<typeof strategy.computeMetrics>,
    replayPosition: ReturnType<typeof buildReplayPosition>,
    portfolioValueUsd: number,
    netDriftBins: number,
    tickIndex: number,
  ) {
    const taInputs = buildTaInputs(tickIndex, replayPosition);
    const yieldMature = buildYieldMature(taInputs.positionAgeMs);
    return evaluateReplayPool({
      poolAddress: tick.pool.address,
      activeBinId: tick.pool.activeBinId,
      metrics,
      position: replayPosition,
      openPositions: replayPosition ? [replayPosition] : [],
      portfolioValueUsd,
      recentPnlUsd: portfolioValueUsd - initialValue,
      trailingStopPct: cfg.trailingStopPct ?? 0.1,
      trailingStopConfirmCycles: cfg.trailingStopConfirmCycles ?? 2,
      trailingBreachCount,
      netDriftBins,
      momentumReferenceBins: cfg.momentumReferenceBins,
      momentumConfBoost: cfg.momentumConfBoost,
      minFeeIlRatio: cfg.minFeeIlRatio,
      weightedEntryScoreThreshold: cfg.weightedEntryScoreThreshold,
      maxNegativeDriftBins: cfg.maxNegativeDriftBins,
      minPoolTvlUsd: cfg.minPoolTvlUsd,
      // Cash = portfolio less the open position's deployed size (the driver
      // never debits size from portfolioValue — settlements move deltas —
      // so undeployed cash is derivable exactly).
      walletBalanceUsd: portfolioValueUsd - (hasPosition ? positionSizeUsd : 0),
      maxEntrySizeUsd: cfg.maxEntrySizeUsd,
      maxEntrySizePct: cfg.maxEntrySizePct,
      entrySizeFloorUsd: cfg.entrySizeFloorUsd,
      minEntrySizeUsd: cfg.minEntrySizeUsd,
      minEntrySizePct: cfg.minEntrySizePct,
      risk: {
        confidenceThreshold: cfg.confidenceThreshold ?? 0.65,
        maxRebalanceRangeBins: effectiveHalfWidth * 2,
        stopLossPct: 0.15,
        maxPerPoolAllocationPct: 0.4,
        maxPositionsPerPool: cfg.maxPositionsPerPool,
      },
      proposedSizeUsd: Math.min(portfolioValueUsd * 0.2, 2_000),
      ilProtectionEnabled: cfg.ilProtectionEnabled ?? true,
      ilDominanceExitFactor: cfg.ilDominanceExitFactor ?? 2,
      ilDominanceMinUsd: cfg.ilDominanceMinUsd ?? 5,
      taCloses: taInputs.taCloses,
      positionAgeMs: taInputs.positionAgeMs,
      taPolicy: taInputs.taPolicy,
      hotWindow:
        hotCfg === null ? undefined : { config: hotCfg, halted: isHotHalted(tick.pool.timestamp) },
      // Lifetime debits the projection must carry: paid entry charge +
      // prior rebalance debits (settlement-aligned projection, BR8 review).
      taRebalanceCostsUsd: positionEntryCostUsd + positionRebalanceCostsUsd,
      taProjectionCloseCostUsd: taInputs.taProjectionCloseCostUsd,
      yieldEntryAprPct: entryAprPct,
      yieldMature,
      volumeAuthThreshold: cfg.volumeAuthThreshold,
      yieldRegressionPct: cfg.yieldRegressionPct,
      holdBiasEnabled: cfg.holdBiasEnabled,
      expectedProfit: buildExpectedProfitInputs(tick, tickIndex),
    });
  }

  /**
   * Post-decision drift handling gate (AX-P): live Phase1/Phase2 skip hot
   * positions — the driver's economic rebalance / drift-exit artifacts must
   * not manage a hot hold either. (After a hot EXIT settles, recordExit reset
   * the mode; the drift path then no-ops on hasPosition=false + exitedThisTick.)
   */
  function applyPostDecisionDrift(
    tick: HistoryTick,
    tickIndex: number,
    feesThisTick: number,
    portfolioValueUsd: number,
  ): number {
    return isHotHeld()
      ? portfolioValueUsd
      : applyRebalanceDriftOrReenter(tick, tickIndex, feesThisTick, portfolioValueUsd);
  }

  /**
   * Tick preamble (AX-P + pre-filter): a flat qualifying hot entry is booked
   * here and the normal path skipped this tick (live lane ownership — hot
   * ENTER suppresses the normal slot; held hot keeps the quality record
   * alive so pre-filter failure never suppresses hot exits). Returns true
   * when the tick is fully handled/skipped.
   */
  function skipTickForHotEnterOrPrefilter(
    tick: HistoryTick,
    metrics: ReturnType<typeof strategy.computeMetrics>,
    auth: ReturnType<typeof strategy.checkVolumeAuthenticity>,
  ): boolean {
    const hotResult = tryHotWindowEnter(tick, portfolioValue);
    if (hotResult !== null) {
      if (hotResult.kind === "entered") {
        portfolioValue = hotResult.portfolioValueUsd;
        previousTvl = tick.pool.tvlUsd;
        appendTickReturn(strategyReturns, prevPortfolioValue, portfolioValue);
        prevPortfolioValue = portfolioValue;
      } else {
        skipTick(tick);
      }
      return true;
    }
    const rejectionTag = evaluateTickPreFilter(tick, metrics, auth);
    const effectiveRejection = hasPosition && isHotHeld() ? null : rejectionTag;
    return handlePrefilterRejection(tick, effectiveRejection);
  }

  for (let i = 0; i < ticks.length; i++) {
    exitedThisTick = false;
    const tick = ticks[i]!;
    while (
      driftWindowAnchorIdx < i &&
      ticks[driftWindowAnchorIdx]!.pool.timestamp < tick.pool.timestamp - DRIFT_WINDOW_MS
    ) {
      driftWindowAnchorIdx++;
    }
    // snapshotPriceDrift reads only element [0] (the window anchor), so
    // pass the anchor alone — O(1) per tick instead of O(window).
    const anchorTick = ticks[driftWindowAnchorIdx];
    const driftSnapshots = [
      { currentPrice: anchorTick!.pool.currentPrice, timestamp: anchorTick!.pool.timestamp },
    ];
    const previousTick = i > 0 ? ticks[i - 1]! : undefined;
    const metrics = strategy.computeMetrics(
      tick.pool,
      tick.binArray,
      previousTvl,
      snapshotPriceDrift(
        driftSnapshots,
        previousTick
          ? { currentPrice: previousTick.pool.currentPrice, timestamp: previousTick.pool.timestamp }
          : undefined,
      ),
    );
    // Match computeMetrics' wiring so this standalone auth score stays consistent
    // with metrics.volumeAuthenticity: fees are measured only under the Data API.
    const auth = strategy.checkVolumeAuthenticity(tick.pool, tick.pool.statsSource === "datapi");

    if (skipTickForHotEnterOrPrefilter(tick, metrics, auth)) continue;

    const inRange = isBinInRange(tick.pool.activeBinId, currentLowerBinId, currentUpperBinId);
    // Live order (refreshPositionValue): ratchet the EQUITY peak on the
    // PRE-accrual equity first, THEN accrue this tick's paper fees. Ratcheting
    // post-accrual would record fee-driven peaks live never records and could
    // fire the trailing stop on a later dip live would have held.
    const preAccrualPosition = buildReplayPosition(tick, inRange);
    ratchetPeakPreAccrual(preAccrualPosition);
    const feesThisTick = accrueFees(i, inRange);
    const replayPosition = withAccruedFees(preAccrualPosition);
    // Net drift over the trailing ≤12-tick active-bin ring (live binHistory
    // cap = max(volatilityLookback 12, recovery 10, 2) — ticks are the ring).
    const driftRingStartIdx = Math.max(0, i - 11);
    const netDriftBins = tick.pool.activeBinId - ticks[driftRingStartIdx]!.pool.activeBinId;
    const replay = runReplayKernel(tick, metrics, replayPosition, portfolioValue, netDriftBins, i);
    trailingBreachCount = replay.trailingBreachCount;
    if (!replay.riskApproved) {
      recordRejection(replay.rejectTag ?? "[risk-gate]");
      skipTick(tick);
      continue;
    }
    portfolioValue = applyReplayDecision(replay, replayPosition, tick, i, portfolioValue);

    portfolioValue = applyPostDecisionDrift(tick, i, feesThisTick, portfolioValue);

    previousTvl = tick.pool.tvlUsd;
    appendTickReturn(strategyReturns, prevPortfolioValue, portfolioValue);
    prevPortfolioValue = portfolioValue;
  }

  // Replay decision application: ENTER opens the position (paying the entry
  // cost), EXIT realizes it (the IL-dominance exit ALSO realizes the IL it
  // capped — mirroring the live engine, where closing an out-of-range
  // position converts its IL into a realized loss), HOLD books nothing (the
  // peak ratchet already happened pre-kernel).
  function applyReplayDecision(
    replay: ReturnType<typeof runReplayKernel>,
    replayPosition: ReturnType<typeof buildReplayPosition>,
    tick: HistoryTick,
    tickIndex: number,
    portfolioValueUsd: number,
  ): number {
    let value = portfolioValueUsd;
    if (replay.decision.action === "ENTER") {
      hasPosition = true;
      positionMode = "normal";
      positionSizeUsd = replay.adjustedSizeUsd;
      positionPeakUsd = positionSizeUsd;
      trailingBreachCount = 0;
      // Re-center the range on ENTER (live recommendBinRange at the active
      // bin): the range was initialized once at tick 0, so without this a
      // re-entry days later was marked/accrued against a stale range around
      // an old price — instant-OOR or wrong-shape IL arbitrarily far from live.
      currentLowerBinId = tick.pool.activeBinId - effectiveHalfWidth;
      currentUpperBinId = tick.pool.activeBinId + effectiveHalfWidth;
      const entryCostUsd = executionCostUsd(positionSizeUsd, cfg.entryCostBps);
      positionEntryCostUsd = entryCostUsd;
      entryAprPct = captureEntryAprPct(tick);
      value -= entryCostUsd;
      admitted++;
      enterAttempts++;
      entryTimestamp = tick.pool.timestamp;
      entryDepositedUsd = positionSizeUsd + entryCostUsd;
      positionFeesUsd = 0;
      positionRebalanceCostsUsd = 0;
      referencePrice = tick.pool.currentPrice;
      referenceBinId = tick.pool.activeBinId;
      return value;
    }
    if (replay.decision.action === "EXIT") {
      // The IL-dominance exit fires EARLIER than the trail stop, so it caps
      // the unbounded OOR bleed instead of waiting for a drawn-down breach.
      // (Exit-kind census tags derive from the reasoning in exitReasonTag.)
      const exitNotionalUsd = resolveExitNotional(replayPosition?.currentValueUsd, positionSizeUsd);
      const exitCostUsd = resolveCloseCostUsd({
        positionSizeUsd,
        exitNotionalUsd,
        grossFeesUsd: positionFeesUsd,
        tickTimestampMs: tick.pool.timestamp,
      });
      // Settle the position at its exit value on EVERY exit kind: the
      // portfolio was never marked down during the hold (fees accrue in,
      // price moves don't), so the full (exitNotional − size) delta — token
      // depreciation AND IL — must land here. Previously only IL-dominance
      // exits deducted anything (and only the IL slice), so trailing-stop
      // sweeps reported stop exits as free.
      const ilUsd =
        replayPosition !== undefined
          ? Math.max(0, replayPosition.hodlValueUsd - replayPosition.currentValueUsd)
          : 0;
      totalIl += ilUsd;
      // AX-P: feed the hot daily-loss halt ledger (live sums closed hot rows).
      if (isHotHeld()) {
        bookHotRealized(
          tick.pool.timestamp,
          exitNotionalUsd + positionFeesUsd - exitCostUsd - entryDepositedUsd,
        );
      }
      value += exitNotionalUsd - positionSizeUsd - exitCostUsd;
      recordExit(
        exitReasonTag(replay.decision.reasoning),
        tickIndex,
        exitNotionalUsd + positionFeesUsd - exitCostUsd,
      );
      exitedThisTick = true;
      hasPosition = false;
      positionSizeUsd = 0;
      positionPeakUsd = 0;
      trailingBreachCount = 0;
      return value;
    }
    // HOLD: peak already ratcheted pre-kernel on pre-accrual equity (live
    // refreshPositionValue order) — nothing left to bookkeep here.
    return value;
  }

  /**
   * Economic rebalance execution (extracted for BR9 complexity): realize
   * IL + swap cost when expected fees ahead cover them.
   */
  function applyEconomicRebalance(
    tick: HistoryTick,
    tickIndex: number,
    feesThisTick: number,
    value: number,
  ): number {
    let nextValue = value;
    // Real IL vs the HODL benchmark. The position is a concentrated DLMM
    // range: IL = V_HODL − V_LP, which grows UNBOUNDED once price exits the
    // range (LP stuck in one token while HODL keeps appreciating).
    const val = clmmPositionValue({
      sizeUsd: positionSizeUsd,
      anchorPrice: referencePrice,
      anchorBinId: referenceBinId,
      currentPrice: tick.pool.currentPrice,
      lowerBinId: currentLowerBinId,
      upperBinId: currentUpperBinId,
      binStep: tick.pool.binStep,
    });
    const ilCost = Math.max(0, val.hodlValueUsd - val.lpValueUsd);
    const swapCost = value * 0.0005;
    const totalCost = ilCost + swapCost;
    const expectedFeesAhead = feesThisTick * cfg.minHoldTicks * 0.7;
    const netBenefit = expectedFeesAhead - totalCost;

    if (netBenefit > cfg.minNetBenefitUsd) {
      rebalances++;
      totalIl += totalCost;
      nextValue -= totalCost;
      positionRebalanceCostsUsd += totalCost;
      currentLowerBinId = tick.pool.activeBinId - effectiveHalfWidth;
      currentUpperBinId = tick.pool.activeBinId + effectiveHalfWidth;
      referencePrice = tick.pool.currentPrice;
      referenceBinId = tick.pool.activeBinId;
      lastRebalanceTick = tickIndex;
      // No lookahead win labeling: the old code peeked at future ticks'
      // fees to count rebalance "wins", contaminating the ranking
      // tiebreak with hindsight. winRate stays 0 (inert tiebreak);
      // exit quality is reported via Exit WR from realized outcomes.
    }
    return nextValue;
  }

  // Post-decision drift handling: economic rebalance (IL + swap cost vs
  // expected fees), drift exit, or automatic re-entry on a calm pool.
  function applyRebalanceDriftOrReenter(
    tick: HistoryTick,
    tickIndex: number,
    feesThisTick: number,
    portfolioValueUsd: number,
  ): number {
    let value = portfolioValueUsd;
    const positionCenter = (currentLowerBinId + currentUpperBinId) / 2;
    const positionHalfWidth = positionHalfWidthOf(currentLowerBinId, currentUpperBinId);
    const binDrift = Math.abs(tick.pool.activeBinId - positionCenter) / positionHalfWidth;

    if (
      shouldRebalancePosition(
        hasPosition,
        rebalances,
        cfg.maxRebalances,
        tickIndex,
        lastRebalanceTick,
        cfg.minHoldTicks,
        binDrift,
        cfg.driftThreshold,
      )
    ) {
      return applyEconomicRebalance(tick, tickIndex, feesThisTick, value);
    }
    if (shouldExitOnDrift(binDrift, hasPosition)) {
      // Drift exit realizes the same range-aware IL vs HODL, plus a small exit
      // cost — apply it BEFORE classifying the win so an at-cost exit never
      // records as a win.
      const val = clmmPositionValue({
        sizeUsd: positionSizeUsd,
        anchorPrice: referencePrice,
        anchorBinId: referenceBinId,
        currentPrice: tick.pool.currentPrice,
        lowerBinId: currentLowerBinId,
        upperBinId: currentUpperBinId,
        binStep: tick.pool.binStep,
      });
      const driftIlUsd = Math.max(0, val.hodlValueUsd - val.lpValueUsd);
      const driftExitNotionalUsd = hasPosition ? markPositionValue(tick) : positionSizeUsd;
      const configuredExitCostUsd = resolveCloseCostUsd({
        positionSizeUsd,
        exitNotionalUsd: driftExitNotionalUsd,
        grossFeesUsd: positionFeesUsd,
        tickTimestampMs: tick.pool.timestamp,
      });
      // The invented 5bp-of-portfolio drift charge applies only on the
      // legacy explicit-bps path; modeled close costs replace it by default.
      const existingDriftExitCostUsd =
        cfg.exitCostBps === undefined && cfg.fixedActionCostUsd === undefined ? 0 : value * 0.0005;
      const driftExitRealizedUsd =
        driftExitNotionalUsd + positionFeesUsd - existingDriftExitCostUsd - configuredExitCostUsd;
      totalIl += driftIlUsd;
      // Settle at exit value like the EXIT branch: the full
      // (notional − size) delta lands here, IL is reporting-only — deducting
      // IL alone (the old code) left token depreciation unbooked.
      value +=
        driftExitNotionalUsd - positionSizeUsd - existingDriftExitCostUsd - configuredExitCostUsd;
      recordExit("drift", tickIndex, driftExitRealizedUsd);
      hasPosition = false;
      positionSizeUsd = 0;
      positionPeakUsd = 0;
      trailingBreachCount = 0;
      return value;
    }
    if (shouldReenterAfterDrift(hasPosition, binDrift) && !exitedThisTick) {
      hasPosition = true;
      positionMode = "normal";
      // Census: a drift re-entry is a real entry (the old code opened it
      // uncounted, under-reporting Admits when it fired).
      admitted++;
      enterAttempts++;
      // Same proposed size the replay ENTER path uses, so position value and
      // fee accrual stay consistent after an automatic re-entry.
      positionSizeUsd = Math.min(value * 0.2, 2_000);
      positionPeakUsd = positionSizeUsd;
      trailingBreachCount = 0;
      currentLowerBinId = tick.pool.activeBinId - effectiveHalfWidth;
      currentUpperBinId = tick.pool.activeBinId + effectiveHalfWidth;
      lastRebalanceTick = tickIndex;
      // ponytail: unreachable while the replay ENTER admits every no-position
      // tick, but keep the census hold-trackers correct if that ever changes.
      entryTimestamp = tick.pool.timestamp;
      const entryCostUsd = executionCostUsd(positionSizeUsd, cfg.entryCostBps);
      positionEntryCostUsd = entryCostUsd;
      entryAprPct = captureEntryAprPct(tick);
      value -= entryCostUsd;
      entryDepositedUsd = positionSizeUsd + entryCostUsd;
      positionFeesUsd = 0;
      positionRebalanceCostsUsd = 0;
      referencePrice = tick.pool.currentPrice;
      referenceBinId = tick.pool.activeBinId;
    }
    return value;
  }

  const sharpe = computeSharpeRatio(strategyReturns, ticksPerYear);

  const { winrateByExitReason, avgHoldHoursByExitReason } = summarizeExitStats(
    exitCounts,
    exitWins,
    exitHoldHours,
  );
  const totalExits = Object.values(exitCounts).reduce((sum, n) => sum + n, 0);

  return {
    poolAddress: ticks[0]!.pool.address,
    startDate: ticks[0]!.pool.timestamp,
    endDate: ticks[ticks.length - 1]!.pool.timestamp,
    initialValueUsd: initialValue,
    finalValueUsd: portfolioValue,
    totalFeesUsd: totalFees,
    totalIlUsd: totalIl,
    netPnlUsd: portfolioValue - initialValue,
    totalRebalances: rebalances,
    // Realized-exit win rate (no lookahead): share of closed positions whose
    // realized value covered their deposited basis incl. entry cost.
    winRate:
      totalExits > 0 ? Object.values(exitWins).reduce((sum, n) => sum + n, 0) / totalExits : 0,
    sharpeRatio: sharpe,
    enterAttempts,
    admitted,
    rejectionsByReason: rejections,
    exitsByReason: exitCounts,
    winrateByExitReason,
    avgHoldHoursByExitReason,
    passiveBenchmarks: computePassiveBenchmarks(ticks, cfg),
  };
}

/** Fee-window map from a v30 snapshot; null when no window was captured
 *  (consumers keep their unassessable fallback, never a fabricated zero).
 *  ALL windows the Data API supplies (30m/1h/2h/4h/12h/24h) — stable-fee
 *  assessment takes the min across every usable window, so persisting a
 *  subset would change replay gate outcomes vs live. */
function snapshotFeeYieldWindows(s: PoolSnapshot) {
  const windows: Record<string, number> = {};
  if (s.feeTvlRatio30m != null) windows["30m"] = s.feeTvlRatio30m;
  if (s.feeTvlRatio1h != null) windows["1h"] = s.feeTvlRatio1h;
  if (s.feeTvlRatio2h != null) windows["2h"] = s.feeTvlRatio2h;
  if (s.feeTvlRatio4h != null) windows["4h"] = s.feeTvlRatio4h;
  if (s.feeTvlRatio12h != null) windows["12h"] = s.feeTvlRatio12h;
  if (s.feeTvlRatio24h != null) windows["24h"] = s.feeTvlRatio24h;
  return Object.keys(windows).length > 0 ? windows : undefined;
}

/** Tick bin array with the v30 capture scalars restored (routine snapshots
 *  store bins:[] — without this, replay utilization derives 0-known and
 *  misclassifies pools live admitted). */
function snapshotBinArray(s: PoolSnapshot): BinArray {
  const binArray: BinArray = { ...s.binArray };
  if (s.binUtilization != null) binArray.binUtilizationOverride = s.binUtilization;
  if (s.reservesKnown != null) binArray.reservesKnown = s.reservesKnown;
  return binArray;
}

export function snapshotsToTicks(snaps: ReadonlyArray<PoolSnapshot>): HistoryTick[] {
  return snaps.map((s) => {
    const feeYieldWindows = snapshotFeeYieldWindows(s);
    const pool: PoolState = {
      address: s.poolAddress,
      tokenX: s.tokenXMint ?? "",
      tokenY: s.tokenYMint ?? "",
      tokenXSymbol: s.tokenXSymbol,
      tokenYSymbol: s.tokenYSymbol,
      tvlUsd: s.tvlUsd,
      volume24hUsd: s.volume24hUsd,
      fees24hUsd: s.fees24hUsd,
      apr: s.apr,
      activeBinId: s.activeBinId,
      binStep: s.binStep,
      currentPrice: s.currentPrice,
      timestamp: s.timestamp,
      // Restore the persisted provenance so replay keeps the live trust model: a
      // datapi snapshot replays gate-on, a source-less legacy row replays as the
      // conservative "heuristic" (gate off). Never leave the tick undefined.
      statsSource: s.statsSource ?? "heuristic",
      hasFarm: s.hasFarm ?? null,
      farmAprPct: s.farmAprPct ?? null,
      baseFeePct: s.baseFeePct ?? null,
      feeYieldWindows,
    };
    return { pool, binArray: snapshotBinArray(s) };
  });
}

/** Owner type for one named sweep configuration. */
interface NamedBacktestConfig {
  readonly name: string;
  readonly cfg: BacktestConfig;
}

/** Static replay-limitation banner (source-independent half). */
function logReplayLimitations(): void {
  log.warn("═══════════════════════════════════════════════════════════════");
  log.warn("  BACKTEST LIMITATIONS — read before interpreting results");
  log.warn("═══════════════════════════════════════════════════════════════");
  log.warn("  • Replay and synthetic ticks use time-varying TVL values.");
  log.warn("    Synthetic TVL is only a quasi-constant random walk; it is not a");
  log.warn("    realistic liquidity-drain model. Replay reflects captured TVL.");
  log.warn("  • Replay uses the shared risk kernel for ENTER sizing, confidence,");
  log.warn("    allocation, and trailing-stop EXIT decisions.");
  log.warn("    Live-only effects remain unavailable: memory retrieval/persistence,");
  log.warn("    agent proposals, gas/recovery gates, and on-chain execution.");
  log.warn("  • Each pool runs independently with $10K. Total PnL is the");
  log.warn("    sum of 6 independent portfolios ($60K deployed, not $10K).");
  log.warn("  • Rotation exits are NOT modeled (AX-P): live rotation compares");
  log.warn("    NET APR across held positions portfolio-wide and frees a slot");
  log.warn("    for another pool — no cross-pool state exists in this per-pool");
  log.warn("    driver to compare or free. See docs/replay-calibration.md.");
  log.warn("  • Hot-window lane and evolved thresholds are opt-in inputs");
  log.warn("    (--hot-window; DB evolved metadata on the replay source).");
}

/** Synthetic-source half of the banner; silent for replay runs. */
function logSyntheticLimitations(
  source: "synthetic" | "replay",
  seeds: ReadonlyArray<number> | undefined,
  seed: number | undefined,
): void {
  if (source !== "synthetic") return;
  log.warn("  • Synthetic TVL is quasi-constant (tvl *= 1±1% per tick) and");
  log.warn("    synthetic bins use random liquiditySupply so binUtil=1.0 always.");
  log.warn("    The binUtil gate never rejects; TVL-dependent gates see no real");
  log.warn("    drain. Results are a LOWER-BOUND STRESS TEST only — not a");
  log.warn("    realistic PnL / Sharpe / win-rate estimate.");
  if (seeds !== undefined) {
    log.warn(
      `    Synthetic randomness is deterministic across ${seeds.length} seeds: ${seeds.join(",")}.`,
    );
  } else if (seed === undefined) {
    log.warn("    Synthetic randomness is unseeded and therefore non-reproducible.");
  } else {
    log.warn(`    Synthetic randomness is deterministic with seed ${seed}.`);
  }
  log.warn("    See generateMockHistory comment for the synthetic model.");
}

function costOrZero(value: number | undefined): number {
  return value != null && Number.isFinite(value) && value > 0 ? value : 0;
}

/** Execution-cost line of the banner. */
function logExecutionCostWarning(
  entryCostBps: number | undefined,
  exitCostBps: number | undefined,
  fixedActionCostUsd: number | undefined,
): void {
  if (entryCostBps === undefined && exitCostBps === undefined && fixedActionCostUsd === undefined) {
    log.warn(
      "  • Execution costs: modeled paper close costs by default " +
        "(pass --exit-cost-bps/--fixed-action-cost-usd for explicit bps).",
    );
    return;
  }
  const entry = costOrZero(entryCostBps);
  const exit = costOrZero(exitCostBps);
  const fixed = costOrZero(fixedActionCostUsd);
  if (entry > 0 || exit > 0 || fixed > 0) {
    log.warn(
      `  • Execution costs: entry=${entry}bps, exit=${exit}bps, ` +
        `fixed=${fixed.toFixed(2)} USD/action.`,
    );
  }
}

/** Fee-dilution line of the banner; silent when the model is off. */
function logFeeDilutionWarning(feeShareDilutionRefWidth: number | undefined): void {
  if (feeShareDilutionRefWidth !== undefined && feeShareDilutionRefWidth > 0) {
    log.warn(
      `  • Fee-share dilution enabled with reference width ${feeShareDilutionRefWidth} bins.`,
    );
  }
}

/** One sweep config plus the run's execution-cost overrides. */
function withBacktestExecutionCosts(
  cfg: BacktestConfig,
  entryCostBps: number | undefined,
  exitCostBps: number | undefined,
  fixedActionCostUsd: number | undefined,
  feeShareDilutionRefWidth: number | undefined,
  trailingStopPct?: number,
  trailingStopConfirmCycles?: number,
): BacktestConfig {
  const out: BacktestConfig = { ...cfg, entryCostBps, exitCostBps, fixedActionCostUsd };
  if (feeShareDilutionRefWidth !== undefined) {
    out.feeShareDilutionRefWidth = feeShareDilutionRefWidth;
  }
  if (trailingStopPct !== undefined) {
    out.trailingStopPct = trailingStopPct;
  }
  if (trailingStopConfirmCycles !== undefined) {
    out.trailingStopConfirmCycles = trailingStopConfirmCycles;
  }
  return out;
}

/** The four sweep configurations with the run's execution costs applied. */
function buildBacktestConfigs(
  tolerateEmptyBins: boolean,
  entryCostBps: number | undefined,
  exitCostBps: number | undefined,
  fixedActionCostUsd: number | undefined,
  feeShareDilutionRefWidth: number | undefined,
  trailingStopPct?: number,
  trailingStopConfirmCycles?: number,
): ReadonlyArray<NamedBacktestConfig> {
  const base: ReadonlyArray<NamedBacktestConfig> = [
    {
      name: "C1-conservative",
      cfg: {
        halfWidth: 100,
        driftThreshold: 0.75,
        minHoldTicks: 144,
        minNetBenefitUsd: 15,
        maxRebalances: 20,
        maxPositionsPerPool: 2,
        backtestTolerateEmptyBins: tolerateEmptyBins,
      },
    },
    {
      name: "C2-balanced",
      cfg: {
        halfWidth: 80,
        driftThreshold: 0.65,
        minHoldTicks: 72,
        minNetBenefitUsd: 10,
        maxRebalances: 30,
        maxPositionsPerPool: 2,
        backtestTolerateEmptyBins: tolerateEmptyBins,
      },
    },
    {
      name: "C3-aggressive",
      cfg: {
        halfWidth: 60,
        driftThreshold: 0.55,
        minHoldTicks: 36,
        minNetBenefitUsd: 5,
        maxRebalances: 50,
        maxPositionsPerPool: 2,
        backtestTolerateEmptyBins: tolerateEmptyBins,
      },
    },
    {
      name: "C4-wide-patient",
      cfg: {
        halfWidth: 100,
        driftThreshold: 0.8,
        minHoldTicks: 288,
        minNetBenefitUsd: 25,
        maxRebalances: 10,
        maxPositionsPerPool: 2,
        backtestTolerateEmptyBins: tolerateEmptyBins,
      },
    },
  ];
  return base.map(({ name, cfg }) => ({
    name,
    cfg: withBacktestExecutionCosts(
      cfg,
      entryCostBps,
      exitCostBps,
      fixedActionCostUsd,
      feeShareDilutionRefWidth,
      trailingStopPct,
      trailingStopConfirmCycles,
    ),
  }));
}

/** Deterministic randomness for one synthetic run: PRNG plus time anchor. */
function resolveSyntheticRandomness(seed: number | undefined): readonly [() => number, number] {
  if (seed === undefined) return [Math.random, Date.now()];
  return [createSeededRandom(seed), Date.UTC(2020, 0, 1)];
}

/** Multi-seed robustness sweep for one pool (synthetic source only). */
function runSeededSweep(
  poolAddress: string,
  days: number,
  seeds: ReadonlyArray<number>,
  configs: ReadonlyArray<NamedBacktestConfig>,
): void {
  const endMs = Date.UTC(2020, 0, 1);
  const seededResults = seeds.flatMap((seed) => {
    const ticks = generateMockHistory(poolAddress, days, 100_000, createSeededRandom(seed), endMs);
    return configs.map(({ name, cfg }) => {
      // Synthetic fixtures accrue their modeled fees by design (see
      // accrueUnmeasuredFees) — parity rules apply to replay ticks only.
      const result = runBacktestFromTicks(ticks, { ...cfg, accrueUnmeasuredFees: true });
      return { name, seed, result, passiveBenchmarks: result.passiveBenchmarks };
    });
  });
  const aggregates = aggregateBacktestResults(seededResults);
  const table = aggregates.map((summary) => ({
    Config: summary.name,
    Seeds: summary.seedCount,
    "Mean Net PnL": `$${summary.meanNetPnlUsd.toFixed(0)}`,
    "Net PnL σ": `$${summary.netPnlStdDevUsd.toFixed(0)}`,
    "Net PnL Range": `$${summary.minNetPnlUsd.toFixed(0)}..$${summary.maxNetPnlUsd.toFixed(0)}`,
    "Mean Win %": `${(summary.meanWinRate * 100).toFixed(0)}%`,
    "Win % σ": `${(summary.winRateStdDev * 100).toFixed(1)}pp`,
    "Win % Range": `${(summary.minWinRate * 100).toFixed(0)}..${(summary.maxWinRate * 100).toFixed(0)}%`,
    Profitable: `${summary.profitableRuns}/${summary.seedCount}`,
  }));
  log.info(`Synthetic robustness sweep: ${JSON.stringify(table)}`);
}

/** Ticks for one pool: synthetic strip or DB replay (null = no snapshots). */
async function loadBacktestTicks(
  poolAddress: string,
  source: "synthetic" | "replay",
  days: number,
  dbPath: string,
  seed: number | undefined,
): Promise<HistoryTick[] | null> {
  if (source === "synthetic") {
    const [random, endMs] = resolveSyntheticRandomness(seed);
    const ticks = generateMockHistory(poolAddress, days, 100_000, random, endMs);
    if (seed !== undefined) {
      log.info(`  synthetic seed=${seed}`);
    }
    return ticks;
  }
  const snaps = await loadSnapshots(dbPath, poolAddress, Date.now(), days);
  if (snaps.length === 0) {
    log.info(
      `  no snapshots for ${poolAddress} in last ${days}d (db=${dbPath}). ` +
        `Did you run the agent with ENABLE_SNAPSHOT_CAPTURE=true?`,
    );
    return null;
  }
  const ticks = snapshotsToTicks(snaps);
  log.info(`  loaded ${snaps.length} snapshots from ${dbPath}`);
  return ticks;
}

/** Full sweep for one pool: load ticks, run every config, log the table. */
async function processBacktestPool(
  poolAddress: string,
  source: "synthetic" | "replay",
  days: number,
  dbPath: string,
  seeds: ReadonlyArray<number> | undefined,
  seed: number | undefined,
  configs: ReadonlyArray<NamedBacktestConfig>,
): Promise<void> {
  log.info(`\n=== Pool: ${poolAddress} (source=${source}, days=${days}) ===\n`);
  if (source === "synthetic" && seeds !== undefined) {
    runSeededSweep(poolAddress, days, seeds, configs);
    return;
  }
  const ticks = await loadBacktestTicks(poolAddress, source, days, dbPath, seed);
  if (ticks === null) return;
  const results = configs.map(({ name, cfg }) => {
    const result = runBacktestFromTicks(
      ticks,
      source === "synthetic" ? { ...cfg, accrueUnmeasuredFees: true } : cfg,
    );
    return { name, result, passiveBenchmarks: result.passiveBenchmarks };
  });
  const table = results.map(({ name, result: r }) => ({
    Config: name,
    "Net PnL": `$${r.netPnlUsd.toFixed(0)}`,
    Fees: `$${r.totalFeesUsd.toFixed(0)}`,
    IL: `$${r.totalIlUsd.toFixed(0)}`,
    Rebal: r.totalRebalances,
    "Win %": `${(r.winRate * 100).toFixed(0)}%`,
    Sharpe: r.sharpeRatio.toFixed(2),
    Admits: `${r.admitted ?? 0}/${r.enterAttempts ?? 0}`,
    Rejects: summarizeCounts(r.rejectionsByReason),
    "Exit WR": summarizeCounts(r.winrateByExitReason, (v) => `${(v * 100).toFixed(0)}%`),
    "Hold(h)": summarizeCounts(r.avgHoldHoursByExitReason, (v) => v.toFixed(1)),
  }));
  log.info(`Results table: ${JSON.stringify(table)}`);
  const [best] = rankBacktestResults(results);
  if (!best) throw new Error(`No backtest result for ${poolAddress}`);
  log.info("Best config", {
    pool: poolAddress,
    config: best.name,
    netPnlUsd: best.result.netPnlUsd.toFixed(2),
    winRate: (best.result.winRate * 100).toFixed(1) + "%",
    rebalances: best.result.totalRebalances,
  });
  log.info(`  Best: ${best.name} (net=$${best.result.netPnlUsd.toFixed(0)})`);
}

// ─── Main ────────────────────────────────────────────────────────────────────

async function runBacktest(argv: ReadonlyArray<string>): Promise<void> {
  const args = parseArgs(argv);

  logReplayLimitations();
  logSyntheticLimitations(args.source, args.seeds, args.seed);
  log.warn("  • clmmPositionValue marks price movement and token depreciation");
  log.warn("    through the range-aware LP/HODL valuation. It does not model");
  log.warn("    live-only execution effects such as slippage, gas, or oracle");
  log.warn("    outages; those remain outside this replay.");
  logExecutionCostWarning(args.entryCostBps, args.exitCostBps, args.fixedActionCostUsd);
  logFeeDilutionWarning(args.feeShareDilutionRefWidth);
  log.warn("═══════════════════════════════════════════════════════════════");

  // Mirror the live config-service default (BACKTEST_TOLERATE_EMPTY_BINS,
  // default true) so `bun run backtest` admits empty-bin snapshots exactly
  // like the agent's replay does.
  const tolerateEmptyBins = process.env.BACKTEST_TOLERATE_EMPTY_BINS !== "false";
  let configs = buildBacktestConfigs(
    tolerateEmptyBins,
    args.entryCostBps,
    args.exitCostBps,
    args.fixedActionCostUsd,
    args.feeShareDilutionRefWidth,
    args.trailingStopPct,
    args.trailingStopConfirmCycles,
  );
  if (args.hotWindow !== undefined) {
    const hotWindowEnabled = args.hotWindow;
    configs = configs.map(({ name, cfg }) => ({
      name,
      cfg: { ...cfg, hotWindowEnabled },
    }));
  }
  // AX-P evolved thresholds: replay-source runs consume the DB's evolved
  // metadata (clamped like live) as cfg inputs, falling back to statics.
  if (args.source === "replay") {
    const evolved = await loadEvolvedReplayThresholds(args.dbPath);
    if (evolved !== null) {
      log.info("Replay thresholds source: evolved DB metadata", {
        dbPath: args.dbPath,
        minFeeIlRatio: evolved.minFeeIlRatio,
        volumeAuthThreshold: evolved.volumeAuthThreshold,
        minBinUtilization: evolved.minBinUtilization,
      });
      configs = configs.map(({ name, cfg }) => ({
        name,
        cfg: applyEvolvedThresholds(cfg, evolved),
      }));
    } else {
      log.info("Replay thresholds source: static defaults (no evolved thresholds in DB)", {
        dbPath: args.dbPath,
      });
    }
  }

  for (const pool of args.pools) {
    await processBacktestPool(
      pool,
      args.source,
      args.days,
      args.dbPath,
      args.seeds,
      args.seed,
      configs,
    );
  }
}

export { runBacktest };

const isDirectBacktestExecution =
  Boolean(globalThis.Bun) &&
  (Bun.main?.endsWith("ops/backtest.ts") || Bun.main?.endsWith("ops/backtest.js"));
if (isDirectBacktestExecution) {
  if (process.env.PRISM_ALLOW_DIRECT !== "true") {
    console.error("Error: Direct backtest execution is not allowed.");
    console.error('Use "prism backtest" instead.');
    process.exit(1);
  }
  runBacktest(process.argv.slice(2)).catch((err) => {
    log.error("Backtest failed", { error: err instanceof Error ? err.message : String(err) });
    process.exitCode = 1;
  });
}
