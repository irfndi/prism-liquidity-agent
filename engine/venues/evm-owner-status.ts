/**
 * Structural ERC-721 `ownerOf` failure classification for the EVM lane.
 *
 * `missing` must be proven from decoded revert data, never from transport text.
 * Recognized forms:
 *  - OpenZeppelin `ERC721NonexistentToken(uint256)` (decoded error name or the
 *    `0x7e273289` selector in the raw revert data);
 *  - Base's Uniswap V3 NPM legacy string
 *    `"ERC721: owner query for nonexistent token"`. The BSC PancakeSwap NPM's
 *    revert reason is NOT verified here, so the same string on BSC stays
 *    `unknown` (fail-safe: read-failed, and the max-hold timebox still exits).
 */
import type { EvmLiveChainKey } from "./evm-live-guardrails.js";

const ERC721_NONEXISTENT_TOKEN_SELECTOR = "0x7e273289";
const BASE_LEGACY_OWNER_REVERT = "ERC721: owner query for nonexistent token";

export interface EvmOwnerRevertFacts {
  readonly chain: EvmLiveChainKey;
  /** Decoded custom error name (viem), when the ABI recognized it. */
  readonly errorName: string | null;
  /** Decoded `Error(string)` revert reason, when present. */
  readonly reason: string | null;
  /** Raw revert data / signature bytes, when present. */
  readonly raw: string | null;
}

export function evmOwnerStatusFromRevert(facts: EvmOwnerRevertFacts): "missing" | "unknown" {
  if (facts.errorName === "ERC721NonexistentToken") return "missing";
  if (
    facts.raw !== null &&
    facts.raw.slice(0, 10).toLowerCase() === ERC721_NONEXISTENT_TOKEN_SELECTOR
  ) {
    return "missing";
  }
  if (facts.chain === "base" && facts.reason === BASE_LEGACY_OWNER_REVERT) {
    return "missing";
  }
  return "unknown";
}
