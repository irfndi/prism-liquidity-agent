import { PublicKey } from "@solana/web3.js";
import type { AccountInfo } from "@solana/web3.js";
import { ACCOUNT_SIZE, unpackAccount } from "@solana/spl-token";

/** SPL token account base size (mint + owner + amount + state + optional fields). */
export const SPL_TOKEN_ACCOUNT_BASE_SIZE = ACCOUNT_SIZE;

/** Header slice carrying mint (32 B) + owner (32 B) + amount u64 (8 B). */
export const SPL_TOKEN_ACCOUNT_HEADER_SIZE = 72;
export const SPL_TOKEN_ACCOUNT_HEADER_SLICE = {
  offset: 0,
  length: SPL_TOKEN_ACCOUNT_HEADER_SIZE,
} as const;

/** Byte offset of the mint decimals u8 in the SPL mint account layout. */
export const SPL_MINT_DECIMALS_OFFSET = 44;

/** Standard SPL Mint base header: option+pubkey, supply, decimals, init, option+pubkey. */
export const SPL_MINT_HEADER_SIZE = 82;
export const SPL_MINT_HEADER_SLICE = { offset: 0, length: SPL_MINT_HEADER_SIZE } as const;
export const SPL_MINT_AUTHORITY_OPTION_OFFSET = 0;
export const SPL_MINT_AUTHORITY_OFFSET = 4;
export const SPL_MINT_FREEZE_AUTHORITY_OPTION_OFFSET = 46;
export const SPL_MINT_FREEZE_AUTHORITY_OFFSET = 50;

export interface DecodedSplTokenAccount {
  readonly pubkey: PublicKey;
  readonly mint: PublicKey;
  readonly owner: PublicKey;
  readonly amount: bigint;
  readonly state: "initialized" | "frozen";
}

/**
 * Validated local decoder for base64 `getTokenAccountsByOwner` responses.
 * Full accounts (≥165 B) keep the spl-token unpacker validation (including
 * Token-2022 TLV account-type bytes). A 72-byte header slice decodes the
 * mint/owner/amount fields directly; state is not part of the slice, and an
 * uninitialized account still carries amount 0 (skipped by callers). Short
 * or malformed data returns null so the caller falls back to parsed accounts.
 */
export function decodeSplTokenAccount(
  pubkey: PublicKey,
  account: AccountInfo<Buffer>,
  expectedProgramId: PublicKey,
): DecodedSplTokenAccount | null {
  if (!Buffer.isBuffer(account.data)) return null;
  if (!account.owner.equals(expectedProgramId)) return null;
  if (account.data.length === SPL_TOKEN_ACCOUNT_HEADER_SIZE) {
    const data = account.data;
    return {
      pubkey,
      mint: new PublicKey(data.subarray(0, 32)),
      owner: new PublicKey(data.subarray(32, 64)),
      amount: data.readBigUInt64LE(64),
      state: "initialized",
    };
  }
  if (account.data.length < SPL_TOKEN_ACCOUNT_BASE_SIZE) return null;
  try {
    const unpacked = unpackAccount(pubkey, account, expectedProgramId);
    if (!unpacked.isInitialized) return null;
    return {
      pubkey,
      mint: unpacked.mint,
      owner: unpacked.owner,
      amount: unpacked.amount,
      state: unpacked.isFrozen ? "frozen" : "initialized",
    };
  } catch {
    return null;
  }
}

function readOptionPubkey(
  data: Uint8Array,
  view: DataView,
  optionOffset: number,
  pubkeyOffset: number,
): string | null | undefined {
  const option = view.getUint32(optionOffset, true);
  if (option === 0) return null;
  if (option !== 1) return undefined;
  return new PublicKey(data.subarray(pubkeyOffset, pubkeyOffset + 32)).toBase58();
}

/**
 * Decode mint/freeze authorities from the 82-byte standard SPL Mint header
 * slice. Token-2022 (which may carry transfer-fee extensions past byte 82)
 * and unexpected lengths return null so the caller uses the parsed fallback.
 */
export function decodeMintAuthorities(data: Uint8Array): {
  readonly mintAuthority: string | null;
  readonly freezeAuthority: string | null;
} | null {
  if (data.length !== SPL_MINT_HEADER_SIZE) return null;
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  const mintAuthority = readOptionPubkey(
    data,
    view,
    SPL_MINT_AUTHORITY_OPTION_OFFSET,
    SPL_MINT_AUTHORITY_OFFSET,
  );
  const freezeAuthority = readOptionPubkey(
    data,
    view,
    SPL_MINT_FREEZE_AUTHORITY_OPTION_OFFSET,
    SPL_MINT_FREEZE_AUTHORITY_OFFSET,
  );
  if (mintAuthority === undefined || freezeAuthority === undefined) return null;
  return { mintAuthority, freezeAuthority };
}

/**
 * Decode mint decimals from a raw mint-account read. Accepts either a 1-byte
 * `dataSlice` at offset 44 or a full mint account (decimals at byte 44).
 */
export function decodeMintDecimals(data: Buffer): number | null {
  if (!Buffer.isBuffer(data)) return null;
  if (data.length === 1) return data[0] ?? null;
  if (data.length >= SPL_MINT_DECIMALS_OFFSET + 1) return data[SPL_MINT_DECIMALS_OFFSET] ?? null;
  return null;
}
