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
interface Token2022ScreenOptions {
  /** Explicit operator opt-in for fee-bearing / mutable TransferFeeConfig mints. */
  readonly allowTransferFeeTokens?: boolean;
}

/** Structured result of decoding + screening one raw mint account. */
export interface Token2022ScreenResult {
  /** False when the raw account could not be decoded / owner is unsupported. */
  readonly decodable: boolean;
  /** True only when every deterministic safety check passes (Blood kernel verdict). */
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

/** One decoded extension entry projected to the Blood `token2022` kernel input. */
interface Token2022EntryProjection {
  readonly kind: number;
  /** Kernel `config_unsafe` input flag (DefaultAccountState / PausableConfig / TransferFeeConfig). */
  readonly configUnsafe: boolean;
  /** Diagnostic reason text emitted only when the Blood kernel rejects this entry. */
  readonly rejectReasons: ReadonlyArray<string>;
}

/**
 * Decode-only projection of one raw mint account. The safety verdict itself is
 * the Blood-primary `token2022` kernel (Phase 4 batch 14); this module only
 * decodes the account bytes into the kernel's integer-exact inputs plus the
 * human-readable reject diagnostics.
 */
export interface Token2022MintProjection {
  readonly decodable: boolean;
  readonly program: "token" | "token-2022" | "unknown";
  readonly mintAuthority: string | null;
  readonly freezeAuthority: string | null;
  readonly transferFeeEnabled: boolean;
  readonly extensions: ReadonlyArray<string>;
  readonly allowTransferFee: boolean;
  /**
   * Structural verdict for accounts the safety kernel does not decide: decode
   * failure, unsupported owner, uninitialized mints and plain SPL mints.
   */
  readonly terminal: {
    readonly decodable: boolean;
    readonly safe: boolean;
    readonly rejectReasons: ReadonlyArray<string>;
  } | null;
  /** Decoded Token-2022 extension entries for the Blood kernel (empty when terminal). */
  readonly entries: ReadonlyArray<Token2022EntryProjection>;
}

const DEFAULT_PUBLIC_KEY = PublicKey.default;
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

interface EntryProjectionDraft {
  readonly kind: number;
  readonly configUnsafe: boolean;
  readonly rejectReasons: ReadonlyArray<string>;
  readonly transferFeeEnabled: boolean;
}

function transferFeeProjection(mint: ReturnType<typeof unpackMint>): EntryProjectionDraft {
  const config = getTransferFeeConfig(mint);
  if (config === null) {
    return {
      kind: ExtensionType.TransferFeeConfig,
      configUnsafe: true,
      rejectReasons: ["malformed Token-2022 TransferFeeConfig extension"],
      transferFeeEnabled: false,
    };
  }
  const older = config.olderTransferFee;
  const newer = config.newerTransferFee;
  const chargesFee =
    older.transferFeeBasisPoints > 0 ||
    newer.transferFeeBasisPoints > 0 ||
    older.maximumFee > 0n ||
    newer.maximumFee > 0n;
  const authorityLive = !config.transferFeeConfigAuthority.equals(DEFAULT_PUBLIC_KEY);
  const rejectReasons: string[] = [];
  if (chargesFee) {
    const bps = Math.max(older.transferFeeBasisPoints, newer.transferFeeBasisPoints);
    const maxFee = older.maximumFee > newer.maximumFee ? older.maximumFee : newer.maximumFee;
    rejectReasons.push(
      `transfer fee extension charges a fee (bps=${bps}, maxFee=${maxFee.toString()}) — ALLOW_TRANSFER_FEE_TOKENS not enabled`,
    );
  }
  if (authorityLive) {
    rejectReasons.push(
      `transfer fee config authority is live (${config.transferFeeConfigAuthority.toBase58()}) — ALLOW_TRANSFER_FEE_TOKENS not enabled`,
    );
  }
  const unsafe = chargesFee || authorityLive;
  return {
    kind: ExtensionType.TransferFeeConfig,
    configUnsafe: unsafe,
    rejectReasons,
    transferFeeEnabled: unsafe,
  };
}

function defaultAccountStateProjection(mint: ReturnType<typeof unpackMint>): EntryProjectionDraft {
  const config = getDefaultAccountState(mint);
  if (config === null) {
    return {
      kind: ExtensionType.DefaultAccountState,
      configUnsafe: true,
      rejectReasons: ["malformed Token-2022 DefaultAccountState extension"],
      transferFeeEnabled: false,
    };
  }
  const rejectReasons: string[] = [];
  if (config.state === AccountState.Frozen) {
    rejectReasons.push("default account state is Frozen (DefaultAccountState)");
  } else if (config.state !== AccountState.Initialized) {
    rejectReasons.push(
      `default account state is invalid (${String(config.state)}) (DefaultAccountState)`,
    );
  }
  return {
    kind: ExtensionType.DefaultAccountState,
    configUnsafe: config.state !== AccountState.Initialized,
    rejectReasons,
    transferFeeEnabled: false,
  };
}

function pausableConfigProjection(mint: ReturnType<typeof unpackMint>): EntryProjectionDraft {
  const config = getPausableConfig(mint);
  if (config === null) {
    return {
      kind: ExtensionType.PausableConfig,
      configUnsafe: true,
      rejectReasons: ["malformed Token-2022 PausableConfig extension"],
      transferFeeEnabled: false,
    };
  }
  const rejectReasons: string[] = [];
  if (config.paused) rejectReasons.push("pausable config is paused (PausableConfig)");
  const authorityLive = !config.authority.equals(DEFAULT_PUBLIC_KEY);
  if (authorityLive) {
    rejectReasons.push(
      `pausable config authority is set (${config.authority.toBase58()}) (PausableConfig)`,
    );
  }
  return {
    kind: ExtensionType.PausableConfig,
    configUnsafe: config.paused || authorityLive,
    rejectReasons,
    transferFeeEnabled: false,
  };
}

// oxlint-disable-next-line complexity -- explicit per-extension diagnostic projection.
function projectEntry(mint: ReturnType<typeof unpackMint>, type: number): EntryProjectionDraft {
  switch (type) {
    case ExtensionType.TransferFeeConfig:
      return transferFeeProjection(mint);
    case ExtensionType.DefaultAccountState:
      return defaultAccountStateProjection(mint);
    case ExtensionType.PausableConfig:
      return pausableConfigProjection(mint);
    case ExtensionType.PermanentDelegate: {
      const delegate = getPermanentDelegate(mint);
      return {
        kind: type,
        configUnsafe: false,
        rejectReasons: [
          delegate === null
            ? "permanent delegate extension present (PermanentDelegate)"
            : `permanent delegate extension present (${delegate.delegate.toBase58()}) (PermanentDelegate)`,
        ],
        transferFeeEnabled: false,
      };
    }
    case ExtensionType.NonTransferable:
      return {
        kind: type,
        configUnsafe: false,
        rejectReasons: ["non-transferable extension present (NonTransferable)"],
        transferFeeEnabled: false,
      };
    case ExtensionType.MetadataPointer:
    case ExtensionType.TokenMetadata:
      return { kind: type, configUnsafe: false, rejectReasons: [], transferFeeEnabled: false };
    case ExtensionType.TransferHook: {
      const hook = getTransferHook(mint);
      return {
        kind: type,
        configUnsafe: false,
        rejectReasons: [
          hook === null
            ? "transfer hook extension present (TransferHook)"
            : `transfer hook extension present (program ${hook.programId.toBase58()}) (TransferHook)`,
        ],
        transferFeeEnabled: false,
      };
    }
    default:
      return {
        kind: type,
        configUnsafe: false,
        rejectReasons: [`unsupported Token-2022 extension: ${extensionName(type)} (type ${type})`],
        transferFeeEnabled: false,
      };
  }
}

function terminalProjection(
  program: Token2022MintProjection["program"],
  reason: string,
  options: {
    readonly mintAuthority?: string | null;
    readonly freezeAuthority?: string | null;
    readonly decodable?: boolean;
    readonly safe?: boolean;
    readonly rejectReasons?: ReadonlyArray<string>;
  } = {},
): Token2022MintProjection {
  const decodable = options.decodable === true;
  const safe = options.safe === true;
  return {
    decodable,
    program,
    mintAuthority: options.mintAuthority ?? null,
    freezeAuthority: options.freezeAuthority ?? null,
    transferFeeEnabled: false,
    extensions: [],
    allowTransferFee: false,
    terminal: {
      decodable,
      safe,
      rejectReasons: options.rejectReasons ?? [reason],
    },
    entries: [],
  };
}

/**
 * Deterministically decode raw mint account bytes (owner-validated) into the
 * Blood `token2022` kernel contract: the per-entry `(kind, config_unsafe)`
 * projection, the structural terminal verdict for accounts the kernel does not
 * decide, and the human-readable reject diagnostics. Pure and fail-closed: an
 * unreadable/unsupported account decodes to a terminal `safe: false`.
 */
// oxlint-disable-next-line complexity -- single ordered decode + owner/initialized/TLV dispatch.
export function decodeToken2022Mint(input: Token2022ScreenInput): Token2022MintProjection {
  const ownerPubkey = publicKeyOrNull(input.owner);
  if (ownerPubkey === null) {
    return terminalProjection("unknown", "unsupported mint owner program (invalid public key)");
  }
  const isLegacy = ownerPubkey.equals(TOKEN_PROGRAM_ID);
  const isToken2022 = ownerPubkey.equals(TOKEN_2022_PROGRAM_ID);
  if (!isLegacy && !isToken2022) {
    return terminalProjection(
      "unknown",
      `unsupported mint owner program ${ownerPubkey.toBase58()} (expected SPL Token or Token-2022)`,
    );
  }
  const program: Token2022MintProjection["program"] = isLegacy ? "token" : "token-2022";
  if (!(input.data instanceof Uint8Array)) {
    return terminalProjection(program, "Token-2022 mint decode failed: account data is not bytes");
  }
  if (input.data.length > 0 && input.data.length < 82) {
    return terminalProjection(
      program,
      `Token-2022 mint decode failed: account data length ${input.data.length} is shorter than the 82-byte mint header`,
    );
  }
  const mintAddress =
    input.mintAddress === undefined ? DEFAULT_PUBLIC_KEY : publicKeyOrNull(input.mintAddress);
  if (mintAddress === null) {
    return terminalProjection(program, "Token-2022 mint decode failed: invalid mint address");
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
    return terminalProjection(
      program,
      `Token-2022 mint decode failed: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  if (!mint.isInitialized) {
    return terminalProjection(program, "mint account is not initialized", {
      mintAuthority: mint.mintAuthority?.toBase58() ?? null,
      freezeAuthority: mint.freezeAuthority?.toBase58() ?? null,
      decodable: true,
    });
  }
  if (isLegacy) {
    if (mint.tlvData.length > 0 || accountData.length !== 82) {
      return terminalProjection(
        "token",
        `Token-2022 mint decode failed: legacy SPL mint has unexpected trailing data (${accountData.length} bytes)`,
      );
    }
    return terminalProjection("token", "legacy SPL mint has no Token-2022 extensions", {
      mintAuthority: mint.mintAuthority?.toBase58() ?? null,
      freezeAuthority: mint.freezeAuthority?.toBase58() ?? null,
      decodable: true,
      safe: true,
      rejectReasons: [],
    });
  }
  const tlv = parseMintTlv(mint.tlvData);
  if (!tlv.ok) return terminalProjection(program, tlv.reason);
  const drafts = tlv.entries.map((entry) => projectEntry(mint, entry.type));
  return {
    decodable: true,
    program,
    mintAuthority: mint.mintAuthority?.toBase58() ?? null,
    freezeAuthority: mint.freezeAuthority?.toBase58() ?? null,
    transferFeeEnabled: drafts.some((draft) => draft.transferFeeEnabled),
    extensions: tlv.entries.map((entry) => extensionName(entry.type)),
    allowTransferFee: input.options?.allowTransferFeeTokens === true,
    terminal: null,
    entries: drafts.map((draft) => ({
      kind: draft.kind,
      configUnsafe: draft.configUnsafe,
      rejectReasons: draft.rejectReasons,
    })),
  };
}
