// Generates the Blood parity fixture table for the CLMM paper lane policy
// kernels (`native/blood/clmm_paper_kernels.blood`).
//
// Oracles:
// - `evaluateRaydiumPaperExit` in `engine/raydium-paper-service.ts`
// - `evaluateOrcaPaperExit` in `engine/orca-paper-service.ts`
// - `paperCloseCostsUsd` in `engine/fee-capture.ts`
// - `computeRealizedPnlUsd` in `engine/pnl.ts`
//
// Candidate admission (`raydium_candidate_admitted`, `orca_candidate_admitted`,
// `dlmm_pro_candidate_admitted`) is Blood primary (Phase 4 clmm-paper slice):
// their TS twins are retired. The `expected_admitted` values below are the
// frozen kernel spec, and the host projection helpers are imported from the
// venue modules so the fixture rows stay in lockstep with production shapes.
//
// Regenerate with: bun run scripts/blood/gen-clmm-paper-fixtures.ts

import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type {
  OrcaPoolObservation,
  RaydiumPoolObservation,
} from "../../engine/contracts/market-and-external.js";
import { paperCloseCostsUsd } from "../../engine/fee-capture.js";
import { projectDlmmProCandidateKernel } from "../../engine/dlmm-pro-paper-service.js";
import {
  DLMM_PRO_CANDIDATE_VECTORS,
  DLMM_PRO_MAX_HOLD_VECTORS,
} from "./clmm-paper-dlmm-pro-vectors.js";
import {
  evaluateOrcaPaperExit,
  projectOrcaPaperCandidateKernel,
  type OrcaPaperConfig,
} from "../../engine/orca-paper-service.js";
import {
  evaluateRaydiumPaperExit,
  projectRaydiumPaperCandidateKernel,
  type RaydiumPaperConfig,
} from "../../engine/raydium-paper-service.js";
import type { OrcaPaperPositionRecord, RaydiumPaperPositionRecord } from "../../engine/types.js";

const FIXTURE_PATH = join(
  fileURLToPath(new URL(".", import.meta.url)),
  "../../native/blood/fixtures/clmm-paper-cases.json",
);

const RAY_NOW = 2_000_000;
const ORCA_NOW = 2_000_000;

function finiteNonNegativeCents(value: number): number {
  return Number.isFinite(value) && value > 0 ? Math.round(value * 100) : 0;
}

function reasonCode(reason: string | null): number {
  return reason === null ? 0 : reason === "stop-loss" ? 1 : reason === "take-profit" ? 2 : 3;
}

function rayBase(overrides: Partial<RaydiumPoolObservation> = {}): RaydiumPoolObservation {
  return {
    protocol: "raydium",
    venue: "raydium-clmm",
    poolAddress: "raydium-fixture-pool",
    poolType: "standard",
    programId: "raydium-clmm-program",
    poolTypes: ["standard"],
    pairName: "RBLX/WSOL",
    tokenA: {
      mint: "raydium-fixture-mint-a",
      symbol: "RBLX",
      decimals: 6,
      name: "Fixture A",
      tokenProgram: null,
      tags: [],
    },
    tokenB: {
      mint: "raydium-fixture-mint-b",
      symbol: "WSOL",
      decimals: 9,
      name: "Wrapped SOL",
      tokenProgram: null,
      tags: [],
    },
    tvlUsd: 20_831.87,
    volume24hUsd: 25_000,
    fees24hUsd: 100,
    feeAprPct: 800,
    aprPct: null,
    rewardAprPct: null,
    feeRate: 0.0015,
    tradeFeeRate: 0.0015,
    protocolFeeRate: 0.0005,
    fundFeeRate: 0,
    tickSpacing: 60,
    configId: null,
    hasDynamicFee: false,
    feeOn: null,
    marketId: null,
    priceNative: 100,
    tokenAPriceUsd: 1,
    tokenBPriceUsd: 100,
    poolCreatedAtMs: null,
    poolAgeHours: 96,
    poolAgeSource: "dexscreener-pair-created-at",
    observedAt: Date.parse("2026-12-15T00:00:00Z"),
    statsSource: "raydium-api-v3",
    ...overrides,
  };
}

function orcaBase(overrides: Partial<OrcaPoolObservation> = {}): OrcaPoolObservation {
  return {
    protocol: "orca",
    venue: "orca-whirlpool",
    poolAddress: "orca-fixture-pool",
    pairName: "SOL/USDC",
    tokenX: { mint: "orca-fixture-x", symbol: "SOL", decimals: 9 },
    tokenY: { mint: "orca-fixture-y", symbol: "USDC", decimals: 6 },
    tvlUsd: 500_000,
    volume24hUsd: 100_000,
    fees24hUsd: 500,
    feeAprPct: 800,
    feeRatePpm: 400,
    tickSpacing: 4,
    currentTick: 0,
    sqrtPriceX64: "18446744073709551616",
    activeLiquidity: "253850031014081",
    adaptiveFee: false,
    hasWarning: false,
    warnings: [],
    priceNative: 100,
    tokenXPriceUsd: 1,
    tokenYPriceUsd: 100,
    poolCreatedAtMs: null,
    poolAgeHours: 96,
    observedAt: ORCA_NOW,
    statsSource: "orca-api-v2",
    ...overrides,
  };
}

const RAY_FLOORS: Pick<RaydiumPaperConfig, "minTvlUsd" | "minFeeAprPct" | "minPoolAgeHours"> = {
  minTvlUsd: 20_000,
  minFeeAprPct: 50,
  minPoolAgeHours: 24,
};
const ORCA_FLOORS: Pick<OrcaPaperConfig, "minTvlUsd" | "minFeeAprPct" | "minPoolAgeHours"> = {
  minTvlUsd: 20_000,
  minFeeAprPct: 50,
  minPoolAgeHours: 24,
};
const RAY_EXIT_CONFIG: Pick<RaydiumPaperConfig, "takeProfitPct" | "stopLossPct" | "maxHoldMs"> = {
  takeProfitPct: 0.1,
  stopLossPct: 0.15,
  maxHoldMs: 43_200_000,
};
const ORCA_EXIT_CONFIG: Pick<OrcaPaperConfig, "takeProfitPct" | "stopLossPct" | "maxHoldMs"> = {
  takeProfitPct: 0.1,
  stopLossPct: 0.15,
  maxHoldMs: 43_200_000,
};

const RAY_CANDIDATE_VECTORS: ReadonlyArray<readonly [string, RaydiumPoolObservation]> = [
  ["base", rayBase()],
  ["amm_v4", rayBase({ venue: "raydium-amm-v4" })],
  ["cpmm", rayBase({ venue: "raydium-cpmm" })],
  ["tvl_low", rayBase({ tvlUsd: 10_000 })],
  ["tvl_edge_low", rayBase({ tvlUsd: 19_999.99 })],
  ["tvl_edge_ok", rayBase({ tvlUsd: 20_000 })],
  ["apr_low", rayBase({ feeAprPct: 10 })],
  ["apr_edge_low", rayBase({ feeAprPct: 49.99 })],
  ["apr_edge_ok", rayBase({ feeAprPct: 50 })],
  ["apr_unknown", rayBase({ feeAprPct: null })],
  ["age_low", rayBase({ poolAgeHours: 1 })],
  ["age_edge_low", rayBase({ poolAgeHours: 23.99 })],
  ["age_edge_ok", rayBase({ poolAgeHours: 24 })],
  ["age_unknown", rayBase({ poolAgeHours: null })],
  ["volume_zero", rayBase({ volume24hUsd: 0 })],
  ["price_unknown", rayBase({ priceNative: null })],
  ["price_zero", rayBase({ priceNative: 0 })],
  ["tick_unknown", rayBase({ tickSpacing: null })],
  ["tick_zero", rayBase({ tickSpacing: 0 })],
  ["fee_rate_unknown", rayBase({ feeRate: null })],
  ["fee_rate_zero", rayBase({ feeRate: 0 })],
];

const ORCA_CANDIDATE_VECTORS: ReadonlyArray<readonly [string, OrcaPoolObservation]> = [
  ["base", orcaBase()],
  ["tick_fractional", orcaBase({ currentTick: 1.5 })],
  ["tvl_edge_low", orcaBase({ tvlUsd: 19_999.99 })],
  ["tvl_edge_ok", orcaBase({ tvlUsd: 20_000 })],
  ["apr_edge_low", orcaBase({ feeAprPct: 49.99 })],
  ["apr_unknown", orcaBase({ feeAprPct: null })],
  ["age_edge_low", orcaBase({ poolAgeHours: 23.99 })],
  ["age_unknown", orcaBase({ poolAgeHours: null })],
  ["volume_zero", orcaBase({ volume24hUsd: 0 })],
  ["price_unknown", orcaBase({ priceNative: null })],
  ["tick_unknown", orcaBase({ tickSpacing: null })],
  ["current_tick_unknown", orcaBase({ currentTick: null })],
  ["fee_rate_unknown", orcaBase({ feeRatePpm: null })],
  [
    "decimals_unknown",
    orcaBase({ tokenX: { mint: "orca-fixture-x", symbol: "SOL", decimals: null } }),
  ],
  ["liq_zero", orcaBase({ activeLiquidity: "0" })],
  ["warning", orcaBase({ hasWarning: true })],
  ["blocked", orcaBase({ warnings: ["orca-api-v2 reports blocked=true"] })],
];

function rayCandidateRow(name: string, observation: RaydiumPoolObservation) {
  const projection = projectRaydiumPaperCandidateKernel(observation, RAY_FLOORS);
  const admitted =
    projection.is_venue &&
    projection.price_pos &&
    projection.tick_pos &&
    projection.fee_rate_pos &&
    projection.volume_pos &&
    projection.fee_apr_known &&
    projection.age_known &&
    projection.tvl_floor <= projection.tvl &&
    projection.fee_apr_floor <= projection.fee_apr &&
    projection.age_floor <= projection.age;
  return { name, ...projection, expected_admitted: admitted };
}

// oxlint-disable-next-line complexity -- frozen admission conjunction over the projected row.
function orcaCandidateRow(name: string, observation: OrcaPoolObservation) {
  const projection = projectOrcaPaperCandidateKernel(observation, ORCA_FLOORS);
  const admitted =
    projection.is_venue &&
    projection.price_pos &&
    projection.tick_pos &&
    projection.tick_known &&
    projection.fee_rate_pos &&
    projection.decimals_known &&
    projection.liq_pos &&
    projection.safe &&
    projection.volume_pos &&
    projection.fee_apr_known &&
    projection.age_known &&
    projection.tvl_floor <= projection.tvl &&
    projection.fee_apr_floor <= projection.fee_apr &&
    projection.age_floor <= projection.age;
  return { name, ...projection, expected_admitted: admitted };
}

interface ExitVector {
  readonly name: string;
  readonly currentValueUsd: number;
  readonly cumulativeFeesUsd: number;
  readonly depositedUsd: number;
  readonly ageMs: number;
  readonly closed: boolean;
  readonly maxHoldMs: number;
}

const EXIT_VECTORS: ReadonlyArray<ExitVector> = [
  {
    name: "hold",
    currentValueUsd: 100,
    cumulativeFeesUsd: 0,
    depositedUsd: 100,
    ageMs: 1_000_000,
    closed: false,
    maxHoldMs: 43_200_000,
  },
  {
    name: "stop_loss",
    currentValueUsd: 80,
    cumulativeFeesUsd: 0,
    depositedUsd: 100,
    ageMs: 1_000_000,
    closed: false,
    maxHoldMs: 43_200_000,
  },
  {
    name: "stop_loss_boundary",
    currentValueUsd: 85,
    cumulativeFeesUsd: 0,
    depositedUsd: 100,
    ageMs: 1_000_000,
    closed: false,
    maxHoldMs: 43_200_000,
  },
  {
    name: "fees_clear_stop",
    currentValueUsd: 80,
    cumulativeFeesUsd: 10,
    depositedUsd: 100,
    ageMs: 1_000_000,
    closed: false,
    maxHoldMs: 43_200_000,
  },
  {
    name: "take_profit",
    currentValueUsd: 112,
    cumulativeFeesUsd: 2,
    depositedUsd: 100,
    ageMs: 1_000_000,
    closed: false,
    maxHoldMs: 43_200_000,
  },
  {
    name: "take_profit_boundary",
    currentValueUsd: 110,
    cumulativeFeesUsd: 0,
    depositedUsd: 100,
    ageMs: 1_000_000,
    closed: false,
    maxHoldMs: 43_200_000,
  },
  {
    name: "stop_beats_timebox",
    currentValueUsd: 80,
    cumulativeFeesUsd: 0,
    depositedUsd: 100,
    ageMs: 1_000_000,
    closed: false,
    maxHoldMs: 500_000,
  },
  {
    name: "tp_beats_timebox",
    currentValueUsd: 112,
    cumulativeFeesUsd: 0,
    depositedUsd: 100,
    ageMs: 1_000_000,
    closed: false,
    maxHoldMs: 500_000,
  },
  {
    name: "timebox",
    currentValueUsd: 100,
    cumulativeFeesUsd: 0,
    depositedUsd: 100,
    ageMs: 1_000_000,
    closed: false,
    maxHoldMs: 500_000,
  },
  {
    name: "timebox_with_fees",
    currentValueUsd: 100,
    cumulativeFeesUsd: 5,
    depositedUsd: 100,
    ageMs: 1_000_000,
    closed: false,
    maxHoldMs: 500_000,
  },
  {
    name: "closed",
    currentValueUsd: 10,
    cumulativeFeesUsd: 0,
    depositedUsd: 100,
    ageMs: 1_000_000,
    closed: true,
    maxHoldMs: 43_200_000,
  },
  {
    name: "zero_deposit",
    currentValueUsd: 0,
    cumulativeFeesUsd: 0,
    depositedUsd: 0,
    ageMs: 1_000_000,
    closed: false,
    maxHoldMs: 43_200_000,
  },
];

function rayPositionFor(v: ExitVector): RaydiumPaperPositionRecord {
  return {
    positionId: "raydium-paper-fixture",
    poolAddress: "raydium-fixture-pool",
    venue: "raydium-clmm",
    pairName: "RBLX/WSOL",
    tokenAMint: "raydium-fixture-mint-a",
    tokenASymbol: "RBLX",
    tokenADecimals: 6,
    tokenBMint: "raydium-fixture-mint-b",
    tokenBSymbol: "WSOL",
    tokenBDecimals: 9,
    entryPriceNative: 100,
    entryQuotePriceUsd: null,
    lowerPrice: 85,
    upperPrice: 115,
    depositedUsd: v.depositedUsd,
    currentValueUsd: v.currentValueUsd,
    cumulativeFeesUsd: v.cumulativeFeesUsd,
    entryFeeAprPct: 800,
    entryTvlUsd: 20_831.87,
    entryFeeRate: 0.0015,
    entryPoolAgeHours: 96,
    openedAt: RAY_NOW - v.ageMs,
    lastAccruedAt: RAY_NOW - v.ageMs,
    closedAt: v.closed ? RAY_NOW : null,
    closeReason: null,
    realizedPnlUsd: null,
  };
}

function orcaPositionFor(v: ExitVector): OrcaPaperPositionRecord {
  return {
    positionId: "orca-paper-fixture",
    poolAddress: "orca-fixture-pool",
    venue: "orca-whirlpool",
    pairName: "SOL/USDC",
    tokenXMint: "orca-fixture-x",
    tokenXSymbol: "SOL",
    tokenXDecimals: 9,
    tokenYMint: "orca-fixture-y",
    tokenYSymbol: "USDC",
    tokenYDecimals: 6,
    entryPriceNative: 100,
    entryQuotePriceUsd: null,
    entryTick: 0,
    lowerTick: null,
    upperTick: null,
    tickSpacing: 4,
    lowerPrice: 85,
    upperPrice: 115,
    depositedUsd: v.depositedUsd,
    currentValueUsd: v.currentValueUsd,
    cumulativeFeesUsd: v.cumulativeFeesUsd,
    entryFeeAprPct: 800,
    entryTvlUsd: 500_000,
    entryFeeRatePpm: 400,
    entryPoolAgeHours: 96,
    openedAt: ORCA_NOW - v.ageMs,
    lastAccruedAt: ORCA_NOW - v.ageMs,
    closedAt: v.closed ? ORCA_NOW : null,
    closeReason: null,
    realizedPnlUsd: null,
  };
}

function rayExitRows() {
  const exits = [];
  const realized = [];
  for (const v of EXIT_VECTORS) {
    const config = { ...RAY_EXIT_CONFIG, maxHoldMs: v.maxHoldMs };
    const result = evaluateRaydiumPaperExit(rayPositionFor(v), RAY_NOW, config);
    const valueC = finiteNonNegativeCents(v.currentValueUsd);
    const feesC = finiteNonNegativeCents(v.cumulativeFeesUsd);
    const depositC = finiteNonNegativeCents(v.depositedUsd);
    const closeC = result === null ? 0 : Math.round(result.closeCostsUsd * 100);
    exits.push({
      name: v.name,
      closed: v.closed,
      value_c: valueC,
      fees_c: feesC,
      equity_c: valueC + feesC,
      deposited_c: depositC,
      stop_bps: Math.round(config.stopLossPct * 10_000),
      tp_bps: Math.round(config.takeProfitPct * 10_000),
      age_ms: v.ageMs,
      max_hold_ms: config.maxHoldMs,
      expected_exit_code: reasonCode(result?.reason ?? null),
    });
    if (result !== null) {
      const rounded = Math.round(result.realizedPnlUsd * 100);
      realized.push({
        name: v.name,
        value_c: valueC,
        fees_c: feesC,
        close_c: closeC,
        deposit_c: depositC,
        expected_gain_c: Math.max(0, rounded),
        expected_loss_c: Math.max(0, -rounded),
      });
    }
  }
  return { exits, realized };
}

function orcaExitRows() {
  const exits = [];
  const realized = [];
  for (const v of EXIT_VECTORS) {
    const config = { ...ORCA_EXIT_CONFIG, maxHoldMs: v.maxHoldMs };
    const result = evaluateOrcaPaperExit(orcaPositionFor(v), ORCA_NOW, config);
    const valueC = finiteNonNegativeCents(v.currentValueUsd);
    const feesC = finiteNonNegativeCents(v.cumulativeFeesUsd);
    const depositC = finiteNonNegativeCents(v.depositedUsd);
    const closeC = result === null ? 0 : Math.round(result.closeCostsUsd * 100);
    exits.push({
      name: v.name,
      closed: v.closed,
      value_c: valueC,
      fees_c: feesC,
      equity_c: valueC + feesC,
      deposited_c: depositC,
      stop_bps: Math.round(config.stopLossPct * 10_000),
      tp_bps: Math.round(config.takeProfitPct * 10_000),
      age_ms: v.ageMs,
      max_hold_ms: config.maxHoldMs,
      expected_exit_code: reasonCode(result?.reason ?? null),
    });
    if (result !== null) {
      const rounded = Math.round(result.realizedPnlUsd * 100);
      realized.push({
        name: v.name,
        value_c: valueC,
        fees_c: feesC,
        close_c: closeC,
        deposit_c: depositC,
        expected_gain_c: Math.max(0, rounded),
        expected_loss_c: Math.max(0, -rounded),
      });
    }
  }
  return { exits, realized };
}

const CLOSE_COST_VECTORS = [
  {
    name: "zero_age",
    sizeUsd: 100,
    feesUsd: 0,
    ageDays: 0,
    swap: 0.005,
    harvest: 0.01,
    conversion: 0.05,
    tx: 0.001,
  },
  {
    name: "fees_age",
    sizeUsd: 100,
    feesUsd: 4,
    ageDays: 2,
    swap: 0.005,
    harvest: 0.01,
    conversion: 0.05,
    tx: 0.001,
  },
  {
    name: "fees_one_day",
    sizeUsd: 100,
    feesUsd: 5,
    ageDays: 1,
    swap: 0.005,
    harvest: 0.01,
    conversion: 0.05,
    tx: 0.001,
  },
  {
    name: "zero_size",
    sizeUsd: 0,
    feesUsd: 5,
    ageDays: 1,
    swap: 0.005,
    harvest: 0.01,
    conversion: 0.05,
    tx: 0.001,
  },
  {
    name: "tx_only",
    sizeUsd: 100,
    feesUsd: 0,
    ageDays: 0,
    swap: 0,
    harvest: 0,
    conversion: 0,
    tx: 0.01,
  },
] as const;

function closeCostRows() {
  return CLOSE_COST_VECTORS.map((v) => {
    const ts = paperCloseCostsUsd({
      positionSizeUsd: v.sizeUsd,
      ageDays: v.ageDays,
      cumulativeGrossFeesUsd: v.feesUsd,
      swapCostPct: v.swap,
      harvestCostUsd: v.harvest,
      conversionCostPct: v.conversion,
      txCostUsd: v.tx,
    });
    return {
      name: v.name,
      size_c: Math.round(v.sizeUsd * 100),
      fees_c: Math.round(v.feesUsd * 100),
      age_hundredths: Math.round(v.ageDays * 100),
      harvest_c: Math.round(v.harvest * 100),
      swap_bps: Math.round(v.swap * 10_000),
      conversion_bps: Math.round(v.conversion * 10_000),
      tx_milli_c: Math.round(v.tx * 100_000),
      expected_costs_c: Math.round(ts * 100),
    };
  });
}

function laneRows() {
  return [false, true].flatMap((enabled) =>
    [false, true].map((paper) => ({
      name: `enabled_${enabled}_paper_${paper}`,
      enabled,
      paper,
      expected_runs: enabled && paper,
    })),
  );
}

const rayExits = rayExitRows();
const orcaExits = orcaExitRows();

// oxlint-disable-next-line complexity -- frozen admission conjunction over the projected row.
function dlmmProAdmitted(projection: ReturnType<typeof projectDlmmProCandidateKernel>): boolean {
  return (
    projection.is_venue &&
    projection.price_pos &&
    projection.tick_pos &&
    projection.tick_int &&
    projection.decimals_known &&
    projection.schedule_known &&
    projection.is_active &&
    projection.eligible &&
    projection.activation_known &&
    projection.activation_ms <= projection.now_ms &&
    projection.breaker_clear &&
    projection.actions_clear &&
    projection.safe &&
    projection.tvl_known &&
    projection.volume_pos &&
    projection.fee_apr_known &&
    projection.age_known &&
    projection.min_tvl_cents <= projection.tvl_cents &&
    projection.min_fee_apr_hundredths <= projection.fee_apr_hundredths &&
    projection.min_pool_age_seconds <= projection.age_seconds &&
    (projection.max_pool_age_seconds === 0 ||
      projection.age_seconds <= projection.max_pool_age_seconds) &&
    (!projection.sol_quote_only || projection.sol_quote) &&
    (projection.min_volume30m_cents === 0 ||
      (projection.volume30m_known &&
        projection.min_volume30m_cents <= projection.volume30m_cents)) &&
    (projection.min_fee_tvl30m_ppm === 0 ||
      (projection.fee_tvl30m_known &&
        projection.min_fee_tvl30m_ppm <= projection.fee_tvl30m_ppm)) &&
    (projection.min_fee_tvl1h_ppm === 0 ||
      (projection.fee_tvl1h_known && projection.min_fee_tvl1h_ppm <= projection.fee_tvl1h_ppm)) &&
    (projection.min_base_fee_ppm === 0 ||
      (projection.base_fee_known && projection.min_base_fee_ppm <= projection.base_fee_ppm)) &&
    (!projection.require_launchpad || projection.launchpad_present) &&
    (!projection.require_fee_scheduler || projection.has_fee_scheduler)
  );
}

function dlmmProCandidateRow(v: (typeof DLMM_PRO_CANDIDATE_VECTORS)[number]) {
  const projection = projectDlmmProCandidateKernel(v.observation, v.config, v.now);
  return { name: v.name, ...projection, expected_admitted: dlmmProAdmitted(projection) };
}

const fixture = {
  raydium_paper_runs: laneRows(),
  raydium_candidates: RAY_CANDIDATE_VECTORS.map(([name, observation]) =>
    rayCandidateRow(name, observation),
  ),
  raydium_exits: rayExits.exits,
  raydium_close_costs: closeCostRows(),
  raydium_realized: rayExits.realized,
  orca_paper_runs: laneRows(),
  orca_candidates: ORCA_CANDIDATE_VECTORS.map(([name, observation]) =>
    orcaCandidateRow(name, observation),
  ),
  orca_exits: orcaExits.exits,
  orca_close_costs: closeCostRows(),
  orca_realized: orcaExits.realized,
  dlmm_pro_candidates: DLMM_PRO_CANDIDATE_VECTORS.map(dlmmProCandidateRow),
  dlmm_pro_max_holds: DLMM_PRO_MAX_HOLD_VECTORS.map((v) => ({
    name: v.name,
    age_ms: v.ageMs,
    max_hold_ms: v.maxHoldMs,
    expected_hit: v.maxHoldMs <= v.ageMs,
  })),
};

writeFileSync(FIXTURE_PATH, `${JSON.stringify(fixture, null, 2)}\n`);
console.log(
  `clmm-paper fixtures: ${fixture.raydium_candidates.length} ray candidates, ${fixture.raydium_exits.length} ray exits, ${fixture.orca_candidates.length} orca candidates, ${fixture.orca_exits.length} orca exits, ${fixture.dlmm_pro_candidates.length} dlmm pro candidates, ${fixture.dlmm_pro_max_holds.length} dlmm pro max-hold rows`,
);
