import { Schema } from "effect";

export type FetchLike = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

export interface NativeTransfer {
  readonly fromUserAccount: string | null;
  readonly toUserAccount: string | null;
  readonly amountLamports: bigint;
}

export interface TokenTransfer {
  readonly mint: string;
  readonly fromUserAccount: string | null;
  readonly toUserAccount: string | null;
  readonly amountAtomic: bigint;
  readonly decimals: number;
}

export interface EnhancedTransaction {
  readonly signature: string;
  readonly timestampMs: number;
  readonly feeLamports: bigint;
  readonly feePayer: string | null;
  readonly source: string | null;
  readonly type: string | null;
  readonly nativeTransfers: readonly NativeTransfer[];
  readonly tokenTransfers: readonly TokenTransfer[];
}

export interface TokenDelta {
  readonly mint: string;
  readonly amountAtomic: bigint;
  readonly decimals: number;
}

export interface WalletTransactionDelta {
  readonly signature: string;
  readonly timestampMs: number;
  readonly feeLamports: bigint;
  readonly nativeDeltaLamports: bigint;
  readonly tokenDeltas: readonly TokenDelta[];
  /** True only when BOTH native and token legs measured completely. */
  readonly complete: boolean;
  /**
   * Token-leg completeness alone: false when any wallet-attributable token
   * measurement was skipped/guessed (unattributable owner, decimals
   * disagreement), even if the native leg is fine — and true when only the
   * native leg is incomplete (e.g. missing fee payer). Consumers recording
   * token deltas as measurements must key on this, not `complete`.
   */
  readonly tokenComplete: boolean;
  readonly reasons: readonly string[];
  readonly tokenReasons: readonly string[];
}

const NullableStringSchema = Schema.Union([Schema.String, Schema.Null]);
const LamportsSchema = Schema.Union([Schema.String, Schema.Number]);
const TokenAmountSchema = Schema.Union([Schema.String, Schema.Number]);

const NativeTransferJsonSchema = Schema.Struct({
  fromUserAccount: NullableStringSchema,
  toUserAccount: NullableStringSchema,
  amount: LamportsSchema,
});

const TokenTransferJsonSchema = Schema.Struct({
  mint: Schema.String,
  fromTokenAccount: Schema.optional(NullableStringSchema),
  fromUserAccount: NullableStringSchema,
  toTokenAccount: Schema.optional(NullableStringSchema),
  toUserAccount: NullableStringSchema,
  tokenAmount: TokenAmountSchema,
  tokenStandard: Schema.optional(NullableStringSchema),
  // New-shape Helius enhanced payloads (field-verified 2026-12-13) omit
  // `decimals` entirely; fetchEnhancedTransactions injects real decimals
  // from a resolver before conversion and fails strict without one.
  decimals: Schema.optional(Schema.Number),
});

const EnhancedTransactionJsonSchema = Schema.Struct({
  signature: Schema.String,
  timestamp: Schema.Number,
  fee: LamportsSchema,
  feePayer: NullableStringSchema,
  source: NullableStringSchema,
  type: NullableStringSchema,
  nativeTransfers: Schema.Array(NativeTransferJsonSchema),
  tokenTransfers: Schema.Array(TokenTransferJsonSchema),
});

type NativeTransferJson = Schema.Schema.Type<typeof NativeTransferJsonSchema>;
type TokenTransferJson = Schema.Schema.Type<typeof TokenTransferJsonSchema>;
type EnhancedTransactionJson = Schema.Schema.Type<typeof EnhancedTransactionJsonSchema>;

function readLamports(value: string | number): bigint | null {
  try {
    const atomic = BigInt(value);
    return atomic >= 0n ? atomic : null;
  } catch {
    return null;
  }
}

function readDecimals(value: number): number | null {
  return Number.isSafeInteger(value) && value >= 0 && value <= 255 ? value : null;
}

/**
 * Expand exponent notation ("7.6e-7", "1.5e3") to plain decimal digits.
 * JS String(number) switches to exponent form below 1e-6 (and at ≥1e21),
 * and Helius sends small amounts that way (field: tokenAmount 7.6e-7
 * killed whole sweep batches). Expansion is digit-exact (string shifting
 * only — no float arithmetic). Returns null for non-decimal text.
 */
function expandExponentDecimal(text: string): string | null {
  if (/^-?\d+(?:\.\d+)?$/.test(text)) return text;
  const match = /^(-?)(\d+)(?:\.(\d+))?[eE]([+-]?\d+)$/.exec(text);
  if (match === null) return null;
  const [, sign, wholePart = "", fractionPart = "", expText = "0"] = match;
  const digits = `${wholePart}${fractionPart}`;
  const point = wholePart.length + Number.parseInt(expText, 10);
  // Bound expansion BEFORE allocating zeros: an absurd exponent
  // ("1e-999999999") would otherwise repeat() ~1e9 chars. Legitimate token
  // amounts sit far inside ±1024 (decimals ≤ 255 downstream), and anything
  // beyond still fails the precision check — reject here instead.
  if (point < -1024 || point - digits.length > 1024) return null;
  let expanded: string;
  if (point <= 0) expanded = `0.${"0".repeat(-point)}${digits}`;
  else if (point >= digits.length) expanded = `${digits}${"0".repeat(point - digits.length)}`;
  else expanded = `${digits.slice(0, point)}.${digits.slice(point)}`;
  return `${sign}${expanded}`;
}

function decimalToAtomic(value: string | number, decimals: number): bigint | null {
  const expanded = expandExponentDecimal(String(value));
  if (expanded === null) return null;
  const text = expanded;
  const negative = text.startsWith("-");
  const unsigned = negative ? text.slice(1) : text;
  const [whole = "", fraction = ""] = unsigned.split(".");
  if (fraction.length > decimals) return null;
  const atomic = BigInt(whole) * 10n ** BigInt(decimals) + BigInt(fraction.padEnd(decimals, "0"));
  return negative ? -atomic : atomic;
}

function toNativeTransfer(row: NativeTransferJson): NativeTransfer | null {
  const amountLamports = readLamports(row.amount);
  if (amountLamports === null) return null;
  return {
    fromUserAccount: row.fromUserAccount,
    toUserAccount: row.toUserAccount,
    amountLamports,
  };
}

function toTokenTransfer(row: TokenTransferJson): TokenTransfer | null {
  if (row.decimals === undefined) return null;
  const decimals = readDecimals(row.decimals);
  if (decimals === null) return null;
  const amountAtomic = decimalToAtomic(row.tokenAmount, decimals);
  if (amountAtomic === null) return null;
  return {
    mint: row.mint,
    fromUserAccount: row.fromUserAccount,
    toUserAccount: row.toUserAccount,
    amountAtomic,
    decimals,
  };
}

function parseRows<T, U>(rows: readonly T[], parse: (row: T) => U | null): U[] | null {
  const parsed: U[] = [];
  for (const row of rows) {
    const value = parse(row);
    if (value === null) return null;
    parsed.push(value);
  }
  return parsed;
}

function toEnhancedTransaction(row: EnhancedTransactionJson): EnhancedTransaction | null {
  if (row.signature.length === 0 || !Number.isSafeInteger(row.timestamp) || row.timestamp <= 0) {
    return null;
  }
  const feeLamports = readLamports(row.fee);
  if (feeLamports === null) return null;
  const nativeTransfers = parseRows(row.nativeTransfers, toNativeTransfer);
  const tokenTransfers = parseRows(row.tokenTransfers, toTokenTransfer);
  if (nativeTransfers === null || tokenTransfers === null) return null;
  return {
    signature: row.signature,
    timestampMs: row.timestamp * 1000,
    feeLamports,
    feePayer: row.feePayer,
    source: row.source,
    type: row.type,
    nativeTransfers,
    tokenTransfers,
  };
}

function computeNativeDelta(transaction: EnhancedTransaction, walletAddress: string) {
  const reasons: string[] = [];
  let deltaLamports = transaction.feePayer === walletAddress ? -transaction.feeLamports : 0n;
  if (transaction.feePayer === null) reasons.push("transaction fee payer is missing");
  for (const transfer of transaction.nativeTransfers) {
    if (transfer.fromUserAccount === walletAddress) deltaLamports -= transfer.amountLamports;
    if (transfer.toUserAccount === walletAddress) deltaLamports += transfer.amountLamports;
  }
  return { deltaLamports, reasons };
}

function computeTokenDeltas(transaction: EnhancedTransaction, walletAddress: string) {
  const reasons: string[] = [];
  const totals = new Map<string, { amountAtomic: bigint; decimals: number }>();
  for (const transfer of transaction.tokenTransfers) {
    const fromWallet = transfer.fromUserAccount === walletAddress;
    const toWallet = transfer.toUserAccount === walletAddress;
    if (!fromWallet && !toWallet) {
      if (transfer.fromUserAccount === null || transfer.toUserAccount === null) {
        reasons.push(`token transfer for ${transfer.mint} has no attributable owner`);
      }
      continue;
    }
    const current = totals.get(transfer.mint) ?? { amountAtomic: 0n, decimals: transfer.decimals };
    if (current.decimals !== transfer.decimals) {
      reasons.push(`token decimals disagree for ${transfer.mint}`);
      continue;
    }
    current.amountAtomic +=
      (toWallet ? transfer.amountAtomic : 0n) - (fromWallet ? transfer.amountAtomic : 0n);
    totals.set(transfer.mint, current);
  }
  const deltas = [...totals.entries()]
    .map(([mint, delta]) => ({ mint, ...delta }))
    .filter((delta) => delta.amountAtomic !== 0n)
    .sort((a, b) => a.mint.localeCompare(b.mint));
  return { deltas, reasons };
}

export function computeWalletTransactionDelta(
  transaction: EnhancedTransaction,
  walletAddress: string,
): WalletTransactionDelta {
  const native = computeNativeDelta(transaction, walletAddress);
  const tokens = computeTokenDeltas(transaction, walletAddress);
  const reasons = [...native.reasons, ...tokens.reasons];
  return {
    signature: transaction.signature,
    timestampMs: transaction.timestampMs,
    feeLamports: transaction.feeLamports,
    nativeDeltaLamports: native.deltaLamports,
    tokenDeltas: tokens.deltas,
    complete: reasons.length === 0,
    tokenComplete: tokens.reasons.length === 0,
    reasons,
    tokenReasons: tokens.reasons,
  };
}

export type ResolveTokenDecimals = (mint: string) => Promise<number | null>;

async function withResolvedDecimals(
  rows: readonly EnhancedTransactionJson[],
  resolveDecimals: ResolveTokenDecimals | undefined,
  cache: Map<string, number | null>,
): Promise<EnhancedTransactionJson[]> {
  if (resolveDecimals === undefined) return [...rows];
  const missing = new Set<string>();
  for (const transaction of rows) {
    for (const transfer of transaction.tokenTransfers) {
      if (transfer.decimals === undefined) missing.add(transfer.mint);
    }
  }
  if (missing.size === 0) return [...rows];
  for (const mint of missing) {
    if (cache.has(mint)) continue;
    let validated: number | null = null;
    try {
      const raw = await resolveDecimals(mint);
      validated = raw === null ? null : readDecimals(raw);
    } catch {
      validated = null;
    }
    cache.set(mint, validated);
  }
  return rows.map((transaction) => ({
    ...transaction,
    tokenTransfers: transaction.tokenTransfers.map((transfer) => {
      if (transfer.decimals !== undefined) return transfer;
      const decimals = cache.get(transfer.mint);
      return decimals === null || decimals === undefined ? transfer : { ...transfer, decimals };
    }),
  }));
}

async function decodeTransactionRows<T>(
  body: T,
  resolveDecimals: ResolveTokenDecimals | undefined,
  cache: Map<string, number | null>,
): Promise<EnhancedTransaction[]> {
  const decoded = Schema.decodeUnknownSync(Schema.Array(EnhancedTransactionJsonSchema))(body);
  const withDecimals = await withResolvedDecimals(decoded, resolveDecimals, cache);
  const rows = parseRows(withDecimals, toEnhancedTransaction);
  if (rows === null) throw new Error("Helius transaction parse returned a malformed row");
  return rows;
}

export async function fetchEnhancedTransactions(input: {
  readonly enhancedHost: string;
  readonly apiKey: string;
  readonly signatures: readonly string[];
  readonly fetchImpl?: FetchLike | undefined;
  readonly resolveDecimals?: ResolveTokenDecimals | undefined;
}): Promise<readonly EnhancedTransaction[]> {
  if (input.signatures.length === 0) return [];
  const fetchImpl = input.fetchImpl ?? fetch;
  const transactions = new Map<string, EnhancedTransaction>();
  const resolvedDecimals = new Map<string, number | null>();
  const uniqueSignatures = [...new Set(input.signatures)];

  for (let offset = 0; offset < uniqueSignatures.length; offset += 100) {
    const batch = uniqueSignatures.slice(offset, offset + 100);
    // No trailing slash before the query: Helius 404s /v0/transactions/
    // (field-verified 2026-12-13 on both enhanced hosts; the sweep died
    // hourly on it while unit fakes accepted any URL).
    const url = `https://${input.enhancedHost}/v0/transactions?api-key=${encodeURIComponent(input.apiKey)}`;
    const response = await fetchImpl(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ transactions: batch }),
    });
    if (!response.ok) {
      throw new Error(`Helius transaction parse failed with HTTP ${response.status}`);
    }
    const body: unknown = await response.json();
    for (const transaction of await decodeTransactionRows(
      body,
      input.resolveDecimals,
      resolvedDecimals,
    )) {
      transactions.set(transaction.signature, transaction);
    }
  }

  const missing = uniqueSignatures.filter((signature) => !transactions.has(signature));
  if (missing.length > 0) {
    throw new Error(`Helius transaction parse missed ${missing.length} requested signature(s)`);
  }
  return uniqueSignatures.map((signature) => transactions.get(signature)!);
}
