/**
 * Blood-primary dispatch for the Robinhood Chain kernel families
 * (`robinhood`: EIP-1559 fee checks, 18-decimal stock-token lot sizing and UTC
 * market sessions; `robinhood-permissions`: chain descriptor guard and token
 * transfer-restriction screen).
 *
 * There is no legacy TypeScript oracle for this chain: every function below
 * dispatches through the shared primary batch path
 * (`runBloodKernelBatchPrimary`) regardless of the opt-in worker/shadow flags
 * and carries no TypeScript twin. The host owns only the projection: wide
 * on-chain integers cross the JSON seam as decimal strings, and RPC/TLS/auth,
 * nonce/gas estimation, transaction construction, signing, submission and the
 * SQLite ledger stay TypeScript.
 *
 * Failure policy: fail CLOSED for every gate. A missing worker/binary, crash,
 * timeout, malformed response, kernel error or out-of-domain input makes the
 * fee/stock/session evaluators return null and the descriptor/permission
 * guards return false, so no transaction or transfer is accepted on an
 * unevaluated decision. Session callers treat null as closed.
 */
import { z } from "zod";
import {
  BloodKernelWorkerError,
  runBloodKernelBatchPrimary,
  type BloodKernelWorker,
} from "./blood-kernels-worker.js";
import { createLogger } from "./logger.js";
import type { JsonValue } from "./types.js";

const ROBINHOOD_FAMILY = "robinhood";
const PERMISSIONS_FAMILY = "robinhood-permissions";
const U256_MAX = (1n << 256n) - 1n;
const U64_MAX = (1n << 64n) - 1n;
const logger = createLogger("blood-robinhood-kernels");

export interface RobinhoodKernelDeps {
  readonly worker?: BloodKernelWorker | undefined;
  readonly env?: Readonly<Record<string, string | undefined>> | undefined;
}

export interface RobinhoodFeeInput {
  readonly baseFeePerGas: bigint;
  readonly maxPriorityFeePerGas: bigint;
  readonly maxFeePerGas: bigint;
  readonly gasLimit: number;
  readonly feeBudgetWei: bigint;
}

export interface RobinhoodFeeVerdict {
  readonly feeCapOk: boolean;
  readonly effectivePriorityFee: bigint;
  readonly budgetOk: boolean;
}

export interface RobinhoodStockInput {
  readonly amountBaseUnits: bigint;
  readonly lotSizeBaseUnits: bigint;
  readonly decimals: number;
  readonly wholeUnits: number;
}

export interface RobinhoodStockVerdict {
  readonly decimalsOk: boolean;
  readonly wholeBaseUnits: bigint | null;
  readonly lots: bigint;
  readonly remainder: bigint;
  readonly orderBaseUnits: bigint | null;
}

export interface RobinhoodSessionInput {
  readonly nowUtcSecs: number;
  readonly openUtcSecs: number;
  readonly closeUtcSecs: number;
  readonly venueAlwaysOpen: boolean;
}

export interface RobinhoodSessionVerdict {
  readonly weekday: number;
  readonly windowOpen: boolean;
  readonly sessionOpen: boolean;
}

export interface RobinhoodDescriptorInput {
  readonly network: "mainnet" | "testnet";
  readonly eip155ChainId: number;
  readonly nativeAssetDecimals: number;
  readonly stockTokenDecimals: number;
}

export interface RobinhoodDescriptorVerdict {
  readonly chainIdOk: boolean;
  readonly descriptorOk: boolean;
}

export interface RobinhoodPermissionInput {
  readonly known: boolean;
  readonly paused: boolean;
  readonly frozen: boolean;
  readonly blacklisted: boolean;
  readonly whitelistRequired: boolean;
  readonly whitelisted: boolean;
  readonly transferAgentBlocked: boolean;
  readonly jurisdictionBlocked: boolean;
}

const decimal = z.string().regex(/^\d+$/);

const robinhoodRowSchema = z.discriminatedUnion("family", [
  z.object({
    family: z.literal("fee"),
    name: z.string(),
    fee_cap_ok: z.boolean(),
    effective_priority_fee: decimal,
    budget_ok: z.boolean(),
  }),
  z.object({
    family: z.literal("stock"),
    name: z.string(),
    decimals_ok: z.boolean(),
    whole_base_units: decimal.nullable(),
    lots: decimal,
    remainder: decimal,
    order_base_units: decimal.nullable(),
  }),
  z.object({
    family: z.literal("session"),
    name: z.string(),
    weekday: z.number().int().min(0).max(6),
    window_open: z.boolean(),
    session_open: z.boolean(),
  }),
]);

const permissionsRowSchema = z.discriminatedUnion("family", [
  z.object({
    family: z.literal("descriptor"),
    name: z.string(),
    chain_id_ok: z.boolean(),
    descriptor_ok: z.boolean(),
  }),
  z.object({
    family: z.literal("permission"),
    name: z.string(),
    allows: z.boolean(),
  }),
]);

function safeU64(value: number): boolean {
  return Number.isSafeInteger(value) && value >= 0 && BigInt(value) <= U64_MAX;
}

function inU256(value: bigint): boolean {
  return value >= 0n && value <= U256_MAX;
}

function parseU256(text: string): bigint | null {
  if (!/^\d+$/.test(text)) return null;
  try {
    const parsed = BigInt(text);
    return inU256(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

async function dispatch<T>(
  family: string,
  args: JsonValue,
  schema: z.ZodType<T>,
  deps: RobinhoodKernelDeps,
): Promise<T | null> {
  try {
    const [result] = await runBloodKernelBatchPrimary([{ family, args, schema }] as const, {
      worker: deps.worker,
      env: deps.env,
    });
    return result;
  } catch (error) {
    const code = error instanceof BloodKernelWorkerError ? error.code : "worker_crashed";
    const message = error instanceof Error ? error.message : String(error);
    logger.warn(`[${family}] Blood kernel unavailable (${code}: ${message}) — fail-closed`);
    return null;
  }
}

/** EIP-1559 fee-cap / effective-priority / worst-case budget verdict. */
// oxlint-disable-next-line complexity -- guarded JSON/domain projection at the Blood seam.
async function evaluateRobinhoodFeeKernel(
  input: RobinhoodFeeInput,
  deps: RobinhoodKernelDeps = {},
): Promise<RobinhoodFeeVerdict | null> {
  if (
    !inU256(input.baseFeePerGas) ||
    !inU256(input.maxPriorityFeePerGas) ||
    !inU256(input.maxFeePerGas) ||
    !inU256(input.feeBudgetWei) ||
    !safeU64(input.gasLimit)
  ) {
    return null;
  }
  const args: JsonValue = {
    fee_cases: [
      {
        name: "fee",
        base_fee_per_gas: input.baseFeePerGas.toString(),
        max_priority_fee_per_gas: input.maxPriorityFeePerGas.toString(),
        max_fee_per_gas: input.maxFeePerGas.toString(),
        gas_limit: input.gasLimit,
        fee_budget_wei: input.feeBudgetWei.toString(),
        expected_fee_cap_ok: false,
        expected_effective_priority_fee: "0",
        expected_budget_ok: false,
      },
    ],
    stock_cases: [],
    session_cases: [],
  };
  const rows = await dispatch(ROBINHOOD_FAMILY, args, z.array(robinhoodRowSchema), deps);
  const row = rows?.[0];
  if (rows === null || rows?.length !== 1 || row?.family !== "fee") return null;
  const effective = parseU256(row.effective_priority_fee);
  if (effective === null) return null;
  return {
    feeCapOk: row.fee_cap_ok,
    effectivePriorityFee: effective,
    budgetOk: row.budget_ok,
  };
}

/** Stock-token decimals, whole-token scaling and lot rounding verdict. */
// oxlint-disable-next-line complexity -- guarded JSON/domain projection at the Blood seam.
async function evaluateRobinhoodStockKernel(
  input: RobinhoodStockInput,
  deps: RobinhoodKernelDeps = {},
): Promise<RobinhoodStockVerdict | null> {
  if (
    !inU256(input.amountBaseUnits) ||
    !inU256(input.lotSizeBaseUnits) ||
    !safeU64(input.decimals) ||
    !safeU64(input.wholeUnits)
  ) {
    return null;
  }
  const args: JsonValue = {
    fee_cases: [],
    stock_cases: [
      {
        name: "stock",
        amount_base_units: input.amountBaseUnits.toString(),
        lot_size_base_units: input.lotSizeBaseUnits.toString(),
        decimals: input.decimals,
        whole_units: input.wholeUnits,
        expected_decimals_ok: false,
        expected_whole_base_units: null,
        expected_lots: "0",
        expected_remainder: "0",
        expected_order_base_units: null,
      },
    ],
    session_cases: [],
  };
  const rows = await dispatch(ROBINHOOD_FAMILY, args, z.array(robinhoodRowSchema), deps);
  const row = rows?.[0];
  if (rows === null || rows?.length !== 1 || row?.family !== "stock") return null;
  const lots = parseU256(row.lots);
  const remainder = parseU256(row.remainder);
  const wholeBaseUnits = row.whole_base_units === null ? null : parseU256(row.whole_base_units);
  const orderBaseUnits = row.order_base_units === null ? null : parseU256(row.order_base_units);
  if (
    lots === null ||
    remainder === null ||
    (row.whole_base_units !== null && wholeBaseUnits === null) ||
    (row.order_base_units !== null && orderBaseUnits === null)
  ) {
    return null;
  }
  return {
    decimalsOk: row.decimals_ok,
    wholeBaseUnits,
    lots,
    remainder,
    orderBaseUnits,
  };
}

/** UTC weekday and half-open equity/crypto session verdict. */
// oxlint-disable-next-line complexity -- guarded JSON/domain projection at the Blood seam.
async function evaluateRobinhoodSessionKernel(
  input: RobinhoodSessionInput,
  deps: RobinhoodKernelDeps = {},
): Promise<RobinhoodSessionVerdict | null> {
  if (!safeU64(input.nowUtcSecs) || !safeU64(input.openUtcSecs) || !safeU64(input.closeUtcSecs)) {
    return null;
  }
  const args: JsonValue = {
    fee_cases: [],
    stock_cases: [],
    session_cases: [
      {
        name: "session",
        now_utc_secs: input.nowUtcSecs,
        open_utc_secs: input.openUtcSecs,
        close_utc_secs: input.closeUtcSecs,
        venue_always_open: input.venueAlwaysOpen,
        expected_weekday: 0,
        expected_window_open: false,
        expected_session_open: false,
      },
    ],
  };
  const rows = await dispatch(ROBINHOOD_FAMILY, args, z.array(robinhoodRowSchema), deps);
  const row = rows?.[0];
  if (rows === null || rows?.length !== 1 || row?.family !== "session") return null;
  return {
    weekday: row.weekday,
    windowOpen: row.window_open,
    sessionOpen: row.session_open,
  };
}

/** Chain-constant descriptor guard (chain id, ETH 18 decimals, stock 18). */
// oxlint-disable-next-line complexity -- guarded JSON/domain projection at the Blood seam.
async function evaluateRobinhoodDescriptorKernel(
  input: RobinhoodDescriptorInput,
  deps: RobinhoodKernelDeps = {},
): Promise<RobinhoodDescriptorVerdict | null> {
  if (
    !safeU64(input.eip155ChainId) ||
    !safeU64(input.nativeAssetDecimals) ||
    !safeU64(input.stockTokenDecimals)
  ) {
    return null;
  }
  const args: JsonValue = {
    descriptor_cases: [
      {
        name: "descriptor",
        network_code: input.network === "mainnet" ? 0 : 1,
        eip155_chain_id: input.eip155ChainId,
        native_decimals: input.nativeAssetDecimals,
        stock_token_decimals: input.stockTokenDecimals,
        expected_chain_id_ok: false,
        expected_descriptor_ok: false,
      },
    ],
    permission_cases: [],
  };
  const rows = await dispatch(PERMISSIONS_FAMILY, args, z.array(permissionsRowSchema), deps);
  const row = rows?.[0];
  if (rows === null || rows?.length !== 1 || row?.family !== "descriptor") return null;
  return { chainIdOk: row.chain_id_ok, descriptorOk: row.descriptor_ok };
}

/** Descriptor guard wrapper: fail closed to false when the kernel cannot answer. */
async function robinhoodDescriptorGuardKernel(
  input: RobinhoodDescriptorInput,
  deps: RobinhoodKernelDeps = {},
): Promise<boolean> {
  const verdict = await evaluateRobinhoodDescriptorKernel(input, deps);
  return verdict?.descriptorOk ?? false;
}

/** Token transfer-restriction screen: fail closed to false when unknown/blocked. */
async function robinhoodTokenTransferAllowedKernel(
  input: RobinhoodPermissionInput,
  deps: RobinhoodKernelDeps = {},
): Promise<boolean> {
  const args: JsonValue = {
    descriptor_cases: [],
    permission_cases: [
      {
        name: "permission",
        known: input.known,
        paused: input.paused,
        frozen: input.frozen,
        blacklisted: input.blacklisted,
        whitelist_required: input.whitelistRequired,
        whitelisted: input.whitelisted,
        transfer_agent_blocked: input.transferAgentBlocked,
        jurisdiction_blocked: input.jurisdictionBlocked,
        expected_allows: false,
      },
    ],
  };
  const rows = await dispatch(PERMISSIONS_FAMILY, args, z.array(permissionsRowSchema), deps);
  const row = rows?.[0];
  if (rows === null || rows?.length !== 1 || row?.family !== "permission") return false;
  return row.allows;
}

/** Production facade for the Robinhood Chain Blood-primary kernels. */
export const robinhoodKernels = {
  fee: evaluateRobinhoodFeeKernel,
  stock: evaluateRobinhoodStockKernel,
  session: evaluateRobinhoodSessionKernel,
  descriptor: evaluateRobinhoodDescriptorKernel,
  descriptorGuard: robinhoodDescriptorGuardKernel,
  tokenTransferAllowed: robinhoodTokenTransferAllowedKernel,
} as const;
