import {
  AccountState,
  ExtensionType,
  TOKEN_2022_PROGRAM_ID,
  TOKEN_PROGRAM_ID,
  getDefaultAccountState,
  getPausableConfig,
  getPermanentDelegate,
  getTransferFeeConfig,
  getTransferHook,
  getTypeLen,
  unpackMint,
} from "@solana/spl-token";
import { PublicKey } from "@solana/web3.js";

/** Options for the deterministic raw-TLV Token-2022 safety screen. */
export interface Token2022ScreenOptions {
  /** Explicit operator opt-in for fee-bearing / mutable TransferFeeConfig mints. */
  readonly allowTransferFeeTokens?: boolean;
}

/** Structured result of decoding + screening one raw mint account. */
export interface Token2022ScreenResult {
  /** False when the raw account could not be decoded / owner is unsupported. */
  readonly decodable: boolean;
  /** True only when every deterministic safety check passes. */
  readonly safe: boolean;
  readonly program: "token" | "token-2022" | "unknown";
  readonly mintAuthority: string | null;
  readonly freezeAuthority: string | null;
  readonly transferFeeEnabled: boolean;
  readonly rejectReasons: ReadonlyArray<string>;
  /** Extension names present on the mint (raw TLV type names). */
  readonly extensions: ReadonlyArray<string>;
}

export interface Token2022ScreenInput {
  readonly owner: PublicKey | string;
  readonly data: Buffer | Uint8Array;
  readonly mintAddress?: PublicKey | string;
  readonly options?: Token2022ScreenOptions;
}

const DEFAULT_PUBLIC_KEY = PublicKey.default;
const MAX_U16 = 0xffff;
const TLV_HEADER_SIZE = 4;

function publicKeyOrNull(value: PublicKey | string): PublicKey | null {
  if (value instanceof PublicKey) return value;
  try {
    return new PublicKey(value);
  } catch {
    return null;
  }
}

function extensionName(type: number): string {
  if (!Object.prototype.hasOwnProperty.call(ExtensionType, type)) return `Unknown(${type})`;
  // SAFETY: hasOwnProperty proves `type` is a numeric enum member key.
  return ExtensionType[type as ExtensionType];
}

function isVariableLengthExtension(type: number): boolean {
  return (
    type === ExtensionType.TokenMetadata ||
    type === ExtensionType.TokenGroup ||
    type === ExtensionType.TokenGroupMember
  );
}

interface ParsedTlvEntry {
  readonly type: number;
  readonly length: number;
  readonly data: Buffer;
}

type TlvParseResult =
  | { readonly ok: true; readonly entries: ReadonlyArray<ParsedTlvEntry> }
  | { readonly ok: false; readonly reason: string };

/**
 * Strictly parse the mint TLV section (type u16 LE, length u16 LE, data).
 * Trailing zero padding shorter than a TLV header is tolerated; truncated
 * entries, duplicate types and trailing non-zero garbage fail closed.
 */
// oxlint-disable-next-line complexity -- strict TLV boundary validation branches.
function parseMintTlv(tlvData: Buffer): TlvParseResult {
  const entries: ParsedTlvEntry[] = [];
  const seen = new Set<number>();
  let offset = 0;
  while (offset < tlvData.length) {
    const remaining = tlvData.length - offset;
    if (remaining < TLV_HEADER_SIZE) {
      for (let i = offset; i < tlvData.length; i += 1) {
        if (tlvData[i] !== 0) {
          return { ok: false, reason: "malformed Token-2022 TLV: trailing non-zero bytes" };
        }
      }
      break;
    }
    const type = tlvData.readUInt16LE(offset);
    const length = tlvData.readUInt16LE(offset + 2);
    if (length > MAX_U16) {
      return { ok: false, reason: "malformed Token-2022 TLV: invalid extension length" };
    }
    if (type === ExtensionType.Uninitialized && length === 0) {
      // Zero-filled padding between/after entries is legal in Token-2022 TLV.
      offset += TLV_HEADER_SIZE;
      continue;
    }
    if (offset + TLV_HEADER_SIZE + length > tlvData.length) {
      return {
        ok: false,
        reason: `malformed Token-2022 TLV: extension ${extensionName(type)} length ${length} exceeds account data`,
      };
    }
    if (seen.has(type)) {
      return {
        ok: false,
        reason: `malformed Token-2022 TLV: duplicate extension ${extensionName(type)}`,
      };
    }
    seen.add(type);
    const entryData = Buffer.from(
      tlvData.subarray(offset + TLV_HEADER_SIZE, offset + TLV_HEADER_SIZE + length),
    );
    if (!isVariableLengthExtension(type)) {
      let expectedLength: number | null = null;
      try {
        // SAFETY: TLV type is a u16; unknown types are caught by the unsupported-extension branch.
        expectedLength = getTypeLen(type as ExtensionType);
      } catch {
        expectedLength = null;
      }
      if (expectedLength !== null && length !== expectedLength) {
        return {
          ok: false,
          reason: `malformed Token-2022 TLV: extension ${extensionName(type)} length ${length} != expected ${expectedLength}`,
        };
      }
    }
    entries.push({ type, length, data: entryData });
    offset += TLV_HEADER_SIZE + length;
  }
  return { ok: true, entries };
}

interface MintScreenState {
  readonly mint: ReturnType<typeof unpackMint>;
  readonly entries: ReadonlyArray<ParsedTlvEntry>;
  readonly rejectReasons: string[];
  readonly extensions: string[];
  transferFeeEnabled: boolean;
}

// oxlint-disable-next-line complexity -- fee/authority combinations are all explicit.
function validateTransferFeeExtension(
  state: MintScreenState,
  allowTransferFeeTokens: boolean,
): void {
  const config = getTransferFeeConfig(state.mint);
  if (config === null) {
    state.rejectReasons.push("malformed Token-2022 TransferFeeConfig extension");
    return;
  }
  const older = config.olderTransferFee;
  const newer = config.newerTransferFee;
  const chargesFee =
    older.transferFeeBasisPoints > 0 ||
    newer.transferFeeBasisPoints > 0 ||
    older.maximumFee > 0n ||
    newer.maximumFee > 0n;
  const authorityLive = !config.transferFeeConfigAuthority.equals(DEFAULT_PUBLIC_KEY);
  if (chargesFee || authorityLive) {
    state.transferFeeEnabled = true;
  }
  if (allowTransferFeeTokens) return;
  if (chargesFee) {
    const bps = Math.max(older.transferFeeBasisPoints, newer.transferFeeBasisPoints);
    const maxFee = older.maximumFee > newer.maximumFee ? older.maximumFee : newer.maximumFee;
    state.rejectReasons.push(
      `transfer fee extension charges a fee (bps=${bps}, maxFee=${maxFee.toString()}) — ALLOW_TRANSFER_FEE_TOKENS not enabled`,
    );
  }
  if (authorityLive) {
    state.rejectReasons.push(
      `transfer fee config authority is live (${config.transferFeeConfigAuthority.toBase58()}) — ALLOW_TRANSFER_FEE_TOKENS not enabled`,
    );
  }
}

function validateDefaultAccountState(state: MintScreenState): void {
  const config = getDefaultAccountState(state.mint);
  if (config === null) {
    state.rejectReasons.push("malformed Token-2022 DefaultAccountState extension");
    return;
  }
  if (config.state === AccountState.Frozen) {
    state.rejectReasons.push("default account state is Frozen (DefaultAccountState)");
    return;
  }
  if (config.state !== AccountState.Initialized) {
    state.rejectReasons.push(
      `default account state is invalid (${String(config.state)}) (DefaultAccountState)`,
    );
  }
}

function validatePausableConfig(state: MintScreenState): void {
  const config = getPausableConfig(state.mint);
  if (config === null) {
    state.rejectReasons.push("malformed Token-2022 PausableConfig extension");
    return;
  }
  if (config.paused) {
    state.rejectReasons.push("pausable config is paused (PausableConfig)");
  }
  if (!config.authority.equals(DEFAULT_PUBLIC_KEY)) {
    state.rejectReasons.push(
      `pausable config authority is set (${config.authority.toBase58()}) (PausableConfig)`,
    );
  }
}

// oxlint-disable-next-line complexity -- explicit per-extension allow/deny dispatch.
function validateExtension(
  state: MintScreenState,
  entry: ParsedTlvEntry,
  allowTransferFeeTokens: boolean,
): void {
  // SAFETY: parseMintTlv validated the u16 TLV type; known enum members take dedicated branches and unknown types fall through to reject.
  const type = entry.type as ExtensionType;
  switch (type) {
    case ExtensionType.TransferFeeConfig:
      validateTransferFeeExtension(state, allowTransferFeeTokens);
      return;
    case ExtensionType.DefaultAccountState:
      validateDefaultAccountState(state);
      return;
    case ExtensionType.PausableConfig:
      validatePausableConfig(state);
      return;
    case ExtensionType.PermanentDelegate: {
      const delegate = getPermanentDelegate(state.mint);
      state.rejectReasons.push(
        delegate === null
          ? "permanent delegate extension present (PermanentDelegate)"
          : `permanent delegate extension present (${delegate.delegate.toBase58()}) (PermanentDelegate)`,
      );
      return;
    }
    case ExtensionType.NonTransferable:
      state.rejectReasons.push("non-transferable extension present (NonTransferable)");
      return;
    case ExtensionType.MetadataPointer:
    case ExtensionType.TokenMetadata:
      return;
    case ExtensionType.TransferHook: {
      const hook = getTransferHook(state.mint);
      state.rejectReasons.push(
        hook === null
          ? "transfer hook extension present (TransferHook)"
          : `transfer hook extension present (program ${hook.programId.toBase58()}) (TransferHook)`,
      );
      return;
    }
    default:
      state.rejectReasons.push(
        `unsupported Token-2022 extension: ${extensionName(entry.type)} (type ${entry.type})`,
      );
  }
}

function decodeFailure(
  program: Token2022ScreenResult["program"],
  reason: string,
): Token2022ScreenResult {
  return {
    decodable: false,
    safe: false,
    program,
    mintAuthority: null,
    freezeAuthority: null,
    transferFeeEnabled: false,
    rejectReasons: [reason],
    extensions: [],
  };
}

/**
 * Deterministically decode raw mint account bytes (owner-validated) and screen
 * Token-2022 extensions. Pure and fail-closed: every RPC/decode/owner/unknown
 * extension failure returns `safe: false` with a human-readable reason.
 */
// oxlint-disable-next-line complexity -- single ordered decode + owner/initialized/TLV dispatch.
export function screenToken2022Mint(input: Token2022ScreenInput): Token2022ScreenResult {
  const ownerPubkey = publicKeyOrNull(input.owner);
  if (ownerPubkey === null) {
    return decodeFailure("unknown", "unsupported mint owner program (invalid public key)");
  }
  const isLegacy = ownerPubkey.equals(TOKEN_PROGRAM_ID);
  const isToken2022 = ownerPubkey.equals(TOKEN_2022_PROGRAM_ID);
  if (!isLegacy && !isToken2022) {
    return decodeFailure(
      "unknown",
      `unsupported mint owner program ${ownerPubkey.toBase58()} (expected SPL Token or Token-2022)`,
    );
  }
  const program: Token2022ScreenResult["program"] = isLegacy ? "token" : "token-2022";
  if (!(input.data instanceof Uint8Array)) {
    return decodeFailure(program, "Token-2022 mint decode failed: account data is not bytes");
  }
  if (input.data.length > 0 && input.data.length < 82) {
    return decodeFailure(
      program,
      `Token-2022 mint decode failed: account data length ${input.data.length} is shorter than the 82-byte mint header`,
    );
  }
  const mintAddress =
    input.mintAddress === undefined ? DEFAULT_PUBLIC_KEY : publicKeyOrNull(input.mintAddress);
  if (mintAddress === null) {
    return decodeFailure(program, "Token-2022 mint decode failed: invalid mint address");
  }
  const accountData = Buffer.from(input.data);
  const accountInfo = {
    data: accountData,
    executable: false,
    lamports: 0,
    rentEpoch: 0,
    owner: ownerPubkey,
  };
  let mint: ReturnType<typeof unpackMint>;
  try {
    mint = unpackMint(mintAddress, accountInfo, ownerPubkey);
  } catch (err) {
    return decodeFailure(
      program,
      `Token-2022 mint decode failed: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  if (!mint.isInitialized) {
    return {
      decodable: true,
      safe: false,
      program,
      mintAuthority: mint.mintAuthority?.toBase58() ?? null,
      freezeAuthority: mint.freezeAuthority?.toBase58() ?? null,
      transferFeeEnabled: false,
      rejectReasons: ["mint account is not initialized"],
      extensions: [],
    };
  }
  if (isLegacy) {
    if (mint.tlvData.length > 0 || accountData.length !== 82) {
      return decodeFailure(
        "token",
        `Token-2022 mint decode failed: legacy SPL mint has unexpected trailing data (${accountData.length} bytes)`,
      );
    }
    return {
      decodable: true,
      safe: true,
      program,
      mintAuthority: mint.mintAuthority?.toBase58() ?? null,
      freezeAuthority: mint.freezeAuthority?.toBase58() ?? null,
      transferFeeEnabled: false,
      rejectReasons: [],
      extensions: [],
    };
  }
  const tlv = parseMintTlv(mint.tlvData);
  if (!tlv.ok) {
    return decodeFailure(program, tlv.reason);
  }
  const state: MintScreenState = {
    mint,
    entries: tlv.entries,
    rejectReasons: [],
    extensions: tlv.entries.map((entry) => extensionName(entry.type)),
    transferFeeEnabled: false,
  };
  const allowTransferFeeTokens = input.options?.allowTransferFeeTokens === true;
  for (const entry of tlv.entries) {
    validateExtension(state, entry, allowTransferFeeTokens);
  }
  return {
    decodable: true,
    safe: state.rejectReasons.length === 0,
    program,
    mintAuthority: mint.mintAuthority?.toBase58() ?? null,
    freezeAuthority: mint.freezeAuthority?.toBase58() ?? null,
    transferFeeEnabled: state.transferFeeEnabled,
    rejectReasons: state.rejectReasons,
    extensions: state.extensions,
  };
}
