/**
 * Wallet-reserve primary Blood kernel wiring.
 *
 * Phase 4 batch 11: the wallet-reserve integer decision math always dispatches
 * through the persistent Blood worker regardless of the opt-in worker/shadow
 * flags. The worker is the sole implementation; every wrapper applies a
 * documented FAIL-CLOSED policy when the kernel or host projection is
 * unavailable. Host projections (micro-USD rounding, ppm rounding, reason
 * strings) stay TypeScript.
 */
import { z } from "zod";
import { microUsdToUsd, usdToMicroUsd } from "./fixed-usd.js";
import { MIN_SOL_FOR_ENTRY_LAMPORTS, SOL_ENTRY_TRANSACTION_BUFFER_LAMPORTS } from "./constants.js";
import { runBloodKernelBatchWithFallback, type BloodKernelWorker } from "./blood-kernels-worker.js";
import type { PerPoolAllocationResult, ProposalWalletReserveDecisions } from "./risk-service.js";
import type { RiskWalletReserveOverrides } from "./contracts/strategy-and-risk.js";
import type { JsonValue } from "./types.js";

const KERNEL_FAMILY = "wallet-reserve";

export interface PolicyKernelDeps {
  readonly worker?: BloodKernelWorker | undefined;
  readonly env?: Readonly<Record<string, string | undefined>> | undefined;
  readonly pool?: string | undefined;
}

function safeNonNegInt(value: number): boolean {
  return Number.isSafeInteger(value) && value >= 0;
}

function microOrNull(value: bigint | null): number | null {
  if (value === null || value < 0n || value > BigInt(Number.MAX_SAFE_INTEGER)) return null;
  return Number(value);
}

const walletReserveOutputRowSchema = z.object({
  name: z.string(),
  drawdown_blocks: z.boolean(),
  within_cap: z.boolean(),
  cap_micro: z.number().int(),
  headroom_micro: z.number().int(),
  lamports: z.string(),
  entry_lamports: z.string(),
  entry_fits: z.boolean(),
  alloc_ok: z.boolean(),
  alloc_adjusted_micro: z.number().int(),
  size_verdict: z.number().int(),
  size_adjusted_micro: z.number().int(),
});

type WalletReserveOutputRow = z.infer<typeof walletReserveOutputRowSchema>;

export interface WalletReserveRowInput {
  readonly name: string;
  readonly portfolioMicro?: number;
  readonly lossMicro?: number;
  readonly drawdownPpm?: number;
  readonly sizeMicro?: number;
  readonly exposureMicro?: number;
  readonly allocationPpm?: number;
  readonly usdMicro?: number;
  readonly solPriceMicro?: number;
  readonly entrySizeMicro?: number;
  readonly entrySolPriceMicro?: number;
  readonly solFunded?: boolean;
  readonly poolHasSolLeg?: boolean;
  readonly minEntryLamports?: number;
  readonly wrapLamports?: number;
  readonly freeSolLamports?: number;
  readonly floorMicro?: number;
  readonly poolCount?: number;
  readonly maxPerPool?: number;
  readonly totalOpen?: number;
  readonly maxOpen?: number;
  readonly gateMode?: number;
}

// oxlint-disable-next-line complexity -- full fixture row projection
function walletReserveRow(input: WalletReserveRowInput): JsonValue {
  return {
    name: input.name,
    portfolio_micro: input.portfolioMicro ?? 0,
    loss_micro: input.lossMicro ?? 0,
    drawdown_ppm: input.drawdownPpm ?? 0,
    size_micro: input.sizeMicro ?? 0,
    exposure_micro: input.exposureMicro ?? 0,
    allocation_ppm: input.allocationPpm ?? 0,
    usd_micro: input.usdMicro ?? 0,
    sol_price_micro: input.solPriceMicro ?? 0,
    entry_size_micro: input.entrySizeMicro ?? 0,
    entry_sol_price_micro: input.entrySolPriceMicro ?? 0,
    sol_funded: input.solFunded ?? false,
    pool_has_sol_leg: input.poolHasSolLeg ?? false,
    min_entry_lamports: input.minEntryLamports ?? 0,
    wrap_lamports: input.wrapLamports ?? 0,
    free_sol_lamports: input.freeSolLamports ?? 0,
    floor_micro: input.floorMicro ?? 0,
    pool_count: input.poolCount ?? 0,
    max_per_pool: input.maxPerPool ?? 0,
    total_open: input.totalOpen ?? 0,
    max_open: input.maxOpen ?? 0,
    gate_mode: input.gateMode ?? 0,
    expected_drawdown_blocks: false,
    expected_within_cap: false,
    expected_cap_micro: 0,
    expected_headroom_micro: 0,
    expected_lamports: "0",
    expected_entry_lamports: "0",
    expected_entry_fits: false,
    expected_alloc_ok: false,
    expected_alloc_adjusted_micro: 0,
    expected_size_verdict: 0,
    expected_size_adjusted_micro: 0,
  };
}

const walletReserveRowsSchema = z.array(walletReserveOutputRowSchema);

/** Fail-closed lamport estimate when the primary `wallet-reserve` kernel or
 *  its host projection is unavailable: exceeds any plausible SOL budget so
 *  the entry is skipped (capacity-style) instead of under-reserving. */
export const WALLET_RESERVE_FAIL_CLOSED_LAMPORTS = 4_611_686_018_427_387_904n;

/** Fail-closed risk overrides: block fresh capital (drawdown + allocation). */
export const WALLET_RESERVE_FAIL_CLOSED_DECISIONS: RiskWalletReserveDecisions = {
  drawdownExceeded: true,
  withinAllocationCap: false,
  allocationHeadroomUsd: 0,
};

/** Fail-closed per-pool allocation verdict (refuse the ENTER). */
export const WALLET_RESERVE_FAIL_CLOSED_ALLOCATION: PerPoolAllocationResult = {
  approved: false,
  reason: "[wallet-reserve] Blood kernel unavailable — refusing ENTER",
  adjustedDepositUsd: 0,
};

/** Rounded micro-USD projection for non-negative finite USD operands. */
function projectedMicro(value: number): number | null {
  if (!Number.isFinite(value) || value < 0) return null;
  return microOrNull(usdToMicroUsd(value));
}

/** Percent projected onto the integer ppm grid (ties away from zero). */
function ppmProjected(pct: number): number | null {
  if (!Number.isFinite(pct) || pct < 0) return null;
  const ppm = Math.round(pct * 1_000_000);
  return safeNonNegInt(ppm) ? ppm : null;
}

async function runWalletReserveRows(
  rows: readonly WalletReserveRowInput[],
  deps: PolicyKernelDeps,
): Promise<readonly WalletReserveOutputRow[]> {
  if (rows.length === 0) return [];
  const args: JsonValue = { cases: rows.map(walletReserveRow) };
  const [output] = await runBloodKernelBatchWithFallback(
    [
      {
        family: KERNEL_FAMILY,
        args,
        schema: walletReserveRowsSchema,
        fallback: (): WalletReserveOutputRow[] => [],
        primary: true,
      },
    ],
    { worker: deps.worker, env: deps.env, pool: deps.pool },
  );
  // SAFETY: the batch helper returned the schema-validated row array (or the fallback []).
  return Array.isArray(output) ? (output as WalletReserveOutputRow[]) : [];
}

/**
 * Primary `entry_sol_lamports` estimate. Worker unavailable/error/malformed —
 * or an input the integer grid cannot represent — fails CLOSED to
 * `WALLET_RESERVE_FAIL_CLOSED_LAMPORTS` so the SOL budget gate SKIPS the
 * entry instead of under-reserving native SOL.
 */
// oxlint-disable-next-line complexity -- input domain projection + failure-policy branches.
export async function estimateEntrySolLamportsKernel(
  input: {
    readonly positionSizeUsd: number;
    readonly solPriceUsd: number;
    readonly poolHasSolLeg: boolean;
    readonly solFunded: boolean;
    readonly minEntryLamports?: bigint | undefined;
    readonly wrapBufferLamports?: bigint | undefined;
  },
  deps: PolicyKernelDeps = {},
): Promise<bigint> {
  const sizeMicro = projectedMicro(input.positionSizeUsd);
  const solMicro = projectedMicro(input.solPriceUsd);
  const minEntry = input.minEntryLamports ?? MIN_SOL_FOR_ENTRY_LAMPORTS;
  const wrap = input.poolHasSolLeg
    ? (input.wrapBufferLamports ?? SOL_ENTRY_TRANSACTION_BUFFER_LAMPORTS)
    : 0n;
  if (
    sizeMicro === null ||
    solMicro === null ||
    minEntry < 0n ||
    minEntry > BigInt(Number.MAX_SAFE_INTEGER) ||
    wrap < 0n ||
    wrap > BigInt(Number.MAX_SAFE_INTEGER)
  ) {
    return WALLET_RESERVE_FAIL_CLOSED_LAMPORTS;
  }
  const rows = await runWalletReserveRows(
    [
      {
        name: "entry-sol",
        entrySizeMicro: sizeMicro,
        entrySolPriceMicro: solMicro,
        solFunded: input.solFunded,
        poolHasSolLeg: input.poolHasSolLeg,
        minEntryLamports: Number(minEntry),
        wrapLamports: Number(wrap),
      },
    ],
    deps,
  );
  const text = rows[0]?.entry_lamports;
  if (text === undefined || !/^\d+$/.test(text)) return WALLET_RESERVE_FAIL_CLOSED_LAMPORTS;
  return BigInt(text);
}

export interface RiskWalletReserveInput {
  readonly portfolioValueUsd: number;
  readonly recentPnlUsd: number;
  readonly maxDrawdownPct: number;
  readonly positionSizeUsd: number;
  readonly maxAllocationPct: number;
  readonly existingExposureUsd: number;
}

export type RiskWalletReserveDecisions = RiskWalletReserveOverrides;

/**
 * Primary drawdown / within-cap / headroom decisions for one risk evaluation.
 * On any kernel or projection failure fails CLOSED to
 * `WALLET_RESERVE_FAIL_CLOSED_DECISIONS` (blocks fresh capital).
 */
// oxlint-disable-next-line complexity -- input domain projection + failure-policy branches.
export async function resolveRiskWalletReserveKernel(
  input: RiskWalletReserveInput,
  deps: PolicyKernelDeps = {},
): Promise<RiskWalletReserveDecisions> {
  const portfolioMicro = projectedMicro(input.portfolioValueUsd);
  const lossUsd = input.recentPnlUsd < 0 ? Math.abs(input.recentPnlUsd) : 0;
  const lossMicro = projectedMicro(lossUsd);
  const sizeMicro = projectedMicro(input.positionSizeUsd);
  const exposureMicro = projectedMicro(input.existingExposureUsd);
  const drawdownPpm = ppmProjected(input.maxDrawdownPct);
  const allocationPpm = ppmProjected(input.maxAllocationPct);
  if (
    !Number.isFinite(input.recentPnlUsd) ||
    portfolioMicro === null ||
    lossMicro === null ||
    sizeMicro === null ||
    exposureMicro === null ||
    drawdownPpm === null ||
    allocationPpm === null
  ) {
    return WALLET_RESERVE_FAIL_CLOSED_DECISIONS;
  }
  const rows = await runWalletReserveRows(
    [
      {
        name: "risk-drawdown",
        portfolioMicro,
        lossMicro,
        drawdownPpm,
      },
      {
        name: "risk-size",
        portfolioMicro,
        sizeMicro,
        exposureMicro,
        allocationPpm,
      },
    ],
    deps,
  );
  const drawdownRow = rows.find((row) => row.name === "risk-drawdown");
  const sizeRow = rows.find((row) => row.name === "risk-size");
  if (drawdownRow === undefined || sizeRow === undefined) {
    return WALLET_RESERVE_FAIL_CLOSED_DECISIONS;
  }
  return {
    drawdownExceeded: drawdownRow.drawdown_blocks,
    withinAllocationCap: sizeRow.within_cap,
    allocationHeadroomUsd: microUsdToUsd(BigInt(sizeRow.headroom_micro)),
  };
}

export interface PerPoolAllocationKernelInput {
  readonly proposedDepositUsd: number;
  readonly portfolioValueUsd: number;
  readonly openPositions: ReadonlyArray<{
    readonly poolAddress: string;
    readonly currentValueUsd: number;
    readonly id?: string | undefined;
  }>;
  readonly maxPerPoolAllocationPct: number;
  readonly maxOpenPositions: number;
  readonly poolAddress: string;
  readonly maxPositionsPerPool: number;
}

/**
 * Primary per-pool allocation gate. The approved hit / adjusted size come from
 * the Blood `alloc_approved` / `alloc_adjusted` kernels; only the human
 * reason string is formatted in TypeScript. Worker/logic unavailability or an
 * unrepresentable input fails CLOSED (`approved: false`).
 */
// oxlint-disable-next-line complexity -- host projection + reason formatting around the primary kernel.
export async function evaluatePerPoolAllocationKernel(
  input: PerPoolAllocationKernelInput,
  deps: PolicyKernelDeps = {},
): Promise<PerPoolAllocationResult> {
  const poolPositions = input.openPositions.filter((p) => p.poolAddress === input.poolAddress);
  const existingExposureUsd = poolPositions.reduce((sum, p) => sum + p.currentValueUsd, 0);
  const proposedMicro = projectedMicro(input.proposedDepositUsd);
  const portfolioMicro = projectedMicro(input.portfolioValueUsd);
  const exposureMicro = projectedMicro(existingExposureUsd);
  const allocationPpm = ppmProjected(input.maxPerPoolAllocationPct);
  if (
    !Number.isFinite(input.proposedDepositUsd) ||
    !Number.isFinite(input.portfolioValueUsd) ||
    !Number.isFinite(input.maxPerPoolAllocationPct) ||
    !Number.isFinite(existingExposureUsd)
  ) {
    return {
      approved: false,
      reason: "Per-pool allocation inputs are not finite — refusing entry",
      adjustedDepositUsd: 0,
    };
  }
  if (
    proposedMicro === null ||
    portfolioMicro === null ||
    exposureMicro === null ||
    allocationPpm === null ||
    !safeNonNegInt(poolPositions.length) ||
    !safeNonNegInt(input.openPositions.length) ||
    !safeNonNegInt(input.maxPositionsPerPool) ||
    !safeNonNegInt(input.maxOpenPositions)
  ) {
    return WALLET_RESERVE_FAIL_CLOSED_ALLOCATION;
  }
  const rows = await runWalletReserveRows(
    [
      {
        name: "per-pool-allocation",
        poolCount: poolPositions.length,
        maxPerPool: input.maxPositionsPerPool,
        totalOpen: input.openPositions.length,
        maxOpen: input.maxOpenPositions,
        gateMode: 1,
        portfolioMicro,
        sizeMicro: proposedMicro,
        exposureMicro,
        allocationPpm,
      },
    ],
    deps,
  );
  const row = rows[0];
  if (row === undefined) return WALLET_RESERVE_FAIL_CLOSED_ALLOCATION;
  const approved = row.alloc_ok;
  const adjustedDepositUsd = microUsdToUsd(BigInt(row.alloc_adjusted_micro));
  const capUsd = microUsdToUsd(BigInt(row.cap_micro));
  const reason = allocationReason({
    input,
    poolPositions,
    existingExposureUsd,
    approved,
    adjustedDepositUsd,
    capUsd,
  });
  return { approved, reason, adjustedDepositUsd };
}

function allocationReason(args: {
  readonly input: PerPoolAllocationKernelInput;
  readonly poolPositions: ReadonlyArray<{
    readonly poolAddress: string;
    readonly currentValueUsd: number;
    readonly id?: string | undefined;
  }>;
  readonly existingExposureUsd: number;
  readonly approved: boolean;
  readonly adjustedDepositUsd: number;
  readonly capUsd: number;
}): string {
  const { input, poolPositions, existingExposureUsd, approved, adjustedDepositUsd, capUsd } = args;
  if (poolPositions.length >= input.maxPositionsPerPool) {
    const held = poolPositions.map((position) => position.id ?? "unknown").join(", ");
    return (
      `[pool-held] Per-pool position cap reached (${poolPositions.length}/${input.maxPositionsPerPool}) ` +
      `for pool ${input.poolAddress} — holding ${held}`
    );
  }
  if (input.openPositions.length >= input.maxOpenPositions) {
    return `Max open positions reached (${input.openPositions.length}/${input.maxOpenPositions}) — split across ${input.maxOpenPositions} pools max`;
  }
  if (!approved) {
    return (
      `Per-pool cap $${capUsd.toFixed(2)} is already filled by the pool's existing ` +
      `$${existingExposureUsd.toFixed(2)} exposure — proposed $${input.proposedDepositUsd.toFixed(2)} deposit rounds to zero`
    );
  }
  return adjustedDepositUsd < input.proposedDepositUsd
    ? `Capped to ${(input.maxPerPoolAllocationPct * 100).toFixed(0)}% of portfolio ($${adjustedDepositUsd.toFixed(0)})`
    : "Within per-pool allocation cap";
}

export interface ProposalWalletReserveKernelInput {
  readonly portfolioValueUsd: number;
  readonly agentProposalMaxPositionSizePct: number;
  readonly maxPerPoolAllocationPct: number;
  readonly proposedDepositUsd: number | undefined;
  readonly action: string;
  readonly poolAddress: string;
  readonly openPositions: ReadonlyArray<{
    readonly id: string;
    readonly poolAddress: string;
    readonly currentValueUsd: number;
  }>;
  readonly maxOpenPositions: number;
  readonly maxPositionsPerPool: number;
}

/**
 * Primary wallet-reserve decisions for agent-proposal validation: the agent
 * max-size / per-pool caps (`cap_micro`) plus the per-pool allocation verdict
 * when the proposal carries a size. Returns undefined when the proposal has
 * no size (no wallet-reserve gate runs); unrepresentable inputs or kernel
 * unavailability fail CLOSED (`unavailable: true`).
 */
export async function prepareProposalWalletReserveKernel(
  input: ProposalWalletReserveKernelInput,
  deps: PolicyKernelDeps = {},
): Promise<ProposalWalletReserveDecisions | undefined> {
  if (input.proposedDepositUsd === undefined) return undefined;
  const unavailable: ProposalWalletReserveDecisions = {
    agentMaxSizeUsd: 0,
    perPoolCapUsd: 0,
    unavailable: true,
  };
  const portfolioMicro = projectedMicro(input.portfolioValueUsd);
  const agentPpm = ppmProjected(input.agentProposalMaxPositionSizePct);
  const poolPpm = ppmProjected(input.maxPerPoolAllocationPct);
  if (portfolioMicro === null || agentPpm === null || poolPpm === null) return unavailable;
  const rows = await runWalletReserveRows(
    [
      {
        name: "proposal-agent-cap",
        portfolioMicro,
        allocationPpm: agentPpm,
      },
      {
        name: "proposal-pool-cap",
        portfolioMicro,
        allocationPpm: poolPpm,
      },
    ],
    deps,
  );
  const agentRow = rows.find((row) => row.name === "proposal-agent-cap");
  const poolRow = rows.find((row) => row.name === "proposal-pool-cap");
  if (agentRow === undefined || poolRow === undefined) return unavailable;
  const agentMaxSizeUsd = microUsdToUsd(BigInt(agentRow.cap_micro));
  const perPoolCapUsd = microUsdToUsd(BigInt(poolRow.cap_micro));
  if (input.action !== "ENTER") {
    return { agentMaxSizeUsd, perPoolCapUsd };
  }
  const cappedSizeUsd = Math.min(input.proposedDepositUsd, agentMaxSizeUsd, perPoolCapUsd);
  const allocation = await evaluatePerPoolAllocationKernel(
    {
      proposedDepositUsd: cappedSizeUsd,
      portfolioValueUsd: input.portfolioValueUsd,
      openPositions: input.openPositions,
      maxPerPoolAllocationPct: input.maxPerPoolAllocationPct,
      maxOpenPositions: input.maxOpenPositions,
      poolAddress: input.poolAddress,
      maxPositionsPerPool: input.maxPositionsPerPool,
    },
    deps,
  );
  return { agentMaxSizeUsd, perPoolCapUsd, allocation };
}
