// oxlint-disable anti-slop/no-unsafe-dictionary-type -- batch results are keyed by request key; each request read() pins the typed schema output.
/**
 * Batched Blood kernel access for the entry / screening / sizing pipeline.
 *
 * Each helper builds the integer-exact input document for one kernel family
 * and pairs it with the TypeScript oracle as the fallback. Callers collect
 * the requests they need for one pool-cycle and dispatch them together with
 * `runBloodEntryBatch` — one NDJSON round-trip through the persistent worker
 * instead of one per kernel.
 *
 * Most families stay opt-in behind `PRISM_BLOOD_KERNEL_WORKER` /
 * `PRISM_BLOOD_KERNEL_SHADOW`. The volume-auth, bin-utilization, `entry-band`,
 * `runner-guards` (runner provenance) and `sol-bid` (research-lane active)
 * helpers are Blood primary: they always dispatch, carry no TS oracle, and
 * fall back on worker absence or failure to their documented fail-closed
 * policy value.
 */
import { z } from "zod";
import {
  runBloodKernelBatchWithFallback,
  type BloodKernelBatchFallbackTask,
  type BloodKernelWorker,
} from "./blood-kernels-worker.js";
import {
  evaluateDowntrendAndMcapGuard,
  fractionToBps,
  type DowntrendAndMcapGuardInput,
} from "./downtrend-entry-guard.js";
import { effectiveEntryMinTicketUsd, type MinTicketFloorInput } from "./entry-sizing.js";
import { usdBelowUsdThreshold, usdToMicroUsd } from "./fixed-usd.js";
import type { JsonValue } from "./types.js";

export interface BloodEntryBatchDeps {
  readonly worker?: BloodKernelWorker | undefined;
  readonly env?: Readonly<Record<string, string | undefined>> | undefined;
  readonly pool?: string | undefined;
  readonly nowMs?: (() => number) | undefined;
  readonly warn?: ((line: string) => void) | undefined;
  readonly mismatchLogIntervalMs?: number | undefined;
}

export interface BloodEntryKernelRequest<T> {
  readonly key: string;
  readonly task: BloodKernelBatchFallbackTask<T>;
  /** Extract this request's typed decision from the batch result map. */
  readonly read: (result: Record<string, unknown>) => T;
}

/**
 * Dispatch every request in one batched worker round-trip and return the
 * decisions keyed by request key. Per-item errors, timeouts, and shadow
 * mismatches fall back to the task's TypeScript oracle — or, for the Blood
 * primary families, to their documented worker-absent policy value.
 */
export async function runBloodEntryBatch(
  requests: ReadonlyArray<BloodEntryKernelRequest<unknown>>,
  deps: BloodEntryBatchDeps = {},
): Promise<Record<string, unknown>> {
  if (requests.length === 0) return {};
  const results = await runBloodKernelBatchWithFallback(
    requests.map((request) => request.task),
    deps,
  );
  const out: Record<string, unknown> = {};
  requests.forEach((request, index) => {
    out[request.key] = results[index] ?? request.task.fallback();
  });
  return out;
}

function readKey<T>(key: string): (result: Record<string, unknown>) => T {
  return (result) => {
    // SAFETY: the batch runner writes each key with the task's schema/fallback
    // output, whose type is pinned by the builder that created this request.
    return result[key] as T;
  };
}

// ─── volume-auth ────────────────────────────────────────────────────────────

export interface VolumeAuthRow {
  readonly name: string;
  readonly measured: boolean;
  readonly authMilli: number;
  readonly floorMilli: number;
}

export interface VolumeAuthDecision {
  readonly passes: boolean;
  readonly fires: boolean;
}

const volumeAuthOutputSchema = z
  .array(z.object({ name: z.string(), passes: z.boolean(), fires: z.boolean() }))
  .transform((rows) => {
    const out: Record<string, VolumeAuthDecision> = {};
    for (const row of rows) out[row.name] = { passes: row.passes, fires: row.fires };
    return out;
  });

export interface VolumeAuthRequestOptions {
  /**
   * Decision returned when the primary kernel is unavailable. Gate call paths
   * fail closed (`fires: true` rejects the pool/exit candidate); the exit
   * predicate passes `false` so a missing kernel never liquidates a position.
   */
  readonly unavailableFires?: boolean | undefined;
}

export function volumeAuthRequest(
  key: string,
  rows: readonly VolumeAuthRow[],
  options: VolumeAuthRequestOptions = {},
): BloodEntryKernelRequest<Record<string, VolumeAuthDecision>> {
  const unavailableFires = options.unavailableFires ?? true;
  const fallback: Record<string, VolumeAuthDecision> = {};
  for (const row of rows) {
    fallback[row.name] = { passes: false, fires: unavailableFires };
  }
  const args: JsonValue = {
    cases: rows.map((row) => ({
      name: row.name,
      measured: row.measured,
      auth_milli: row.authMilli,
      threshold: 0,
      floor_milli: row.floorMilli,
      expected_pass: false,
      expected_fires: false,
    })),
  };
  return {
    key,
    task: {
      family: "volume-auth",
      args,
      schema: volumeAuthOutputSchema,
      fallback: () => fallback,
      primary: true,
    },
    read: readKey<Record<string, VolumeAuthDecision>>(key),
  };
}

// ─── bin-utilization ────────────────────────────────────────────────────────

export interface BinUtilizationRow {
  readonly name: string;
  readonly binKnown: boolean;
  readonly activeCount: number;
  readonly totalBins: number;
  readonly thresholdBps: number;
}

export interface BinUtilizationDecision {
  readonly below: boolean;
  readonly above: boolean;
}

const binUtilizationOutputSchema = z
  .array(z.object({ name: z.string(), below: z.boolean(), above: z.boolean() }))
  .transform((rows) => {
    const out: Record<string, BinUtilizationDecision> = {};
    for (const row of rows) out[row.name] = { below: row.below, above: row.above };
    return out;
  });

export function binUtilizationRequest(
  key: string,
  rows: readonly BinUtilizationRow[],
): BloodEntryKernelRequest<Record<string, BinUtilizationDecision>> {
  const fallback: Record<string, BinUtilizationDecision> = {};
  for (const row of rows) {
    fallback[row.name] = { below: true, above: false };
  }
  const args: JsonValue = {
    cases: rows.map((row) => ({
      name: row.name,
      bin_known: row.binKnown,
      active_count: row.activeCount,
      total_bins: row.totalBins,
      threshold: row.thresholdBps / 10_000,
      threshold_bps: row.thresholdBps,
      expected_below: false,
      expected_above: false,
    })),
  };
  return {
    key,
    task: {
      family: "bin-utilization",
      args,
      schema: binUtilizationOutputSchema,
      fallback: () => fallback,
      primary: true,
    },
    read: readKey<Record<string, BinUtilizationDecision>>(key),
  };
}

// ─── market-gate ────────────────────────────────────────────────────────────

export interface MarketGateRow {
  readonly name: string;
  readonly feesMicro: bigint;
  readonly volumeMicro: bigint;
  readonly tvlMicro: bigint;
  readonly minAprPpm: number;
  readonly minTurnoverPpm: number;
  readonly maxTurnoverPpm: number;
}

export interface MarketGateDecision {
  readonly feeAprBelow: boolean;
  readonly turnoverBelow: boolean;
  readonly turnoverAbove: boolean;
}

const marketGateOutputSchema = z
  .array(
    z.object({
      name: z.string(),
      fee_apr_below: z.boolean(),
      turnover_below: z.boolean(),
      turnover_above: z.boolean(),
    }),
  )
  .transform((rows) => {
    const out: Record<string, MarketGateDecision> = {};
    for (const row of rows) {
      out[row.name] = {
        feeAprBelow: row.fee_apr_below,
        turnoverBelow: row.turnover_below,
        turnoverAbove: row.turnover_above,
      };
    }
    return out;
  });

function feeAprFallback(feesMicro: bigint, tvlMicro: bigint, minAprPpm: number): boolean {
  return feesMicro * 365n * 1_000_000n < BigInt(minAprPpm) * tvlMicro;
}

function turnoverFallback(volumeMicro: bigint, tvlMicro: bigint, minTurnoverPpm: number): boolean {
  return volumeMicro * 1_000_000n < BigInt(minTurnoverPpm) * tvlMicro;
}

function turnoverCeilingFallback(
  volumeMicro: bigint,
  tvlMicro: bigint,
  maxTurnoverPpm: number,
): boolean {
  return volumeMicro * 1_000_000n > BigInt(maxTurnoverPpm) * tvlMicro;
}

function u64(value: bigint): number | null {
  if (value < 0n || value > BigInt(Number.MAX_SAFE_INTEGER)) return null;
  return Number(value);
}

export function marketGateRequest(
  key: string,
  rows: readonly MarketGateRow[],
): BloodEntryKernelRequest<Record<string, MarketGateDecision>> | null {
  const cases: Array<Record<string, JsonValue>> = [];
  const fallback: Record<string, MarketGateDecision> = {};
  for (const row of rows) {
    const feesMicro = u64(row.feesMicro);
    const volumeMicro = u64(row.volumeMicro);
    const tvlMicro = u64(row.tvlMicro);
    if (feesMicro === null || volumeMicro === null || tvlMicro === null) {
      fallback[row.name] = {
        feeAprBelow: feeAprFallback(row.feesMicro, row.tvlMicro, row.minAprPpm),
        turnoverBelow: turnoverFallback(row.volumeMicro, row.tvlMicro, row.minTurnoverPpm),
        turnoverAbove: turnoverCeilingFallback(row.volumeMicro, row.tvlMicro, row.maxTurnoverPpm),
      };
      continue;
    }
    fallback[row.name] = {
      feeAprBelow: feeAprFallback(row.feesMicro, row.tvlMicro, row.minAprPpm),
      turnoverBelow: turnoverFallback(row.volumeMicro, row.tvlMicro, row.minTurnoverPpm),
      turnoverAbove: turnoverCeilingFallback(row.volumeMicro, row.tvlMicro, row.maxTurnoverPpm),
    };
    cases.push({
      name: row.name,
      fees_micro: feesMicro,
      volume_micro: volumeMicro,
      tvl_micro: tvlMicro,
      min_apr_ppm: row.minAprPpm,
      min_turnover_ppm: row.minTurnoverPpm,
      max_turnover_ppm: row.maxTurnoverPpm,
      expected_fee_apr_below: false,
      expected_turnover_below: false,
      expected_turnover_above: false,
    });
  }
  if (cases.length !== rows.length) return null;
  return {
    key,
    task: {
      family: "market-gate",
      args: { cases },
      schema: marketGateOutputSchema,
      fallback: () => fallback,
    },
    read: readKey<Record<string, MarketGateDecision>>(key),
  };
}

// ─── downtrend-guard ────────────────────────────────────────────────────────

export interface DowntrendGuardRow {
  readonly name: string;
  readonly input: DowntrendAndMcapGuardInput;
}

const downtrendOutputSchema = z
  .array(
    z.object({
      family: z.string(),
      name: z.string(),
      verdict: z.number().int(),
    }),
  )
  .transform((rows) => {
    const out: Record<string, number> = {};
    for (const row of rows) out[row.name] = row.verdict;
    return out;
  });

function guardMicro(value: number | null | undefined): number | null {
  if (value === null || value === undefined || !Number.isFinite(value) || value <= 0) return null;
  const micro = usdToMicroUsd(value);
  if (micro === null || micro < 0n) return null;
  const safe = Number(micro);
  return Number.isSafeInteger(safe) ? safe : null;
}

interface GuardBps {
  readonly known: boolean;
  readonly bps: number;
}

function guardBps(value: number | null | undefined): GuardBps {
  const bps = fractionToBps(value ?? null);
  return { known: bps !== null, bps: bps ?? 0 };
}

// oxlint-disable-next-line complexity -- representability guards keep non-integer-exact rows on the TS path.
export function downtrendGuardRequest(
  key: string,
  rows: readonly DowntrendGuardRow[],
): BloodEntryKernelRequest<Record<string, number>> {
  const fallback: Record<string, number> = {};
  const combined: Array<Record<string, JsonValue>> = [];
  const skipped = new Set<string>();
  for (const row of rows) {
    fallback[row.name] = evaluateDowntrendAndMcapGuard(row.input).verdict;
    const tokenValue =
      positiveFinite(row.input.tokenMcapUsd) ?? positiveFinite(row.input.tokenFdvUsd);
    const tokenKnown = tokenValue !== null;
    const minFloor = positiveFinite(row.input.minTokenMcapUsd);
    const floorKnown = minFloor !== null;
    const tokenMicro = tokenKnown ? guardMicro(tokenValue) : 0;
    const floorMicro = floorKnown ? guardMicro(minFloor) : 0;
    if (tokenMicro === null || floorMicro === null) {
      skipped.add(row.name);
      continue;
    }
    const drawdown = guardBps(row.input.drawdownFrom24hHighPct);
    const change24h = guardBps(row.input.priceChange24hPct);
    const change1h = guardBps(row.input.priceChange1hPct);
    if (
      !Number.isSafeInteger(drawdown.bps) ||
      !Number.isSafeInteger(change24h.bps) ||
      !Number.isSafeInteger(change1h.bps)
    ) {
      skipped.add(row.name);
      continue;
    }
    combined.push({
      name: row.name,
      is_major: row.input.isMajor,
      guard_enabled: row.input.deadCatBounceGuardEnabled !== false,
      token_known: tokenKnown,
      token_mcap_micro: tokenMicro,
      floor_known: floorKnown,
      min_mcap_micro: floorMicro,
      drawdown_known: drawdown.known,
      drawdown_bps: drawdown.bps,
      change24h_known: change24h.known,
      change24h_bps: change24h.bps,
      change1h_known: change1h.known,
      change1h_bps: change1h.bps,
      expected_verdict: 0,
    });
  }
  const schema =
    skipped.size === 0
      ? downtrendOutputSchema
      : downtrendOutputSchema.transform((parsed) => {
          const merged = { ...parsed };
          for (const name of skipped) merged[name] = fallback[name] ?? 0;
          return merged;
        });
  return {
    key,
    task: {
      family: "downtrend-guard",
      args: { chart: [], mcap: [], combined },
      schema,
      fallback: () => fallback,
    },
    read: readKey<Record<string, number>>(key),
  };
}

function positiveFinite(value: number | null | undefined): number | null {
  if (value === null || value === undefined || !Number.isFinite(value) || value <= 0) return null;
  return value;
}

// ─── entry-band ─────────────────────────────────────────────────────────────

export interface EntryBandRow {
  readonly name: string;
  readonly dipOffset: number;
  readonly halfWidth: number;
}

const entryBandOutputSchema = z
  .array(
    z.object({
      family: z.string(),
      name: z.string(),
      fits: z.boolean(),
    }),
  )
  .transform((rows) => {
    const out: Record<string, boolean> = {};
    for (const row of rows) if (row.family === "band") out[row.name] = row.fits;
    return out;
  });

export function entryBandRequest(
  key: string,
  rows: readonly EntryBandRow[],
): BloodEntryKernelRequest<Record<string, boolean>> {
  // Worker-absent failure policy: fail closed — no band is approved unless the
  // Blood `entry-band` kernel returns a fit, so the runner band gate refuses.
  const fallback: Record<string, boolean> = {};
  for (const row of rows) fallback[row.name] = false;
  return {
    key,
    task: {
      family: "entry-band",
      args: {
        cases: rows.map((row) => ({
          name: row.name,
          dip_offset: row.dipOffset,
          half_width: row.halfWidth,
          expected_min_dip_offset: 0,
          expected_fits: false,
          expected_clamped: 0,
        })),
        funded_bounds: [],
        oor_side: [],
      },
      schema: entryBandOutputSchema,
      fallback: () => fallback,
      primary: true,
    },
    read: readKey<Record<string, boolean>>(key),
  };
}

// ─── runner-guards (runner provenance) ──────────────────────────────────────

export interface RunnerProvenanceRow {
  readonly name: string;
  readonly modeEnabled: boolean;
  readonly isLaunch: boolean;
  readonly inLaunchScan: boolean;
  readonly runner: boolean;
}

const runnerProvenanceOutputSchema = z
  .array(
    z.object({
      family: z.string(),
      name: z.string(),
      provenance: z.boolean(),
    }),
  )
  .transform((rows) => {
    const out: Record<string, boolean> = {};
    for (const row of rows) {
      if (row.family === "runner_provenance") out[row.name] = row.provenance;
    }
    return out;
  });

export function runnerProvenanceRequest(
  key: string,
  rows: readonly RunnerProvenanceRow[],
): BloodEntryKernelRequest<Record<string, boolean>> {
  // Worker-absent failure policy: fail closed — no runner-launch provenance
  // without the Blood `runner-guards` kernel verdict.
  const fallback: Record<string, boolean> = {};
  for (const row of rows) fallback[row.name] = false;
  return {
    key,
    task: {
      family: "runner-guards",
      args: {
        runner_provenance: rows.map((row) => ({
          name: row.name,
          mode_enabled: row.modeEnabled,
          is_launch: row.isLaunch,
          in_launch_scan: row.inLaunchScan,
          runner: row.runner,
          expected_provenance: false,
        })),
        scale_in_band: [],
        scale_in_topup: [],
        net_bleed_range: [],
        falling_knife: [],
      },
      schema: runnerProvenanceOutputSchema,
      fallback: () => fallback,
      primary: true,
    },
    read: readKey<Record<string, boolean>>(key),
  };
}

// ─── sol-bid (research-lane active) ─────────────────────────────────────────

export interface SolBidLaneRow {
  readonly name: string;
  readonly enabled: boolean;
  readonly paper: boolean;
}

const solBidLaneOutputSchema = z
  .array(
    z.object({
      family: z.string(),
      name: z.string(),
      verdict: z.boolean(),
    }),
  )
  .transform((rows) => {
    const out: Record<string, boolean> = {};
    for (const row of rows) if (row.family === "sol_bid_paper_runs") out[row.name] = row.verdict;
    return out;
  });

export function solBidLaneRequest(
  key: string,
  rows: readonly SolBidLaneRow[],
): BloodEntryKernelRequest<Record<string, boolean>> {
  // Worker-absent failure policy: fail closed — the research lane reports
  // inactive without the Blood `sol-bid` kernel verdict; the entry-band and
  // provenance policy denials above keep runner geometry closed as well.
  const fallback: Record<string, boolean> = {};
  for (const row of rows) fallback[row.name] = false;
  return {
    key,
    task: {
      family: "sol-bid",
      args: {
        lane: rows.map((row) => ({
          name: row.name,
          enabled: row.enabled,
          paper: row.paper,
          expected_runs: false,
        })),
        width: [],
        entry: [],
        fill: [],
      },
      schema: solBidLaneOutputSchema,
      fallback: () => fallback,
      primary: true,
    },
    read: readKey<Record<string, boolean>>(key),
  };
}

// ─── ticket-sizing (effective min ticket) ───────────────────────────────────

export interface MinTicketRow {
  readonly name: string;
  readonly sizeUsd: number | undefined;
  readonly input: MinTicketFloorInput;
}

const ticketSizingOutputSchema = z
  .array(
    z.object({
      name: z.string(),
      below_min_ticket: z.boolean(),
    }),
  )
  .transform((rows) => {
    const out: Record<string, boolean> = {};
    for (const row of rows) out[row.name] = row.below_min_ticket;
    return out;
  });

function microOrZero(value: number | null | undefined): number {
  if (value === null || value === undefined || !Number.isFinite(value) || value <= 0) return 0;
  const micro = usdToMicroUsd(value);
  if (micro === null || micro < 0n) return 0;
  const safe = Number(micro);
  return Number.isSafeInteger(safe) ? safe : 0;
}

function ppmOf(value: number | null | undefined): number {
  if (value === null || value === undefined || !Number.isFinite(value) || value <= 0) return 0;
  return Math.round(value * 1_000_000);
}

function nonNegativeFinite(value: number | null | undefined): number {
  return value != null && Number.isFinite(value) && value >= 0 ? value : 0;
}

/**
 * Worker-absent failure policy for the ticket-sizing kernel: keep the gate
 * alive on the existing integer effective-min threshold helpers
 * (`effectiveEntryMinTicketUsd` + `usdBelowUsdThreshold`) instead of the
 * retired exact predicate, and fail OPEN when the inputs are absent/non-finite
 * or the floor is disabled. The worker logs a rate-limited
 * `blood_kernel_primary_fallback` warning whenever this policy is used.
 */
export function minTicketFailurePolicy(
  sizeUsd: number | undefined,
  input: MinTicketFloorInput,
): boolean {
  if (sizeUsd === undefined || !Number.isFinite(sizeUsd) || sizeUsd <= 0) return false;
  const threshold = Math.max(
    effectiveEntryMinTicketUsd({
      entrySizeFloorUsd: input.entrySizeFloorUsd,
      minEntrySizeUsd: input.minEntrySizeUsd,
      minEntrySizePct: input.minEntrySizePct,
      equityUsd: input.equityUsd,
    }),
    nonNegativeFinite(input.extraFloorUsd),
  );
  if (!Number.isFinite(threshold) || threshold <= 0) return false;
  return usdBelowUsdThreshold(sizeUsd, undefined, threshold);
}

export function minTicketRequest(
  key: string,
  rows: readonly MinTicketRow[],
): BloodEntryKernelRequest<Record<string, boolean>> {
  const fallback: Record<string, boolean> = {};
  const cases: Array<Record<string, JsonValue>> = [];
  const skipped = new Set<string>();
  for (const row of rows) {
    fallback[row.name] = minTicketFailurePolicy(row.sizeUsd, row.input);
    const pct = row.input.minEntrySizePct ?? null;
    if (pct !== null && pct !== undefined && Number.isFinite(pct) && pct > 0) {
      const ppm = pct * 1_000_000;
      if (!Number.isInteger(ppm)) {
        skipped.add(row.name);
        continue;
      }
    }
    const sizeMicro = microOrZero(row.sizeUsd);
    const floorMicro = Math.max(
      microOrZero(row.input.entrySizeFloorUsd),
      microOrZero(row.input.minEntrySizeUsd),
      microOrZero(row.input.extraFloorUsd),
    );
    const equityMicro = microOrZero(row.input.equityUsd);
    const minPctPpm = ppmOf(row.input.minEntrySizePct);
    cases.push({
      name: row.name,
      size_micro: sizeMicro,
      floor_micro: floorMicro,
      static_min_micro: 0,
      static_max_micro: 0,
      lane_static_micro: 0,
      equity_micro: equityMicro,
      min_pct_ppm: minPctPpm,
      max_pct_ppm: 0,
      lane_pct_ppm: 0,
      expected_below_fixed_min: false,
      expected_below_min_ticket: false,
      expected_capped_micro: 0,
      expected_clamped: false,
      expected_max_cap_micro: 0,
      expected_lane_cap_micro: 0,
    });
  }
  const schema =
    skipped.size === 0
      ? ticketSizingOutputSchema
      : ticketSizingOutputSchema.transform((parsed) => {
          const merged = { ...parsed };
          for (const name of skipped) merged[name] = fallback[name] ?? false;
          return merged;
        });
  return {
    key,
    task: {
      family: "ticket-sizing",
      args: { cases },
      schema,
      fallback: () => fallback,
      primary: true,
    },
    read: readKey<Record<string, boolean>>(key),
  };
}
