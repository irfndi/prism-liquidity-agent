// Shared projection for the Token-2022 mint screen fixture family.
//
// Builds raw mint account bytes from the compact extension-entry contract the
// Blood kernel accepts (`kind`, `config_unsafe`) and decodes them back. The
// TypeScript screen oracle was retired in Phase 4 batch 14; the frozen
// fixture expected values are the contract, and `frozenToken2022*` below is a
// frozen copy of the retired entry/TLV/screen law kept only to validate the
// fixture rows.
import { ExtensionType, TOKEN_2022_PROGRAM_ID, getTypeLen } from "@solana/spl-token";
import { PublicKey } from "@solana/web3.js";

export interface Token2022EntrySpec {
  readonly kind: number;
  readonly config_unsafe: boolean;
}

export const TOKEN2022_OWNER = TOKEN_2022_PROGRAM_ID;

export const T22_EXTENSION_KINDS = {
  transferFeeConfig: ExtensionType.TransferFeeConfig,
  defaultAccountState: ExtensionType.DefaultAccountState,
  nonTransferable: ExtensionType.NonTransferable,
  permanentDelegate: ExtensionType.PermanentDelegate,
  transferHook: ExtensionType.TransferHook,
  metadataPointer: ExtensionType.MetadataPointer,
  tokenMetadata: ExtensionType.TokenMetadata,
  pausableConfig: ExtensionType.PausableConfig,
} as const;

const DEFAULT_PUBLIC_KEY = PublicKey.default;

function plainMintHeader(): Buffer {
  const data = Buffer.alloc(82);
  data.writeUInt32LE(0, 0);
  data.writeBigUInt64LE(0n, 36);
  data.writeUInt8(6, 44);
  data.writeUInt8(1, 45);
  data.writeUInt32LE(0, 46);
  return data;
}

function fixedExtensionData(type: number): Buffer {
  try {
    // SAFETY: callers pass Token-2022 extension type numbers; unknown types throw here.
    return Buffer.alloc(getTypeLen(type as ExtensionType));
  } catch {
    return Buffer.alloc(0);
  }
}

function transferFeeConfigData(unsafe: boolean): Buffer {
  const data = Buffer.alloc(getTypeLen(ExtensionType.TransferFeeConfig));
  DEFAULT_PUBLIC_KEY.toBuffer().copy(data, 0);
  DEFAULT_PUBLIC_KEY.toBuffer().copy(data, 32);
  data.writeBigUInt64LE(0n, 64);
  data.writeBigUInt64LE(0n, 72);
  data.writeBigUInt64LE(unsafe ? 1_000_000n : 0n, 80);
  data.writeUInt16LE(0, 88);
  data.writeBigUInt64LE(0n, 90);
  data.writeBigUInt64LE(unsafe ? 1_000_000n : 0n, 98);
  data.writeUInt16LE(unsafe ? 100 : 0, 106);
  return data;
}

function pausableConfigData(unsafe: boolean): Buffer {
  const data = Buffer.alloc(getTypeLen(ExtensionType.PausableConfig));
  DEFAULT_PUBLIC_KEY.toBuffer().copy(data, 0);
  data.writeUInt8(unsafe ? 1 : 0, 32);
  return data;
}

export function token2022EntryData(spec: Token2022EntrySpec): Buffer {
  if (spec.kind === ExtensionType.TransferFeeConfig) {
    return transferFeeConfigData(spec.config_unsafe);
  }
  if (spec.kind === ExtensionType.DefaultAccountState) {
    return Buffer.from([spec.config_unsafe ? 2 : 1]);
  }
  if (spec.kind === ExtensionType.PausableConfig) {
    return pausableConfigData(spec.config_unsafe);
  }
  if (spec.kind === ExtensionType.TokenMetadata) {
    return Buffer.alloc(16);
  }
  return fixedExtensionData(spec.kind);
}

export function token2022MintBytes(entries: ReadonlyArray<Token2022EntrySpec>): Buffer {
  const header = plainMintHeader();
  const parts: Buffer[] = [];
  for (const entry of entries) {
    const data = token2022EntryData(entry);
    const tlvHeader = Buffer.alloc(4);
    tlvHeader.writeUInt16LE(entry.kind, 0);
    tlvHeader.writeUInt16LE(data.length, 2);
    parts.push(tlvHeader, data);
  }
  const padding = Buffer.alloc(83);
  const accountType = Buffer.from([1]);
  return Buffer.concat([header, padding, accountType, ...parts]);
}

export function duplicateMintBytes(): Buffer {
  const entry: Token2022EntrySpec = {
    kind: ExtensionType.TransferFeeConfig,
    config_unsafe: false,
  };
  return token2022MintBytes([entry, entry]);
}

export function shortMintBytes(): Buffer {
  return Buffer.alloc(12);
}

export type Token2022BytesVariant = "short" | "duplicate" | null;

export function token2022BytesFor(
  entries: ReadonlyArray<Token2022EntrySpec>,
  variant: Token2022BytesVariant,
): Buffer {
  if (variant === "short") return shortMintBytes();
  if (variant === "duplicate") return duplicateMintBytes();
  return token2022MintBytes(entries);
}

function transferFeeConfigUnsafe(data: Buffer): boolean {
  if (data.length < 108) return true;
  const authorityLive = data.subarray(0, 32).some((byte) => byte !== 0);
  return (
    authorityLive ||
    data.readUInt16LE(88) > 0 ||
    data.readUInt16LE(106) > 0 ||
    data.readBigUInt64LE(80) > 0n ||
    data.readBigUInt64LE(98) > 0n
  );
}

function configUnsafe(kind: number, data: Buffer): boolean {
  if (kind === ExtensionType.DefaultAccountState) {
    return data.length < 1 || data.readUInt8(0) !== 1;
  }
  if (kind === ExtensionType.PausableConfig) {
    return (
      data.length < 33 ||
      data.subarray(0, 32).some((byte) => byte !== 0) ||
      data.readUInt8(32) !== 0
    );
  }
  if (kind === ExtensionType.TransferFeeConfig) {
    return transferFeeConfigUnsafe(data);
  }
  return false;
}

export function decodeToken2022Entries(bytes: Buffer): Token2022EntrySpec[] {
  const tlv = bytes.subarray(166);
  const entries: Token2022EntrySpec[] = [];
  let offset = 0;
  while (offset + 4 <= tlv.length) {
    const kind = tlv.readUInt16LE(offset);
    const length = tlv.readUInt16LE(offset + 2);
    if (kind === 0 && length === 0) {
      offset += 4;
      continue;
    }
    const data = tlv.subarray(offset + 4, offset + 4 + length);
    entries.push({ kind, config_unsafe: configUnsafe(kind, data) });
    offset += 4 + length;
  }
  return entries;
}

const T22_TRANSFER_FEE_CONFIG = T22_EXTENSION_KINDS.transferFeeConfig;
const T22_DEFAULT_ACCOUNT_STATE = T22_EXTENSION_KINDS.defaultAccountState;
const T22_NON_TRANSFERABLE = T22_EXTENSION_KINDS.nonTransferable;
const T22_PERMANENT_DELEGATE = T22_EXTENSION_KINDS.permanentDelegate;
const T22_TRANSFER_HOOK = T22_EXTENSION_KINDS.transferHook;
const T22_METADATA_POINTER = T22_EXTENSION_KINDS.metadataPointer;
const T22_TOKEN_METADATA = T22_EXTENSION_KINDS.tokenMetadata;
const T22_PAUSABLE_CONFIG = T22_EXTENSION_KINDS.pausableConfig;

/** Frozen fixture-authoring copy of the retired per-entry reject law. */
export function frozenToken2022EntryRejects(
  kind: number,
  configUnsafe: boolean,
  allowTransferFee: boolean,
): boolean {
  if (kind === T22_PERMANENT_DELEGATE) return true;
  if (kind === T22_NON_TRANSFERABLE) return true;
  if (kind === T22_TRANSFER_HOOK) return true;
  if (kind === T22_DEFAULT_ACCOUNT_STATE) return configUnsafe;
  if (kind === T22_PAUSABLE_CONFIG) return configUnsafe;
  if (kind === T22_TRANSFER_FEE_CONFIG) return configUnsafe && !allowTransferFee;
  if (kind === T22_METADATA_POINTER) return false;
  if (kind === T22_TOKEN_METADATA) return false;
  return true;
}

/** Frozen fixture-authoring copy of the retired TLV reject law. */
export function frozenToken2022TlvRejects(
  entries: ReadonlyArray<Token2022EntrySpec>,
  allowTransferFee: boolean,
): boolean {
  return entries.some((entry) =>
    frozenToken2022EntryRejects(entry.kind, entry.config_unsafe, allowTransferFee),
  );
}

/** Frozen fixture-authoring copy of the retired fail-closed screen law. */
export function frozenToken2022ScreenSafe(
  entries: ReadonlyArray<Token2022EntrySpec>,
  allowTransferFee: boolean,
  variant: Token2022BytesVariant,
): boolean {
  if (variant !== null) return false;
  return !frozenToken2022TlvRejects(entries, allowTransferFee);
}

export function sameEntries(
  a: ReadonlyArray<Token2022EntrySpec>,
  b: ReadonlyArray<Token2022EntrySpec>,
): boolean {
  if (a.length !== b.length) return false;
  for (let index = 0; index < a.length; index += 1) {
    if (a[index]?.kind !== b[index]?.kind) return false;
    if (a[index]?.config_unsafe !== b[index]?.config_unsafe) return false;
  }
  return true;
}
