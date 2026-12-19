import {
  PublicKey,
  VersionedTransaction,
  type Transaction,
  type VersionedTransactionResponse,
} from "@solana/web3.js";
import { Effect } from "effect";
import bs58 from "bs58";
import { SOL_MINT } from "./constants.js";

/**
 * Pure wallet-delta helpers for signed/broadcast transactions.
 *
 * These are the accounting primitives behind ENTER overhead, settlement proceeds
 * and fee-conversion output: every value here is measured from a transaction's
 * REAL execution evidence, never from a quote or a status response. Keeping them
 * in a focused module keeps `adapter-service.ts` within its size ratchet and
 * makes the math directly testable.
 */

/** Wallet index among a transaction's account keys (-1 when absent). */
export function findWalletKeyIndex(
  keysLength: number,
  keyAt: (index: number) => { equals(other: PublicKey): boolean } | undefined,
  walletKey: PublicKey,
): number {
  for (let index = 0; index < keysLength; index += 1) {
    const key = keyAt(index);
    if (key !== undefined && key.equals(walletKey)) return index;
  }
  return -1;
}

/** Native SOL received by the wallet (positive lamport delta), net of the fee. */
export function computeSwapOutputAtomic(
  preBalance: number | undefined,
  postBalance: number | undefined,
  fee: number,
): { readonly outputAtomic: bigint; readonly feeAtomic: bigint } | null {
  if (
    preBalance === undefined ||
    postBalance === undefined ||
    !Number.isFinite(preBalance) ||
    !Number.isFinite(postBalance)
  ) {
    return null;
  }
  const outputAtomic = BigInt(postBalance - preBalance);
  if (outputAtomic <= 0n) return null;
  return { outputAtomic, feeAtomic: BigInt(fee) };
}

/**
 * Base58 signature of a SIGNED transaction (legacy or v0), known BEFORE the
 * send. Capturing it first is what lets a lost send response stay unresolved:
 * the caller can persist "may still land" with the real signature instead of
 * marking the swap/entry as a definite non-send.
 */
export function signedTransactionSignature(
  transaction: Transaction | VersionedTransaction,
): string | null {
  if (transaction instanceof VersionedTransaction) {
    const signature = transaction.signatures[0];
    return signature === undefined ? null : bs58.encode(signature);
  }
  return transaction.signature === null ? null : bs58.encode(transaction.signature);
}

/** One token-balance entry (subset of RPC pre/postTokenBalances). */
export interface TokenBalanceLike {
  readonly mint: string;
  readonly owner?: string | null;
  readonly uiTokenAmount?: { readonly amount?: string } | null;
}

/** Destination-mint total across one side of the transaction's balances. */
function walletTokenBalanceTotal(
  balances: ReadonlyArray<TokenBalanceLike> | null | undefined,
  mint: string,
  walletAddress: string,
): bigint | null {
  if (balances === null || balances === undefined) return null;
  let total = 0n;
  for (const entry of balances) {
    if (entry.mint !== mint || entry.owner !== walletAddress) continue;
    const raw = entry.uiTokenAmount?.amount;
    if (Object.prototype.toString.call(raw) !== "[object String]") return null;
    // SAFETY: the string-tag guard above proves `raw` is a string.
    const rawString = raw as string;
    if (!/^\d+$/.test(rawString)) return null;
    total += BigInt(rawString);
  }
  return total;
}

/**
 * Destination amount ACTUALLY received by a confirmed transaction, from the
 * wallet's pre/post token-balance totals. Never a quote: a confirmed swap can
 * deliver less than `outAmount` up to the executed slippage cap. Absent or
 * malformed metadata, or a non-positive delta, is unknown (null) — the caller
 * then keeps the signature but leaves the leg's valuation unbooked.
 */
export function confirmedTokenOutputAtomic(
  preBalances: ReadonlyArray<TokenBalanceLike> | null | undefined,
  postBalances: ReadonlyArray<TokenBalanceLike> | null | undefined,
  mint: string,
  walletAddress: string,
): bigint | null {
  const pre = walletTokenBalanceTotal(preBalances, mint, walletAddress);
  const post = walletTokenBalanceTotal(postBalances, mint, walletAddress);
  if (pre === null || post === null) return null;
  const received = post - pre;
  return received > 0n ? received : null;
}

/** Balance metadata a confirmed transaction carries (subset used here). */
export interface ConfirmedSwapBalanceMeta {
  readonly preBalances: ReadonlyArray<number>;
  readonly postBalances: ReadonlyArray<number>;
  readonly fee: number;
  readonly preTokenBalances?: ReadonlyArray<TokenBalanceLike> | null;
  readonly postTokenBalances?: ReadonlyArray<TokenBalanceLike> | null;
}

/**
 * Destination-mint amount actually received by a confirmed swap: native SOL
 * from the wallet's lamport delta (the swap unwraps wSOL), token outputs from
 * the wallet's pre/post token-balance totals. `walletIndex` is the wallet's
 * index in `preBalances`/`postBalances` (-1/null when absent, which keeps a
 * native read unknown).
 */
export function confirmedTransactionOutputAtomic(input: {
  readonly meta: ConfirmedSwapBalanceMeta | null | undefined;
  readonly mint: string;
  readonly walletKey: PublicKey;
  readonly walletIndex: number | null | undefined;
}): bigint | null {
  const { meta, mint, walletKey } = input;
  if (meta === null || meta === undefined) return null;
  if (mint === SOL_MINT) {
    const index = input.walletIndex;
    if (index === null || index === undefined || index < 0) return null;
    const output = computeSwapOutputAtomic(
      meta.preBalances[index],
      meta.postBalances[index],
      meta.fee,
    );
    return output === null ? null : output.outputAtomic;
  }
  return confirmedTokenOutputAtomic(
    meta.preTokenBalances,
    meta.postTokenBalances,
    mint,
    walletKey.toBase58(),
  );
}

/**
 * Effect wrapper around {@link confirmedTransactionOutputAtomic}: fetch the
 * confirmed transaction, resolve the wallet's account index, and measure the
 * destination mint. Every failure (missing transaction, malformed metadata,
 * read error) resolves to null so the caller keeps the signature and leaves the
 * leg's valuation unbooked.
 */
export function confirmedSwapTokenOutputEffect(input: {
  readonly fetchTransaction: (
    signature: string,
  ) => Effect.Effect<VersionedTransactionResponse | null, Error>;
  readonly walletKey: PublicKey;
  readonly signature: string;
  readonly mint: string;
}): Effect.Effect<bigint | null, never> {
  return Effect.gen(function* () {
    const response = yield* input.fetchTransaction(input.signature);
    if (!response) return null;
    const message = response.transaction.message;
    const accountKeys =
      message.version === 0
        ? message.getAccountKeys({
            accountKeysFromLookups: response.meta?.loadedAddresses ?? null,
          })
        : message.getAccountKeys();
    const walletIndex = findWalletKeyIndex(
      accountKeys.length,
      (index) => accountKeys.get(index),
      input.walletKey,
    );
    return confirmedTransactionOutputAtomic({
      meta: response.meta,
      mint: input.mint,
      walletKey: input.walletKey,
      walletIndex,
    });
  }).pipe(Effect.catch(() => Effect.succeed(null)));
}
