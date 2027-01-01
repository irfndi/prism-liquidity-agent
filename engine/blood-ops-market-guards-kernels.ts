// oxlint-disable anti-slop/no-unsafe-dictionary-type -- the Blood kernel doc is assembled from per-section typed row literals; zod pins the response.
/**
 * Blood-primary dispatch for the `ops-market-guards` kernel family.
 *
 * Ten integer kernels (rolling-PnL halt gate, per-pool cap gate, halt-armed
 * state, RWA market-hours ENTER/EXIT gates, fee-rate ceiling/outlier band,
 * settlement dyadic-probe selection and the settlement retry state machine)
 * dispatch through the shared primary batch path (`runBloodKernelBatchPrimary`)
 * regardless of the opt-in worker/shadow flags and carry no TypeScript twin on
 * the live paths. The float projections stay TypeScript at the ingestion edge
 * (whole-cent rolling-PnL magnitudes, rounded fee-rate bps, host-projected
 * NYSE session open, safe-integer atomic chunk/floors, transient error regex
 * classification).
 *
 * Failure policy per gate:
 *  - rolling-PnL halt risk gate (`halt_blocks_enter`) — fail CLOSED: on a
 *    kernel outage new capital is blocked (protective breaker).
 *  - per-pool cap risk gate (`pool_count_blocks_enter`) — fail CLOSED: on a
 *    kernel outage ENTER is refused (the cap cannot be proven respected).
 *  - rolling halt signal (`halt_armed_since`) — fail SAFE: no halt is armed on
 *    a kernel outage (matches the DB-read fail-open policy; avoids freezing
 *    the engine on an internal outage).
 *  - RWA ENTER block (`rwa_market_hours_blocks_enter`) — fail CLOSED: block
 *    ENTER when the protective gate cannot decide.
 *  - RWA EXIT (`rwa_market_hours_exits`) — fail SAFE: never force-liquidate an
 *    open position on a kernel outage.
 *  - fee-rate ceiling/outlier (`volume_auth_fee_rate_*`) — fail CLOSED: an
 *    unavailable band verdict applies the outlier penalty, so a kernel outage
 *    cannot inflate volume authenticity.
 *  - settlement probe selection (`resolve_probe_aux`) — fail CLOSED: no chunk
 *    is selected, so the sale fails retryably instead of submitting an
 *    unguarded size.
 *  - settlement retry state (`settlement_retry_state`) — fail SAFE: keep the
 *    job retryable within expiry (or prepared when no signature exists, never
 *    re-quoting an ambiguous prepared settlement); expired jobs still
 *    terminalize.
 */
import { z } from "zod";
import {
  BloodKernelWorkerError,
  runBloodKernelBatchPrimary,
  type BloodKernelWorker,
} from "./blood-kernels-worker.js";
import { createLogger } from "./logger.js";
import { volumeAuthFeeRateBandFacts } from "./strategy-service.js";
import type { JsonValue, PoolState } from "./types.js";

const FAMILY = "ops-market-guards";
const logger = createLogger("blood-ops-market-guards-kernels");

export interface OpsMarketGuardKernelDeps {
  readonly worker?: BloodKernelWorker | undefined;
  readonly env?: Readonly<Record<string, string | undefined>> | undefined;
}

interface OpsCaseDoc {
  readonly halt_blocks_enter: ReadonlyArray<Record<string, unknown>>;
  readonly pool_count_blocks_enter: ReadonlyArray<Record<string, unknown>>;
  readonly halt_armed: ReadonlyArray<Record<string, unknown>>;
  readonly halt_armed_since: ReadonlyArray<Record<string, unknown>>;
  readonly rwa_market_hours: ReadonlyArray<Record<string, unknown>>;
  readonly volume_auth_fee_ceiling: ReadonlyArray<Record<string, unknown>>;
  readonly volume_auth_fee_outlier: ReadonlyArray<Record<string, unknown>>;
  readonly resolve_probe_aux: ReadonlyArray<Record<string, unknown>>;
  readonly settlement_retry_state: ReadonlyArray<Record<string, unknown>>;
}

function emptyDoc(): OpsCaseDoc {
  return {
    halt_blocks_enter: [],
    pool_count_blocks_enter: [],
    halt_armed: [],
    halt_armed_since: [],
    rwa_market_hours: [],
    volume_auth_fee_ceiling: [],
    volume_auth_fee_outlier: [],
    resolve_probe_aux: [],
    settlement_retry_state: [],
  };
}

const rowSchema = z.array(
  z.discriminatedUnion("family", [
    z.object({ family: z.literal("halt_blocks_enter"), name: z.string(), blocks: z.boolean() }),
    z.object({
      family: z.literal("pool_count_blocks_enter"),
      name: z.string(),
      blocks: z.boolean(),
    }),
    z.object({ family: z.literal("halt_armed"), name: z.string(), halts: z.boolean() }),
    z.object({ family: z.literal("halt_armed_since"), name: z.string(), halts: z.boolean() }),
    z.object({
      family: z.literal("rwa_market_hours"),
      name: z.string(),
      block_enter: z.boolean(),
      exit: z.boolean(),
    }),
    z.object({
      family: z.literal("volume_auth_fee_ceiling"),
      name: z.string(),
      ceiling_bps: z.number().int().nonnegative(),
    }),
    z.object({
      family: z.literal("volume_auth_fee_outlier"),
      name: z.string(),
      outlier: z.boolean(),
    }),
    z.object({
      family: z.literal("resolve_probe_aux"),
      name: z.string(),
      chunk: z.number().int().nonnegative().nullable(),
    }),
    z.object({
      family: z.literal("settlement_retry_state"),
      name: z.string(),
      state: z.number().int().nonnegative(),
    }),
  ]),
);

type OpsRow = z.infer<typeof rowSchema>[number];

async function dispatch(
  doc: OpsCaseDoc,
  deps: OpsMarketGuardKernelDeps = {},
): Promise<ReadonlyArray<OpsRow> | null> {
  // SAFETY: the kernel document is plain JSON built from typed projection
  // rows (booleans, safe integers, strings and nulls only).
  const args = JSON.parse(JSON.stringify(doc)) as JsonValue;
  try {
    const [rows] = await runBloodKernelBatchPrimary(
      [{ family: FAMILY, args, schema: rowSchema }] as const,
      { worker: deps.worker, env: deps.env },
    );
    return rows;
  } catch (error) {
    const code = error instanceof BloodKernelWorkerError ? error.code : "worker_crashed";
    const message = error instanceof Error ? error.message : String(error);
    logger.debug(
      `[${FAMILY}] Blood kernel unavailable (${code}: ${message}) — applying the documented failure policy`,
    );
    return null;
  }
}

function safeNonNegInt(value: number): boolean {
  return Number.isSafeInteger(value) && value >= 0;
}

export interface OpsRiskGuardsInput {
  readonly isEnter: boolean;
  readonly halted: boolean;
  readonly poolPresent: boolean;
  readonly openInPool: number;
  readonly maxPerPool: number;
}

export interface OpsRiskGuardsVerdict {
  readonly haltBlocks: boolean;
  readonly poolCapBlocks: boolean;
}

/** Risk gates 2a + 3a in one batch dispatch. Returns null when unavailable. */
export async function opsRiskGuardsKernel(
  input: OpsRiskGuardsInput,
  deps: OpsMarketGuardKernelDeps = {},
): Promise<OpsRiskGuardsVerdict | null> {
  if (
    !safeNonNegInt(input.openInPool) ||
    !safeNonNegInt(input.maxPerPool) ||
    !Number.isSafeInteger(input.maxPerPool)
  ) {
    return null;
  }
  const action = input.isEnter ? "ENTER" : "HOLD";
  const doc: OpsCaseDoc = {
    ...emptyDoc(),
    halt_blocks_enter: [
      { name: "risk-halt", action, halted: input.halted, expected_blocks: false },
    ],
    pool_count_blocks_enter: [
      {
        name: "risk-pool-cap",
        action,
        pool_present: input.poolPresent,
        open_in_pool: input.openInPool,
        max_per_pool: input.maxPerPool,
        expected_blocks: false,
      },
    ],
  };
  const rows = await dispatch(doc, deps);
  if (rows === null) return null;
  const haltRow = rows.find(
    (row): row is Extract<OpsRow, { family: "halt_blocks_enter" }> =>
      row.family === "halt_blocks_enter" && row.name === "risk-halt",
  );
  const poolRow = rows.find(
    (row): row is Extract<OpsRow, { family: "pool_count_blocks_enter" }> =>
      row.family === "pool_count_blocks_enter" && row.name === "risk-pool-cap",
  );
  if (haltRow === undefined || poolRow === undefined) return null;
  return { haltBlocks: haltRow.blocks, poolCapBlocks: poolRow.blocks };
}

export interface RollingPnlHaltInput {
  readonly sum: number | null;
  readonly threshold: number;
  /** Integer magnitude scale (e.g. 100 = whole cents for USD). */
  readonly scale: number;
}

/** Rolling realized-PnL halt signal (`halt_armed_since`). Returns null when
 *  the inputs are out of the integer grid or the kernel is unavailable. */
// oxlint-disable-next-line complexity -- host projections + integer-grid guards document the fail-safe policy.
export async function rollingPnlHaltKernel(
  input: RollingPnlHaltInput,
  deps: OpsMarketGuardKernelDeps = {},
): Promise<boolean | null> {
  if (!Number.isFinite(input.threshold) || !safeNonNegInt(input.scale) || input.scale === 0) {
    return null;
  }
  const hasPost = input.sum !== null;
  if (input.sum !== null && !Number.isFinite(input.sum)) return null;
  const rollingNeg = input.sum !== null && input.sum < 0;
  const rollingMag = input.sum === null ? 0 : Math.round(Math.abs(input.sum) * input.scale);
  const thresholdMag = Math.round(Math.abs(input.threshold) * input.scale);
  if (!safeNonNegInt(rollingMag) || !safeNonNegInt(thresholdMag)) return null;
  const doc: OpsCaseDoc = {
    ...emptyDoc(),
    halt_armed_since: [
      {
        name: "rolling-halt",
        has_post: hasPost,
        rolling_neg: rollingNeg,
        rolling_mag_c: rollingMag,
        threshold_mag_c: thresholdMag,
        expected_halts: false,
      },
    ],
  };
  const rows = await dispatch(doc, deps);
  if (rows === null) return null;
  const row = rows.find(
    (candidate): candidate is Extract<OpsRow, { family: "halt_armed_since" }> =>
      candidate.family === "halt_armed_since" && candidate.name === "rolling-halt",
  );
  return row === undefined ? null : row.halts;
}

export interface RwaMarketHoursKernelInput {
  readonly enabled: boolean;
  readonly isRwa: boolean;
  readonly marketOpen: boolean;
  readonly hasOpenPosition: boolean;
}

export interface RwaMarketHoursKernelVerdict {
  readonly blockEnter: boolean;
  readonly recommendExit: boolean;
}

/** RWA market-hours ENTER block + EXIT gates. Returns null when unavailable. */
export async function rwaMarketHoursKernel(
  input: RwaMarketHoursKernelInput,
  deps: OpsMarketGuardKernelDeps = {},
): Promise<RwaMarketHoursKernelVerdict | null> {
  const doc: OpsCaseDoc = {
    ...emptyDoc(),
    rwa_market_hours: [
      {
        name: "rwa-hours",
        enabled: input.enabled,
        is_rwa: input.isRwa,
        market_open: input.marketOpen,
        has_open_position: input.hasOpenPosition,
        expected_block_enter: false,
        expected_exit: false,
      },
    ],
  };
  const rows = await dispatch(doc, deps);
  if (rows === null) return null;
  const row = rows.find(
    (candidate): candidate is Extract<OpsRow, { family: "rwa_market_hours" }> =>
      candidate.family === "rwa_market_hours" && candidate.name === "rwa-hours",
  );
  if (row === undefined) return null;
  return { blockEnter: row.block_enter, recommendExit: row.exit };
}

interface VolumeAuthFeeRateKernelInput {
  readonly measured: boolean;
  readonly feeBps: number;
  readonly hasConfig: boolean;
  readonly baseBps: number;
  readonly dynamicBps: number;
}

export interface VolumeAuthFeeRateKernelVerdict {
  readonly ceilingBps: number;
  readonly outlier: boolean;
}

/** Fee-rate ceiling + outlier band. Returns null when unavailable or out of grid. */
async function volumeAuthFeeRateKernel(
  input: VolumeAuthFeeRateKernelInput,
  deps: OpsMarketGuardKernelDeps = {},
): Promise<VolumeAuthFeeRateKernelVerdict | null> {
  if (
    !safeNonNegInt(input.feeBps) ||
    !safeNonNegInt(input.baseBps) ||
    !safeNonNegInt(input.dynamicBps)
  ) {
    return null;
  }
  const doc: OpsCaseDoc = {
    ...emptyDoc(),
    volume_auth_fee_ceiling: [
      {
        name: "fee-ceiling",
        has_config: input.hasConfig,
        base_bps: input.baseBps,
        dynamic_bps: input.dynamicBps,
        expected_ceiling_bps: 0,
      },
    ],
    volume_auth_fee_outlier: [
      {
        name: "fee-outlier",
        measured: input.measured,
        fee_bps: input.feeBps,
        has_config: input.hasConfig,
        base_bps: input.baseBps,
        dynamic_bps: input.dynamicBps,
        expected_outlier: false,
      },
    ],
  };
  const rows = await dispatch(doc, deps);
  if (rows === null) return null;
  const ceilingRow = rows.find(
    (candidate): candidate is Extract<OpsRow, { family: "volume_auth_fee_ceiling" }> =>
      candidate.family === "volume_auth_fee_ceiling" && candidate.name === "fee-ceiling",
  );
  const outlierRow = rows.find(
    (candidate): candidate is Extract<OpsRow, { family: "volume_auth_fee_outlier" }> =>
      candidate.family === "volume_auth_fee_outlier" && candidate.name === "fee-outlier",
  );
  if (ceilingRow === undefined || outlierRow === undefined) return null;
  return { ceilingBps: ceilingRow.ceiling_bps, outlier: outlierRow.outlier };
}

export interface OpsProbeAttemptInput {
  readonly chunk: number;
  /** 0 = failed, 1 = breaching, 2 = withinCap. */
  readonly outcome: 0 | 1 | 2;
}

/** Settlement sale dyadic-probe selection. Returns null when unavailable or
 *  when no probe/floor chunk is selected (both fail closed in the caller). */
export async function resolveDyadicSaleProbeKernel(
  probes: ReadonlyArray<OpsProbeAttemptInput>,
  floor: number | null,
  deps: OpsMarketGuardKernelDeps = {},
): Promise<number | null> {
  if (floor !== null && !safeNonNegInt(floor)) return null;
  if (!probes.every((probe) => safeNonNegInt(probe.chunk))) return null;
  const doc: OpsCaseDoc = {
    ...emptyDoc(),
    resolve_probe_aux: [
      {
        name: "probe",
        probes: probes.map((probe) => ({ chunk: probe.chunk, outcome: probe.outcome })),
        floor,
        expected_chunk: null,
      },
    ],
  };
  const rows = await dispatch(doc, deps);
  if (rows === null) return null;
  const row = rows.find(
    (candidate): candidate is Extract<OpsRow, { family: "resolve_probe_aux" }> =>
      candidate.family === "resolve_probe_aux" && candidate.name === "probe",
  );
  return row === undefined ? null : row.chunk;
}

export interface SettlementRetryStateInput {
  readonly preparedNoSig: boolean;
  readonly transient: boolean;
  readonly expired: boolean;
  /** True only when finalized height > lastValidBlockHeight AND the
   *  signature re-check is still not_found. */
  readonly blockhashExpiredConfirmed?: boolean | undefined;
}

/** Settlement retry state machine: 0 terminal, 1 retryable, 2 prepared,
 *  3 retryable after confirmed blockhash expiry (clear dead signature). */
export async function settlementRetryStateKernel(
  input: SettlementRetryStateInput,
  deps: OpsMarketGuardKernelDeps = {},
): Promise<0 | 1 | 2 | 3 | null> {
  const doc: OpsCaseDoc = {
    ...emptyDoc(),
    settlement_retry_state: [
      {
        name: "retry-state",
        prepared_no_sig: input.preparedNoSig,
        transient: input.transient,
        expired: input.expired,
        blockhash_expired_confirmed: input.blockhashExpiredConfirmed ?? false,
        expected_state: 0,
      },
    ],
  };
  const rows = await dispatch(doc, deps);
  if (rows === null) return null;
  const row = rows.find(
    (candidate): candidate is Extract<OpsRow, { family: "settlement_retry_state" }> =>
      candidate.family === "settlement_retry_state" && candidate.name === "retry-state",
  );
  if (row === undefined) return null;
  if (row.state === 0 || row.state === 1 || row.state === 2 || row.state === 3) return row.state;
  return null;
}

/**
 * Shared per-pool projection into the fee-band kernel input. Returns null
 * when the pool is outside the documented contract (unmeasured volume or an
 * operand outside the integer grid) so both the single-pool and batched
 * helpers apply the identical fail-closed `null` policy.
 */
function volumeAuthFeeRateInputForPool(pool: PoolState): VolumeAuthFeeRateKernelInput | null {
  if (!(pool.volume24hUsd > 0)) return null;
  const facts = volumeAuthFeeRateBandFacts(pool);
  if (
    !safeNonNegInt(facts.feeRateBps) ||
    !safeNonNegInt(facts.baseBps) ||
    !safeNonNegInt(facts.dynamicBps)
  ) {
    return null;
  }
  return {
    measured: true,
    feeBps: facts.feeRateBps,
    hasConfig: facts.hasConfig,
    baseBps: facts.baseBps,
    dynamicBps: facts.dynamicBps,
  };
}

/**
 * Fee-rate band verdict for one pool (measured fees only). Returns null when
 * the kernel is unavailable or the projected inputs are out of the integer
 * grid; callers apply the fail-closed band verdict.
 */
export async function volumeAuthFeeBandForPoolKernel(
  pool: PoolState,
  deps: OpsMarketGuardKernelDeps = {},
): Promise<VolumeAuthFeeRateKernelVerdict | null> {
  const input = volumeAuthFeeRateInputForPool(pool);
  if (input === null) return null;
  return volumeAuthFeeRateKernel(input, deps);
}

/** Pools per `ops-market-guards` round-trip: bounded so one huge discovery
 *  page cannot produce an oversized NDJSON document. */
const FEE_BAND_BATCH_SIZE = 100;

/**
 * Batched twin of `volumeAuthFeeBandForPoolKernel`: evaluates every pool's
 * fee-rate band in chunked `ops-market-guards` round-trips and returns one
 * verdict (or the per-pool fail-closed `null`) in input order. Rows carry a
 * unique index-derived name so the kernel's opaque name echo maps each result
 * back to its pool. A chunk-level failure (worker error, malformed response,
 * missing row) re-runs that chunk's pools through the single-pool kernel so
 * one bad pool or row never drops healthy pools' verdicts.
 */
export async function volumeAuthFeeBandForPoolsKernel(
  pools: ReadonlyArray<PoolState>,
  deps: OpsMarketGuardKernelDeps = {},
): Promise<ReadonlyArray<VolumeAuthFeeRateKernelVerdict | null>> {
  const results: Array<VolumeAuthFeeRateKernelVerdict | null> = pools.map(() => null);
  const eligible: Array<{ readonly index: number; readonly input: VolumeAuthFeeRateKernelInput }> =
    [];
  pools.forEach((pool, index) => {
    const input = volumeAuthFeeRateInputForPool(pool);
    if (input !== null) eligible.push({ index, input });
  });
  for (let start = 0; start < eligible.length; start += FEE_BAND_BATCH_SIZE) {
    const chunk = eligible.slice(start, start + FEE_BAND_BATCH_SIZE).map((entry) => ({
      ...entry,
      name: `fee-band-${entry.index}`,
    }));
    const verdicts = await evaluateFeeBandChunk(chunk, deps);
    verdicts.forEach((verdict, offset) => {
      const entry = chunk[offset];
      if (entry !== undefined) results[entry.index] = verdict;
    });
  }
  return results;
}

interface FeeBandChunkEntry {
  readonly index: number;
  readonly name: string;
  readonly input: VolumeAuthFeeRateKernelInput;
}

async function evaluateFeeBandChunk(
  chunk: ReadonlyArray<FeeBandChunkEntry>,
  deps: OpsMarketGuardKernelDeps,
): Promise<ReadonlyArray<VolumeAuthFeeRateKernelVerdict | null>> {
  const ceiling = chunk.map((entry) => ({
    name: entry.name,
    has_config: entry.input.hasConfig,
    base_bps: entry.input.baseBps,
    dynamic_bps: entry.input.dynamicBps,
    expected_ceiling_bps: 0,
  }));
  const outlier = chunk.map((entry) => ({
    name: entry.name,
    measured: entry.input.measured,
    fee_bps: entry.input.feeBps,
    has_config: entry.input.hasConfig,
    base_bps: entry.input.baseBps,
    dynamic_bps: entry.input.dynamicBps,
    expected_outlier: false,
  }));
  const rows = await dispatch(
    { ...emptyDoc(), volume_auth_fee_ceiling: ceiling, volume_auth_fee_outlier: outlier },
    deps,
  );
  const ceilingByName = new Map<string, number>();
  const outlierByName = new Map<string, boolean>();
  for (const row of rows ?? []) {
    if (row.family === "volume_auth_fee_ceiling") ceilingByName.set(row.name, row.ceiling_bps);
    else if (row.family === "volume_auth_fee_outlier") outlierByName.set(row.name, row.outlier);
  }
  const verdicts: Array<VolumeAuthFeeRateKernelVerdict | null> = [];
  for (const entry of chunk) {
    const ceilingBps = ceilingByName.get(entry.name);
    const outlierFlag = outlierByName.get(entry.name);
    if (rows !== null && ceilingBps !== undefined && outlierFlag !== undefined) {
      verdicts.push({ ceilingBps, outlier: outlierFlag });
    } else {
      // A failed chunk or a row missing from an otherwise valid combined
      // response: isolate the pool through the single-pool path.
      verdicts.push(await volumeAuthFeeRateKernel(entry.input, deps));
    }
  }
  return verdicts;
}
