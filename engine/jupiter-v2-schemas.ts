import { PublicKey } from "@solana/web3.js";
import bs58 from "bs58";
import { z } from "zod";
import type { JsonValue } from "./types.js";

/**
 * Pure, fail-closed schemas/parsers for Jupiter Swap API V2
 * (`/order`, `/build`, `/execute`). No I/O, no signing, no side effects.
 *
 * Every numeric/atomic field is validated explicitly: atomic token amounts are
 * digit-only strings converted to bigint (never Number coercion), enum fields
 * are closed literals, and malformed/missing required fields reject the whole
 * payload instead of silently defaulting. Unknown response fields are stripped
 * (the API is versioned and may add fields), while every field this module
 * consumes is strictly typed.
 */

export type JupiterV2Router = "metis" | "jupiterz" | "dflow" | "okx";

/** Default hard total priority-fee cap (lamports) for V2 groundwork. */
export const DEFAULT_JUPITER_V2_MAX_PRIORITY_FEE_LAMPORTS = 500_000;
/** Default maximum compute-unit price cap (micro-lamports per CU). */
export const DEFAULT_JUPITER_V2_MAX_COMPUTE_UNIT_PRICE_MICRO_LAMPORTS = 500_000;
/** Default Jupiter Swap V2 base URL. */
export const DEFAULT_JUPITER_V2_BASE_URL = "https://api.jup.ag/swap/v2";

export type JupiterV2ClientErrorKind =
  | "invalid_request"
  | "transport_error"
  | "rate_limited"
  | "http_error"
  | "malformed_response"
  | "request_mismatch";

export interface JupiterV2ClientError {
  readonly kind: JupiterV2ClientErrorKind;
  readonly message: string;
  readonly status: number | null;
}

export type JupiterV2Result<T> =
  | { readonly ok: true; readonly value: T; readonly status: number }
  | { readonly ok: false; readonly error: JupiterV2ClientError };

export interface JupiterV2PlatformFee {
  readonly amount: bigint;
  readonly feeBps: number;
  readonly feeMint: string;
}

export interface JupiterV2OrderQuote {
  readonly mode: "ultra" | "manual" | null;
  readonly inputMint: string;
  readonly outputMint: string;
  readonly inAmount: bigint;
  readonly outAmount: bigint;
  readonly otherAmountThreshold: bigint;
  readonly slippageBps: number;
  readonly router: JupiterV2Router;
  readonly requestId: string;
  /** Base64-encoded assembled transaction returned by `/order`. */
  readonly transaction: string;
  readonly feeBps: number;
  readonly prioritizationFeeLamports: number;
  /** Price impact in basis points (absolute), null when the response omitted it. */
  readonly priceImpactBps: number | null;
  readonly platformFee: JupiterV2PlatformFee | null;
  readonly lastValidBlockHeight: number | null;
  readonly expireAt: string | null;
  readonly transactionVersion: 0 | 1 | null;
  readonly signatureFeeLamports: number | null;
  readonly signatureFeePayer: string | null;
  readonly rentFeeLamports: number | null;
  readonly rentFeePayer: string | null;
  readonly gasless: boolean | null;
  readonly taker: string | null;
  readonly quoteId: string | null;
  readonly maker: string | null;
}

export interface JupiterV2BuildAccountMeta {
  readonly pubkey: string;
  readonly isWritable: boolean;
  readonly isSigner: boolean;
}

export interface JupiterV2BuildInstruction {
  readonly programId: string;
  readonly accounts: ReadonlyArray<JupiterV2BuildAccountMeta>;
  /** Base64-encoded instruction data (may be empty). */
  readonly data: string;
}

export interface JupiterV2BuildBlockhash {
  /** Base58 blockhash decoded from the byte array. */
  readonly blockhash: string;
  readonly lastValidBlockHeight: number;
}

export interface JupiterV2BuildQuote {
  readonly inputMint: string;
  readonly outputMint: string;
  readonly inAmount: bigint;
  readonly outAmount: bigint;
  readonly otherAmountThreshold: bigint;
  readonly slippageBps: number;
  readonly priceImpactBps: number | null;
  readonly computeBudgetInstructions: ReadonlyArray<JupiterV2BuildInstruction>;
  readonly setupInstructions: ReadonlyArray<JupiterV2BuildInstruction>;
  readonly swapInstruction: JupiterV2BuildInstruction;
  readonly cleanupInstruction: JupiterV2BuildInstruction | null;
  readonly otherInstructions: ReadonlyArray<JupiterV2BuildInstruction>;
  readonly tipInstruction: JupiterV2BuildInstruction | null;
  readonly addressesByLookupTableAddress: Readonly<Record<string, ReadonlyArray<string>>> | null;
  readonly transactionVersion: 0 | 1 | null;
  readonly computeUnitPrice: bigint | null;
  readonly blockhashWithMetadata: JupiterV2BuildBlockhash | null;
}

export interface JupiterV2SwapEvent {
  readonly inputMint: string;
  readonly inputAmount: bigint;
  readonly outputMint: string;
  readonly outputAmount: bigint;
}

export interface JupiterV2ExecuteResult {
  readonly status: "Success" | "Failed";
  readonly signature: string | null;
  readonly slot: string | null;
  readonly error: string | null;
  readonly code: number | null;
  readonly totalInputAmount: bigint | null;
  readonly totalOutputAmount: bigint | null;
  readonly inputAmountResult: bigint | null;
  readonly outputAmountResult: bigint | null;
  readonly swapEvents: ReadonlyArray<JupiterV2SwapEvent>;
}

export interface JupiterV2OrderExpectations {
  readonly inputMint?: string | undefined;
  readonly outputMint?: string | undefined;
  readonly inAmount?: bigint | undefined;
  readonly slippageBps?: number | undefined;
  readonly taker?: string | undefined;
}

export interface JupiterV2BuildExpectations {
  readonly inputMint?: string | undefined;
  readonly outputMint?: string | undefined;
  readonly inAmount?: bigint | undefined;
  readonly slippageBps?: number | undefined;
  readonly taker?: string | undefined;
}

function isSolanaPublicKey(value: string): boolean {
  if (value.length < 32 || value.length > 44) return false;
  try {
    new PublicKey(value);
    return true;
  } catch {
    return false;
  }
}

function isStrictBase64(value: string, allowEmpty: boolean): boolean {
  if (value.length === 0) return allowEmpty;
  if (/\s/.test(value) || !/^[A-Za-z0-9+/]+={0,2}$/.test(value)) return false;
  const bytes = Buffer.from(value, "base64");
  if (bytes.length === 0) return false;
  return bytes.toString("base64").replace(/=+$/, "") === value.replace(/=+$/, "");
}

const PubkeySchema = z.string().refine(isSolanaPublicKey, "invalid Solana public key");

const AtomicStringSchema = z
  .string()
  .regex(/^\d+$/, "expected digit-only atomic amount")
  .transform((value) => BigInt(value));

function parseAtomicStringStrict(raw: string): bigint | null {
  if (!/^\d+$/.test(raw)) return null;
  try {
    return BigInt(raw);
  } catch {
    return null;
  }
}

const DecimalStringSchema = z
  .string()
  .regex(/^-?\d+(?:\.\d+)?$/, "expected decimal string")
  .transform((value) => Number(value))
  .refine(Number.isFinite, "decimal string is not finite");

const BpsSchema = z.number().finite().int().min(0).max(10_000);
const NonNegativeIntSchema = z.number().finite().int().min(0);

const RouterSchema = z.enum(["metis", "jupiterz", "dflow", "okx"]);

const PlatformFeeSchema = z.object({
  amount: AtomicStringSchema,
  feeBps: BpsSchema,
  feeMint: PubkeySchema,
});

const OrderResponseSchema = z.object({
  mode: z.enum(["ultra", "manual"]).optional(),
  inputMint: PubkeySchema,
  outputMint: PubkeySchema,
  inAmount: AtomicStringSchema,
  outAmount: AtomicStringSchema,
  otherAmountThreshold: AtomicStringSchema,
  slippageBps: BpsSchema,
  router: RouterSchema,
  requestId: z.string().min(1),
  transaction: z.string().refine((value) => isStrictBase64(value, false), "invalid base64"),
  feeBps: z.number().finite().min(0).max(10_000),
  prioritizationFeeLamports: NonNegativeIntSchema,
  priceImpact: z.number().finite().optional(),
  priceImpactPct: DecimalStringSchema.optional(),
  platformFee: PlatformFeeSchema.optional(),
  lastValidBlockHeight: z
    .string()
    .regex(/^\d+$/, "expected numeric string block height")
    .transform((value) => Number(value))
    .refine(Number.isSafeInteger, "block height is not a safe integer")
    .optional(),
  expireAt: z.string().min(1).optional(),
  transactionVersion: z.union([z.literal(0), z.literal(1)]).optional(),
  signatureFeeLamports: NonNegativeIntSchema.optional(),
  signatureFeePayer: PubkeySchema.nullable().optional(),
  rentFeeLamports: NonNegativeIntSchema.optional(),
  rentFeePayer: PubkeySchema.nullable().optional(),
  gasless: z.boolean().optional(),
  taker: PubkeySchema.nullable().optional(),
  quoteId: z.string().min(1).optional(),
  maker: z.string().min(1).optional(),
});

const BuildAccountMetaSchema = z.object({
  pubkey: PubkeySchema,
  isWritable: z.boolean(),
  isSigner: z.boolean(),
});

const BuildInstructionSchema = z.object({
  programId: PubkeySchema,
  accounts: z.array(BuildAccountMetaSchema),
  data: z.string().refine((value) => isStrictBase64(value, true), "invalid base64 data"),
});

const BuildBlockhashSchema = z.object({
  blockhash: z
    .array(z.number().finite().int().min(0).max(255))
    .length(32)
    .transform((bytes) => bs58.encode(Uint8Array.from(bytes))),
  lastValidBlockHeight: NonNegativeIntSchema,
});

const LookupAddressesSchema = z.record(PubkeySchema, z.array(PubkeySchema));

const BuildResponseSchema = z.object({
  inputMint: PubkeySchema,
  outputMint: PubkeySchema,
  inAmount: AtomicStringSchema,
  outAmount: AtomicStringSchema,
  otherAmountThreshold: AtomicStringSchema,
  slippageBps: BpsSchema,
  priceImpact: z.number().finite().optional(),
  priceImpactPct: DecimalStringSchema.optional(),
  computeBudgetInstructions: z.array(BuildInstructionSchema),
  setupInstructions: z.array(BuildInstructionSchema),
  swapInstruction: BuildInstructionSchema,
  cleanupInstruction: BuildInstructionSchema.nullable().optional(),
  otherInstructions: z.array(BuildInstructionSchema),
  tipInstruction: BuildInstructionSchema.nullable().optional(),
  addressesByLookupTableAddress: LookupAddressesSchema.nullable().optional(),
  transactionVersion: z.union([z.literal(0), z.literal(1)]).optional(),
  computeUnitPrice: z
    .string()
    .regex(/^\d+$/, "expected digit-only compute unit price")
    .transform((value) => BigInt(value))
    .optional(),
  blockhashWithMetadata: BuildBlockhashSchema.nullable().optional(),
});

const ExecuteSwapEventSchema = z.object({
  inputMint: PubkeySchema,
  inputAmount: AtomicStringSchema,
  outputMint: PubkeySchema,
  outputAmount: AtomicStringSchema,
});

const ExecuteResponseSchema = z.object({
  status: z.enum(["Success", "Failed"]),
  signature: z.string().min(1).nullable().optional(),
  slot: z.string().min(1).nullable().optional(),
  error: z.string().min(1).nullable().optional(),
  code: z.number().finite().int().optional(),
  totalInputAmount: AtomicStringSchema.optional(),
  totalOutputAmount: AtomicStringSchema.optional(),
  inputAmountResult: AtomicStringSchema.optional(),
  outputAmountResult: AtomicStringSchema.optional(),
  swapEvents: z.array(ExecuteSwapEventSchema).optional(),
});

function malformed(message: string): JupiterV2Result<never> {
  return {
    ok: false,
    error: { kind: "malformed_response", message, status: null },
  };
}

function issueSummary(error: z.ZodError): string {
  return error.issues
    .slice(0, 5)
    .map((issue) => `${issue.path.join(".") || "<root>"}: ${issue.message}`)
    .join("; ");
}

function priceImpactBpsFrom(
  priceImpact: number | undefined,
  priceImpactPct: number | undefined,
): number | null {
  if (priceImpact !== undefined) return Math.abs(priceImpact) * 100;
  if (priceImpactPct !== undefined) return Math.abs(priceImpactPct) * 10_000;
  return null;
}

function validateOrderAmounts(input: {
  readonly inAmount: bigint;
  readonly outAmount: bigint;
  readonly otherAmountThreshold: bigint;
}): string | null {
  if (input.inAmount <= 0n) return "inAmount must be positive";
  if (input.outAmount <= 0n) return "outAmount must be positive";
  if (input.otherAmountThreshold <= 0n) return "otherAmountThreshold must be positive";
  if (input.otherAmountThreshold > input.outAmount) {
    return "otherAmountThreshold exceeds outAmount";
  }
  return null;
}

// oxlint-disable-next-line complexity -- ordered fail-closed request-match checks.
function orderExpectationError(
  quote: JupiterV2OrderQuote,
  expected: JupiterV2OrderExpectations | undefined,
): string | null {
  if (expected?.inputMint !== undefined && quote.inputMint !== expected.inputMint) {
    return "inputMint does not match request";
  }
  if (expected?.outputMint !== undefined && quote.outputMint !== expected.outputMint) {
    return "outputMint does not match request";
  }
  if (expected?.inAmount !== undefined && quote.inAmount !== expected.inAmount) {
    return "inAmount does not match requested amount";
  }
  if (expected?.slippageBps !== undefined && quote.slippageBps !== expected.slippageBps) {
    return "slippageBps does not match request";
  }
  if (expected?.taker !== undefined && quote.taker !== null && quote.taker !== expected.taker) {
    return "taker does not match request";
  }
  return null;
}

/** Parse a `/order` response body. Returns fail-closed errors, never throws. */
// oxlint-disable-next-line complexity -- strict schema decode + amount invariant + request match.
export function parseJupiterV2OrderResponse(
  // oxlint-disable-next-line anti-slop/no-unknown-parameters -- API parser boundary: untrusted JSON validated by the zod response schema.
  payload: unknown,
  expected?: JupiterV2OrderExpectations,
): JupiterV2Result<JupiterV2OrderQuote> {
  const parsed = OrderResponseSchema.safeParse(payload);
  if (!parsed.success) {
    return malformed(`malformed Jupiter V2 order response: ${issueSummary(parsed.error)}`);
  }
  const data = parsed.data;
  const amountError = validateOrderAmounts(data);
  if (amountError !== null) return malformed(amountError);
  const quote: JupiterV2OrderQuote = {
    mode: data.mode ?? null,
    inputMint: data.inputMint,
    outputMint: data.outputMint,
    inAmount: data.inAmount,
    outAmount: data.outAmount,
    otherAmountThreshold: data.otherAmountThreshold,
    slippageBps: data.slippageBps,
    router: data.router,
    requestId: data.requestId,
    transaction: data.transaction,
    feeBps: data.feeBps,
    prioritizationFeeLamports: data.prioritizationFeeLamports,
    priceImpactBps: priceImpactBpsFrom(data.priceImpact, data.priceImpactPct),
    platformFee:
      data.platformFee === undefined
        ? null
        : {
            amount: data.platformFee.amount,
            feeBps: data.platformFee.feeBps,
            feeMint: data.platformFee.feeMint,
          },
    lastValidBlockHeight: data.lastValidBlockHeight ?? null,
    expireAt: data.expireAt ?? null,
    transactionVersion: data.transactionVersion ?? null,
    signatureFeeLamports: data.signatureFeeLamports ?? null,
    signatureFeePayer: data.signatureFeePayer ?? null,
    rentFeeLamports: data.rentFeeLamports ?? null,
    rentFeePayer: data.rentFeePayer ?? null,
    gasless: data.gasless ?? null,
    taker: data.taker ?? null,
    quoteId: data.quoteId ?? null,
    maker: data.maker ?? null,
  };
  const mismatch = orderExpectationError(quote, expected);
  if (mismatch !== null) {
    return {
      ok: false,
      error: { kind: "request_mismatch", message: mismatch, status: null },
    };
  }
  return { ok: true, value: quote, status: 200 };
}

function mapBuildInstruction(
  instruction: z.infer<typeof BuildInstructionSchema>,
): JupiterV2BuildInstruction {
  return {
    programId: instruction.programId,
    accounts: instruction.accounts.map((account) => ({
      pubkey: account.pubkey,
      isWritable: account.isWritable,
      isSigner: account.isSigner,
    })),
    data: instruction.data,
  };
}

// oxlint-disable-next-line complexity -- ordered fail-closed request-match checks.
function buildExpectationError(
  quote: JupiterV2BuildQuote,
  expected: JupiterV2BuildExpectations | undefined,
): string | null {
  if (expected?.inputMint !== undefined && quote.inputMint !== expected.inputMint) {
    return "inputMint does not match request";
  }
  if (expected?.outputMint !== undefined && quote.outputMint !== expected.outputMint) {
    return "outputMint does not match request";
  }
  if (expected?.inAmount !== undefined && quote.inAmount !== expected.inAmount) {
    return "inAmount does not match requested amount";
  }
  if (expected?.slippageBps !== undefined && quote.slippageBps !== expected.slippageBps) {
    return "slippageBps does not match request";
  }
  return null;
}

/** Parse a `/build` response body (raw Metis-only instructions). */
// oxlint-disable-next-line complexity -- strict schema decode + amount invariant + request match.
export function parseJupiterV2BuildResponse(
  // oxlint-disable-next-line anti-slop/no-unknown-parameters -- API parser boundary: untrusted JSON validated by the zod response schema.
  payload: unknown,
  expected?: JupiterV2BuildExpectations,
): JupiterV2Result<JupiterV2BuildQuote> {
  const parsed = BuildResponseSchema.safeParse(payload);
  if (!parsed.success) {
    return malformed(`malformed Jupiter V2 build response: ${issueSummary(parsed.error)}`);
  }
  const data = parsed.data;
  const amountError = validateOrderAmounts(data);
  if (amountError !== null) return malformed(amountError);
  const quote: JupiterV2BuildQuote = {
    inputMint: data.inputMint,
    outputMint: data.outputMint,
    inAmount: data.inAmount,
    outAmount: data.outAmount,
    otherAmountThreshold: data.otherAmountThreshold,
    slippageBps: data.slippageBps,
    priceImpactBps: priceImpactBpsFrom(data.priceImpact, data.priceImpactPct),
    computeBudgetInstructions: data.computeBudgetInstructions.map(mapBuildInstruction),
    setupInstructions: data.setupInstructions.map(mapBuildInstruction),
    swapInstruction: mapBuildInstruction(data.swapInstruction),
    cleanupInstruction:
      data.cleanupInstruction === undefined || data.cleanupInstruction === null
        ? null
        : mapBuildInstruction(data.cleanupInstruction),
    otherInstructions: data.otherInstructions.map(mapBuildInstruction),
    tipInstruction:
      data.tipInstruction === undefined || data.tipInstruction === null
        ? null
        : mapBuildInstruction(data.tipInstruction),
    addressesByLookupTableAddress: data.addressesByLookupTableAddress ?? null,
    transactionVersion: data.transactionVersion ?? null,
    computeUnitPrice: data.computeUnitPrice ?? null,
    blockhashWithMetadata: data.blockhashWithMetadata ?? null,
  };
  const mismatch = buildExpectationError(quote, expected);
  if (mismatch !== null) {
    return {
      ok: false,
      error: { kind: "request_mismatch", message: mismatch, status: null },
    };
  }
  return { ok: true, value: quote, status: 200 };
}

/** Parse an `/execute` response body. Success requires a signature; failure requires an error. */
// oxlint-disable-next-line complexity -- status-dependent required fields + result projection.
export function parseJupiterV2ExecuteResponse(
  // oxlint-disable-next-line anti-slop/no-unknown-parameters -- API parser boundary: untrusted JSON validated by the zod response schema.
  payload: unknown,
): JupiterV2Result<JupiterV2ExecuteResult> {
  const parsed = ExecuteResponseSchema.safeParse(payload);
  if (!parsed.success) {
    return malformed(`malformed Jupiter V2 execute response: ${issueSummary(parsed.error)}`);
  }
  const data = parsed.data;
  if (data.status === "Success" && (data.signature === undefined || data.signature === null)) {
    return malformed("execute Success response missing signature");
  }
  if (data.status === "Failed" && (data.error === undefined || data.error === null)) {
    return malformed("execute Failed response missing error");
  }
  return {
    ok: true,
    value: {
      status: data.status,
      signature: data.signature ?? null,
      slot: data.slot ?? null,
      error: data.error ?? null,
      code: data.code ?? null,
      totalInputAmount: data.totalInputAmount ?? null,
      totalOutputAmount: data.totalOutputAmount ?? null,
      inputAmountResult: data.inputAmountResult ?? null,
      outputAmountResult: data.outputAmountResult ?? null,
      swapEvents: (data.swapEvents ?? []).map((event) => ({
        inputMint: event.inputMint,
        inputAmount: event.inputAmount,
        outputMint: event.outputMint,
        outputAmount: event.outputAmount,
      })),
    },
    status: 200,
  };
}

/** Strict atomic-string parse helper (exported for callers parsing raw v1/v2 fields). */
// oxlint-disable-next-line anti-slop/no-unknown-parameters -- defensive parse boundary for untrusted atomic strings.
export function parseJupiterAtomicString(value: unknown): bigint | null {
  if (Object.prototype.toString.call(value) !== "[object String]") return null;
  // SAFETY: the String tag check above establishes a string primitive.
  return parseAtomicStringStrict(value as string);
}

const ISO_TIMESTAMP_RE =
  /^\d{4}-\d{2}-\d{2}(?:[Tt ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:[Zz]|[+-]\d{2}:?\d{2})?)?$/;

/**
 * Parse an `expireAt` timestamp (ISO timestamp or numeric epoch) to ms.
 * Numeric epochs below 1e12 are seconds; at/above 1e12 are milliseconds.
 */
export function parseJupiterV2ExpireAtMs(expireAt: string): number | null {
  const trimmed = expireAt.trim();
  if (trimmed.length === 0) return null;
  if (/^\d+$/.test(trimmed)) {
    const value = Number(trimmed);
    if (!Number.isSafeInteger(value) || value <= 0) return null;
    return value < 1_000_000_000_000 ? value * 1000 : value;
  }
  if (!ISO_TIMESTAMP_RE.test(trimmed)) return null;
  const parsed = Date.parse(trimmed);
  return Number.isFinite(parsed) ? parsed : null;
}

/** Type guard: object with string keys only (JSON-decoded payload helper). */
export function isJupiterJsonObject(value: unknown): value is Readonly<Record<string, JsonValue>> {
  return (
    value !== null &&
    Object.prototype.toString.call(value) === "[object Object]" &&
    !Array.isArray(value)
  );
}
