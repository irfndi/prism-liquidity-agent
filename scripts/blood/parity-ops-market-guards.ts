// Parity family: ops / market-guard integer kernels (W9).
//
// The TS oracle helpers are imported from the live modules; fixtures come from
// `scripts/blood/gen-ops-market-guard-fixtures.ts`. Extracted from parity.ts to
// keep that gate file under the repository file-size cap.
import type { Diff } from "./parity-types.js";
import { z } from "zod";
import {
  evaluateRiskReplay as evaluateRisk,
  type RiskConfig,
} from "../../ops/backtest/replay/risk.js";
import type { RiskContext } from "../../engine/services.js";
import type {
  ActionType,
  AgentDecision,
  PoolState,
  Position,
  SettlementJobRecord,
} from "../../engine/types.js";
import { trailingRealizedPnlSumUsd } from "../../engine/pnl-halt.js";
import {
  replayEvaluateRwaMarketHoursGate as evaluateRwaMarketHoursGate,
  replayResolveDyadicSaleProbe as resolveDyadicSaleProbe,
  replayRollingRealizedPnlHaltedFromCloses as rollingRealizedPnlHaltedFromCloses,
  replaySettlementRetryState,
  replayVolumeAuthFeeRateCeilingBps as volumeAuthFeeRateCeilingBps,
  replayVolumeAuthFeeRateOutlier as volumeAuthFeeRateOutlier,
} from "../../ops/backtest/replay/ops-market-guards.js";
import { DLMMStrategy, volumeAuthFeeRateBandFacts } from "../../engine/strategy-service.js";
import { replayVolumeAuthFeeBand } from "../../ops/backtest/replay/ops-market-guards.js";
import { isTransientSettlementError } from "../../engine/autonomous/settlement-retry.js";
import { outcomeName } from "./ops-market-guard-projection.js";

const POOL = "OpsMarketGuardPool111111111111111111111111111";
const RWA_MINT = "RwaMint1111111111111111111111111111111111111";
const OTHER_MINT = "OtherMint111111111111111111111111111111111111";

// ─── Fixture schemas ─────────────────────────────────────────────────────────

const u = z.number().int().nonnegative();
const actionSchema = z.enum(["HOLD", "REBALANCE", "EXIT", "ENTER"]);
const jobStatusSchema = z.enum([
  "pending",
  "prepared",
  "submitted",
  "confirmed",
  "retryable",
  "terminal",
]);

const haltEnterCase = z.object({
  name: z.string(),
  action: actionSchema,
  halted: z.boolean(),
  expected_blocks: z.boolean(),
});
const poolCountCase = z.object({
  name: z.string(),
  action: actionSchema,
  pool_present: z.boolean(),
  open_in_pool: u,
  max_per_pool: u,
  expected_blocks: z.boolean(),
});
const haltArmedCase = z.object({
  name: z.string(),
  rolling_neg: z.boolean(),
  rolling_mag_c: u,
  threshold_mag_c: u,
  expected_halts: z.boolean(),
});
const fixtureClose = z.object({
  realized_pnl_usd: z.number().nullable(),
  closed_at_ms: z.number().int().nullable(),
});
const haltArmedSinceCase = z.object({
  name: z.string(),
  closes: z.array(fixtureClose),
  window: z.number().int().positive(),
  threshold_cents: z.number().int(),
  since_closed_at_ms: z.number().int().nullable(),
  has_post: z.boolean(),
  rolling_neg: z.boolean(),
  rolling_mag_c: u,
  threshold_mag_c: u,
  expected_halts: z.boolean(),
});
const rwaMarketHoursCase = z.object({
  name: z.string(),
  now_ms: u,
  enabled: z.boolean(),
  is_rwa: z.boolean(),
  market_open: z.boolean(),
  has_open_position: z.boolean(),
  expected_block_enter: z.boolean(),
  expected_exit: z.boolean(),
});
const feeCeilingCase = z.object({
  name: z.string(),
  has_config: z.boolean(),
  base_bps: u,
  dynamic_bps: u,
  expected_ceiling_bps: u,
});
const feeOutlierCase = z.object({
  name: z.string(),
  measured: z.boolean(),
  fee_bps: u,
  has_config: z.boolean(),
  base_bps: u,
  dynamic_bps: u,
  expected_outlier: z.boolean(),
});
const probeEntry = z.object({
  chunk: u,
  outcome: z.number().int().min(0).max(2),
});
const probeAuxCase = z.object({
  name: z.string(),
  probes: z.array(probeEntry),
  floor: u.nullable(),
  expected_chunk: u.nullable(),
});
const retryStateCase = z.object({
  name: z.string(),
  job_status: jobStatusSchema,
  has_signature: z.boolean(),
  prepared_no_sig: z.boolean(),
  transient: z.boolean(),
  expired: z.boolean(),
  blockhash_expired_confirmed: z.boolean(),
  expected_state: u,
});

const opsMarketGuardFixture = z.object({
  halt_blocks_enter: z.array(haltEnterCase).min(1),
  pool_count_blocks_enter: z.array(poolCountCase).min(1),
  halt_armed: z.array(haltArmedCase).min(1),
  halt_armed_since: z.array(haltArmedSinceCase).min(1),
  rwa_market_hours: z.array(rwaMarketHoursCase).min(1),
  volume_auth_fee_ceiling: z.array(feeCeilingCase).min(1),
  volume_auth_fee_outlier: z.array(feeOutlierCase).min(1),
  resolve_probe_aux: z.array(probeAuxCase).min(1),
  settlement_retry_state: z.array(retryStateCase).min(1),
});

// ─── Blood output row schema ─────────────────────────────────────────────────

const haltEnterRow = z
  .object({ family: z.literal("halt_blocks_enter"), name: z.string(), blocks: z.boolean() })
  .strict();
const poolCountRow = z
  .object({
    family: z.literal("pool_count_blocks_enter"),
    name: z.string(),
    blocks: z.boolean(),
  })
  .strict();
const haltArmedRow = z
  .object({ family: z.literal("halt_armed"), name: z.string(), halts: z.boolean() })
  .strict();
const haltArmedSinceRow = z
  .object({ family: z.literal("halt_armed_since"), name: z.string(), halts: z.boolean() })
  .strict();
const rwaRow = z
  .object({
    family: z.literal("rwa_market_hours"),
    name: z.string(),
    block_enter: z.boolean(),
    exit: z.boolean(),
  })
  .strict();
const feeCeilingRow = z
  .object({ family: z.literal("volume_auth_fee_ceiling"), name: z.string(), ceiling_bps: u })
  .strict();
const feeOutlierRow = z
  .object({
    family: z.literal("volume_auth_fee_outlier"),
    name: z.string(),
    outlier: z.boolean(),
  })
  .strict();
const probeAuxRow = z
  .object({ family: z.literal("resolve_probe_aux"), name: z.string(), chunk: u.nullable() })
  .strict();
const retryStateRow = z
  .object({ family: z.literal("settlement_retry_state"), name: z.string(), state: u })
  .strict();

const opsMarketGuardRow = z.discriminatedUnion("family", [
  haltEnterRow,
  poolCountRow,
  haltArmedRow,
  haltArmedSinceRow,
  rwaRow,
  feeCeilingRow,
  feeOutlierRow,
  probeAuxRow,
  retryStateRow,
]);

type OpsMarketGuardFixture = z.infer<typeof opsMarketGuardFixture>;
type OpsMarketGuardRow = z.infer<typeof opsMarketGuardRow>;
type HaltEnterCase = z.infer<typeof haltEnterCase>;
type PoolCountCase = z.infer<typeof poolCountCase>;
type HaltArmedCase = z.infer<typeof haltArmedCase>;
type HaltArmedSinceCase = z.infer<typeof haltArmedSinceCase>;
type RwaMarketHoursCase = z.infer<typeof rwaMarketHoursCase>;
type FeeCeilingCase = z.infer<typeof feeCeilingCase>;
type FeeOutlierCase = z.infer<typeof feeOutlierCase>;
type ProbeAuxCase = z.infer<typeof probeAuxCase>;
type RetryStateCase = z.infer<typeof retryStateCase>;

// ─── TS oracle projections ───────────────────────────────────────────────────

const RISK_CONFIG: RiskConfig = {
  confidenceThreshold: 0.65,
  maxRebalanceRangeBins: 50,
  stopLossPct: 0.15,
  maxPerPoolAllocationPct: 0.4,
  maxPositionsPerPool: 2,
};

function position(id: string, poolAddress: string = POOL): Position {
  return {
    id,
    poolAddress,
    poolName: "ops-market-guard parity",
    lowerBinId: 4990,
    upperBinId: 5010,
    liquidityShares: 0n,
    depositedUsd: 100,
    currentValueUsd: 100,
    unrealizedPnlUsd: 0,
    feesEarnedUsd: 0,
    openedAt: 0,
  };
}

function riskContext(overrides: Partial<RiskContext> = {}): RiskContext {
  return {
    openPositions: [],
    portfolioValueUsd: 10_000,
    recentPnlUsd: 0,
    poolAddress: POOL,
    ...overrides,
  };
}

function riskDecision(
  action: ActionType,
  poolAddress: string = POOL,
  overrides: Partial<AgentDecision> = {},
): AgentDecision {
  return {
    action,
    poolAddress,
    confidence: 0.9,
    reasoning: "ops-market-guard parity",
    positionSizeUsd: 100,
    ...overrides,
  };
}

function haltEnterExpect(c: HaltEnterCase): boolean {
  const result = evaluateRisk(
    RISK_CONFIG,
    riskDecision(c.action),
    riskContext({ rollingRealizedPnlHalted: c.halted }),
  );
  return result.reason.includes("[rolling-pnl-halt]");
}

function poolCountExpect(c: PoolCountCase): boolean {
  const positions = Array.from({ length: c.open_in_pool }, (_, i) => position(`pos-${i}`));
  const result = evaluateRisk(
    { ...RISK_CONFIG, maxPositionsPerPool: c.max_per_pool },
    riskDecision(c.action, c.pool_present ? POOL : ""),
    riskContext({ openPositions: positions }),
  );
  return result.reason.includes("Per-pool position cap reached");
}

function haltArmedExpect(c: HaltArmedCase): boolean {
  const sumUsd = (c.rolling_neg ? -c.rolling_mag_c : c.rolling_mag_c) / 100;
  return rollingRealizedPnlHaltedFromCloses(
    [{ realizedPnlUsd: sumUsd, closedAt: null }],
    1,
    -c.threshold_mag_c / 100,
  );
}

interface HaltSinceProjection {
  readonly hasPost: boolean;
  readonly neg: boolean;
  readonly magC: number;
  readonly thresholdMagC: number;
  readonly halts: boolean;
}

function haltSinceProjection(c: HaltArmedSinceCase): HaltSinceProjection {
  const entries = c.closes.map((entry) => ({
    realizedPnlUsd: entry.realized_pnl_usd,
    closedAt: entry.closed_at_ms,
  }));
  const options =
    c.since_closed_at_ms === null ? undefined : { sinceClosedAtMs: c.since_closed_at_ms };
  const sum = trailingRealizedPnlSumUsd(entries, c.window, options);
  const halts = rollingRealizedPnlHaltedFromCloses(
    entries,
    c.window,
    c.threshold_cents / 100,
    options,
  );
  return {
    hasPost: sum !== null,
    neg: sum !== null && sum < 0,
    magC: sum === null ? 0 : Math.round(Math.abs(sum) * 100),
    thresholdMagC: Math.round(Math.abs(c.threshold_cents)),
    halts,
  };
}

interface RwaProjection {
  readonly marketOpen: boolean;
  readonly blockEnter: boolean;
  readonly exit: boolean;
}

function rwaProjection(c: RwaMarketHoursCase): RwaProjection {
  const gate = evaluateRwaMarketHoursGate({
    nowMs: c.now_ms,
    tokenXMint: c.is_rwa ? RWA_MINT : OTHER_MINT,
    tokenYMint: OTHER_MINT,
    rwaMints: new Set([RWA_MINT]),
    enabled: c.enabled,
    preCloseBufferMinutes: 15,
    hasOpenPosition: c.has_open_position,
  });
  const probe = evaluateRwaMarketHoursGate({
    nowMs: c.now_ms,
    tokenXMint: RWA_MINT,
    tokenYMint: OTHER_MINT,
    rwaMints: new Set([RWA_MINT]),
    enabled: true,
    preCloseBufferMinutes: 15,
    hasOpenPosition: false,
  });
  return { marketOpen: !probe.blockEnter, blockEnter: gate.blockEnter, exit: gate.recommendExit };
}

function feeCeilingExpect(c: FeeCeilingCase): number {
  return volumeAuthFeeRateCeilingBps(c.has_config, c.base_bps, c.dynamic_bps);
}

function volumeAuthPool(c: FeeOutlierCase): PoolState {
  const pool = {
    tvlUsd: 1_000_000,
    volume24hUsd: 10_000,
    fees24hUsd: c.fee_bps,
    baseFeeRate: c.has_config ? c.base_bps / 10_000 : null,
    dynamicFeePct: c.has_config && c.dynamic_bps > 0 ? c.dynamic_bps / 100 : null,
  };
  // SAFETY: checkVolumeAuthenticity reads only these PoolState scalars; the
  // partial object mirrors bench/lean-parity.test.ts and the gold harness.
  return pool as PoolState;
}

function feeOutlierExpect(c: FeeOutlierCase): boolean {
  const pure = volumeAuthFeeRateOutlier(
    c.measured,
    c.fee_bps,
    c.has_config,
    c.base_bps,
    c.dynamic_bps,
  );
  const bandPool = volumeAuthPool(c);
  const poolOutlier = DLMMStrategy.checkVolumeAuthenticity(
    bandPool,
    c.measured,
    replayVolumeAuthFeeBand(c.measured, volumeAuthFeeRateBandFacts(bandPool)),
  ).flags.some((f) => f.includes("outlier"));
  if (pure !== poolOutlier) {
    throw new Error(`volume_auth_fee_outlier pure/production drift at ${c.name}`);
  }
  return pure;
}

function probeAuxExpect(c: ProbeAuxCase): number | null {
  const attempts = c.probes.map((p) => {
    const outcome = outcomeName(p.outcome);
    if (outcome === null) throw new Error(`bad probe outcome ${p.outcome}`);
    return {
      chunkAtomic: BigInt(p.chunk),
      outcome,
      value: outcome === "failed" ? null : BigInt(p.chunk),
    };
  });
  const chosen = resolveDyadicSaleProbe(attempts, c.floor === null ? null : BigInt(c.floor));
  return chosen === null ? null : Number(chosen);
}

function retryStateExpect(c: RetryStateCase): number {
  const EXPIRES_AT = 1_000_000;
  const now = c.expired ? EXPIRES_AT : EXPIRES_AT - 1;
  const error = c.transient
    ? new Error("HTTP 429 too many requests")
    : new Error("insufficient funds for swap");
  if (isTransientSettlementError(error) !== c.transient) {
    throw new Error(`transient classification drifted at ${c.name}`);
  }
  const job: SettlementJobRecord = {
    id: "parity-job",
    walletAddress: "wallet-1",
    agentInstanceId: "primary",
    positionId: "pos-1",
    poolAddress: "pool-1",
    tokenMint: "mint-1",
    amountAtomic: "1000",
    destinationAsset: "SOL",
    status: c.job_status,
    attempts: 1,
    nextRetryAt: null,
    txSignature: c.has_signature ? "sig-1" : null,
    confirmedOutputAtomic: null,
    outputUsd: null,
    executionCostUsd: null,
    finalizedAt: null,
    realizedPnlUsd: null,
    expiresAt: EXPIRES_AT,
    error: null,
    createdAt: 0,
    updatedAt: 0,
  };
  const preparedNoSig = c.job_status === "prepared" && !c.has_signature;
  const state = replaySettlementRetryState(
    preparedNoSig,
    c.transient,
    c.expired,
    c.blockhash_expired_confirmed,
  );
  if (now >= job.expiresAt && state !== 0) {
    throw new Error(`retry state expired drift at ${c.name}`);
  }
  return state;
}

// ─── Fixture staleness checks ────────────────────────────────────────────────

function pushNumberField(stale: Diff[], label: string, want: number, stored: number): void {
  if (want !== stored) stale.push(`${label}: TS now ${want}, fixture ${stored}`);
}

function pushNullableNumberField(
  stale: Diff[],
  label: string,
  want: number | null,
  stored: number | null,
): void {
  if (want !== stored) {
    stale.push(
      `${label}: TS now ${want === null ? "null" : String(want)}, fixture ${stored === null ? "null" : String(stored)}`,
    );
  }
}

function pushBoolField(stale: Diff[], label: string, want: boolean, stored: boolean): void {
  if (want !== stored) stale.push(`${label}: TS now ${String(want)}, fixture ${String(stored)}`);
}

function checkRiskSections(f: OpsMarketGuardFixture, stale: Diff[]): void {
  for (const c of f.halt_blocks_enter) {
    pushBoolField(stale, `${c.name}.expected_blocks`, haltEnterExpect(c), c.expected_blocks);
  }
  for (const c of f.pool_count_blocks_enter) {
    pushBoolField(stale, `${c.name}.expected_blocks`, poolCountExpect(c), c.expected_blocks);
  }
  for (const c of f.halt_armed) {
    pushBoolField(stale, `${c.name}.expected_halts`, haltArmedExpect(c), c.expected_halts);
  }
  for (const c of f.halt_armed_since) {
    const p = haltSinceProjection(c);
    pushBoolField(stale, `${c.name}.has_post`, p.hasPost, c.has_post);
    pushBoolField(stale, `${c.name}.rolling_neg`, p.neg, c.rolling_neg);
    pushNumberField(stale, `${c.name}.rolling_mag_c`, p.magC, c.rolling_mag_c);
    pushNumberField(stale, `${c.name}.threshold_mag_c`, p.thresholdMagC, c.threshold_mag_c);
    pushBoolField(stale, `${c.name}.expected_halts`, p.halts, c.expected_halts);
  }
}

function checkMarketSections(f: OpsMarketGuardFixture, stale: Diff[]): void {
  for (const c of f.rwa_market_hours) {
    const p = rwaProjection(c);
    pushBoolField(stale, `${c.name}.market_open`, p.marketOpen, c.market_open);
    pushBoolField(stale, `${c.name}.expected_block_enter`, p.blockEnter, c.expected_block_enter);
    pushBoolField(stale, `${c.name}.expected_exit`, p.exit, c.expected_exit);
  }
  for (const c of f.volume_auth_fee_ceiling) {
    pushNumberField(
      stale,
      `${c.name}.expected_ceiling_bps`,
      feeCeilingExpect(c),
      c.expected_ceiling_bps,
    );
  }
  for (const c of f.volume_auth_fee_outlier) {
    pushBoolField(stale, `${c.name}.expected_outlier`, feeOutlierExpect(c), c.expected_outlier);
  }
}

function checkOpsTailSections(f: OpsMarketGuardFixture, stale: Diff[]): void {
  for (const c of f.resolve_probe_aux) {
    pushNullableNumberField(stale, `${c.name}.expected_chunk`, probeAuxExpect(c), c.expected_chunk);
  }
  for (const c of f.settlement_retry_state) {
    const derived = c.job_status === "prepared" && !c.has_signature;
    pushBoolField(stale, `${c.name}.prepared_no_sig`, derived, c.prepared_no_sig);
    pushNumberField(stale, `${c.name}.expected_state`, retryStateExpect(c), c.expected_state);
  }
}

// ─── Comparison checks ───────────────────────────────────────────────────────

function rowMismatchLabel(name: string, got: OpsMarketGuardRow | undefined, index: number): Diff {
  if (got === undefined) return `${name}: row ${index} missing`;
  return `${name}: row ${index} is ${got.family}:${got.name}`;
}

function compareHaltEnter(
  cases: ReadonlyArray<HaltEnterCase>,
  rows: ReadonlyArray<OpsMarketGuardRow>,
  start: number,
  diffs: Diff[],
): number {
  let index = start;
  for (const c of cases) {
    const got = rows[index];
    const current = index;
    index += 1;
    if (got === undefined || got.family !== "halt_blocks_enter" || got.name !== c.name) {
      diffs.push(rowMismatchLabel(c.name, got, current));
      continue;
    }
    const want = haltEnterExpect(c);
    if (got.blocks !== want) {
      diffs.push(`${c.name}.blocks: blood ${String(got.blocks)} ts ${String(want)}`);
    }
  }
  return index;
}

function comparePoolCount(
  cases: ReadonlyArray<PoolCountCase>,
  rows: ReadonlyArray<OpsMarketGuardRow>,
  start: number,
  diffs: Diff[],
): number {
  let index = start;
  for (const c of cases) {
    const got = rows[index];
    const current = index;
    index += 1;
    if (got === undefined || got.family !== "pool_count_blocks_enter" || got.name !== c.name) {
      diffs.push(rowMismatchLabel(c.name, got, current));
      continue;
    }
    const want = poolCountExpect(c);
    if (got.blocks !== want) {
      diffs.push(`${c.name}.blocks: blood ${String(got.blocks)} ts ${String(want)}`);
    }
  }
  return index;
}

function compareHaltArmed(
  cases: ReadonlyArray<HaltArmedCase>,
  rows: ReadonlyArray<OpsMarketGuardRow>,
  start: number,
  diffs: Diff[],
): number {
  let index = start;
  for (const c of cases) {
    const got = rows[index];
    const current = index;
    index += 1;
    if (got === undefined || got.family !== "halt_armed" || got.name !== c.name) {
      diffs.push(rowMismatchLabel(c.name, got, current));
      continue;
    }
    const want = haltArmedExpect(c);
    if (got.halts !== want) {
      diffs.push(`${c.name}.halts: blood ${String(got.halts)} ts ${String(want)}`);
    }
  }
  return index;
}

function compareHaltArmedSince(
  cases: ReadonlyArray<HaltArmedSinceCase>,
  rows: ReadonlyArray<OpsMarketGuardRow>,
  start: number,
  diffs: Diff[],
): number {
  let index = start;
  for (const c of cases) {
    const got = rows[index];
    const current = index;
    index += 1;
    if (got === undefined || got.family !== "halt_armed_since" || got.name !== c.name) {
      diffs.push(rowMismatchLabel(c.name, got, current));
      continue;
    }
    const want = haltSinceProjection(c).halts;
    if (got.halts !== want) {
      diffs.push(`${c.name}.halts: blood ${String(got.halts)} ts ${String(want)}`);
    }
  }
  return index;
}

function compareRwaMarketHours(
  cases: ReadonlyArray<RwaMarketHoursCase>,
  rows: ReadonlyArray<OpsMarketGuardRow>,
  start: number,
  diffs: Diff[],
): number {
  let index = start;
  for (const c of cases) {
    const got = rows[index];
    const current = index;
    index += 1;
    if (got === undefined || got.family !== "rwa_market_hours" || got.name !== c.name) {
      diffs.push(rowMismatchLabel(c.name, got, current));
      continue;
    }
    const want = rwaProjection(c);
    if (got.block_enter !== want.blockEnter) {
      diffs.push(
        `${c.name}.block_enter: blood ${String(got.block_enter)} ts ${String(want.blockEnter)}`,
      );
    }
    if (got.exit !== want.exit) {
      diffs.push(`${c.name}.exit: blood ${String(got.exit)} ts ${String(want.exit)}`);
    }
  }
  return index;
}

function compareFeeCeiling(
  cases: ReadonlyArray<FeeCeilingCase>,
  rows: ReadonlyArray<OpsMarketGuardRow>,
  start: number,
  diffs: Diff[],
): number {
  let index = start;
  for (const c of cases) {
    const got = rows[index];
    const current = index;
    index += 1;
    if (got === undefined || got.family !== "volume_auth_fee_ceiling" || got.name !== c.name) {
      diffs.push(rowMismatchLabel(c.name, got, current));
      continue;
    }
    const want = feeCeilingExpect(c);
    if (got.ceiling_bps !== want) {
      diffs.push(`${c.name}.ceiling_bps: blood ${got.ceiling_bps} ts ${want}`);
    }
  }
  return index;
}

function compareFeeOutlier(
  cases: ReadonlyArray<FeeOutlierCase>,
  rows: ReadonlyArray<OpsMarketGuardRow>,
  start: number,
  diffs: Diff[],
): number {
  let index = start;
  for (const c of cases) {
    const got = rows[index];
    const current = index;
    index += 1;
    if (got === undefined || got.family !== "volume_auth_fee_outlier" || got.name !== c.name) {
      diffs.push(rowMismatchLabel(c.name, got, current));
      continue;
    }
    const want = feeOutlierExpect(c);
    if (got.outlier !== want) {
      diffs.push(`${c.name}.outlier: blood ${String(got.outlier)} ts ${String(want)}`);
    }
  }
  return index;
}

function compareProbeAux(
  cases: ReadonlyArray<ProbeAuxCase>,
  rows: ReadonlyArray<OpsMarketGuardRow>,
  start: number,
  diffs: Diff[],
): number {
  let index = start;
  for (const c of cases) {
    const got = rows[index];
    const current = index;
    index += 1;
    if (got === undefined || got.family !== "resolve_probe_aux" || got.name !== c.name) {
      diffs.push(rowMismatchLabel(c.name, got, current));
      continue;
    }
    const want = probeAuxExpect(c);
    if (got.chunk !== want) {
      diffs.push(`${c.name}.chunk: blood ${String(got.chunk)} ts ${String(want)}`);
    }
  }
  return index;
}

function compareRetryState(
  cases: ReadonlyArray<RetryStateCase>,
  rows: ReadonlyArray<OpsMarketGuardRow>,
  start: number,
  diffs: Diff[],
): number {
  let index = start;
  for (const c of cases) {
    const got = rows[index];
    const current = index;
    index += 1;
    if (got === undefined || got.family !== "settlement_retry_state" || got.name !== c.name) {
      diffs.push(rowMismatchLabel(c.name, got, current));
      continue;
    }
    const want = retryStateExpect(c);
    if (got.state !== want) diffs.push(`${c.name}.state: blood ${got.state} ts ${want}`);
  }
  return index;
}

function expectedRowCount(f: OpsMarketGuardFixture): number {
  return (
    f.halt_blocks_enter.length +
    f.pool_count_blocks_enter.length +
    f.halt_armed.length +
    f.halt_armed_since.length +
    f.rwa_market_hours.length +
    f.volume_auth_fee_ceiling.length +
    f.volume_auth_fee_outlier.length +
    f.resolve_probe_aux.length +
    f.settlement_retry_state.length
  );
}

function compareFixtureText(
  f: OpsMarketGuardFixture,
  rows: ReadonlyArray<OpsMarketGuardRow>,
): Diff[] {
  const expectedCount = expectedRowCount(f);
  if (rows.length !== expectedCount) {
    return [`row count blood=${rows.length} fixture=${expectedCount}`];
  }
  const diffs: Diff[] = [];
  let index = 0;
  index = compareHaltEnter(f.halt_blocks_enter, rows, index, diffs);
  index = comparePoolCount(f.pool_count_blocks_enter, rows, index, diffs);
  index = compareHaltArmed(f.halt_armed, rows, index, diffs);
  index = compareHaltArmedSince(f.halt_armed_since, rows, index, diffs);
  index = compareRwaMarketHours(f.rwa_market_hours, rows, index, diffs);
  index = compareFeeCeiling(f.volume_auth_fee_ceiling, rows, index, diffs);
  index = compareFeeOutlier(f.volume_auth_fee_outlier, rows, index, diffs);
  index = compareProbeAux(f.resolve_probe_aux, rows, index, diffs);
  compareRetryState(f.settlement_retry_state, rows, index, diffs);
  return diffs;
}

function checkFixtureText(f: OpsMarketGuardFixture): Diff[] {
  const stale: Diff[] = [];
  checkRiskSections(f, stale);
  checkMarketSections(f, stale);
  checkOpsTailSections(f, stale);
  return stale;
}

const opsMarketGuards = {
  id: "ops-market-guards",
  fixture: "fixtures/ops-market-guard-cases.json",
  checkFixture(text: string): Diff[] {
    const parsed = opsMarketGuardFixture.safeParse(JSON.parse(text));
    if (!parsed.success) return [`ops-market-guards fixture malformed: ${parsed.error.message}`];
    return checkFixtureText(parsed.data);
  },
  compare(text: string, output: string): Diff[] {
    const parsed = opsMarketGuardFixture.safeParse(JSON.parse(text));
    if (!parsed.success) return [`ops-market-guards fixture malformed: ${parsed.error.message}`];
    const rowsParsed = z.array(opsMarketGuardRow).safeParse(JSON.parse(output));
    if (!rowsParsed.success) {
      return [`ops-market-guards blood output malformed: ${rowsParsed.error.message}`];
    }
    return compareFixtureText(parsed.data, rowsParsed.data);
  },
};

export { opsMarketGuards };
