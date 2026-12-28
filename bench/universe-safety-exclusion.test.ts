/** Issue #591: persisted universe safety exclusions — fingerprint, TTL, prune, and market-gate slot freeing. */
import { describe, it, expect } from "vitest";
import { gateAndRankMarketPoolsOracle } from "./market-gate-oracle-decisions.js";
import { resolveMarketScanConfig, type MarketGateConfig } from "../engine/market-gate.js";
import type { DiscoveredPool } from "../engine/services.js";
import {
  buildUniverseSafetyExclusion,
  isActiveUniverseSafetyExclusion,
  pruneUniverseSafetyExclusions,
  serializeUniverseSafetyExclusion,
  UNIVERSE_SAFETY_EXCLUSION_METADATA_PREFIX,
  universeSafetyExclusionRejectReason,
} from "../engine/universe-safety-exclusion.js";

/** Baseline market-gate thresholds for tests that vary one knob: mirrors the
 *  config parser's operator defaults, so a partial caller is explicit. */
const GATE_BASE = {
  marketScanMinTvlUsd: 50_000,
  marketScanMinTurnover: 0.02,
  marketScanMaxTurnover: 50,
  marketScanMinFeeApr: 100,
  marketScanMajorMinFeeApr: 200,
  marketScanMinHolders: 1000,
  marketScanMinPoolAgeHours: 24,
  marketScanMinBinStep: 2,
  marketScanMaxBinStep: 200,
  marketScanMaxPoolsPerPair: 2,
} as const;

const SOL = "So11111111111111111111111111111111111111112";
const USDC = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
const MEME = "Meme1111111111111111111111111111111111111111";
const NOW = 1_800_000_000_000;
const UNIVERSE_SAFETY_EXCLUSION_TTL_MS = 24 * 60 * 60 * 1000;

function parsePersisted(raw: string | null, poolAddress: string) {
  if (raw === null) return null;
  const key = `${UNIVERSE_SAFETY_EXCLUSION_METADATA_PREFIX}${poolAddress}`;
  const { active } = pruneUniverseSafetyExclusions(new Map([[key, raw]]), NOW);
  return active.get(poolAddress) ?? null;
}

function entry(overrides: Partial<Parameters<typeof buildUniverseSafetyExclusion>[0]> = {}) {
  const built = buildUniverseSafetyExclusion({
    poolAddress: "pool-a",
    tokenX: SOL,
    tokenY: MEME,
    kind: "token2022",
    reason: "[token2022-screen] LEG (Meme): permanent delegate extension present",
    allowTransferFeeTokens: false,
    nowMs: NOW,
    ...overrides,
  });
  expect(built).not.toBeNull();
  return built!;
}

describe("universe safety exclusion fingerprint + TTL", () => {
  it("is active only while unexpired and fingerprint-identical", () => {
    const e = entry();
    const current = { tokenX: SOL, tokenY: MEME, allowTransferFeeTokens: false };
    expect(isActiveUniverseSafetyExclusion(e, { ...current, nowMs: NOW })).toBe(true);
    expect(
      isActiveUniverseSafetyExclusion(e, {
        ...current,
        nowMs: NOW + UNIVERSE_SAFETY_EXCLUSION_TTL_MS - 1,
      }),
    ).toBe(true);
    // Expiry boundary: at expiresAtMs the entry is stale and re-screens.
    expect(
      isActiveUniverseSafetyExclusion(e, {
        ...current,
        nowMs: NOW + UNIVERSE_SAFETY_EXCLUSION_TTL_MS,
      }),
    ).toBe(false);
    // Config flip (transfer fees now allowed) must re-screen, not stay out.
    expect(
      isActiveUniverseSafetyExclusion(e, {
        tokenX: SOL,
        tokenY: MEME,
        allowTransferFeeTokens: true,
        nowMs: NOW,
      }),
    ).toBe(false);
    // Changed mints must re-screen.
    expect(
      isActiveUniverseSafetyExclusion(e, {
        tokenX: SOL,
        tokenY: USDC,
        allowTransferFeeTokens: false,
        nowMs: NOW,
      }),
    ).toBe(false);
    expect(isActiveUniverseSafetyExclusion(null, { ...current, nowMs: NOW })).toBe(false);
    expect(isActiveUniverseSafetyExclusion(undefined, { ...current, nowMs: NOW })).toBe(false);
  });

  it("binds mints + fee flag and defaults the TTL to 24h", () => {
    const e = entry();
    const flipped = entry({ allowTransferFeeTokens: true });
    expect(
      isActiveUniverseSafetyExclusion(e, {
        tokenX: SOL,
        tokenY: MEME,
        allowTransferFeeTokens: false,
        nowMs: NOW,
      }),
    ).toBe(true);
    expect(
      isActiveUniverseSafetyExclusion(flipped, {
        tokenX: SOL,
        tokenY: MEME,
        allowTransferFeeTokens: false,
        nowMs: NOW,
      }),
    ).toBe(false);
    expect(e.expiresAtMs).toBe(NOW + UNIVERSE_SAFETY_EXCLUSION_TTL_MS);
    expect(
      buildUniverseSafetyExclusion({
        poolAddress: "",
        tokenX: SOL,
        tokenY: MEME,
        kind: "token2022",
        reason: "x",
        allowTransferFeeTokens: false,
        nowMs: NOW,
      }),
    ).toBeNull();
    expect(
      buildUniverseSafetyExclusion({
        poolAddress: "p",
        tokenX: SOL,
        tokenY: MEME,
        kind: "token2022",
        reason: "x",
        allowTransferFeeTokens: false,
        nowMs: NOW,
        ttlMs: 0,
      }),
    ).toBeNull();
  });

  it("round-trips serialize/parse and rejects malformed or wrong-pool rows", () => {
    const e = entry();
    expect(parsePersisted(serializeUniverseSafetyExclusion(e), "pool-a")).toEqual(e);
    expect(parsePersisted(serializeUniverseSafetyExclusion(e), "pool-b")).toBeNull();
    expect(parsePersisted(null, "pool-a")).toBeNull();
    expect(parsePersisted("", "pool-a")).toBeNull();
    expect(parsePersisted("not-json", "pool-a")).toBeNull();
    expect(parsePersisted('{"poolAddress":"pool-a"}', "pool-a")).toBeNull();
    expect(parsePersisted(JSON.stringify({ ...e, kind: "mint-authority" }), "pool-a")).toBeNull();
    expect(
      parsePersisted(JSON.stringify({ ...e, expiresAtMs: e.recordedAtMs }), "pool-a"),
    ).toBeNull();
  });

  it("prunes expired/malformed rows and bounds the store size", () => {
    const live = entry({ poolAddress: "live" });
    const expired = entry({
      poolAddress: "expired",
      nowMs: NOW - UNIVERSE_SAFETY_EXCLUSION_TTL_MS - 1,
    });
    const rows = new Map<string, string>([
      [`${UNIVERSE_SAFETY_EXCLUSION_METADATA_PREFIX}live`, serializeUniverseSafetyExclusion(live)],
      [
        `${UNIVERSE_SAFETY_EXCLUSION_METADATA_PREFIX}expired`,
        serializeUniverseSafetyExclusion(expired),
      ],
      [`${UNIVERSE_SAFETY_EXCLUSION_METADATA_PREFIX}broken`, "{nope"],
    ]);
    const { active, staleKeys } = pruneUniverseSafetyExclusions(rows, NOW);
    expect([...active.keys()]).toEqual(["live"]);
    expect([...staleKeys].sort()).toEqual([
      `${UNIVERSE_SAFETY_EXCLUSION_METADATA_PREFIX}broken`,
      `${UNIVERSE_SAFETY_EXCLUSION_METADATA_PREFIX}expired`,
    ]);

    const many = new Map<string, string>();
    for (let i = 0; i < 5; i += 1) {
      const e = entry({ poolAddress: `p${i}`, nowMs: NOW + i * 1_000 });
      many.set(
        `${UNIVERSE_SAFETY_EXCLUSION_METADATA_PREFIX}p${i}`,
        serializeUniverseSafetyExclusion(e),
      );
    }
    const capped = pruneUniverseSafetyExclusions(many, NOW, 2);
    // Soonest-expiring rows drop first; the two latest expiries survive.
    expect([...capped.active.keys()].sort()).toEqual(["p3", "p4"]);
    expect(capped.staleKeys).toHaveLength(3);
  });
});

function makePool(overrides: Partial<DiscoveredPool> & { address: string }): DiscoveredPool {
  const { address, ...rest } = overrides;
  return {
    address,
    tvlUsd: 1_000_000,
    volume24hUsd: 500_000,
    fees24hUsd: 3_000,
    apr: 1.1,
    binStep: 20,
    tokenX: SOL,
    tokenY: MEME,
    tokenXSymbol: "SOL",
    tokenYSymbol: "MEME",
    tokenXVerified: true,
    tokenYVerified: true,
    tokenXFreezeDisabled: true,
    tokenYFreezeDisabled: true,
    tokenXHolders: 3_000_000,
    tokenYHolders: 2_000_000,
    ...rest,
  };
}

const baseConfig: MarketGateConfig = {
  minTvlUsd: 250_000,
  minFeeApr: 25,
  minVolumeTurnover: 0.02,
  maxVolumeTurnover: 50,
  minHolders: 1000,
  minPoolAgeHours: 0,
  minBinStep: 2,
  maxBinStep: 200,
  stablecoinMints: new Set([USDC]),
};

describe("market gate with persisted safety exclusions (#591)", () => {
  it("rejects an actively excluded pool before ranking so a safe pool takes the slot", () => {
    const excluded = makePool({ address: "pool-a", fees24hUsd: 9_000 });
    const safe = makePool({
      address: "pool-b",
      tokenY: "SafeMint11111111111111111111111111111111111",
      tokenYSymbol: "SAFE",
      fees24hUsd: 1_500,
      binStep: 25,
    });
    const exclusions = new Map([["pool-a", entry()]]);
    const result = gateAndRankMarketPoolsOracle([excluded, safe], {
      ...baseConfig,
      safetyExclusions: exclusions,
      safetyExclusionNowMs: NOW,
    });
    // Without the exclusion pool-a (higher APR) would rank first and consume
    // the top-K slot production actually scans.
    expect(result.ranked.map((r) => r.pool.address)).toEqual(["pool-b"]);
    expect(result.ranked[0]!.pool.address).toBe("pool-b");
    const rejection = result.rejected.find((r) => r.address === "pool-a");
    expect(rejection?.reason).toContain("[universe-safety-exclusion]");
    expect(rejection?.reason).toContain("permanent delegate");
  });

  it("leaves safe pools untouched when no exclusions are configured", () => {
    const result = gateAndRankMarketPoolsOracle([makePool({ address: "pool-a" })], baseConfig);
    expect(result.ranked.map((r) => r.pool.address)).toEqual(["pool-a"]);
    expect(result.rejected).toHaveLength(0);
  });

  it("re-admits the pool after expiry and after a transfer-fee config flip", () => {
    const pool = makePool({ address: "pool-a" });
    const exclusions = new Map([["pool-a", entry()]]);
    const expired = gateAndRankMarketPoolsOracle([pool], {
      ...baseConfig,
      safetyExclusions: exclusions,
      safetyExclusionNowMs: NOW + UNIVERSE_SAFETY_EXCLUSION_TTL_MS,
    });
    expect(expired.ranked.map((r) => r.pool.address)).toEqual(["pool-a"]);

    const flipped = gateAndRankMarketPoolsOracle([pool], {
      ...baseConfig,
      allowTransferFeeTokens: true,
      safetyExclusions: exclusions,
      safetyExclusionNowMs: NOW,
    });
    expect(flipped.ranked.map((r) => r.pool.address)).toEqual(["pool-a"]);
  });

  it("reject-reason helper is null for unknown pools and mint mismatches", () => {
    const exclusions = new Map([["pool-a", entry()]]);
    expect(
      universeSafetyExclusionRejectReason(
        { address: "pool-b", tokenX: SOL, tokenY: MEME },
        exclusions,
        { tokenX: SOL, tokenY: MEME, allowTransferFeeTokens: false, nowMs: NOW },
      ),
    ).toBeNull();
    expect(
      universeSafetyExclusionRejectReason(
        { address: "pool-a", tokenX: SOL, tokenY: USDC },
        exclusions,
        { tokenX: SOL, tokenY: USDC, allowTransferFeeTokens: false, nowMs: NOW },
      ),
    ).toBeNull();
    expect(
      universeSafetyExclusionRejectReason(
        { address: "pool-a", tokenX: SOL, tokenY: MEME },
        undefined,
        { tokenX: SOL, tokenY: MEME, allowTransferFeeTokens: false, nowMs: NOW },
      ),
    ).toBeNull();
  });

  it("threads ALLOW_TRANSFER_FEE_TOKENS through resolveMarketScanConfig", () => {
    expect(
      resolveMarketScanConfig({ ...GATE_BASE, allowTransferFeeTokens: true })
        .allowTransferFeeTokens,
    ).toBe(true);
    expect(
      resolveMarketScanConfig({ ...GATE_BASE, allowTransferFeeTokens: false })
        .allowTransferFeeTokens,
    ).toBe(false);
    expect(resolveMarketScanConfig({ ...GATE_BASE }).allowTransferFeeTokens).toBe(false);
  });
});
