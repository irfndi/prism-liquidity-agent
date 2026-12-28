// oxlint-disable anti-slop/no-unsafe-dictionary-type -- batch results are keyed by request key; each request read() pins the typed schema output.
/**
 * Batched Blood kernel access for the entry / screening / sizing pipeline.
 *
 * Each helper builds the integer-exact input document for one kernel family
 * and dispatches through `runBloodEntryBatch`. Not-yet-primary helpers pair
 * it with the TypeScript oracle as the fallback; primary helpers mark the
 * task `primary: true` and use the fallback only as their worker-unavailable
 * failure policy.
 *
 * Most families stay opt-in behind `PRISM_BLOOD_KERNEL_WORKER` /
 * `PRISM_BLOOD_KERNEL_SHADOW`. The volume-auth, bin-utilization, entry-band,
 * runner-guards, sol-bid, market-gate and downtrend-guard helpers are Blood
 * primary: they always dispatch, carry no TS oracle, and fall back on worker
 * absence or failure to their documented fail-closed policy value (the market
 * gate / downtrend guard use an empty decision map that the gate rejects as
 * `[blood-kernel-unavailable]`).
 */
import { z } from "zod";
import {
  runBloodKernelBatchWithFallback,
  type BloodKernelBatchFallbackTask,
  type BloodKernelWorker,
} from "./blood-kernels-worker.js";
import { stopLossFixedLegs, trailingDrawdownFixedLegs } from "./capital-exit-guards.js";
import { FALLING_KNIFE_COOLDOWN_MS, FALLING_KNIFE_HYSTERESIS_PCT } from "./falling-knife.js";
import { FALLING_KNIFE_DROP_PCT } from "./scan-set.js";
import { fractionToBps, type DowntrendAndMcapGuardInput } from "./downtrend-entry-guard.js";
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

function u64(value: bigint): number | null {
  if (value < 0n || value > BigInt(Number.MAX_SAFE_INTEGER)) return null;
  return Number(value);
}

export function marketGateRequest(
  key: string,
  rows: readonly MarketGateRow[],
): BloodEntryKernelRequest<Record<string, MarketGateDecision>> {
  const cases: Array<Record<string, JsonValue>> = [];
  for (const row of rows) {
    const feesMicro = u64(row.feesMicro);
    const volumeMicro = u64(row.volumeMicro);
    const tvlMicro = u64(row.tvlMicro);
    if (feesMicro === null || volumeMicro === null || tvlMicro === null) continue;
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
  return {
    key,
    task: {
      family: "market-gate",
      args: { cases },
      schema: marketGateOutputSchema,
      fallback: () => ({}),
      primary: true,
    },
    read: readKey<Record<string, MarketGateDecision>>(key),
  };
}

// ─── downtrend-guard ────────────────────────────────────────────────────────

export interface DowntrendGuardRow {
  readonly name: string;
  readonly input: DowntrendAndMcapGuardInput;
}

export interface DowntrendGuardDecision {
  readonly combined: number;
  readonly chart: number;
  readonly mcap: number;
}

const downtrendOutputSchema = z
  .array(
    z.object({
      family: z.enum(["chart", "mcap", "combined"]),
      name: z.string(),
      verdict: z.number().int(),
    }),
  )
  .transform((rows) => {
    const partial: Record<string, { chart?: number; mcap?: number; combined?: number }> = {};
    for (const row of rows) {
      const entry = (partial[row.name] ??= {});
      entry[row.family] = row.verdict;
    }
    const out: Record<string, DowntrendGuardDecision> = {};
    for (const [name, entry] of Object.entries(partial)) {
      if (entry.chart === undefined || entry.mcap === undefined || entry.combined === undefined) {
        continue;
      }
      out[name] = { combined: entry.combined, chart: entry.chart, mcap: entry.mcap };
    }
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

// oxlint-disable-next-line complexity -- representability guards keep non-integer-exact rows off the primary batch.
export function downtrendGuardRequest(
  key: string,
  rows: readonly DowntrendGuardRow[],
): BloodEntryKernelRequest<Record<string, DowntrendGuardDecision>> {
  const chart: Array<Record<string, JsonValue>> = [];
  const mcap: Array<Record<string, JsonValue>> = [];
  const combined: Array<Record<string, JsonValue>> = [];
  for (const row of rows) {
    const tokenValue =
      positiveFinite(row.input.tokenMcapUsd) ?? positiveFinite(row.input.tokenFdvUsd);
    const tokenKnown = tokenValue !== null;
    const minFloor = positiveFinite(row.input.minTokenMcapUsd);
    const floorKnown = minFloor !== null;
    const tokenMicro = tokenKnown ? guardMicro(tokenValue) : 0;
    const floorMicro = floorKnown ? guardMicro(minFloor) : 0;
    if (tokenMicro === null || floorMicro === null) continue;
    const drawdown = guardBps(row.input.drawdownFrom24hHighPct);
    const change24h = guardBps(row.input.priceChange24hPct);
    const change1h = guardBps(row.input.priceChange1hPct);
    if (
      !Number.isSafeInteger(drawdown.bps) ||
      !Number.isSafeInteger(change24h.bps) ||
      !Number.isSafeInteger(change1h.bps)
    ) {
      continue;
    }
    const guardEnabled = row.input.deadCatBounceGuardEnabled !== false;
    chart.push({
      name: row.name,
      guard_enabled: guardEnabled,
      drawdown_known: drawdown.known,
      drawdown_bps: drawdown.bps,
      change24h_known: change24h.known,
      change24h_bps: change24h.bps,
      change1h_known: change1h.known,
      change1h_bps: change1h.bps,
      expected_verdict: 0,
    });
    mcap.push({
      name: row.name,
      token_known: tokenKnown,
      token_mcap_micro: tokenMicro,
      floor_known: floorKnown,
      min_mcap_micro: floorMicro,
      expected_verdict: 0,
    });
    combined.push({
      name: row.name,
      is_major: row.input.isMajor,
      guard_enabled: guardEnabled,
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
  return {
    key,
    task: {
      family: "downtrend-guard",
      args: { chart, mcap, combined },
      schema: downtrendOutputSchema,
      fallback: () => ({}),
      primary: true,
    },
    read: readKey<Record<string, DowntrendGuardDecision>>(key),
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

// ─── entry-band (funded bounds + OOR side) ──────────────────────────────────

const entryBandKernelOutputSchema = z
  .array(
    z.object({
      family: z.string(),
      name: z.string(),
      ok: z.boolean().optional(),
      lower: z.number().int().nullable().optional(),
      upper: z.number().int().nullable().optional(),
      side: z.enum(["above", "below"]).nullable().optional(),
    }),
  )
  .transform((rows) => rows);

export interface FundedBoundsKernelResult {
  readonly ok: boolean;
  readonly lowerBinId: number | null;
  readonly upperBinId: number | null;
}

/**
 * Blood-primary P0-1 funded-bounds clamp (`funded_bounds`). Integer bin ids
 * and the deposit mode project 1:1; the optional width-preservation policy
 * stays host-side. Worker-unavailable failure policy: fail CLOSED (no funded
 * bounds), so dispatch refuses an unverified band.
 */
export async function fundedBoundsKernel(
  input: {
    readonly lowerBinId: number;
    readonly upperBinId: number;
    readonly activeBinId: number;
    readonly depositMode: "two-sided" | "single-sided-y" | "single-sided-x";
    readonly forced: boolean;
  },
  deps: BloodEntryBatchDeps = {},
): Promise<FundedBoundsKernelResult> {
  if (
    !Number.isSafeInteger(input.lowerBinId) ||
    !Number.isSafeInteger(input.upperBinId) ||
    !Number.isSafeInteger(input.activeBinId)
  ) {
    return { ok: false, lowerBinId: null, upperBinId: null };
  }
  const mode =
    input.depositMode === "single-sided-y" ? 1 : input.depositMode === "single-sided-x" ? 2 : 0;
  const req: BloodEntryKernelRequest<Record<string, FundedBoundsKernelResult>> = {
    key: "entry-band-funded-bounds",
    task: {
      family: "entry-band",
      args: {
        cases: [],
        funded_bounds: [
          {
            name: "funded",
            mode,
            forced: input.forced,
            lower: input.lowerBinId,
            upper: input.upperBinId,
            active: input.activeBinId,
            expected_ok: false,
          },
        ],
        oor_side: [],
      },
      schema: entryBandKernelOutputSchema.transform((rows) => {
        const out: Record<string, FundedBoundsKernelResult> = {};
        for (const row of rows) {
          if (row.family === "funded_bounds") {
            out[row.name] = {
              ok: row.ok === true,
              lowerBinId: row.lower ?? null,
              upperBinId: row.upper ?? null,
            };
          }
        }
        return out;
      }),
      fallback: () => ({}),
      primary: true,
    },
    read: readKey<Record<string, FundedBoundsKernelResult>>("entry-band-funded-bounds"),
  };
  const result = await runBloodEntryBatch([req], deps);
  return req.read(result)["funded"] ?? { ok: false, lowerBinId: null, upperBinId: null };
}

// ─── runner-guards (scale-in + net-bleed range) ─────────────────────────────

const runnerGuardOutputSchema = z
  .array(
    z.object({
      family: z.string(),
      name: z.string(),
      side: z.number().int().optional(),
      x_cents: z.number().int().optional(),
      y_cents: z.number().int().optional(),
      in_range: z.boolean().optional(),
    }),
  )
  .transform((rows) => rows);

function runnerGuardArgs(overrides: {
  readonly scaleInBand?: JsonValue;
  readonly scaleInTopup?: JsonValue;
  readonly netBleedRange?: JsonValue;
}): JsonValue {
  return {
    runner_provenance: [],
    scale_in_band: overrides.scaleInBand ?? [],
    scale_in_topup: overrides.scaleInTopup ?? [],
    net_bleed_range: overrides.netBleedRange ?? [],
    falling_knife: [],
  };
}

/**
 * Blood-primary scale-in target-band leg. Integer bin ids project directly to
 * the kernel. Worker-unavailable failure policy: fail-safe split (`both`),
 * which funds both legs rather than depositing zero on a mis-selected leg.
 */
export async function scaleInBandKernel(
  input: {
    readonly activeBinId: number;
    readonly newLowerBinId: number;
    readonly newUpperBinId: number;
  },
  deps: BloodEntryBatchDeps = {},
): Promise<"x" | "y" | "both"> {
  if (
    !Number.isSafeInteger(input.activeBinId) ||
    !Number.isSafeInteger(input.newLowerBinId) ||
    !Number.isSafeInteger(input.newUpperBinId)
  ) {
    return "both";
  }
  const req: BloodEntryKernelRequest<Record<string, number>> = {
    key: "runner-scale-in-band",
    task: {
      family: "runner-guards",
      args: runnerGuardArgs({
        scaleInBand: [
          {
            name: "band",
            lower_bin: input.newLowerBinId,
            upper_bin: input.newUpperBinId,
            active_bin: input.activeBinId,
            expected_side: 0,
          },
        ],
      }),
      schema: runnerGuardOutputSchema.transform((rows) => {
        const out: Record<string, number> = {};
        for (const row of rows) {
          if (row.family === "scale_in_band" && row.side !== undefined) out[row.name] = row.side;
        }
        return out;
      }),
      fallback: () => ({}),
      primary: true,
    },
    read: readKey<Record<string, number>>("runner-scale-in-band"),
  };
  const result = await runBloodEntryBatch([req], deps);
  const side = req.read(result)["band"];
  if (side === 0) return "y";
  if (side === 1) return "x";
  if (side === 2) return "both";
  return "both";
}

/**
 * Blood-primary scale-in top-up leg split. Projected in whole cents (exact
 * integer USD cents only); the floored odd cent rides token Y on a two-sided
 * split, matching the kernel. Worker-unavailable or non-cent input policy:
 * keep the float split so sizing never blocks, logging is left to the caller's
 * existing warnings.
 */
// oxlint-disable-next-line complexity -- integer-cent projection with a documented host fallback.
export async function scaleInTopUpLegUsdKernel(
  leg: "x" | "y" | "both",
  topUpUsd: number,
  deps: BloodEntryBatchDeps = {},
): Promise<{ readonly xUsd: number; readonly yUsd: number }> {
  const cents = topUpUsd * 100;
  if (!Number.isFinite(cents) || cents < 0 || !Number.isSafeInteger(cents)) {
    if (leg === "x") return { xUsd: topUpUsd, yUsd: 0 };
    if (leg === "y") return { xUsd: 0, yUsd: topUpUsd };
    return { xUsd: topUpUsd / 2, yUsd: topUpUsd / 2 };
  }
  const side = leg === "y" ? 0 : leg === "x" ? 1 : 2;
  const req: BloodEntryKernelRequest<Record<string, { xCents: number; yCents: number }>> = {
    key: "runner-scale-in-topup",
    task: {
      family: "runner-guards",
      args: runnerGuardArgs({
        scaleInTopup: [
          {
            name: "topup",
            side,
            top_cents: cents,
            expected_x_cents: 0,
            expected_y_cents: 0,
          },
        ],
      }),
      schema: runnerGuardOutputSchema.transform((rows) => {
        const out: Record<string, { xCents: number; yCents: number }> = {};
        for (const row of rows) {
          if (row.family === "scale_in_topup") {
            out[row.name] = { xCents: row.x_cents ?? 0, yCents: row.y_cents ?? 0 };
          }
        }
        return out;
      }),
      fallback: () => ({}),
      primary: true,
    },
    read: readKey<Record<string, { xCents: number; yCents: number }>>("runner-scale-in-topup"),
  };
  const result = await runBloodEntryBatch([req], deps);
  const split = req.read(result)["topup"];
  if (split === undefined) {
    if (leg === "x") return { xUsd: topUpUsd, yUsd: 0 };
    if (leg === "y") return { xUsd: 0, yUsd: topUpUsd };
    return { xUsd: topUpUsd / 2, yUsd: topUpUsd / 2 };
  }
  return { xUsd: split.xCents / 100, yUsd: split.yCents / 100 };
}

/**
 * Blood-primary DLMM bin-range containment for `[net-bleed]`. Non-finite or
 * non-integer bin ids fail closed (not in range) without dispatching; a
 * worker-unavailable kernel also fails closed so an outage never fires a
 * fee-velocity exit.
 */
export async function netBleedInRangeKernel(
  activeBinId: number,
  lowerBinId: number,
  upperBinId: number,
  deps: BloodEntryBatchDeps = {},
): Promise<boolean> {
  if (
    !Number.isSafeInteger(activeBinId) ||
    !Number.isSafeInteger(lowerBinId) ||
    !Number.isSafeInteger(upperBinId)
  ) {
    return false;
  }
  const req: BloodEntryKernelRequest<Record<string, boolean>> = {
    key: "runner-net-bleed-range",
    task: {
      family: "runner-guards",
      args: runnerGuardArgs({
        netBleedRange: [
          {
            name: "range",
            active_bin: activeBinId,
            lower_bin: lowerBinId,
            upper_bin: upperBinId,
            expected_in_range: false,
          },
        ],
      }),
      schema: runnerGuardOutputSchema.transform((rows) => {
        const out: Record<string, boolean> = {};
        for (const row of rows) {
          if (row.family === "net_bleed_range") out[row.name] = row.in_range === true;
        }
        return out;
      }),
      fallback: () => ({}),
      primary: true,
    },
    read: readKey<Record<string, boolean>>("runner-net-bleed-range"),
  };
  const result = await runBloodEntryBatch([req], deps);
  return req.read(result)["range"] === true;
}

// ─── sol-bid (entry admission) ──────────────────────────────────────────────

export interface SolBidEntryRow {
  readonly name: string;
  readonly researchActive: boolean;
  readonly bandOk: boolean;
}

const solBidEntryOutputSchema = z
  .array(
    z.object({
      family: z.string(),
      name: z.string(),
      verdict: z.boolean(),
    }),
  )
  .transform((rows) => {
    const out: Record<string, boolean> = {};
    for (const row of rows) {
      if (row.family === "sol_bid_entry") out[row.name] = row.verdict;
    }
    return out;
  });

export function solBidEntryRequest(
  key: string,
  rows: readonly SolBidEntryRow[],
): BloodEntryKernelRequest<Record<string, boolean>> {
  // Worker-absent failure policy: fail closed — an approval needs the Blood
  // `sol-bid` entry kernel verdict; a missing verdict refuses the band.
  const fallback: Record<string, boolean> = {};
  for (const row of rows) fallback[row.name] = false;
  return {
    key,
    task: {
      family: "sol-bid",
      args: {
        lane: [],
        width: [],
        entry: rows.map((row) => ({
          name: row.name,
          enabled: row.researchActive,
          paper: true,
          required: 0,
          max_width: 0,
          research_active: row.researchActive,
          band_ok: row.bandOk,
          expected_admitted: false,
        })),
        fill: [],
      },
      schema: solBidEntryOutputSchema,
      fallback: () => fallback,
      primary: true,
    },
    read: readKey<Record<string, boolean>>(key),
  };
}

// ─── sol-bid (paper fill evidence) ──────────────────────────────────────────

interface SolBidFillRow {
  readonly name: string;
  readonly inBand: boolean;
  readonly feesPositive: boolean;
  readonly observed: boolean;
}

const solBidFillOutputSchema = z
  .array(
    z.object({
      family: z.string(),
      name: z.string(),
      verdict: z.boolean(),
    }),
  )
  .transform((rows) => {
    const out: Record<string, boolean> = {};
    for (const row of rows) {
      if (row.family === "sol_bid_fill") out[row.name] = row.verdict;
    }
    return out;
  });

function solBidFillRequest(
  key: string,
  rows: readonly SolBidFillRow[],
): BloodEntryKernelRequest<Record<string, boolean>> {
  // Worker-absent failure policy: fail closed — no paper fill evidence without
  // the Blood `sol-bid` fill kernel verdict.
  const fallback: Record<string, boolean> = {};
  for (const row of rows) fallback[row.name] = false;
  return {
    key,
    task: {
      family: "sol-bid",
      args: {
        lane: [],
        width: [],
        entry: [],
        fill: rows.map((row) => ({
          name: row.name,
          in_band: row.inBand,
          fees_positive: row.feesPositive,
          observed: row.observed,
          expected_filled: false,
        })),
      },
      schema: solBidFillOutputSchema,
      fallback: () => fallback,
      primary: true,
    },
    read: readKey<Record<string, boolean>>(key),
  };
}

/**
 * Blood-primary paper fill evidence for one SOL deep-bid position. Projects
 * the band-cross, positive-fee and recorded-observation facts to the integer
 * boolean kernel; unknown/non-finite bin ids project to `in_band = false`.
 * Worker-unavailable failure policy: fail closed (unfilled).
 */
export async function solBidFillKernel(
  row: {
    readonly activeBinId: number | null | undefined;
    readonly upperBinId: number | null | undefined;
    readonly cumulativeFeesClaimedUsd: number | null | undefined;
    readonly inRangeObservedSinceAnchor: boolean;
  },
  deps: BloodEntryBatchDeps = {},
): Promise<boolean> {
  const active = row.activeBinId;
  const upper = row.upperBinId;
  const inBand =
    active != null &&
    upper != null &&
    Number.isFinite(active) &&
    Number.isFinite(upper) &&
    active <= upper;
  const fees = row.cumulativeFeesClaimedUsd;
  const feesPositive = fees != null && Number.isFinite(fees) && fees > 0;
  const req = solBidFillRequest("sol-bid-fill", [
    {
      name: "fill",
      inBand,
      feesPositive,
      observed: row.inRangeObservedSinceAnchor === true,
    },
  ]);
  const result = await runBloodEntryBatch([req], deps);
  return req.read(result)["fill"] === true;
}

// ─── ticket-sizing (effective min ticket) ───────────────────────────────────

export interface MinTicketRow {
  readonly name: string;
  readonly sizeUsd: number | undefined;
  readonly input: MinTicketFloorInput;
  /** Optional ticket-cap inputs (ticket-sizing cap outputs). */
  readonly staticMaxUsd?: number | undefined;
  readonly maxEntrySizePct?: number | null | undefined;
  readonly laneStaticUsd?: number | null | undefined;
  readonly lanePct?: number | null | undefined;
}

export interface TicketSizingDecision {
  readonly belowFixed: boolean;
  readonly belowMinTicket: boolean;
  /** `pct_capped_micro`: min(size, round(equity × max_pct)). */
  readonly cappedMicro: number;
  readonly clamped: boolean;
  /** `entry_cap_micro`: min(static max, round(equity × max_pct)). */
  readonly maxCapMicro: number;
  /** `entry_cap_micro` for a lane-specific static cap and pct. */
  readonly laneCapMicro: number;
}

const ticketSizingOutputSchema = z
  .array(
    z.object({
      name: z.string(),
      below_fixed: z.boolean(),
      below_min_ticket: z.boolean(),
      capped_micro: z.number().int().nonnegative(),
      clamped: z.boolean(),
      max_cap_micro: z.number().int().nonnegative(),
      lane_cap_micro: z.number().int().nonnegative(),
    }),
  )
  .transform((rows) => {
    const out: Record<string, TicketSizingDecision> = {};
    for (const row of rows) {
      out[row.name] = {
        belowFixed: row.below_fixed,
        belowMinTicket: row.below_min_ticket,
        cappedMicro: row.capped_micro,
        clamped: row.clamped,
        maxCapMicro: row.max_cap_micro,
        laneCapMicro: row.lane_cap_micro,
      };
    }
    return out;
  });

function ticketSizingFailureDecision(
  sizeUsd: number | undefined,
  input: MinTicketFloorInput,
): TicketSizingDecision {
  const below = minTicketFailurePolicy(sizeUsd, input);
  return {
    belowFixed: below,
    belowMinTicket: below,
    cappedMicro: microOrZero(sizeUsd),
    clamped: false,
    maxCapMicro: 0,
    laneCapMicro: 0,
  };
}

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

// ─── capital-exit (stop-loss + equity trailing drawdown) ────────────────────

export interface CapitalExitRow {
  readonly name: string;
  readonly currentValueUsd: number;
  readonly depositedUsd: number;
  readonly highestValueUsd: number | null | undefined;
  readonly stopLossPct: number;
  readonly trailingStopPct: number;
}

export interface CapitalExitDecision {
  readonly stopFires: boolean;
  readonly trailingFires: boolean;
}

export interface CapitalExitRequestOptions {
  /** Worker-absent failure policy for the stop-loss gate. Default fail closed
   *  (treat the position as breached so protective rejections still fire). */
  readonly unavailableStopFires?: boolean | undefined;
  /** Worker-absent failure policy for the trailing-drawdown exit. Default fail
   *  safe (never liquidate a position without a kernel verdict). */
  readonly unavailableTrailingFires?: boolean | undefined;
}

const capitalExitOutputSchema = z
  .array(
    z.object({
      name: z.string(),
      stop_fires: z.boolean(),
      trailing_fires: z.boolean(),
    }),
  )
  .transform((rows) => {
    const out: Record<string, CapitalExitDecision> = {};
    for (const row of rows) {
      out[row.name] = { stopFires: row.stop_fires, trailingFires: row.trailing_fires };
    }
    return out;
  });

const CAPITAL_U64_MAX = 18_446_744_073_709_551_615n;

function safeU64Leg(value: bigint | null): number | null {
  if (value === null || value < 0n || value > CAPITAL_U64_MAX) return null;
  const asNumber = Number(value);
  return Number.isSafeInteger(asNumber) ? asNumber : null;
}

function safeBps(value: bigint | null): number | null {
  if (value === null || value < 0n || value > 10_000n) return null;
  return Number(value);
}

/**
 * Batched Blood `capital` dispatch for the stop-loss and trailing-drawdown
 * guards. Integer-exact over the quantized 1e-12-USD legs; rows whose legs
 * fall outside the kernel's u64/bps domain (negative marks, non-finite
 * readings, sub-bps thresholds) stay on the documented per-gate failure
 * policy instead of dispatching a rounded comparison.
 */
// oxlint-disable-next-line complexity -- per-row legs projection and request construction.
export function capitalExitRequest(
  key: string,
  rows: readonly CapitalExitRow[],
  options: CapitalExitRequestOptions = {},
): BloodEntryKernelRequest<Record<string, CapitalExitDecision>> {
  const failed: CapitalExitDecision = {
    stopFires: options.unavailableStopFires ?? true,
    trailingFires: options.unavailableTrailingFires ?? false,
  };
  const rowFallback: Record<string, CapitalExitDecision> = {};
  const cases: Array<Record<string, JsonValue>> = [];
  for (const row of rows) {
    rowFallback[row.name] = failed;
    const stop = stopLossFixedLegs(row);
    const trail = trailingDrawdownFixedLegs(row);
    const stopDeposited = safeU64Leg(stop.depositedFixed);
    const stopCurrent = safeU64Leg(stop.currentFixed);
    const stopBps = safeBps(stop.stopBps);
    const trailHighest = safeU64Leg(trail.highestFixed);
    const trailValue = safeU64Leg(trail.valueFixed);
    const trailBps = safeBps(trail.thresholdBps);
    if (
      stopDeposited === null ||
      stopCurrent === null ||
      stopBps === null ||
      trailHighest === null ||
      trailValue === null ||
      trailBps === null
    ) {
      continue;
    }
    cases.push({
      name: row.name,
      deposited_usd: Number.isFinite(row.depositedUsd) ? row.depositedUsd : 0,
      current_usd: Number.isFinite(row.currentValueUsd) ? row.currentValueUsd : 0,
      highest_usd: row.highestValueUsd ?? null,
      stop_loss_pct: Number.isFinite(row.stopLossPct) ? row.stopLossPct : 0,
      trailing_stop_pct: Number.isFinite(row.trailingStopPct) ? row.trailingStopPct : 0,
      stop_deposited_fixed: stopDeposited,
      stop_current_fixed: stopCurrent,
      stop_bps: stopBps,
      trailing_highest_fixed: trailHighest,
      trailing_value_fixed: trailValue,
      trailing_bps: trailBps,
      expected_stop_fires: false,
      expected_trailing_fires: false,
    });
  }
  return {
    key,
    task: {
      family: "capital",
      args: { cases },
      schema: capitalExitOutputSchema.transform((parsed) => ({ ...rowFallback, ...parsed })),
      fallback: () => ({}),
      primary: true,
    },
    read: readKey<Record<string, CapitalExitDecision>>(key),
  };
}

// ─── fee-decay (normal-lane 1h fee-decay EXIT) ──────────────────────────────

export interface FeeDecayRow {
  readonly name: string;
  readonly enabled: boolean;
  readonly normalLane: boolean;
  readonly measured: boolean;
  readonly holdBias: boolean;
  readonly inRangeNonUnderwater: boolean;
  readonly ageMs: number;
  readonly minAgeMs: number;
  readonly prevPeakCents: number;
  readonly currentCents: number;
  readonly decayBps: number;
}

export interface FeeDecayDecision {
  readonly peakCents: number;
  readonly fires: boolean;
}

const feeDecayRowSchema = z.object({
  name: z.string(),
  peakCents: z.number().int().nonnegative(),
  fires: z.boolean(),
});

function feeDecayOutputSchema(expectedNames: readonly string[]) {
  const expected = new Set(expectedNames);
  return z.array(feeDecayRowSchema).transform((rows, ctx) => {
    const out: Record<string, FeeDecayDecision> = {};
    if (rows.length !== expected.size) {
      ctx.addIssue({
        code: "custom",
        message: "fee-decay response row count does not match the dispatched cases",
      });
      return z.NEVER;
    }
    for (const row of rows) {
      if (!expected.has(row.name) || out[row.name] !== undefined) {
        ctx.addIssue({
          code: "custom",
          message: `fee-decay response has an unexpected or duplicate row: ${row.name}`,
        });
        return z.NEVER;
      }
      out[row.name] = { peakCents: row.peakCents, fires: row.fires };
    }
    return out;
  });
}

const FEE_DECAY_U64_MAX = 18_446_744_073_709_551_615n;

function feeDecayU64(value: number): number | null {
  if (!Number.isFinite(value) || value < 0 || Math.trunc(value) !== value) return null;
  if (value > Number.MAX_SAFE_INTEGER) return null;
  if (BigInt(value) > FEE_DECAY_U64_MAX) return null;
  return value;
}

/**
 * Batched Blood `fee-decay` dispatch for the normal-lane 1h fee-decay EXIT
 * (peak update in cents + strict decay predicate in cents/bps). Worker
 * unavailable or an out-of-domain row applies the fail-SAFE policy: no exit
 * and the previous peak preserved (never liquidate a position, never lower
 * the observed peak).
 */
export function feeDecayRequest(
  key: string,
  rows: readonly FeeDecayRow[],
): BloodEntryKernelRequest<Record<string, FeeDecayDecision>> {
  const rowFallback: Record<string, FeeDecayDecision> = {};
  const cases: Array<Record<string, JsonValue>> = [];
  const expectedNames: string[] = [];
  for (const row of rows) {
    rowFallback[row.name] = { peakCents: row.prevPeakCents, fires: false };
    const ageMs = feeDecayU64(row.ageMs);
    const minAgeMs = feeDecayU64(row.minAgeMs);
    const prevPeak = feeDecayU64(row.prevPeakCents);
    const current = feeDecayU64(row.currentCents);
    const decayBps = feeDecayU64(row.decayBps);
    if (
      ageMs === null ||
      minAgeMs === null ||
      prevPeak === null ||
      current === null ||
      decayBps === null
    ) {
      continue;
    }
    expectedNames.push(row.name);
    cases.push({
      name: row.name,
      enabled: row.enabled,
      normal_lane: row.normalLane,
      measured: row.measured,
      hold_bias: row.holdBias,
      in_range_non_underwater: row.inRangeNonUnderwater,
      age_ms: ageMs,
      min_age_ms: minAgeMs,
      prev_peak_cents: prevPeak,
      current_cents: current,
      decay_bps: decayBps,
      expected_peak_cents: 0,
      expected_fires: false,
    });
  }
  return {
    key,
    task: {
      family: "fee-decay",
      args: { cases },
      schema: feeDecayOutputSchema(expectedNames).transform((parsed) => ({
        ...rowFallback,
        ...parsed,
      })),
      fallback: () => ({}),
      primary: true,
    },
    read: readKey<Record<string, FeeDecayDecision>>(key),
  };
}

// ─── tvl-threshold (micro-USD floor / share / depth-band compares) ──────────

export interface TvlThresholdRow {
  readonly name: string;
  readonly tvlMicro: bigint | null;
  readonly floorMicro?: bigint | null | undefined;
  readonly thresholdMicro?: bigint | null | undefined;
  readonly entryMicro?: bigint | null | undefined;
  readonly minSharePpm?: number | null | undefined;
  readonly maxSharePpm?: number | null | undefined;
  readonly minPoolTvlMicro?: bigint | null | undefined;
  readonly maxPoolTvlMicro?: bigint | null | undefined;
}

export interface TvlThresholdDecision {
  readonly belowFloor: boolean;
  readonly aboveTwoX: boolean;
  readonly belowMinShare: boolean;
  readonly aboveMaxShare: boolean;
  readonly insideDepthBand: boolean;
  readonly emptyBand: boolean;
}

const tvlThresholdOutputSchema = z
  .array(
    z.object({
      name: z.string(),
      below_floor: z.boolean(),
      above_two_x: z.boolean(),
      below_min_share: z.boolean(),
      above_max_share: z.boolean(),
      inside_depth_band: z.boolean(),
      empty_band: z.boolean(),
    }),
  )
  .transform((rows) => {
    const out: Record<string, TvlThresholdDecision> = {};
    for (const row of rows) {
      out[row.name] = {
        belowFloor: row.below_floor,
        aboveTwoX: row.above_two_x,
        belowMinShare: row.below_min_share,
        aboveMaxShare: row.above_max_share,
        insideDepthBand: row.inside_depth_band,
        emptyBand: row.empty_band,
      };
    }
    return out;
  });

const TVL_KERNEL_U64_MAX = 18_446_744_073_709_551_615n;

function tvlU64(value: bigint | null | undefined): number | null {
  if (value === null || value === undefined) return 0;
  if (value < 0n || value > TVL_KERNEL_U64_MAX) return null;
  const asNumber = Number(value);
  return Number.isSafeInteger(asNumber) ? asNumber : null;
}

function tvlPpm(value: number | null | undefined): number | null {
  if (value === null || value === undefined) return 0;
  if (!Number.isFinite(value) || value < 0 || Math.trunc(value) !== value) return null;
  if (value > Number.MAX_SAFE_INTEGER) return null;
  return value;
}

/** Documented fail-closed decision used by every TVL-threshold gate when the
 *  primary kernel cannot answer (worker unavailable/error/out-of-domain). */
export const TVL_THRESHOLD_FAILURE_DECISION: TvlThresholdDecision = {
  belowFloor: true,
  aboveTwoX: false,
  belowMinShare: true,
  aboveMaxShare: true,
  insideDepthBand: false,
  emptyBand: true,
};

/**
 * Batched Blood `tvl-threshold` dispatch for the TVL floor, candidate 2×
 * floor, hot-window depth band and market-gate TVL compares. Micro-USD and
 * ppm operands are integer-exact; a row with an out-of-domain operand stays on
 * the fail-closed rejection policy (never admitted by a rounded compare).
 */
export function tvlThresholdRequest(
  key: string,
  rows: readonly TvlThresholdRow[],
): BloodEntryKernelRequest<Record<string, TvlThresholdDecision>> {
  const failed = TVL_THRESHOLD_FAILURE_DECISION;
  const rowFallback: Record<string, TvlThresholdDecision> = {};
  const cases: Array<Record<string, JsonValue>> = [];
  for (const row of rows) {
    rowFallback[row.name] = failed;
    const tvlMicro = tvlU64(row.tvlMicro);
    const floorMicro = tvlU64(row.floorMicro);
    const floor2Micro = tvlU64(row.thresholdMicro);
    const entryMicro = tvlU64(row.entryMicro);
    const minSharePpm = tvlPpm(row.minSharePpm);
    const maxSharePpm = tvlPpm(row.maxSharePpm);
    const minPoolMicro = tvlU64(row.minPoolTvlMicro);
    const maxPoolMicro = tvlU64(row.maxPoolTvlMicro);
    if (
      tvlMicro === null ||
      floorMicro === null ||
      floor2Micro === null ||
      entryMicro === null ||
      minSharePpm === null ||
      maxSharePpm === null ||
      minPoolMicro === null ||
      maxPoolMicro === null
    ) {
      continue;
    }
    cases.push({
      name: row.name,
      tvl_usd: 0,
      floor_usd: 0,
      entry_usd: 0,
      min_share_pct: 0,
      max_share_pct: 0,
      min_pool_tvl_usd: 0,
      max_pool_tvl_usd: 0,
      tvl_micro: tvlMicro,
      floor_micro: floorMicro,
      floor2_micro: floor2Micro,
      entry_micro: entryMicro,
      min_share_ppm: minSharePpm,
      max_share_ppm: maxSharePpm,
      min_pool_tvl_micro: minPoolMicro,
      max_pool_tvl_micro: maxPoolMicro,
      expected_below_floor: false,
      expected_above_two_x: false,
      expected_below_min_share: false,
      expected_above_max_share: false,
      expected_inside_depth_band: false,
      expected_empty_band: false,
    });
  }
  return {
    key,
    task: {
      family: "tvl-threshold",
      args: { cases },
      schema: tvlThresholdOutputSchema.transform((parsed) => ({ ...rowFallback, ...parsed })),
      fallback: () => ({}),
      primary: true,
    },
    read: readKey<Record<string, TvlThresholdDecision>>(key),
  };
}

export function minTicketRequest(
  key: string,
  rows: readonly MinTicketRow[],
): BloodEntryKernelRequest<Record<string, TicketSizingDecision>> {
  const fallback: Record<string, TicketSizingDecision> = {};
  const cases: Array<Record<string, JsonValue>> = [];
  const skipped = new Set<string>();
  for (const row of rows) {
    fallback[row.name] = ticketSizingFailureDecision(row.sizeUsd, row.input);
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
      static_max_micro: microOrZero(row.staticMaxUsd),
      lane_static_micro: microOrZero(row.laneStaticUsd),
      equity_micro: equityMicro,
      min_pct_ppm: minPctPpm,
      max_pct_ppm: ppmOf(row.maxEntrySizePct),
      lane_pct_ppm: ppmOf(row.lanePct),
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
          for (const name of skipped) {
            const decision = fallback[name];
            if (decision !== undefined) merged[name] = decision;
          }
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
    read: readKey<Record<string, TicketSizingDecision>>(key),
  };
}

/**
 * Blood-primary percentage entry ceiling (`ticket-sizing` `pct_capped_micro`):
 * caps a ticket at `min(size, round(equity × maxEntrySizePct))`. Non-positive
 * or non-finite inputs leave the size untouched exactly like the retired host
 * guard; an unavailable kernel fails safe to the uncapped input size (the
 * downstream min-ticket and risk gates still bound the ticket).
 */
function percentageCeilingActive(
  sizeUsd: number,
  equityUsd: number,
  maxEntrySizePct: number | null | undefined,
): maxEntrySizePct is number {
  return (
    Number.isFinite(sizeUsd) &&
    Number.isFinite(equityUsd) &&
    sizeUsd > 0 &&
    equityUsd > 0 &&
    maxEntrySizePct !== null &&
    maxEntrySizePct !== undefined &&
    Number.isFinite(maxEntrySizePct) &&
    maxEntrySizePct > 0
  );
}

export async function entryPercentageCeilingUsdKernel(
  sizeUsd: number,
  equityUsd: number,
  maxEntrySizePct: number | null | undefined,
  deps: BloodEntryBatchDeps = {},
): Promise<number> {
  if (!percentageCeilingActive(sizeUsd, equityUsd, maxEntrySizePct)) return sizeUsd;
  const request = minTicketRequest("pct-ceiling", [
    { name: "cap", sizeUsd, input: { equityUsd }, maxEntrySizePct },
  ]);
  const result = await runBloodEntryBatch([request], deps);
  const decision = request.read(result)["cap"];
  if (decision === undefined || !decision.clamped) return sizeUsd;
  const capped = Number(BigInt(decision.cappedMicro)) / 1_000_000;
  return Number.isFinite(capped) && capped < sizeUsd ? capped : sizeUsd;
}

// ─── falling-knife (normal-lane cold-ring ENTER guard) ──────────────────────

export interface FallingKnifeRow {
  readonly name: string;
  readonly driftKnown: boolean;
  readonly changePct: number | null;
  readonly hasNonMajorLeg: boolean;
  readonly dropFloorPct?: number | undefined;
  readonly hysteresisPct?: number | undefined;
  readonly cooldownMs?: number | undefined;
  readonly nowMs: number;
  readonly lastTripAtMs?: number | undefined;
}

type FallingKnifeMode = "none" | "fresh" | "active";

export interface FallingKnifeDecision {
  readonly available: boolean;
  readonly blocked: boolean;
  readonly mode: FallingKnifeMode;
  readonly trippedAtMs: number | null;
  readonly recovered: boolean;
}

const FALLING_KNIFE_MODE_NAMES = ["none", "fresh", "active"] as const;

const fallingKnifeOutputRowSchema = z.object({
  name: z.string(),
  blocked: z.boolean(),
  mode: z.number().int().min(0).max(2),
  tripped_at_ms: z.number().int().nonnegative().nullable(),
  recovered: z.boolean(),
});

function fallingKnifeOutputSchema(
  expectedNames: readonly string[],
  fallbackRows: Record<string, FallingKnifeDecision>,
) {
  const expected = new Set(expectedNames);
  return z.array(fallingKnifeOutputRowSchema).transform((rows, ctx) => {
    if (rows.length !== expected.size) {
      ctx.addIssue({
        code: "custom",
        message: "falling-knife response row count does not match the dispatched cases",
      });
      return z.NEVER;
    }
    const parsed: Record<string, FallingKnifeDecision> = {};
    for (const row of rows) {
      if (!expected.has(row.name) || parsed[row.name] !== undefined) {
        ctx.addIssue({
          code: "custom",
          message: `falling-knife response has an unexpected or duplicate row: ${row.name}`,
        });
        return z.NEVER;
      }
      parsed[row.name] = {
        available: true,
        blocked: row.blocked,
        mode: FALLING_KNIFE_MODE_NAMES[row.mode] ?? "none",
        trippedAtMs: row.tripped_at_ms,
        recovered: row.recovered,
      };
    }
    return { ...fallbackRows, ...parsed };
  });
}

function fallingKnifeBps(
  value: number | undefined,
  fallback: number,
  positive: boolean,
): number | null {
  const resolved =
    value !== undefined && Number.isFinite(value) && (positive ? value > 0 : value >= 0)
      ? value
      : fallback;
  const bps = Math.round(resolved * 10_000);
  return Number.isSafeInteger(bps) && bps >= 0 ? bps : null;
}

function safeNonNegMs(value: number | undefined): number | null {
  if (value === undefined || !Number.isFinite(value)) return null;
  const rounded = Math.round(value);
  return Number.isSafeInteger(rounded) && rounded >= 0 ? rounded : null;
}

/**
 * Batched Blood `falling-knife` dispatch for the normal-lane cold-ring ENTER
 * guard (integer bps + ms hysteresis). Worker absent, crash, malformed
 * response, or an out-of-domain operand fails CLOSED (`blocked: true`) so an
 * unavailable falling-knife check never admits an entry; the failure value is
 * marked `available: false` so the caller keeps the trip memory untouched.
 */
// oxlint-disable-next-line complexity -- host projection + failure policy for the gate.
export function fallingKnifeRequest(
  key: string,
  rows: readonly FallingKnifeRow[],
): BloodEntryKernelRequest<Record<string, FallingKnifeDecision>> {
  const failed: FallingKnifeDecision = {
    available: false,
    blocked: true,
    mode: "none",
    trippedAtMs: null,
    recovered: false,
  };
  const fallback: Record<string, FallingKnifeDecision> = {};
  const expectedNames: string[] = [];
  const cases: Array<Record<string, JsonValue>> = [];
  for (const row of rows) {
    fallback[row.name] = failed;
    const dropFloorBps = fallingKnifeBps(row.dropFloorPct, FALLING_KNIFE_DROP_PCT, true);
    const hysteresisBps = fallingKnifeBps(row.hysteresisPct, FALLING_KNIFE_HYSTERESIS_PCT, false);
    const cooldownRaw =
      row.cooldownMs !== undefined && Number.isFinite(row.cooldownMs) && row.cooldownMs >= 0
        ? row.cooldownMs
        : FALLING_KNIFE_COOLDOWN_MS;
    const cooldownMs = safeNonNegMs(cooldownRaw);
    const nowMs = safeNonNegMs(row.nowMs);
    const hasLastTrip = row.lastTripAtMs !== undefined && Number.isFinite(row.lastTripAtMs);
    const lastTripAtMs = hasLastTrip ? safeNonNegMs(row.lastTripAtMs) : 0;
    const changeKnown = row.changePct !== null && Number.isFinite(row.changePct);
    const changeBps = changeKnown ? Math.round((row.changePct ?? 0) * 10_000) : 0;
    if (
      dropFloorBps === null ||
      hysteresisBps === null ||
      cooldownMs === null ||
      nowMs === null ||
      lastTripAtMs === null ||
      !Number.isSafeInteger(changeBps)
    ) {
      continue;
    }
    expectedNames.push(row.name);
    cases.push({
      name: row.name,
      has_non_major: row.hasNonMajorLeg,
      drift_known: row.driftKnown,
      change_known: changeKnown,
      change_bps: changeBps,
      drop_floor_bps: dropFloorBps,
      hysteresis_bps: hysteresisBps,
      has_last_trip: hasLastTrip,
      last_trip_at_ms: lastTripAtMs,
      now_ms: nowMs,
      cooldown_ms: cooldownMs,
      expected_blocked: false,
      expected_mode: 0,
      expected_tripped_at_ms: null,
      expected_recovered: false,
    });
  }
  return {
    key,
    task: {
      family: "falling-knife",
      args: { cases },
      schema: fallingKnifeOutputSchema(expectedNames, fallback),
      fallback: () => fallback,
      primary: true,
    },
    read: readKey<Record<string, FallingKnifeDecision>>(key),
  };
}

// ─── ta-profit-floor (TA-exhaustion relative profit floor + P&L gate) ────────

export interface TaProfitFloorRow {
  readonly name: string;
  readonly netPnlUsd: number;
  readonly minNetUsd: number;
  readonly minNetPct: number;
  readonly depositedUsd?: number | null | undefined;
}

export interface TaProfitFloorDecision {
  readonly available: boolean;
  readonly minNetPctCents: number;
  readonly effectiveMinNetCents: number;
  readonly passes: boolean;
}

const taFloorOutputRowSchema = z.object({
  family: z.literal("floor"),
  name: z.string(),
  min_net_pct_cents: z.number().int().nonnegative(),
  effective_min_net_cents: z.number().int().nonnegative(),
});

const taGateOutputRowSchema = z.object({
  family: z.literal("gate"),
  name: z.string(),
  passes: z.boolean(),
});

function taProfitFloorOutputSchema(
  expectedNames: readonly string[],
  fallbackRows: Record<string, TaProfitFloorDecision>,
) {
  const expected = new Set(expectedNames);
  return z
    .array(z.discriminatedUnion("family", [taFloorOutputRowSchema, taGateOutputRowSchema]))
    .transform((rows, ctx) => {
      if (rows.length !== expected.size * 2) {
        ctx.addIssue({
          code: "custom",
          message: "ta-profit-floor response row count does not match the dispatched cases",
        });
        return z.NEVER;
      }
      const floors = new Map<string, { pct: number; effective: number }>();
      const gates = new Map<string, boolean>();
      for (const row of rows) {
        if (!expected.has(row.name)) {
          ctx.addIssue({
            code: "custom",
            message: `ta-profit-floor response has an unexpected row: ${row.name}`,
          });
          return z.NEVER;
        }
        if (row.family === "floor") {
          if (floors.has(row.name)) {
            ctx.addIssue({
              code: "custom",
              message: `ta-profit-floor response has a duplicate floor row: ${row.name}`,
            });
            return z.NEVER;
          }
          floors.set(row.name, {
            pct: row.min_net_pct_cents,
            effective: row.effective_min_net_cents,
          });
        } else {
          if (gates.has(row.name)) {
            ctx.addIssue({
              code: "custom",
              message: `ta-profit-floor response has a duplicate gate row: ${row.name}`,
            });
            return z.NEVER;
          }
          gates.set(row.name, row.passes);
        }
      }
      const parsed: Record<string, TaProfitFloorDecision> = {};
      for (const name of expected) {
        const floor = floors.get(name);
        const passes = gates.get(name);
        if (floor === undefined || passes === undefined) {
          ctx.addIssue({
            code: "custom",
            message: `ta-profit-floor response is missing the floor or gate row for ${name}`,
          });
          return z.NEVER;
        }
        parsed[name] = {
          available: true,
          minNetPctCents: floor.pct,
          effectiveMinNetCents: floor.effective,
          passes,
        };
      }
      return { ...fallbackRows, ...parsed };
    });
}

function taUsdToCents(value: number | null | undefined): number | null {
  if (value === null || value === undefined || !Number.isFinite(value) || value <= 0) return 0;
  const cents = Math.round(value * 100);
  return Number.isSafeInteger(cents) && cents >= 0 ? cents : null;
}

function taPctToBps(value: number | null | undefined): number | null {
  if (value === null || value === undefined || !Number.isFinite(value) || value <= 0) return 0;
  const bps = Math.round(value * 10_000);
  return Number.isSafeInteger(bps) && bps >= 0 ? bps : null;
}

function taNetProjection(
  netPnlUsd: number,
): { readonly known: boolean; readonly netNeg: boolean; readonly magCents: number } | null {
  if (!Number.isFinite(netPnlUsd)) return { known: false, netNeg: false, magCents: 0 };
  const magCents =
    netPnlUsd < 0 ? Math.max(1, Math.round(-netPnlUsd * 100)) : Math.round(netPnlUsd * 100);
  if (!Number.isSafeInteger(magCents)) return null;
  return { known: true, netNeg: netPnlUsd < 0, magCents };
}

/**
 * Batched Blood `ta-profit-floor` dispatch for the TA-exhaustion relative
 * profit floor and P&L gate. Integer operands: USD in cents and `minNetPct`
 * in basis points (projected at the edge). Worker absent, crash, malformed
 * response, or an out-of-domain operand fails SAFE (`passes: false`,
 * `available: false`) so an unavailable kernel never liquidates a position.
 */
// oxlint-disable-next-line complexity -- integer projection + failure policy for the exit gate.
export function taProfitFloorRequest(
  key: string,
  rows: readonly TaProfitFloorRow[],
): BloodEntryKernelRequest<Record<string, TaProfitFloorDecision>> {
  const failed: TaProfitFloorDecision = {
    available: false,
    minNetPctCents: 0,
    effectiveMinNetCents: 0,
    passes: false,
  };
  const fallback: Record<string, TaProfitFloorDecision> = {};
  const expectedNames: string[] = [];
  const floorCases: Array<Record<string, JsonValue>> = [];
  const gateCases: Array<Record<string, JsonValue>> = [];
  for (const row of rows) {
    fallback[row.name] = failed;
    const minNetUsdCents = taUsdToCents(row.minNetUsd);
    const minNetBps = taPctToBps(row.minNetPct);
    const deployedCents = taUsdToCents(row.depositedUsd);
    const net = taNetProjection(row.netPnlUsd);
    if (minNetUsdCents === null || minNetBps === null || deployedCents === null || net === null) {
      continue;
    }
    expectedNames.push(row.name);
    floorCases.push({
      name: row.name,
      deployed_cents: deployedCents,
      min_net_usd_cents: minNetUsdCents,
      min_net_bps: minNetBps,
      expected_min_net_pct_cents: 0,
      expected_effective_min_net_cents: 0,
    });
    gateCases.push({
      name: row.name,
      known: net.known,
      net_neg: net.netNeg,
      net_mag_cents: net.magCents,
      deployed_cents: deployedCents,
      min_net_usd_cents: minNetUsdCents,
      min_net_bps: minNetBps,
      expected_passes: false,
    });
  }
  return {
    key,
    task: {
      family: "ta-profit-floor",
      args: { floor: floorCases, gate: gateCases },
      schema: taProfitFloorOutputSchema(expectedNames, fallback),
      fallback: () => fallback,
      primary: true,
    },
    read: readKey<Record<string, TaProfitFloorDecision>>(key),
  };
}
