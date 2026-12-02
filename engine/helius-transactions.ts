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
  readonly complete: boolean;
  readonly reasons: readonly string[];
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
  fromUserAccount: NullableStringSchema,
  toUserAccount: NullableStringSchema,
  tokenAmount: TokenAmountSchema,
  decimals: Schema.Number,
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

function decimalToAtomic(value: string | number, decimals: number): bigint | null {
  const text = String(value);
  if (!/^-?\d+(?:\.\d+)?$/.test(text)) return null;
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

export function parseEnhancedTransaction<T>(raw: T): EnhancedTransaction | null {
  try {
    const decoded = Schema.decodeUnknownSync(EnhancedTransactionJsonSchema)(raw);
    return toEnhancedTransaction(decoded);
  } catch {
    return null;
  }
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
    reasons,
  };
}

function decodeTransactionRows<T>(body: T): EnhancedTransaction[] {
  const decoded = Schema.decodeUnknownSync(Schema.Array(EnhancedTransactionJsonSchema))(body);
  const rows = parseRows(decoded, toEnhancedTransaction);
  if (rows === null) throw new Error("Helius transaction parse returned a malformed row");
  return rows;
}

export async function fetchEnhancedTransactions(input: {
  readonly enhancedHost: string;
  readonly apiKey: string;
  readonly signatures: readonly string[];
  readonly fetchImpl?: FetchLike | undefined;
}): Promise<readonly EnhancedTransaction[]> {
  if (input.signatures.length === 0) return [];
  const fetchImpl = input.fetchImpl ?? fetch;
  const transactions = new Map<string, EnhancedTransaction>();
  const uniqueSignatures = [...new Set(input.signatures)];

  for (let offset = 0; offset < uniqueSignatures.length; offset += 100) {
    const batch = uniqueSignatures.slice(offset, offset + 100);
    const url = `https://${input.enhancedHost}/v0/transactions/?api-key=${encodeURIComponent(input.apiKey)}`;
    const response = await fetchImpl(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ transactions: batch }),
    });
    if (!response.ok) {
      throw new Error(`Helius transaction parse failed with HTTP ${response.status}`);
    }
    const body: unknown = await response.json();
    for (const transaction of decodeTransactionRows(body)) {
      transactions.set(transaction.signature, transaction);
    }
  }

  const missing = uniqueSignatures.filter((signature) => !transactions.has(signature));
  if (missing.length > 0) {
    throw new Error(`Helius transaction parse missed ${missing.length} requested signature(s)`);
  }
  return uniqueSignatures.map((signature) => transactions.get(signature)!);
}
