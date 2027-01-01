/**
 * Shared settlement context, atomic-amount and gas-price helpers for the EVM
 * micro-canary executor. Kept out of `evm-clmm-live.ts` so the executor stays
 * under the file-size ratchet and these pure helpers can be reviewed alone.
 */
import {
  EVM_LIVE_SETTLEMENT_TOKENS,
  type EvmSettlementTokenDescriptor,
} from "./evm-live-guardrails.js";
import { EVM_CLMM_CONTRACTS, type EvmClmmContracts, type EvmTxReceipt } from "./evm-viem-port.js";
import type { Address } from "viem";

const MICRO_USD_SCALE = 1_000_000;
const MAX_TOKEN_DECIMALS = 18;
const DEFAULT_DEADLINE_SECONDS = 600;
export const MIN_DEADLINE_SECONDS = 30;
export const MAX_DEADLINE_SECONDS = 3_600;

const EVM_ADDRESS_RE = /^0x[0-9a-fA-F]{40}$/;

function isEvmAddress(value: string): value is Address {
  return EVM_ADDRESS_RE.test(value);
}

export interface SettlementContext {
  readonly settlement: EvmSettlementTokenDescriptor;
  readonly settlementAddress: Address;
  readonly contracts: EvmClmmContracts;
}

function settlementContextFor(
  chain: string,
  settlement: EvmSettlementTokenDescriptor,
): SettlementContext | null {
  if (!isEvmAddress(settlement.address)) return null;
  if (chain === "base") {
    return {
      settlement,
      settlementAddress: settlement.address,
      contracts: EVM_CLMM_CONTRACTS.base,
    };
  }
  if (chain === "bsc") {
    return { settlement, settlementAddress: settlement.address, contracts: EVM_CLMM_CONTRACTS.bsc };
  }
  return null;
}

export function resolveSettlementContext(chain: string): SettlementContext | null {
  if (chain === "base") {
    return settlementContextFor(chain, EVM_LIVE_SETTLEMENT_TOKENS.base);
  }
  if (chain === "bsc") {
    return settlementContextFor(chain, EVM_LIVE_SETTLEMENT_TOKENS.bsc);
  }
  return null;
}

export function toAtomicAmount(sizeUsd: number, decimals: number): bigint | null {
  if (!Number.isFinite(sizeUsd) || sizeUsd <= 0) return null;
  if (!Number.isSafeInteger(decimals) || decimals < 0 || decimals > MAX_TOKEN_DECIMALS) return null;
  const microUsd = Math.round(sizeUsd * MICRO_USD_SCALE);
  if (!Number.isSafeInteger(microUsd) || microUsd <= 0) return null;
  if (decimals >= 6) return BigInt(microUsd) * 10n ** BigInt(decimals - 6);
  const scaled = BigInt(microUsd) / 10n ** BigInt(6 - decimals);
  return scaled > 0n ? scaled : null;
}

export function weiToUsd(wei: bigint, nativePriceUsd: number | null): number | null {
  if (nativePriceUsd === null || !Number.isFinite(nativePriceUsd) || nativePriceUsd <= 0) {
    return null;
  }
  const usd = (Number(wei) / 1e18) * nativePriceUsd;
  return Number.isFinite(usd) && usd >= 0 ? usd : null;
}

/**
 * Receipt-measured gas cost in USD: L2 execution gas plus the OP-stack L1 data
 * fee Base charges. The entry gas CAP is evaluated before broadcast against L2
 * gas only (the L1 fee depends on the encoded block and is not estimable), so
 * the measured receipt can exceed the cap by that fee. Returns null when the
 * chain charges an L1 fee and the receipt does not report it — never 0.
 */
export function receiptGasUsd(
  receipt: EvmTxReceipt,
  nativePriceUsd: number,
  chainId: number,
): number | null {
  if (receipt.l1FeeWei === null && chainId === EVM_LIVE_SETTLEMENT_TOKENS.base.chainId) {
    return null;
  }
  const totalWei = receipt.gasUsed * receipt.effectiveGasPriceWei + (receipt.l1FeeWei ?? 0n);
  return weiToUsd(totalWei, nativePriceUsd);
}

export function resolveDeadlineSeconds(value: number | undefined): number | null {
  if (value === undefined) return DEFAULT_DEADLINE_SECONDS;
  if (
    !Number.isSafeInteger(value) ||
    value < MIN_DEADLINE_SECONDS ||
    value > MAX_DEADLINE_SECONDS
  ) {
    return null;
  }
  return value;
}

export function deadlineEpochSeconds(seconds: number): bigint {
  return BigInt(Math.floor(Date.now() / 1000) + seconds);
}
