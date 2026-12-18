import { ExtensionType, TOKEN_PROGRAM_ID, getTypeLen } from "@solana/spl-token";
import { PublicKey } from "@solana/web3.js";

export const TOKEN_2022_MINT_FIXTURE_PROGRAM = TOKEN_PROGRAM_ID;

export interface MintFixtureExtension {
  readonly type: number;
  readonly data: Buffer;
}

export function plainMintHeader(options: { readonly initialized?: boolean } = {}): Buffer {
  const data = Buffer.alloc(82);
  data.writeUInt32LE(0, 0); // mint authority option = None
  data.writeBigUInt64LE(0n, 36);
  data.writeUInt8(6, 44); // decimals
  data.writeUInt8(options.initialized === false ? 0 : 1, 45);
  data.writeUInt32LE(0, 46); // freeze authority option = None
  return data;
}

/** Build a raw Token-2022 mint account buffer (base 82 + padding + account type + TLV). */
export function token2022MintBytes(
  extensions: ReadonlyArray<MintFixtureExtension>,
  options: { readonly initialized?: boolean } = {},
): Buffer {
  const header = plainMintHeader(options);
  const parts: Buffer[] = [];
  for (const extension of extensions) {
    const tlvHeader = Buffer.alloc(4);
    tlvHeader.writeUInt16LE(extension.type, 0);
    tlvHeader.writeUInt16LE(extension.data.length, 2);
    parts.push(tlvHeader, extension.data);
  }
  const padding = Buffer.alloc(83); // 82..164
  const accountType = Buffer.from([1]); // AccountType.Mint at 165
  return Buffer.concat([header, padding, accountType, ...parts]);
}

export function zeroExtensionData(type: number): Buffer {
  // SAFETY: callers pass known ExtensionType numeric constants from EXTENSION_TYPE_NUMBERS.
  return Buffer.alloc(getTypeLen(type as ExtensionType));
}

export function transferFeeConfigData(
  options: {
    readonly configAuthority?: PublicKey;
    readonly withdrawAuthority?: PublicKey;
    readonly olderBps?: number;
    readonly olderMaxFee?: bigint;
    readonly newerBps?: number;
    readonly newerMaxFee?: bigint;
  } = {},
): Buffer {
  const data = Buffer.alloc(getTypeLen(ExtensionType.TransferFeeConfig));
  (options.configAuthority ?? PublicKey.default).toBuffer().copy(data, 0);
  (options.withdrawAuthority ?? PublicKey.default).toBuffer().copy(data, 32);
  data.writeBigUInt64LE(0n, 64); // withheld amount
  data.writeBigUInt64LE(0n, 72); // older epoch
  data.writeBigUInt64LE(options.olderMaxFee ?? 0n, 80);
  data.writeUInt16LE(options.olderBps ?? 0, 88);
  data.writeBigUInt64LE(0n, 90); // newer epoch
  data.writeBigUInt64LE(options.newerMaxFee ?? 0n, 98);
  data.writeUInt16LE(options.newerBps ?? 0, 106);
  return data;
}

export function permanentDelegateData(delegate: PublicKey): Buffer {
  const data = Buffer.alloc(getTypeLen(ExtensionType.PermanentDelegate));
  delegate.toBuffer().copy(data, 0);
  return data;
}

export function nonTransferableData(): Buffer {
  return Buffer.alloc(getTypeLen(ExtensionType.NonTransferable));
}

export function defaultAccountStateData(state: 0 | 1 | 2): Buffer {
  return Buffer.from([state]);
}

export function transferHookData(authority: PublicKey, programId: PublicKey): Buffer {
  const data = Buffer.alloc(getTypeLen(ExtensionType.TransferHook));
  authority.toBuffer().copy(data, 0);
  programId.toBuffer().copy(data, 32);
  return data;
}

export function pausableConfigData(authority: PublicKey, paused: boolean): Buffer {
  // SAFETY: PausableConfig is a known fixed-size ExtensionType.
  const data = Buffer.alloc(getTypeLen(ExtensionType.PausableConfig));
  authority.toBuffer().copy(data, 0);
  data.writeUInt8(paused ? 1 : 0, 32);
  return data;
}

export function mintCloseAuthorityData(authority: PublicKey): Buffer {
  // SAFETY: MintCloseAuthority is a known fixed-size ExtensionType.
  const data = Buffer.alloc(getTypeLen(ExtensionType.MintCloseAuthority));
  authority.toBuffer().copy(data, 0);
  return data;
}

export const EXTENSION_TYPE_NUMBERS = {
  TransferFeeConfig: ExtensionType.TransferFeeConfig,
  DefaultAccountState: ExtensionType.DefaultAccountState,
  NonTransferable: ExtensionType.NonTransferable,
  PermanentDelegate: ExtensionType.PermanentDelegate,
  TransferHook: ExtensionType.TransferHook,
  PausableConfig: ExtensionType.PausableConfig,
  MintCloseAuthority: ExtensionType.MintCloseAuthority,
  ConfidentialTransferMint: ExtensionType.ConfidentialTransferMint,
  InterestBearingConfig: ExtensionType.InterestBearingConfig,
  ScaledUiAmountConfig: ExtensionType.ScaledUiAmountConfig,
  TokenMetadata: ExtensionType.TokenMetadata,
  MetadataPointer: ExtensionType.MetadataPointer,
} as const;
