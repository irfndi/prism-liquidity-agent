/**
 * Guarded sub-dust burn + ATA close selection (opt-in).
 *
 * `engine/ata-rent-reclaim.ts` closes ZERO-balance ATAs. Unswappable dead meme
 * dust (a terminal `fee_conversion_pending` row whose swap can never fill) is
 * not zero, so it traps the account's rent forever. This module decides when
 * such a balance may be burned before the account is closed — and it is
 * fail-closed on every axis: an unknown price, decimals, mint program, mint
 * extension, token-account extension, provenance, or exclusion read REFUSES.
 *
 * The verdict predicate is the integer kernel `ataDustBurnVerdict` (Lean twin
 * `ata_dust_burn_verdict` in `native/lean/PrismFormal/Kernels.lean`, Blood twin
 * `native/blood/ata_reclaim_kernels.blood`). Transaction construction, RPC and
 * signing stay TypeScript (`engine/ata-rent-reclaim.ts` +
 * `engine/adapter/live/wallet-and-positions.ts`).
 */

import {
  ExtensionType,
  TOKEN_2022_PROGRAM_ID,
  TOKEN_PROGRAM_ID,
  getTransferFeeAmount,
  unpackAccount,
  unpackMint,
} from "@solana/spl-token";
import { PublicKey, type AccountInfo } from "@solana/web3.js";
import { DEFAULT_ALLOWED_QUOTE_MINTS } from "./quote-allowlist.js";
import { decodeToken2022Mint } from "./token2022-screen.js";

/** Absolute dust ceiling in lamports of SOL: 0.0005 SOL. */
export const ATA_DUST_BURN_MAX_SOL_LAMPORTS = 500_000n;
/** Absolute dust ceiling in USD micros: $0.03. */
export const ATA_DUST_BURN_MAX_USD_MICROS = 30_000n;
/** Per-cycle burn cap applied when the config value is absent/invalid. */
const ATA_DUST_BURN_DEFAULT_MAX_PER_CYCLE = 3;
/** Hard upper bound for the configurable per-cycle cap. */
const ATA_DUST_BURN_MAX_PER_CYCLE_LIMIT = 12;

const LAMPORTS_PER_SOL = 1_000_000_000n;
const MICROS_PER_USD = 1_000_000n;
const TEN = 10n;

/**
 * Skip reason for a dust candidate. Kernel-decided reasons map 1:1 to a
 * verdict code; the wallet-owner/account-state/zero-balance reasons are
 * preconditions checked before the kernel runs.
 */
export type AtaDustBurnSkipReason =
  | "dust-burn-disabled"
  | "valuation-unknown"
  | "major-mint-excluded"
  | "account-frozen"
  | "token-2022-unsafe"
  | "open-position-mint"
  | "settlement-mint"
  | "active-entry-mint"
  | "pending-fee-conversion-mint"
  | "unknown-mint-provenance"
  | "above-sol-ceiling"
  | "above-usd-ceiling"
  | "wallet-owner-mismatch"
  | "account-not-initialized"
  | "zero-balance"
  | "per-cycle-cap";

/** Ordered verdict codes; 0 = allow. Mirrors the Lean/Blood kernel. */
export const ATA_DUST_BURN_VERDICT_CODES: ReadonlyArray<AtaDustBurnSkipReason | null> = [
  null,
  "dust-burn-disabled",
  "valuation-unknown",
  "major-mint-excluded",
  "account-frozen",
  "token-2022-unsafe",
  "open-position-mint",
  "settlement-mint",
  "pending-fee-conversion-mint",
  "unknown-mint-provenance",
  "above-sol-ceiling",
  "above-usd-ceiling",
];

export interface AtaDustBurnKernelInput {
  readonly enabled: boolean;
  /** True only when the live mint price, SOL price and decimals are all known. */
  readonly valuationKnown: boolean;
  /** Dust valuation in lamports of SOL, projected/clamped for the kernel. */
  readonly dustLamports: bigint;
  readonly maxDustLamports: bigint;
  /** Dust valuation in USD micros, projected/clamped for the kernel. */
  readonly dustUsdMicros: bigint;
  readonly maxDustUsdMicros: bigint;
  readonly isMajor: boolean;
  readonly isFrozen: boolean;
  readonly token2022Safe: boolean;
  readonly inOpenPosition: boolean;
  readonly inActiveSettlement: boolean;
  readonly inPendingFeeConversion: boolean;
  readonly isBotManaged: boolean;
}

export interface AtaDustBurnVerdict {
  readonly allowed: boolean;
  readonly code: number;
  readonly reason: AtaDustBurnSkipReason | null;
}

/**
 * The TS source of truth for the dust-burn verdict (integer kernel). Every
 * guard must hold; the first failing guard wins so the audit event names one
 * deterministic reason. Unknown valuation/extension/provenance inputs arrive
 * here as `false` and therefore refuse.
 */
// oxlint-disable-next-line complexity -- explicit ordered fail-closed guard list.
export function evaluateAtaDustBurnVerdict(input: AtaDustBurnKernelInput): AtaDustBurnVerdict {
  let code = 0;
  if (!input.enabled) code = 1;
  else if (!input.valuationKnown) code = 2;
  else if (input.isMajor) code = 3;
  else if (input.isFrozen) code = 4;
  else if (!input.token2022Safe) code = 5;
  else if (input.inOpenPosition) code = 6;
  else if (input.inActiveSettlement) code = 7;
  else if (input.inPendingFeeConversion) code = 8;
  else if (!input.isBotManaged) code = 9;
  else if (input.dustLamports > input.maxDustLamports) code = 10;
  else if (input.dustUsdMicros > input.maxDustUsdMicros) code = 11;
  return {
    allowed: code === 0,
    code,
    reason: code === 0 ? null : (ATA_DUST_BURN_VERDICT_CODES[code] ?? null),
  };
}

/** Wallet-owned ATA observation used by the dust selection. */
export interface AtaDustBurnAccount {
  readonly address: string;
  readonly mint: string;
  readonly programId: "token" | "token-2022";
  readonly owner: string;
  readonly amountAtomic: bigint;
  readonly state: "initialized" | "frozen" | "uninitialized";
  readonly lamports: number;
}

export interface AtaDustBurnAccountContext {
  /** The explicit opt-in flag; false refuses before any other check. */
  readonly enabled: boolean;
  readonly walletAddress: string;
  readonly stablecoinMints: ReadonlySet<string>;
  readonly openPositionMints: ReadonlySet<string>;
  readonly settlementMints: ReadonlySet<string>;
  readonly activeEntryMints: ReadonlySet<string>;
  readonly pendingFeeConversionMints: ReadonlySet<string>;
  readonly botProvenanceMints: ReadonlySet<string>;
  /** Live mint USD price; null/undefined = unknown (refuse). */
  readonly mintPriceUsd: number | null | undefined;
  /** Live SOL USD price; null/undefined = unknown (refuse). */
  readonly solPriceUsd: number | null | undefined;
  readonly mintDecimals: number | null | undefined;
  /** Token-2022 mint/account extension verdict; null/undefined = uninspected (refuse). */
  readonly token2022Safe: boolean | null | undefined;
  readonly maxDustLamports?: bigint;
  readonly maxDustUsdMicros?: bigint;
}

export interface AtaDustBurnEvaluation {
  readonly verdict: AtaDustBurnVerdict;
  /** Exact integer projection the Lean/Blood kernel consumes. */
  readonly kernelInput: AtaDustBurnKernelInput;
  /** Float valuation used by the audit event; null when valuation is unknown. */
  readonly valueUsd: number | null;
  readonly valueSol: number | null;
  readonly valueUsdMicros: bigint | null;
  readonly valueSolLamports: bigint | null;
}

function ceilDiv(numerator: bigint, denominator: bigint): bigint {
  if (denominator <= 0n) return 0n;
  return (numerator + denominator - 1n) / denominator;
}

interface DecimalFraction {
  readonly num: bigint;
  readonly den: bigint;
}

/**
 * Exact decimal fraction of a positive finite JS number using its shortest
 * round-trip string form (e.g. `1e-8` -> 1/100000000). The price is never
 * rounded BEFORE multiplying by the balance: rounding a unit price like
 * $0.00000001 up to one micro-dollar inflated a $0.01 balance to $1. Returns
 * null on any unparseable/out-of-domain value so the caller refuses.
 */
// oxlint-disable-next-line complexity -- explicit decimal-string parse branches.
function decimalFraction(value: number): DecimalFraction | null {
  if (!Number.isFinite(value) || value <= 0) return null;
  const text = value.toString();
  const match = /^(\d+)(?:\.(\d+))?(?:[eE]([+-]?\d+))?$/.exec(text);
  if (match === null) return null;
  const intPart = match[1] ?? "0";
  const fracPart = match[2] ?? "";
  const exponent = Number(match[3] ?? "0");
  if (!Number.isInteger(exponent) || Math.abs(exponent) > 300) return null;
  let digits = intPart + fracPart;
  let scale = fracPart.length - exponent;
  if (scale < 0) {
    digits += "0".repeat(-scale);
    scale = 0;
  }
  const num = BigInt(digits === "" ? "0" : digits);
  if (num === 0n) return null;
  return { num, den: 10n ** BigInt(scale) };
}

function finitePositive(value: number | null | undefined): value is number {
  return value !== null && value !== undefined && Number.isFinite(value) && value > 0;
}

function validDecimals(value: number | null | undefined): value is number {
  return (
    value !== null && value !== undefined && Number.isInteger(value) && value >= 0 && value <= 255
  );
}

/** Major/stablecoin mint set: the built-in quote majors plus configured stables. */
export function majorMintsFor(stablecoinMints: ReadonlySet<string>): ReadonlySet<string> {
  return new Set<string>([...DEFAULT_ALLOWED_QUOTE_MINTS, ...stablecoinMints]);
}

function toSafeNumber(value: bigint): number {
  const max = BigInt(Number.MAX_SAFE_INTEGER);
  return Number(value > max ? max : value);
}

function rejectWith(
  reason: AtaDustBurnSkipReason,
  kernelInput: AtaDustBurnKernelInput,
  values: Pick<
    AtaDustBurnEvaluation,
    "valueUsd" | "valueSol" | "valueUsdMicros" | "valueSolLamports"
  >,
): AtaDustBurnEvaluation {
  return {
    verdict: { allowed: false, code: 0, reason },
    kernelInput,
    ...values,
  };
}

/**
 * Evaluate one wallet-owned account. Fail-closed: any missing price, decimals,
 * extension verdict or provenance refuses before the kernel allows.
 */
// oxlint-disable-next-line complexity -- ordered fail-closed preconditions + projection.
export function evaluateAtaDustBurn(
  account: AtaDustBurnAccount,
  context: AtaDustBurnAccountContext,
): AtaDustBurnEvaluation {
  const maxDustLamports = context.maxDustLamports ?? ATA_DUST_BURN_MAX_SOL_LAMPORTS;
  const maxDustUsdMicros = context.maxDustUsdMicros ?? ATA_DUST_BURN_MAX_USD_MICROS;
  const isMajor = majorMintsFor(context.stablecoinMints).has(account.mint);
  const mintPriceUsd = context.mintPriceUsd;
  const solPriceUsd = context.solPriceUsd;
  const mintDecimals = context.mintDecimals;
  let valueUsd: number | null = null;
  let valueSol: number | null = null;
  let valueUsdMicros: bigint | null = null;
  let valueSolLamports: bigint | null = null;
  const priceFraction = finitePositive(mintPriceUsd) ? decimalFraction(mintPriceUsd) : null;
  const solPriceFraction = finitePositive(solPriceUsd) ? decimalFraction(solPriceUsd) : null;
  if (priceFraction !== null && solPriceFraction !== null && validDecimals(mintDecimals)) {
    valueUsdMicros = ceilDiv(
      account.amountAtomic * priceFraction.num * MICROS_PER_USD,
      TEN ** BigInt(mintDecimals) * priceFraction.den,
    );
    valueSolLamports = ceilDiv(
      valueUsdMicros * LAMPORTS_PER_SOL * solPriceFraction.den,
      MICROS_PER_USD * solPriceFraction.num,
    );
    valueUsd = toSafeNumber(valueUsdMicros) / Number(MICROS_PER_USD);
    valueSol = toSafeNumber(valueSolLamports) / Number(LAMPORTS_PER_SOL);
  }
  const valuationKnown = valueUsdMicros !== null && valueSolLamports !== null;
  // Project the valuation for the integer kernel: anything above a ceiling is
  // clamped to ceiling+1 so the comparison stays exact without wide integers.
  const dustLamports =
    valueSolLamports === null
      ? 0n
      : valueSolLamports > maxDustLamports
        ? maxDustLamports + 1n
        : valueSolLamports;
  const dustUsdMicros =
    valueUsdMicros === null
      ? 0n
      : valueUsdMicros > maxDustUsdMicros
        ? maxDustUsdMicros + 1n
        : valueUsdMicros;
  const kernelInput: AtaDustBurnKernelInput = {
    enabled: context.enabled,
    valuationKnown,
    dustLamports,
    maxDustLamports,
    dustUsdMicros,
    maxDustUsdMicros,
    isMajor,
    isFrozen: account.state === "frozen",
    token2022Safe: context.token2022Safe === true,
    inOpenPosition: context.openPositionMints.has(account.mint),
    inActiveSettlement: context.settlementMints.has(account.mint),
    inPendingFeeConversion: context.pendingFeeConversionMints.has(account.mint),
    isBotManaged: context.botProvenanceMints.has(account.mint),
  };
  const values = { valueUsd, valueSol, valueUsdMicros, valueSolLamports };
  if (account.owner !== context.walletAddress) {
    return rejectWith("wallet-owner-mismatch", kernelInput, values);
  }
  if (account.state !== "initialized") {
    return rejectWith(
      account.state === "frozen" ? "account-frozen" : "account-not-initialized",
      kernelInput,
      values,
    );
  }
  if (account.amountAtomic <= 0n) {
    return rejectWith("zero-balance", kernelInput, values);
  }
  if (context.activeEntryMints.has(account.mint)) {
    return rejectWith("active-entry-mint", kernelInput, values);
  }
  return {
    verdict: evaluateAtaDustBurnVerdict(kernelInput),
    kernelInput,
    ...values,
  };
}

/**
 * Token-2022 mint safety for a burn, stricter than the general screen: only
 * classic SPL mints or 2022 mints carrying NOTHING except metadata pointers /
 * metadata are accepted. Transfer fees, transfer hooks, permanent delegates,
 * non-transferable, pausable/default-account-state, unknown or malformed
 * extensions all refuse.
 */
export function token2022MintSafeForBurn(args: {
  readonly owner: PublicKey | string;
  readonly data: Buffer | Uint8Array;
}): boolean {
  const projection = decodeToken2022Mint({ owner: args.owner, data: args.data });
  if (projection.program === "token") {
    return projection.terminal?.decodable === true && projection.terminal.safe === true;
  }
  if (projection.program !== "token-2022" || projection.terminal !== null) return false;
  const safeKinds = new Set<number>([ExtensionType.MetadataPointer, ExtensionType.TokenMetadata]);
  return projection.entries.every(
    (entry) => safeKinds.has(entry.kind) && entry.rejectReasons.length === 0,
  );
}

const SAFE_2022_ACCOUNT_EXTENSIONS = new Set<number>([
  ExtensionType.ImmutableOwner,
  ExtensionType.TransferFeeAmount,
]);
const ACCOUNT_TLV_HEADER_SIZE = 4;

/** Strict TLV walk of a Token-2022 token account's extension data. */
// oxlint-disable-next-line complexity -- explicit TLV bounds/allowlist branches.
function tokenAccountExtensionsSafe(account: ReturnType<typeof unpackAccount>): boolean {
  const tlv = account.tlvData;
  let offset = 0;
  while (offset < tlv.length) {
    const remaining = tlv.length - offset;
    if (remaining < ACCOUNT_TLV_HEADER_SIZE) {
      for (let index = offset; index < tlv.length; index += 1) {
        if (tlv[index] !== 0) return false;
      }
      break;
    }
    const type = tlv.readUInt16LE(offset);
    const length = tlv.readUInt16LE(offset + 2);
    if (type === ExtensionType.Uninitialized && length === 0) {
      offset += ACCOUNT_TLV_HEADER_SIZE;
      continue;
    }
    if (offset + ACCOUNT_TLV_HEADER_SIZE + length > tlv.length) return false;
    if (!SAFE_2022_ACCOUNT_EXTENSIONS.has(type)) return false;
    if (type === ExtensionType.TransferFeeAmount) {
      const withheld = getTransferFeeAmount(account);
      if (withheld === null || withheld.withheldAmount !== 0n) return false;
    }
    offset += ACCOUNT_TLV_HEADER_SIZE + length;
  }
  return true;
}

/**
 * Fresh token-account safety for a burn: initialized, not frozen, and (for
 * Token-2022) only immutable-owner / zero-withheld transfer-fee extensions.
 * Any decode failure or unknown extension refuses.
 */
export function tokenAccountSafeForBurn(args: {
  readonly pubkey: PublicKey;
  readonly account: AccountInfo<Buffer>;
  readonly programId: PublicKey;
}): boolean {
  if (!args.programId.equals(TOKEN_PROGRAM_ID) && !args.programId.equals(TOKEN_2022_PROGRAM_ID)) {
    return false;
  }
  try {
    const unpacked = unpackAccount(args.pubkey, args.account, args.programId);
    if (!unpacked.isInitialized || unpacked.isFrozen || unpacked.isNative) return false;
    if (args.programId.equals(TOKEN_PROGRAM_ID)) return unpacked.tlvData.length === 0;
    return tokenAccountExtensionsSafe(unpacked);
  } catch {
    return false;
  }
}

/** Normalize the configurable per-cycle dust burn cap. */
export function normalizeDustBurnMaxPerCycle(raw: number | undefined): number {
  if (raw === undefined || !Number.isFinite(raw)) return ATA_DUST_BURN_DEFAULT_MAX_PER_CYCLE;
  return Math.min(ATA_DUST_BURN_MAX_PER_CYCLE_LIMIT, Math.max(1, Math.trunc(raw)));
}

/**
 * Decode an initialized mint's decimals for valuation. Returns null on any
 * owner mismatch, decode failure or uninitialized mint (value unknown).
 */
export function mintDecimalsForBurn(args: {
  readonly pubkey: PublicKey;
  readonly account: AccountInfo<Buffer>;
  readonly programId: PublicKey;
}): number | null {
  if (!args.account.owner.equals(args.programId)) return null;
  try {
    const mint = unpackMint(args.pubkey, args.account, args.programId);
    if (!mint.isInitialized) return null;
    return mint.decimals;
  } catch {
    return null;
  }
}
