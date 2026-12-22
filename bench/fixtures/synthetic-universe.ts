/**
 * Reusable synthetic universe + bin-geometry fixtures.
 *
 * Deterministic (no RNG, no clock): every builder fills the fields the market
 * gate, the pool-score diagnostic and the band planners actually read, and
 * every value is chosen so the row lands on a NAMED side of a gate:
 *
 *   - `clean`      passes every admission predicate with margin
 *   - `thin`       below any sensible TVL floor
 *   - `wash`       turnover far above the wash band ceiling
 *   - `dead`       turnover below the dead-pool floor
 *   - `micro`      microscopic TVL with a 4,000% APR (the ratio-admits-nothing
 *                  trap; in the default config the TVL floor catches it first)
 *   - `stablePair` both legs allowlisted stablecoins (excluded only on opt-in)
 *   - `unverified` metadata absent (the gate must fail OPEN)
 *   - `runner`     a hot 30m printer (runner-preset admission inputs present)
 *
 * Measured against `marketGateConfig()` with today's gate: admitted are
 * `runner`, `clean`, `stablePair`, `unverified`; rejected are `thin`
 * (`tvl`), `wash` (`volume`), `dead` (`volume`) and `micro` (`tvl`).
 *
 * `unverified` is built by omitting the metadata fields entirely (an explicit
 * `undefined` would violate `exactOptionalPropertyTypes`), so it exercises the
 * real "field absent" path the mapper produces.
 *
 * The point is that a test can say `universe.filter(p => p.address === DEAD)`
 * and know exactly which predicate should have rejected it, instead of
 * reverse-engineering a hand-rolled row. Other threads building E2E or replay
 * fixtures should extend this file rather than copy the rows.
 *
 * Bug classes this fixture exists to make catchable:
 *   - a gate whose rejection is invisible because the fixture row also failed
 *     an earlier predicate (masking the gate under test);
 *   - a diagnostic that reports a rejection bucket the universe never produced;
 *   - a band planner tested against a range that does not exist on chain.
 */
import type { DiscoveredPool } from "../../engine/services.js";
import type { MarketGateConfig } from "../../engine/market-gate.js";
import type { SettlementJobRecord } from "../../engine/types.js";

export const SOL_MINT = "So11111111111111111111111111111111111111112";
export const USDC_MINT = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
const USDT_MINT = "Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB";
const MEME_MINT = "MemeSynth111111111111111111111111111111111";

/** Deterministic address for a named universe row. */
function universeAddress(name: string): string {
  return `Synth${name.charAt(0).toUpperCase()}${name.slice(1).padEnd(38, "x")}`;
}

/** A pool row with every field the market gate reads set to a KNOWN-good value. */
export function discoveredPool(overrides: Partial<DiscoveredPool> = {}): DiscoveredPool {
  return {
    address: universeAddress("clean"),
    tvlUsd: 400_000,
    volume24hUsd: 200_000,
    fees24hUsd: 1_200,
    apr: 0.4,
    binStep: 20,
    tokenX: SOL_MINT,
    tokenY: USDC_MINT,
    tokenXSymbol: "SOL",
    tokenYSymbol: "USDC",
    tokenXVerified: true,
    tokenYVerified: true,
    tokenXFreezeDisabled: true,
    tokenYFreezeDisabled: true,
    tokenXHolders: 5_000_000,
    tokenYHolders: 5_000_000,
    createdAtMs: 1_700_000_000_000,
    ...overrides,
  };
}

function named(name: string, overrides: Partial<DiscoveredPool>): DiscoveredPool {
  return discoveredPool({ address: universeAddress(name), ...overrides });
}

/**
 * One row per admission predicate, each failing ONLY that predicate (except
 * `clean`, which passes all of them). Order is stable and documented so a test
 * can assert an exact admitted set.
 */
export function syntheticUniverse(): ReadonlyArray<DiscoveredPool> {
  return [
    named("clean", {}),
    // Only TVL is wrong: 40k is under every configured floor used here.
    named("thin", { tvlUsd: 40_000, volume24hUsd: 20_000, fees24hUsd: 120 }),
    // Turnover 9_000x: a wash trader cycling volume through a shallow pool.
    named("wash", { tvlUsd: 500_000, volume24hUsd: 4_500_000_000, fees24hUsd: 1_500 }),
    // Turnover 0.1%: a dead pool whose APR arithmetic is noise.
    named("dead", { tvlUsd: 500_000, volume24hUsd: 500, fees24hUsd: 1_500 }),
    // 4,000% APR on $20 of daily fees: the ratio-admits-nothing trap.
    named("micro", { tvlUsd: 60_000, volume24hUsd: 5_000, fees24hUsd: 20, apr: 40 }),
    // Both legs allowlisted stables: excluded only when the operator opts in.
    named("stablePair", {
      tokenX: USDC_MINT,
      tokenY: USDT_MINT,
      tokenXSymbol: "USDC",
      tokenYSymbol: "USDT",
    }),
    // No token-safety metadata: the gate must fail OPEN, not reject.
    named("unverified", {
      tokenX: MEME_MINT,
      tokenY: SOL_MINT,
      tokenXSymbol: "MEME",
      tokenYSymbol: "SOL",
    }),
    // A hot 30m printer: runner-preset admission inputs present, coarse bins.
    named("runner", {
      tokenX: MEME_MINT,
      tokenY: SOL_MINT,
      tokenXSymbol: "MEME",
      tokenYSymbol: "SOL",
      tvlUsd: 300_000,
      volume24hUsd: 900_000,
      fees24hUsd: 9_000,
      apr: 10.95,
      binStep: 100,
      feeYield1hPct: 1.4,
      volume1hUsd: 60_000,
      fees1hUsd: 4_200,
      feeYieldWindows: { "30m": 1.9, "1h": 1.4, "24h": 3.0 },
      volumeWindows: { "30m": 40_000, "1h": 60_000, "24h": 900_000 },
      feeWindowsUsd: { "30m": 2_800, "1h": 4_200, "24h": 9_000 },
      protocolFeeWindowsUsd: { "30m": 280, "1h": 420, "24h": 900 },
      baseFeePct: 1.25,
    }),
  ];
}

/** A gate config that admits exactly `clean` and `unverified` from the universe above. */
export function marketGateConfig(overrides: Partial<MarketGateConfig> = {}): MarketGateConfig {
  return {
    minTvlUsd: 100_000,
    minFeeApr: 25,
    minVolumeTurnover: 0.02,
    maxVolumeTurnover: 50,
    minHolders: 1_000,
    minPoolAgeHours: 0,
    minBinStep: 2,
    maxBinStep: 200,
    stablecoinMints: new Set([USDC_MINT, USDT_MINT]),
    ...overrides,
  };
}

/**
 * A pool with known bin geometry: active bin 0, 200 bins below and 200 above,
 * so a planner's offset arithmetic is checkable by hand.
 */
export const KNOWN_BIN_GEOMETRY = {
  activeBinId: 0,
  minBinId: -200,
  maxBinId: 200,
  binStep: 20,
  /** +1% price move = ~5 bins at binStep 20 (1 bin = 0.2%). */
  binsPerPercent: 5,
} as const;

/**
 * A settlement job set covering every status the queue writer must handle:
 * one pending, one retryable (with a past `nextRetryAt`), one confirmed, one
 * terminal failure, and one impact-chunked remainder that is not yet durable.
 */
export function settlementJobSet(
  overrides: {
    readonly positionId?: string;
    readonly poolAddress?: string;
    readonly nowMs?: number;
  } = {},
): ReadonlyArray<SettlementJobRecord> {
  const positionId = overrides.positionId ?? "synth-position-1";
  const poolAddress = overrides.poolAddress ?? universeAddress("clean");
  const nowMs = overrides.nowMs ?? 1_700_000_000_000;
  const base = {
    walletAddress: "SynthWallet1111111111111111111111111111111",
    expiresAt: nowMs + 3_600_000,
    error: null,
    createdAt: nowMs,
    updatedAt: nowMs,
    agentInstanceId: "synth-agent",
    positionId,
    poolAddress,
    tokenMint: MEME_MINT,
    destinationAsset: "SOL" as const,
  };
  return [
    {
      ...base,
      id: "job-queued",
      amountAtomic: "1000000",
      status: "pending",
      attempts: 0,
      nextRetryAt: null,
      txSignature: null,
      confirmedOutputAtomic: null,
      outputUsd: null,
      executionCostUsd: null,
      finalizedAt: null,
      realizedPnlUsd: null,
    },
    {
      ...base,
      id: "job-retrying",
      amountAtomic: "2000000",
      status: "retryable",
      attempts: 2,
      nextRetryAt: nowMs - 1_000,
      txSignature: null,
      confirmedOutputAtomic: null,
      outputUsd: null,
      executionCostUsd: null,
      finalizedAt: null,
      realizedPnlUsd: null,
    },
    {
      ...base,
      id: "job-confirmed",
      amountAtomic: "3000000",
      status: "confirmed",
      attempts: 1,
      nextRetryAt: null,
      txSignature: "synthSig1",
      confirmedOutputAtomic: "2900000",
      outputUsd: 0.29,
      executionCostUsd: 0.01,
      finalizedAt: null,
      realizedPnlUsd: null,
    },
    {
      ...base,
      id: "job-failed",
      amountAtomic: "4000000",
      status: "terminal",
      attempts: 3,
      nextRetryAt: null,
      txSignature: null,
      confirmedOutputAtomic: null,
      outputUsd: null,
      executionCostUsd: null,
      finalizedAt: null,
      realizedPnlUsd: null,
    },
    {
      ...base,
      id: "job-chunked",
      amountAtomic: "5000000",
      status: "confirmed",
      attempts: 1,
      nextRetryAt: null,
      txSignature: "synthSig2",
      confirmedOutputAtomic: "1200000",
      outputUsd: 0.12,
      executionCostUsd: 0.01,
      finalizedAt: null,
      realizedPnlUsd: null,
      chunkRemainderAtomic: "3800000",
    },
  ];
}
