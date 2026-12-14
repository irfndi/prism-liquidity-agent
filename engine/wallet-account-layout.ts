import type { AccountInfo, PublicKey } from "@solana/web3.js";
import { ACCOUNT_SIZE, unpackAccount } from "@solana/spl-token";

/** SPL token account base size (mint + owner + amount + state + optional fields). */
export const SPL_TOKEN_ACCOUNT_BASE_SIZE = ACCOUNT_SIZE;

/** Byte offset of the mint decimals u8 in the SPL mint account layout. */
export const SPL_MINT_DECIMALS_OFFSET = 44;

export interface DecodedSplTokenAccount {
  readonly pubkey: PublicKey;
  readonly mint: PublicKey;
  readonly owner: PublicKey;
  readonly amount: bigint;
  readonly state: "initialized" | "frozen";
}

/**
 * Validated local decoder for base64 `getTokenAccountsByOwner` responses.
 * Rejects wrong program owner, short/malformed account data, and
 * uninitialized accounts. The spl-token unpacker also validates Token-2022
 * TLV account-type bytes, so malformed extended accounts fail closed here
 * instead of being silently counted.
 */
export function decodeSplTokenAccount(
  pubkey: PublicKey,
  account: AccountInfo<Buffer>,
  expectedProgramId: PublicKey,
): DecodedSplTokenAccount | null {
  if (!Buffer.isBuffer(account.data) || account.data.length < SPL_TOKEN_ACCOUNT_BASE_SIZE) {
    return null;
  }
  if (!account.owner.equals(expectedProgramId)) return null;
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
