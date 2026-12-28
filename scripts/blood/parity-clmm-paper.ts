// Parity family: CLMM paper lane policy kernels.
//
// TS oracles are `isRaydiumPaperCandidate`, `isOrcaPaperCandidate`,
// `evaluateClmmPaperExit`, `paperCloseCostsUsd` and `computeRealizedPnlUsd`;
// fixtures come from `scripts/blood/gen-clmm-paper-fixtures.ts`.
import type { Diff } from "./parity-types.js";
import { z } from "zod";
import type {
  OrcaPoolObservation,
  RaydiumPoolObservation,
} from "../../engine/contracts/market-and-external.js";
import { paperCloseCostsUsd } from "../../engine/fee-capture.js";
import { isOrcaPaperCandidate } from "../../engine/orca-paper-service.js";
import { computeRealizedPnlUsd } from "../../engine/pnl.js";
import { isRaydiumPaperCandidate } from "../../engine/raydium-paper-service.js";
import {
  evaluateDlmmProPaperLane,
  projectDlmmProCandidateKernel,
} from "../../engine/dlmm-pro-paper-service.js";
import { evaluateClmmPaperExit } from "../../engine/venues/clmm-paper-kernel.js";
import {
  DLMM_PRO_CANDIDATE_VECTORS,
  DLMM_PRO_MAX_HOLD_VECTORS,
} from "./clmm-paper-dlmm-pro-vectors.js";

const NOW = 2_000_000;

const laneCase = z.object({
  name: z.string(),
  enabled: z.boolean(),
  paper: z.boolean(),
  expected_runs: z.boolean(),
});

const rayCandidateCase = z.object({
  name: z.string(),
  is_venue: z.boolean(),
  price_pos: z.boolean(),
  tick_pos: z.boolean(),
  fee_rate_pos: z.boolean(),
  volume_pos: z.boolean(),
  fee_apr_known: z.boolean(),
  age_known: z.boolean(),
  tvl: z.number().int().min(0),
  fee_apr: z.number().int().min(0),
  age: z.number().int().min(0),
  tvl_floor: z.number().int().min(0),
  fee_apr_floor: z.number().int().min(0),
  age_floor: z.number().int().min(0),
  expected_admitted: z.boolean(),
});

const orcaCandidateCase = z.object({
  name: z.string(),
  is_venue: z.boolean(),
  price_pos: z.boolean(),
  tick_pos: z.boolean(),
  tick_known: z.boolean(),
  fee_rate_pos: z.boolean(),
  decimals_known: z.boolean(),
  liq_pos: z.boolean(),
  safe: z.boolean(),
  volume_pos: z.boolean(),
  fee_apr_known: z.boolean(),
  age_known: z.boolean(),
  tvl: z.number().int().min(0),
  fee_apr: z.number().int().min(0),
  age: z.number().int().min(0),
  tvl_floor: z.number().int().min(0),
  fee_apr_floor: z.number().int().min(0),
  age_floor: z.number().int().min(0),
  expected_admitted: z.boolean(),
});

const exitCase = z.object({
  name: z.string(),
  closed: z.boolean(),
  value_c: z.number().int().min(0),
  fees_c: z.number().int().min(0),
  equity_c: z.number().int().min(0),
  deposited_c: z.number().int().min(0),
  stop_bps: z.number().int().min(0),
  tp_bps: z.number().int().min(0),
  age_ms: z.number().int().min(0),
  max_hold_ms: z.number().int().min(0),
  expected_exit_code: z.number().int().min(0).max(3),
});

const closeCostsCase = z.object({
  name: z.string(),
  size_c: z.number().int().min(0),
  fees_c: z.number().int().min(0),
  age_hundredths: z.number().int().min(0),
  harvest_c: z.number().int().min(0),
  swap_bps: z.number().int().min(0),
  conversion_bps: z.number().int().min(0),
  tx_milli_c: z.number().int().min(0),
  expected_costs_c: z.number().int().min(0),
});

const realizedCase = z.object({
  name: z.string(),
  value_c: z.number().int().min(0),
  fees_c: z.number().int().min(0),
  close_c: z.number().int().min(0),
  deposit_c: z.number().int().min(0),
  expected_gain_c: z.number().int().min(0),
  expected_loss_c: z.number().int().min(0),
});

const dlmmProCandidateCase = z.object({
  name: z.string(),
  is_venue: z.boolean(),
  price_pos: z.boolean(),
  tick_pos: z.boolean(),
  tick_int: z.boolean(),
  decimals_known: z.boolean(),
  schedule_known: z.boolean(),
  is_active: z.boolean(),
  eligible: z.boolean(),
  activation_known: z.boolean(),
  breaker_clear: z.boolean(),
  actions_clear: z.boolean(),
  safe: z.boolean(),
  tvl_known: z.boolean(),
  volume_pos: z.boolean(),
  fee_apr_known: z.boolean(),
  age_known: z.boolean(),
  sol_quote: z.boolean(),
  sol_quote_only: z.boolean(),
  volume30m_known: z.boolean(),
  fee_tvl30m_known: z.boolean(),
  fee_tvl1h_known: z.boolean(),
  base_fee_known: z.boolean(),
  launchpad_present: z.boolean(),
  require_launchpad: z.boolean(),
  has_fee_scheduler: z.boolean(),
  require_fee_scheduler: z.boolean(),
  tvl_cents: z.number().int().min(0),
  fee_apr_hundredths: z.number().int().min(0),
  age_seconds: z.number().int().min(0),
  volume30m_cents: z.number().int().min(0),
  fee_tvl30m_ppm: z.number().int().min(0),
  fee_tvl1h_ppm: z.number().int().min(0),
  base_fee_ppm: z.number().int().min(0),
  now_ms: z.number().int().min(0),
  activation_ms: z.number().int().min(0),
  min_tvl_cents: z.number().int().min(0),
  min_fee_apr_hundredths: z.number().int().min(0),
  min_pool_age_seconds: z.number().int().min(0),
  max_pool_age_seconds: z.number().int().min(0),
  min_volume30m_cents: z.number().int().min(0),
  min_fee_tvl30m_ppm: z.number().int().min(0),
  min_fee_tvl1h_ppm: z.number().int().min(0),
  min_base_fee_ppm: z.number().int().min(0),
  expected_admitted: z.boolean(),
});

const dlmmProMaxHoldCase = z.object({
  name: z.string(),
  age_ms: z.number().int().min(0),
  max_hold_ms: z.number().int().min(0),
  expected_hit: z.boolean(),
});

const clmmPaperFixture = z.object({
  raydium_paper_runs: z.array(laneCase).min(1),
  raydium_candidates: z.array(rayCandidateCase).min(1),
  raydium_exits: z.array(exitCase).min(1),
  raydium_close_costs: z.array(closeCostsCase).min(1),
  raydium_realized: z.array(realizedCase).min(1),
  orca_paper_runs: z.array(laneCase).min(1),
  orca_candidates: z.array(orcaCandidateCase).min(1),
  orca_exits: z.array(exitCase).min(1),
  orca_close_costs: z.array(closeCostsCase).min(1),
  orca_realized: z.array(realizedCase).min(1),
  dlmm_pro_candidates: z.array(dlmmProCandidateCase).min(1),
  dlmm_pro_max_holds: z.array(dlmmProMaxHoldCase).min(1),
});

const clmmPaperRow = z.object({
  family: z.string(),
  name: z.string(),
  verdict: z.union([z.boolean(), z.number().int().min(0)]),
});

type LaneCase = z.infer<typeof laneCase>;
type RayCandidateCase = z.infer<typeof rayCandidateCase>;
type OrcaCandidateCase = z.infer<typeof orcaCandidateCase>;
type ExitCase = z.infer<typeof exitCase>;
type CloseCostsCase = z.infer<typeof closeCostsCase>;
type RealizedCase = z.infer<typeof realizedCase>;
type DlmmProCandidateCase = z.infer<typeof dlmmProCandidateCase>;
type DlmmProMaxHoldCase = z.infer<typeof dlmmProMaxHoldCase>;
type ClmmPaperFixture = z.infer<typeof clmmPaperFixture>;
type ClmmPaperRow = z.infer<typeof clmmPaperRow>;

function rayObservationFromRow(c: RayCandidateCase): RaydiumPoolObservation {
  return {
    protocol: "raydium",
    venue: c.is_venue ? "raydium-clmm" : "raydium-amm-v4",
    poolAddress: "parity-pool",
    poolType: "standard",
    programId: "parity-program",
    poolTypes: ["standard"],
    pairName: "PARITY/WSOL",
    tokenA: {
      mint: "parity-mint-a",
      symbol: "PARITY",
      decimals: 6,
      name: "Parity A",
      tokenProgram: null,
      tags: [],
    },
    tokenB: {
      mint: "parity-mint-b",
      symbol: "WSOL",
      decimals: 9,
      name: "Wrapped SOL",
      tokenProgram: null,
      tags: [],
    },
    tvlUsd: c.tvl / 100,
    volume24hUsd: c.volume_pos ? 1 : 0,
    fees24hUsd: 0,
    feeAprPct: c.fee_apr_known ? c.fee_apr / 100 : null,
    aprPct: null,
    rewardAprPct: null,
    feeRate: c.fee_rate_pos ? 0.0015 : null,
    tradeFeeRate: null,
    protocolFeeRate: null,
    fundFeeRate: null,
    tickSpacing: c.tick_pos ? 60 : null,
    configId: null,
    hasDynamicFee: false,
    feeOn: null,
    marketId: null,
    priceNative: c.price_pos ? 100 : null,
    tokenAPriceUsd: null,
    tokenBPriceUsd: 100,
    poolCreatedAtMs: null,
    poolAgeHours: c.age_known ? c.age / 100 : null,
    poolAgeSource: null,
    observedAt: 0,
    statsSource: "raydium-api-v3",
  };
}

function optionalWhen<T>(known: boolean, value: T): T | null {
  return known ? value : null;
}

function orcaObservationFromRow(c: OrcaCandidateCase): OrcaPoolObservation {
  const tokenDecimalsX = optionalWhen(c.decimals_known, 9);
  const tokenDecimalsY = optionalWhen(c.decimals_known, 6);
  return {
    protocol: "orca",
    venue: "orca-whirlpool",
    poolAddress: "parity-pool",
    pairName: "PARITY/USDC",
    tokenX: { mint: "parity-x", symbol: "PARITY", decimals: tokenDecimalsX },
    tokenY: { mint: "parity-y", symbol: "USDC", decimals: tokenDecimalsY },
    tvlUsd: c.tvl / 100,
    volume24hUsd: c.volume_pos ? 1 : 0,
    fees24hUsd: 0,
    feeAprPct: optionalWhen(c.fee_apr_known, c.fee_apr / 100),
    feeRatePpm: optionalWhen(c.fee_rate_pos, 400),
    tickSpacing: optionalWhen(c.tick_pos, 4),
    currentTick: optionalWhen(c.tick_known, 0),
    sqrtPriceX64: "1",
    activeLiquidity: c.liq_pos ? "1" : "0",
    adaptiveFee: false,
    hasWarning: !c.safe,
    warnings: [],
    priceNative: optionalWhen(c.price_pos, 100),
    tokenXPriceUsd: null,
    tokenYPriceUsd: null,
    poolCreatedAtMs: null,
    poolAgeHours: optionalWhen(c.age_known, c.age / 100),
    observedAt: 0,
    statsSource: "orca-api-v2",
  };
}

function reasonCode(reason: string | null): number {
  return reason === null ? 0 : reason === "stop-loss" ? 1 : reason === "take-profit" ? 2 : 3;
}

function exitPosition(c: ExitCase) {
  return {
    positionId: "parity-position",
    poolAddress: "parity-pool",
    entryPriceNative: 100,
    entryQuotePriceUsd: null,
    lowerPrice: 85,
    upperPrice: 115,
    depositedUsd: c.deposited_c / 100,
    currentValueUsd: c.value_c / 100,
    cumulativeFeesUsd: c.fees_c / 100,
    openedAt: NOW - c.age_ms,
    lastAccruedAt: NOW - c.age_ms,
    closedAt: c.closed ? NOW : null,
    closeReason: null,
    realizedPnlUsd: null,
  };
}

function expectExit(c: ExitCase): number {
  const result = evaluateClmmPaperExit(exitPosition(c), NOW, {
    stopLossPct: c.stop_bps / 10000,
    takeProfitPct: c.tp_bps / 10000,
    maxHoldMs: c.max_hold_ms,
  });
  return reasonCode(result?.reason ?? null);
}

function expectCloseCosts(c: CloseCostsCase): number {
  const usd = paperCloseCostsUsd({
    positionSizeUsd: c.size_c / 100,
    ageDays: c.age_hundredths / 100,
    cumulativeGrossFeesUsd: c.fees_c / 100,
    swapCostPct: c.swap_bps / 10000,
    harvestCostUsd: c.harvest_c / 100,
    conversionCostPct: c.conversion_bps / 10000,
    txCostUsd: c.tx_milli_c / 100000,
  });
  return Math.round(usd * 100);
}

function expectRealized(c: RealizedCase) {
  const usd =
    computeRealizedPnlUsd(c.value_c / 100, c.fees_c / 100, c.deposit_c / 100) - c.close_c / 100;
  const rounded = Math.round(usd * 100);
  return { gain: Math.max(0, rounded), loss: Math.max(0, -rounded) };
}

function checkLaneRow(c: LaneCase): Diff[] {
  return c.expected_runs === (c.enabled && c.paper)
    ? []
    : [`${c.name}.expected_runs: TS now ${c.enabled && c.paper}, fixture ${c.expected_runs}`];
}

function checkRayCandidateRow(c: RayCandidateCase): Diff[] {
  const want = isRaydiumPaperCandidate(rayObservationFromRow(c), {
    minTvlUsd: c.tvl_floor / 100,
    minFeeAprPct: c.fee_apr_floor / 100,
    minPoolAgeHours: c.age_floor / 100,
  });
  return want === c.expected_admitted
    ? []
    : [`${c.name}.expected_admitted: TS now ${want}, fixture ${c.expected_admitted}`];
}

function checkOrcaCandidateRow(c: OrcaCandidateCase): Diff[] {
  const want = isOrcaPaperCandidate(orcaObservationFromRow(c), {
    minTvlUsd: c.tvl_floor / 100,
    minFeeAprPct: c.fee_apr_floor / 100,
    minPoolAgeHours: c.age_floor / 100,
  });
  return want === c.expected_admitted
    ? []
    : [`${c.name}.expected_admitted: TS now ${want}, fixture ${c.expected_admitted}`];
}

function checkExitRow(c: ExitCase): Diff[] {
  const want = expectExit(c);
  return want === c.expected_exit_code
    ? []
    : [`${c.name}.expected_exit_code: TS now ${want}, fixture ${c.expected_exit_code}`];
}

function checkCloseCostsRow(c: CloseCostsCase): Diff[] {
  const want = expectCloseCosts(c);
  return want === c.expected_costs_c
    ? []
    : [`${c.name}.expected_costs_c: TS now ${want}, fixture ${c.expected_costs_c}`];
}

function checkRealizedRow(c: RealizedCase): Diff[] {
  const want = expectRealized(c);
  const diffs: Diff[] = [];
  if (want.gain !== c.expected_gain_c) {
    diffs.push(`${c.name}.expected_gain_c: TS now ${want.gain}, fixture ${c.expected_gain_c}`);
  }
  if (want.loss !== c.expected_loss_c) {
    diffs.push(`${c.name}.expected_loss_c: TS now ${want.loss}, fixture ${c.expected_loss_c}`);
  }
  return diffs;
}

function checkDlmmProCandidateRow(c: DlmmProCandidateCase): Diff[] {
  const vector = DLMM_PRO_CANDIDATE_VECTORS.find((candidate) => candidate.name === c.name);
  if (vector === undefined) return [`${c.name}: no shared DLMM Pro vector`];
  const projection = projectDlmmProCandidateKernel(vector.observation, vector.config, vector.now);
  const diffs: Diff[] = [];
  for (const [key, want] of Object.entries(projection)) {
    // SAFETY: the projection keys are a subset of the fixture row keys.
    const got = c[key as keyof DlmmProCandidateCase];
    if (got !== want) {
      diffs.push(`${c.name}.${key}: projection now ${String(want)}, fixture ${String(got)}`);
    }
  }
  const want =
    evaluateDlmmProPaperLane({
      now: vector.now,
      config: vector.config,
      positions: [],
      observations: [vector.observation],
      makePositionId: (poolAddress) => `parity-${poolAddress}`,
    }).openedPositions.length === 1;
  if (want !== c.expected_admitted) {
    diffs.push(`${c.name}.expected_admitted: TS now ${want}, fixture ${c.expected_admitted}`);
  }
  return diffs;
}

function checkDlmmProMaxHoldRow(c: DlmmProMaxHoldCase): Diff[] {
  const vector = DLMM_PRO_MAX_HOLD_VECTORS.find((candidate) => candidate.name === c.name);
  if (vector === undefined) return [`${c.name}: no shared DLMM Pro max-hold vector`];
  if (vector.ageMs !== c.age_ms || vector.maxHoldMs !== c.max_hold_ms) {
    return [
      `${c.name}: vector now age=${vector.ageMs} max=${vector.maxHoldMs}, fixture age=${c.age_ms} max=${c.max_hold_ms}`,
    ];
  }
  const want = vector.maxHoldMs <= vector.ageMs;
  return want === c.expected_hit
    ? []
    : [`${c.name}.expected_hit: TS now ${want}, fixture ${c.expected_hit}`];
}

function expectedRows(f: ClmmPaperFixture): ClmmPaperRow[] {
  return [
    ...f.raydium_paper_runs.map((c) => ({
      family: "raydium_paper_runs",
      name: c.name,
      verdict: c.expected_runs,
    })),
    ...f.raydium_candidates.map((c) => ({
      family: "raydium_candidates",
      name: c.name,
      verdict: c.expected_admitted,
    })),
    ...f.raydium_exits.map((c) => ({
      family: "raydium_exits",
      name: c.name,
      verdict: c.expected_exit_code,
    })),
    ...f.raydium_close_costs.map((c) => ({
      family: "raydium_close_costs",
      name: c.name,
      verdict: c.expected_costs_c,
    })),
    ...f.raydium_realized.flatMap((c) => [
      { family: "raydium_realized_gain", name: c.name, verdict: c.expected_gain_c },
      { family: "raydium_realized_loss", name: c.name, verdict: c.expected_loss_c },
    ]),
    ...f.orca_paper_runs.map((c) => ({
      family: "orca_paper_runs",
      name: c.name,
      verdict: c.expected_runs,
    })),
    ...f.orca_candidates.map((c) => ({
      family: "orca_candidates",
      name: c.name,
      verdict: c.expected_admitted,
    })),
    ...f.orca_exits.map((c) => ({
      family: "orca_exits",
      name: c.name,
      verdict: c.expected_exit_code,
    })),
    ...f.orca_close_costs.map((c) => ({
      family: "orca_close_costs",
      name: c.name,
      verdict: c.expected_costs_c,
    })),
    ...f.orca_realized.flatMap((c) => [
      { family: "orca_realized_gain", name: c.name, verdict: c.expected_gain_c },
      { family: "orca_realized_loss", name: c.name, verdict: c.expected_loss_c },
    ]),
    ...f.dlmm_pro_candidates.map((c) => ({
      family: "dlmm_pro_candidates",
      name: c.name,
      verdict: c.expected_admitted,
    })),
    ...f.dlmm_pro_max_holds.map((c) => ({
      family: "dlmm_pro_max_hold",
      name: c.name,
      verdict: c.expected_hit,
    })),
  ];
}

function compareRows(f: ClmmPaperFixture, rows: ReadonlyArray<ClmmPaperRow>): Diff[] {
  const expected = expectedRows(f);
  if (rows.length !== expected.length) {
    return [`row count blood=${rows.length} fixture=${expected.length}`];
  }
  const diffs: Diff[] = [];
  for (let index = 0; index < expected.length; index += 1) {
    const want = expected[index]!;
    const got = rows[index];
    if (got === undefined || got.family !== want.family || got.name !== want.name) {
      diffs.push(`${want.name}: row ${index} is ${got?.family}/${got?.name}`);
      continue;
    }
    if (got.verdict !== want.verdict) {
      diffs.push(`${want.name}.verdict: blood ${String(got.verdict)} ts ${String(want.verdict)}`);
    }
  }
  return diffs;
}

const clmmPaper = {
  id: "clmm-paper",
  fixture: "fixtures/clmm-paper-cases.json",
  checkFixture(text: string): Diff[] {
    const parsed = clmmPaperFixture.safeParse(JSON.parse(text));
    if (!parsed.success) return [`clmm-paper fixture malformed: ${parsed.error.message}`];
    const f = parsed.data;
    return [
      ...f.raydium_paper_runs.flatMap(checkLaneRow),
      ...f.raydium_candidates.flatMap(checkRayCandidateRow),
      ...f.raydium_exits.flatMap(checkExitRow),
      ...f.raydium_close_costs.flatMap(checkCloseCostsRow),
      ...f.raydium_realized.flatMap(checkRealizedRow),
      ...f.orca_paper_runs.flatMap(checkLaneRow),
      ...f.orca_candidates.flatMap(checkOrcaCandidateRow),
      ...f.orca_exits.flatMap(checkExitRow),
      ...f.orca_close_costs.flatMap(checkCloseCostsRow),
      ...f.orca_realized.flatMap(checkRealizedRow),
      ...f.dlmm_pro_candidates.flatMap(checkDlmmProCandidateRow),
      ...f.dlmm_pro_max_holds.flatMap(checkDlmmProMaxHoldRow),
    ];
  },
  compare(text: string, output: string): Diff[] {
    const parsed = clmmPaperFixture.safeParse(JSON.parse(text));
    if (!parsed.success) return [`clmm-paper fixture malformed: ${parsed.error.message}`];
    const rowsParsed = z.array(clmmPaperRow).safeParse(JSON.parse(output));
    if (!rowsParsed.success) {
      return [`clmm-paper blood output malformed: ${rowsParsed.error.message}`];
    }
    return compareRows(parsed.data, rowsParsed.data);
  },
};

export { clmmPaper };
