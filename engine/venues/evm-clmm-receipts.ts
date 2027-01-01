/**
 * Receipt-log decoders for the EVM micro-canary executor.
 *
 * A mint is proven from its receipt alone: the ERC-721 `Transfer` from the
 * zero address names the tokenId, and the NPM's `IncreaseLiquidity` event
 * carries the exact deposited `(amount0, amount1)`. Both are needed for the
 * idempotent `previousMintTxHash` recovery path, which must reconstruct the
 * position without broadcasting anything.
 */
import type { Address, Hex } from "viem";
import type { EvmTxLog, EvmTxReceipt } from "./evm-viem-port.js";

const ERC721_TRANSFER_TOPIC: Hex =
  "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef";
const ZERO_TOPIC: Hex = "0x0000000000000000000000000000000000000000000000000000000000000000";
// IncreaseLiquidity(uint256 indexed tokenId, uint128 liquidity, uint256 amount0, uint256 amount1)
const INCREASE_LIQUIDITY_TOPIC: Hex =
  "0x3067048beee31b25b2f1681f88dac838c8bba36af25bfb2b7cf7473a5847e35f";
// Collect(uint256 indexed tokenId, address recipient, uint256 amount0, uint256 amount1)
const COLLECT_TOPIC: Hex = "0x40d0efd1a53d60ecbf40971b9daf7dc90178c3aadc7aab1765632738fa8b8f01";
// DecreaseLiquidity(uint256 indexed tokenId, uint128 liquidity, uint256 amount0, uint256 amount1)
const DECREASE_LIQUIDITY_TOPIC: Hex =
  "0x26f6a048ee9138f2c0ce266f322cb99228e8d619ae2bff30c67f8dcf9d2377b4";

function hexWord(value: string | undefined): bigint | null {
  if (value === undefined || !/^0x[0-9a-fA-F]+$/u.test(value)) return null;
  return BigInt(value);
}

function isMintTransfer(log: EvmTxLog, npm: string, recipientTopic: string): boolean {
  if (log.address.toLowerCase() !== npm) return false;
  if (log.topics.length < 3) return false;
  if (log.topics[0]?.toLowerCase() !== ERC721_TRANSFER_TOPIC) return false;
  if (log.topics[1]?.toLowerCase() !== ZERO_TOPIC) return false;
  return log.topics[2]?.toLowerCase() === recipientTopic;
}

function tokenIdFromLog(log: EvmTxLog): bigint | null {
  // ERC-721 indexes tokenId, so it is topics[3]; tolerate a non-indexed
  // encoder that appends it as the first data word instead.
  const topic = hexWord(log.topics[3]);
  if (topic !== null) return topic;
  if (log.data.length < 66) return null;
  return hexWord(`0x${log.data.slice(2, 66)}`);
}

/** TokenId minted to `recipient` by this NPM receipt, or null when absent. */
export function mintedTokenId(
  receipt: EvmTxReceipt,
  npmAddress: Address,
  recipient: Address,
): bigint | null {
  const npm = npmAddress.toLowerCase();
  const recipientTopic = `0x${recipient.slice(2).toLowerCase().padStart(64, "0")}`;
  for (const log of receipt.logs) {
    if (!isMintTransfer(log, npm, recipientTopic)) continue;
    return tokenIdFromLog(log);
  }
  return null;
}

/** Deposited `(amount0, amount1)` from the NPM's IncreaseLiquidity event. */
export function increaseLiquidityAmounts(
  receipt: EvmTxReceipt,
  npmAddress: Address,
  tokenId: bigint,
): { readonly amount0: bigint; readonly amount1: bigint } | null {
  const npm = npmAddress.toLowerCase();
  for (const log of receipt.logs) {
    if (log.address.toLowerCase() !== npm) continue;
    if (log.topics[0]?.toLowerCase() !== INCREASE_LIQUIDITY_TOPIC) continue;
    if (hexWord(log.topics[1]) !== tokenId) continue;
    const body = log.data.slice(2);
    if (body.length < 192) continue;
    const amount0 = hexWord(`0x${body.slice(64, 128)}`);
    const amount1 = hexWord(`0x${body.slice(128, 192)}`);
    if (amount0 === null || amount1 === null) continue;
    return { amount0, amount1 };
  }
  return null;
}

/**
 * Sum matching event amounts for one tokenId across receipts. Returns null when
 * no log matches (unmeasured, never a fabricated zero).
 */
// oxlint-disable-next-line complexity -- receipt log filtering: address/topic/tokenId/data shape.
function sumEventAmounts(
  receipts: ReadonlyArray<EvmTxReceipt>,
  npmAddress: Address,
  tokenId: bigint,
  topic: Hex,
): { readonly amount0: bigint; readonly amount1: bigint } | null {
  const npm = npmAddress.toLowerCase();
  let collected: { amount0: bigint; amount1: bigint } | null = null;
  for (const receipt of receipts) {
    for (const log of receipt.logs) {
      if (log.address.toLowerCase() !== npm) continue;
      if (log.topics[0]?.toLowerCase() !== topic) continue;
      if (hexWord(log.topics[1]) !== tokenId) continue;
      const body = log.data.slice(2);
      if (body.length < 192) continue;
      const amount0 = hexWord(`0x${body.slice(64, 128)}`);
      const amount1 = hexWord(`0x${body.slice(128, 192)}`);
      if (amount0 === null || amount1 === null) continue;
      collected ??= { amount0: 0n, amount1: 0n };
      collected = {
        amount0: collected.amount0 + amount0,
        amount1: collected.amount1 + amount1,
      };
    }
  }
  return collected;
}

/**
 * Sum the `(amount0, amount1)` an NPM close transferred to the recipient, from
 * the Collect events across one or more close receipts. Falls back to the
 * DecreaseLiquidity events only when no Collect log is present (a burn without
 * collect leaves the tokens owed, so the collect leg is the cash evidence).
 *
 * Null when no matching log exists: an unmeasured withdrawal stays unknown
 * rather than a fabricated zero.
 */
export function collectAmounts(
  receipts: ReadonlyArray<EvmTxReceipt>,
  npmAddress: Address,
  tokenId: bigint,
): { readonly amount0: bigint; readonly amount1: bigint } | null {
  return (
    sumEventAmounts(receipts, npmAddress, tokenId, COLLECT_TOPIC) ??
    sumEventAmounts(receipts, npmAddress, tokenId, DECREASE_LIQUIDITY_TOPIC)
  );
}
