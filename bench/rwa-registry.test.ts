/**
 * Issue #576 Slice 1 — RWA / tokenized-equity provenance classifier, curated
 * issuer/mint registry, narrow-Spot paper eligibility helper, and the
 * PAPER-ONLY `profiles/paper-rwa.toml` profile.
 *
 * Failure modes enumerated before the code:
 * - a ticker-only impersonator (`TSLA`/`NVDA`/`AAPL` on an unverified mint)
 *   must NEVER classify as `verified-rwa` (it is a `stock-lookalike`);
 * - the built-in registry must stay empty until canonical Solana mint
 *   addresses are verified in-repo (never fabricate base58 mints);
 * - a verified mint paired with a fake ticker leg must still carry the
 *   lookalike fact and fail the paper eligibility helper closed;
 * - modeled (`geckoterminal`) or fabricated (`heuristic`) or unknown stats
 *   must fail closed; only datapi-measured stats can qualify;
 * - missing/invalid timestamps and invalid threshold/buffer config fail
 *   closed; off-hours vs NYSE-hours, pre-close buffer, early close and
 *   holiday transitions follow `engine/market-hours.ts`;
 * - `profiles/paper-rwa.toml` must parse through the engine TOML loader,
 *   install with `prism config profile paper-rwa`, load into AppConfig with
 *   paper-only narrow-Spot RWA values, and refuse installation on a live box.
 */
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import { afterEach, describe, expect, it, vi } from "vitest";
import { runProfileInstall } from "../cli/lib/config-profile.js";
import { applyConfigTomlLayer, parseConfigTomlText } from "../engine/config-toml.js";
import { reloadConfigSnapshotStrict } from "../engine/config-service.js";
import { KNOWN_CONFIG_KEYS } from "../engine/config/fields.js";
import { SOL_MINT, USDC_MINT } from "../engine/constants.js";
import {
  RWA_BUILTIN_REGISTRY,
  classifyRwaPool,
  evaluateRwaPaperEligibility,
  parseRwaMintsAllowlist,
  type RwaAssetEntry,
  type RwaPoolInput,
  type RwaPoolStats,
  type RwaSessionPosture,
} from "../engine/rwa-registry.js";

const ROOT = join(import.meta.dirname, "..");

// Well-formed Solana base58 addresses lifted from the repo's captured fixture
// (`bench/fixtures/raydium.ts`) and deterministic text seeds below. NONE of
// these is declared a canonical RWA mint: the built-in registry stays empty.
const TEST_MINT_A = "RBLXDGRD64AtRamHMFVcjqne3Ar7NLWtFtYNtsrf1cE";
const TEST_MINT_B = "Pren1FvFX6J3E4kXhJuCiAD5aDmGEb7qJRncwA8Lkhw";

const OPEN_NOW = Date.UTC(2026, 0, 15, 15, 0); // Thu 10:00 EST (NYSE open)
const PRE_CLOSE_NOW = Date.UTC(2026, 0, 15, 20, 50); // Thu 15:50 EST (inside 15m buffer -> market closed)
const JUST_BEFORE_BUFFER_NOW = Date.UTC(2026, 0, 15, 20, 40); // Thu 15:40 EST (still open under 15m buffer)
const CLOSED_WEEKEND_NOW = Date.UTC(2026, 0, 17, 15, 0); // Sat 10:00 EST
const HOLIDAY_NOW = Date.UTC(2026, 10, 26, 15, 0); // Thanksgiving (NYSE closed)

function xstockEntry(mint: string, overrides: Partial<RwaAssetEntry> = {}): RwaAssetEntry {
  return {
    mint,
    symbol: "TSLAx",
    underlyingTicker: "TSLA",
    issuer: "backed-xstocks",
    assetClass: "equity",
    requiresUsEquityHours: true,
    ...overrides,
  };
}

function verifiedPoolInput(mint = TEST_MINT_A): RwaPoolInput {
  return {
    tokenXMint: mint,
    tokenYMint: USDC_MINT,
    tokenXSymbol: "TSLAx",
    tokenYSymbol: "USDC",
    rwaMints: new Set([mint]),
  };
}

function datapiStats(overrides: Partial<RwaPoolStats> = {}): RwaPoolStats {
  return { statsSource: "datapi", tvlUsd: 100_000, fees24hUsd: 5_000, ...overrides };
}

describe("RWA built-in registry and RWA_MINTS parsing", () => {
  it("keeps the built-in registry empty (no fabricated canonical mint addresses)", () => {
    expect(RWA_BUILTIN_REGISTRY).toEqual([]);
  });

  it("parses a comma-separated RWA_MINTS allowlist into valid keys and invalid entries", () => {
    const parsed = parseRwaMintsAllowlist(
      ` ${TEST_MINT_A} , not-a-key, ${TEST_MINT_A}, ${TEST_MINT_B} ,, `,
    );
    expect(parsed.mints).toEqual([TEST_MINT_A, TEST_MINT_B]);
    expect(parsed.invalid).toEqual(["not-a-key"]);
  });
});

describe("classifyRwaPool (mint provenance first, ticker imitation second)", () => {
  it("classifies an operator-allowlisted mint as verified-rwa (never ticker-only)", () => {
    const verdict = classifyRwaPool(verifiedPoolInput());
    expect(verdict.kind).toBe("verified-rwa");
    if (verdict.kind !== "verified-rwa") throw new Error("expected verified-rwa");
    expect(verdict.provenance).toBe("operator-allowlist");
    expect(verdict.matchedLegs).toEqual(["x"]);
    expect(verdict.matchedMints).toEqual([TEST_MINT_A]);
    expect(verdict.requiresUsEquityHours).toBe(true);
    expect(verdict.entries[0]).toMatchObject({
      mint: TEST_MINT_A,
      issuer: "operator",
      requiresUsEquityHours: true,
    });
  });

  it("classifies a registry-listed mint as verified-rwa with registry provenance", () => {
    const entry = xstockEntry(TEST_MINT_A);
    const verdict = classifyRwaPool({
      tokenXMint: SOL_MINT,
      tokenYMint: TEST_MINT_A,
      tokenXSymbol: "SOL",
      tokenYSymbol: "TSLAx",
      registry: [entry],
    });
    expect(verdict.kind).toBe("verified-rwa");
    if (verdict.kind !== "verified-rwa") throw new Error("expected verified-rwa");
    expect(verdict.provenance).toBe("registry");
    expect(verdict.matchedLegs).toEqual(["y"]);
    expect(verdict.entries).toEqual([entry]);
  });

  it("classifies a structured operator rwaAssets entry even without RWA_MINTS", () => {
    const entry = xstockEntry(TEST_MINT_B, {
      symbol: "NVDAx",
      underlyingTicker: "NVDA",
      assetClass: "equity",
    });
    const verdict = classifyRwaPool({
      tokenXMint: TEST_MINT_B,
      tokenYMint: USDC_MINT,
      tokenXSymbol: "NVDAx",
      tokenYSymbol: "USDC",
      rwaAssets: [entry],
    });
    expect(verdict.kind).toBe("verified-rwa");
    if (verdict.kind !== "verified-rwa") throw new Error("expected verified-rwa");
    expect(verdict.entries).toEqual([entry]);
  });

  it.each(["TSLA", "$TSLA", "TSLAx", "NVDA", "AAPL"])(
    "classifies unverified ticker %s as stock-lookalike, NEVER verified-rwa",
    (symbol) => {
      const verdict = classifyRwaPool({
        tokenXMint: TEST_MINT_A,
        tokenYMint: USDC_MINT,
        tokenXSymbol: symbol,
        tokenYSymbol: "USDC",
        rwaMints: new Set(),
      });
      expect(verdict.kind).toBe("stock-lookalike");
      if (verdict.kind !== "stock-lookalike") throw new Error("expected stock-lookalike");
      expect(verdict.provenance).toBe("none");
      expect(verdict.lookalikeLeg).toBe("x");
      expect(verdict.lookalikeSymbol).toBe(symbol.toUpperCase().replace(/^\$/, ""));
      expect(verdict.matchedTicker).not.toBeNull();
    },
  );

  it("never lets a ticker match grant provenance when mint is missing", () => {
    const verdict = classifyRwaPool({
      tokenXMint: null,
      tokenYMint: undefined,
      tokenXSymbol: "TSLA",
      tokenYSymbol: "NVDA",
      rwaMints: new Set([TEST_MINT_A]),
    });
    expect(verdict.kind).toBe("stock-lookalike");
  });

  it("classifies ordinary crypto pairs as non-rwa", () => {
    const verdict = classifyRwaPool({
      tokenXMint: SOL_MINT,
      tokenYMint: USDC_MINT,
      tokenXSymbol: "SOL",
      tokenYSymbol: "USDC",
      rwaMints: new Set([TEST_MINT_A]),
    });
    expect(verdict).toEqual({ kind: "non-rwa", provenance: "none" });
  });

  it("keeps a verified mint paired with a fake ticker leg both facts", () => {
    const verdict = classifyRwaPool({
      tokenXMint: TEST_MINT_A,
      tokenYMint: TEST_MINT_B,
      tokenXSymbol: "NVDAx",
      tokenYSymbol: "SPY",
      registry: [xstockEntry(TEST_MINT_A, { symbol: "NVDAx", underlyingTicker: "NVDA" })],
    });
    expect(verdict.kind).toBe("verified-rwa");
    if (verdict.kind !== "verified-rwa") throw new Error("expected verified-rwa");
    expect(verdict.lookalikeLeg).toBe("y");
    expect(verdict.lookalikeSymbol).toBe("SPY");
  });

  it("marks requiresUsEquityHours false when every matched entry is 24/7", () => {
    const entry = xstockEntry(TEST_MINT_A, {
      issuer: "ondo",
      assetClass: "treasury",
      requiresUsEquityHours: false,
    });
    const verdict = classifyRwaPool({
      tokenXMint: TEST_MINT_A,
      tokenYMint: USDC_MINT,
      tokenXSymbol: "OUSG",
      tokenYSymbol: "USDC",
      registry: [entry],
    });
    expect(verdict.kind).toBe("verified-rwa");
    if (verdict.kind !== "verified-rwa") throw new Error("expected verified-rwa");
    expect(verdict.requiresUsEquityHours).toBe(false);
  });

  it("fails closed when requiresUsEquityHours is omitted or non-boolean", () => {
    for (const value of [undefined, null, "false", 0]) {
      // SAFETY: simulates an operator-supplied JSON/TOML entry whose runtime field shape is untrusted.
      const entry = JSON.parse(
        JSON.stringify({ ...xstockEntry(TEST_MINT_A), requiresUsEquityHours: value }),
      ) as RwaAssetEntry;
      const verdict = classifyRwaPool({
        tokenXMint: TEST_MINT_A,
        tokenYMint: USDC_MINT,
        tokenXSymbol: "TSLAx",
        tokenYSymbol: "USDC",
        rwaAssets: [entry],
      });
      expect(verdict.kind, String(value)).toBe("verified-rwa");
      if (verdict.kind !== "verified-rwa") throw new Error("expected verified-rwa");
      expect(verdict.requiresUsEquityHours, String(value)).toBe(true);
    }
  });

  it("requires US-equity hours when matched entries mix true and false", () => {
    const verdict = classifyRwaPool({
      tokenXMint: TEST_MINT_A,
      tokenYMint: TEST_MINT_B,
      tokenXSymbol: "TSLAx",
      tokenYSymbol: "OUSG",
      rwaAssets: [
        xstockEntry(TEST_MINT_A, { requiresUsEquityHours: true }),
        xstockEntry(TEST_MINT_B, {
          symbol: "OUSG",
          underlyingTicker: "OUSG",
          issuer: "ondo",
          assetClass: "treasury",
          requiresUsEquityHours: false,
        }),
      ],
    });
    expect(verdict.kind).toBe("verified-rwa");
    if (verdict.kind !== "verified-rwa") throw new Error("expected verified-rwa");
    expect(verdict.requiresUsEquityHours).toBe(true);
  });

  it("never matches malformed structured or pool-leg mints", () => {
    const invalidEntry = xstockEntry("not-a-valid-mint");
    for (const entries of [{ rwaAssets: [invalidEntry] }, { registry: [invalidEntry] }] as const) {
      const verdict = classifyRwaPool({
        tokenXMint: "not-a-valid-mint",
        tokenYMint: USDC_MINT,
        tokenXSymbol: "TSLAx",
        tokenYSymbol: "USDC",
        ...entries,
      });
      expect(verdict.kind).toBe("stock-lookalike");
    }
  });

  it("uses the same normalized mint for provenance and lookalike classification", () => {
    const verdict = classifyRwaPool({
      tokenXMint: ` ${TEST_MINT_A} `,
      tokenYMint: USDC_MINT,
      tokenXSymbol: "TSLAx",
      tokenYSymbol: "USDC",
      rwaMints: new Set([TEST_MINT_A]),
    });
    expect(verdict.kind).toBe("verified-rwa");
    if (verdict.kind !== "verified-rwa") throw new Error("expected verified-rwa");
    expect(verdict.lookalikeLeg).toBeNull();
  });
});

describe("evaluateRwaPaperEligibility (narrow-Spot paper lane thesis)", () => {
  it("accepts a verified RWA pool off-hours with datapi-measured stats", () => {
    const verdict = evaluateRwaPaperEligibility({
      pool: verifiedPoolInput(),
      stats: datapiStats(),
      nowMs: CLOSED_WEEKEND_NOW,
    });
    expect(verdict.eligible).toBe(true);
    expect(verdict.reason).toBe("eligible");
    expect(verdict.feeAprPct).toBeCloseTo((5_000 * 365 * 100) / 100_000, 6);
  });

  it("rejects the off-hours thesis during NYSE market hours and before the pre-close buffer", () => {
    for (const nowMs of [OPEN_NOW, JUST_BEFORE_BUFFER_NOW]) {
      const verdict = evaluateRwaPaperEligibility({
        pool: verifiedPoolInput(),
        stats: datapiStats(),
        nowMs,
      });
      expect(verdict.eligible, new Date(nowMs).toISOString()).toBe(false);
      expect(verdict.reason).toBe("market-hours-open");
    }
    // On an NYSE holiday / weekend the session is closed: the off-hours-only
    // thesis admits the quiet market while market-hours-only rejects it.
    for (const nowMs of [HOLIDAY_NOW, CLOSED_WEEKEND_NOW]) {
      expect(
        evaluateRwaPaperEligibility({ pool: verifiedPoolInput(), stats: datapiStats(), nowMs })
          .eligible,
        new Date(nowMs).toISOString(),
      ).toBe(true);
    }
    expect(
      evaluateRwaPaperEligibility({
        pool: verifiedPoolInput(),
        stats: datapiStats(),
        nowMs: HOLIDAY_NOW,
        sessionPosture: "market-hours-only",
      }).reason,
    ).toBe("market-hours-closed");
    // At 15:50 EST (inside the 15m buffer) the session is closed by the
    // market-hours guard, so off-hours-only admits it while market-hours-only
    // rejects it; a 0-minute buffer treats 15:50 EST as still open.
    const bufferedOffHours = evaluateRwaPaperEligibility({
      pool: verifiedPoolInput(),
      stats: datapiStats(),
      nowMs: PRE_CLOSE_NOW,
    });
    expect(bufferedOffHours.eligible).toBe(true);
    const bufferedMarketOnly = evaluateRwaPaperEligibility({
      pool: verifiedPoolInput(),
      stats: datapiStats(),
      nowMs: PRE_CLOSE_NOW,
      sessionPosture: "market-hours-only",
    });
    expect(bufferedMarketOnly.reason).toBe("market-hours-closed");
    const noBuffer = evaluateRwaPaperEligibility({
      pool: verifiedPoolInput(),
      stats: datapiStats(),
      nowMs: PRE_CLOSE_NOW,
      preCloseBufferMinutes: 0,
    });
    expect(noBuffer.reason).toBe("market-hours-open");
  });

  it("respects market-hours-only and always session postures", () => {
    const marketOnlyOpen = evaluateRwaPaperEligibility({
      pool: verifiedPoolInput(),
      stats: datapiStats(),
      nowMs: OPEN_NOW,
      sessionPosture: "market-hours-only",
    });
    expect(marketOnlyOpen.eligible).toBe(true);
    const marketOnlyClosed = evaluateRwaPaperEligibility({
      pool: verifiedPoolInput(),
      stats: datapiStats(),
      nowMs: CLOSED_WEEKEND_NOW,
      sessionPosture: "market-hours-only",
    });
    expect(marketOnlyClosed.reason).toBe("market-hours-closed");
    const alwaysClosed = evaluateRwaPaperEligibility({
      pool: verifiedPoolInput(),
      stats: datapiStats(),
      nowMs: CLOSED_WEEKEND_NOW,
      sessionPosture: "always",
    });
    expect(alwaysClosed.eligible).toBe(true);
  });

  it("allows a 24/7 asset (requiresUsEquityHours=false) regardless of session", () => {
    const pool: RwaPoolInput = {
      tokenXMint: TEST_MINT_A,
      tokenYMint: USDC_MINT,
      tokenXSymbol: "OUSG",
      tokenYSymbol: "USDC",
      rwaAssets: [
        xstockEntry(TEST_MINT_A, {
          symbol: "OUSG",
          underlyingTicker: "OUSG",
          issuer: "ondo",
          assetClass: "treasury",
          requiresUsEquityHours: false,
        }),
      ],
    };
    for (const nowMs of [OPEN_NOW, CLOSED_WEEKEND_NOW]) {
      expect(evaluateRwaPaperEligibility({ pool, stats: datapiStats(), nowMs }).eligible).toBe(
        true,
      );
    }
    // Even an invalid timestamp still fails closed.
    expect(
      evaluateRwaPaperEligibility({ pool, stats: datapiStats(), nowMs: Number.NaN }).reason,
    ).toBe("invalid-timestamp");
    // A corrupt runtime posture fails closed even for a 24/7 asset.
    // SAFETY: simulates a corrupt runtime posture string that bypasses the TS union.
    const corruptPosture = JSON.parse(JSON.stringify("weekend-only")) as RwaSessionPosture;
    const badPosture = evaluateRwaPaperEligibility({
      pool,
      stats: datapiStats(),
      nowMs: CLOSED_WEEKEND_NOW,
      sessionPosture: corruptPosture,
    });
    expect(badPosture.eligible).toBe(false);
    expect(badPosture.reason).toBe("invalid-session-config");
  });

  it("fails closed with US-equity hours when requiresUsEquityHours is missing from structured input", () => {
    // SAFETY: simulates an operator-supplied JSON/TOML entry with the field omitted.
    const entry = JSON.parse(
      JSON.stringify({ ...xstockEntry(TEST_MINT_A), requiresUsEquityHours: undefined }),
    ) as RwaAssetEntry;
    const pool: RwaPoolInput = {
      tokenXMint: TEST_MINT_A,
      tokenYMint: USDC_MINT,
      tokenXSymbol: "TSLAx",
      tokenYSymbol: "USDC",
      rwaAssets: [entry],
    };
    const open = evaluateRwaPaperEligibility({
      pool,
      stats: datapiStats(),
      nowMs: OPEN_NOW,
    });
    expect(open.eligible).toBe(false);
    expect(open.reason).toBe("market-hours-open");
    const closed = evaluateRwaPaperEligibility({
      pool,
      stats: datapiStats(),
      nowMs: CLOSED_WEEKEND_NOW,
    });
    expect(closed.eligible).toBe(true);
  });

  it("always rejects stock-lookalike and non-rwa pools", () => {
    const lookalike = evaluateRwaPaperEligibility({
      pool: {
        tokenXMint: TEST_MINT_A,
        tokenYMint: USDC_MINT,
        tokenXSymbol: "TSLA",
        tokenYSymbol: "USDC",
      },
      stats: datapiStats(),
      nowMs: CLOSED_WEEKEND_NOW,
    });
    expect(lookalike.eligible).toBe(false);
    expect(lookalike.reason).toBe("stock-lookalike");
    const nonRwa = evaluateRwaPaperEligibility({
      pool: {
        tokenXMint: SOL_MINT,
        tokenYMint: USDC_MINT,
        tokenXSymbol: "SOL",
        tokenYSymbol: "USDC",
      },
      stats: datapiStats(),
      nowMs: CLOSED_WEEKEND_NOW,
    });
    expect(nonRwa.eligible).toBe(false);
    expect(nonRwa.reason).toBe("non-rwa-pool");
  });

  it("rejects a verified mint paired with a lookalike leg", () => {
    const verdict = evaluateRwaPaperEligibility({
      pool: {
        tokenXMint: TEST_MINT_A,
        tokenYMint: TEST_MINT_B,
        tokenXSymbol: "NVDAx",
        tokenYSymbol: "SPY",
        rwaMints: new Set([TEST_MINT_A]),
      },
      stats: datapiStats(),
      nowMs: CLOSED_WEEKEND_NOW,
    });
    expect(verdict.eligible).toBe(false);
    expect(verdict.reason).toBe("lookalike-leg");
  });

  it("fails closed on modeled/heuristic/unknown stats and invalid stat values", () => {
    for (const statsSource of ["geckoterminal", "heuristic", "unknown", undefined] as const) {
      const verdict = evaluateRwaPaperEligibility({
        pool: verifiedPoolInput(),
        stats: { statsSource, tvlUsd: 100_000, fees24hUsd: 5_000 },
        nowMs: CLOSED_WEEKEND_NOW,
      });
      expect(verdict.eligible, String(statsSource)).toBe(false);
      expect(verdict.reason).toBe("unmeasured-stats");
    }
    for (const stats of [
      datapiStats({ tvlUsd: 0 }),
      datapiStats({ tvlUsd: Number.NaN }),
      datapiStats({ fees24hUsd: -1 }),
      datapiStats({ fees24hUsd: Number.POSITIVE_INFINITY }),
      datapiStats({ tvlUsd: undefined }),
    ]) {
      const verdict = evaluateRwaPaperEligibility({
        pool: verifiedPoolInput(),
        stats,
        nowMs: CLOSED_WEEKEND_NOW,
      });
      expect(verdict.eligible).toBe(false);
      expect(verdict.reason).toBe("invalid-stats");
    }
  });

  it("enforces TVL and fee-APR floors plus threshold validation", () => {
    const lowTvl = evaluateRwaPaperEligibility({
      pool: verifiedPoolInput(),
      stats: datapiStats({ tvlUsd: 49_999 }),
      nowMs: CLOSED_WEEKEND_NOW,
    });
    expect(lowTvl.reason).toBe("tvl-below-floor");
    const lowApr = evaluateRwaPaperEligibility({
      pool: verifiedPoolInput(),
      stats: datapiStats({ tvlUsd: 1_000_000, fees24hUsd: 100 }),
      nowMs: CLOSED_WEEKEND_NOW,
    });
    expect(lowApr.reason).toBe("fee-apr-below-floor");
    const invalidThresholds = evaluateRwaPaperEligibility({
      pool: verifiedPoolInput(),
      stats: datapiStats(),
      nowMs: CLOSED_WEEKEND_NOW,
      minTvlUsd: 0,
    });
    expect(invalidThresholds.reason).toBe("invalid-thresholds");
  });

  it("fails closed on missing/invalid timestamps and invalid pre-close buffers", () => {
    for (const nowMs of [undefined, null, Number.NaN, Number.POSITIVE_INFINITY]) {
      const verdict = evaluateRwaPaperEligibility({
        pool: verifiedPoolInput(),
        stats: datapiStats(),
        nowMs,
      });
      expect(verdict.eligible).toBe(false);
      expect(verdict.reason).toBe("invalid-timestamp");
    }
    for (const preCloseBufferMinutes of [-1, 241, Number.NaN]) {
      const verdict = evaluateRwaPaperEligibility({
        pool: verifiedPoolInput(),
        stats: datapiStats(),
        nowMs: CLOSED_WEEKEND_NOW,
        preCloseBufferMinutes,
      });
      expect(verdict.eligible).toBe(false);
      expect(verdict.reason).toBe("invalid-session-config");
    }
  });
});

describe("profiles/paper-rwa.toml (paper-only narrow-Spot RWA profile)", () => {
  const tempDirs: string[] = [];
  afterEach(() => {
    vi.unstubAllEnvs();
    for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  function profileText(): string {
    return readFileSync(join(ROOT, "profiles/paper-rwa.toml"), "utf8");
  }

  it("parses through the engine TOML loader with only known config keys", () => {
    const text = profileText();
    const layer = parseConfigTomlText(text);
    expect(layer.parseError).toBeNull();
    expect(layer.values.size).toBeGreaterThan(10);
    expect(layer.values.get("PAPER_TRADING")).toBe("true");
    expect(layer.values.get("RWA_MARKET_HOURS_GUARD_ENABLED")).toBe("true");
    expect(layer.values.get("BLOCK_STOCK_LOOKALIKES")).toBe("true");
    expect(layer.values.get("ENTRY_STRATEGY_TYPE")).toBe("spot");
    expect(layer.values.get("ENTRY_RANGE_HALF_WIDTH_BINS")).toBe("10");
    expect(layer.values.get("VOLATILITY_ADAPTIVE_RANGES")).toBe("false");
    // No guessed/fabricated mint address may be shipped in the profile.
    expect(layer.values.has("RWA_MINTS")).toBe(false);
    for (const key of layer.values.keys()) {
      expect(KNOWN_CONFIG_KEYS, key).toContain(key);
    }
  });

  it("loads into AppConfig with paper-only narrow-Spot RWA settings", async () => {
    const layer = parseConfigTomlText(profileText());
    expect(layer.parseError).toBeNull();
    const env: Record<string, string | undefined> = {};
    expect(applyConfigTomlLayer(layer.values, env)).toEqual([...layer.values.keys()].sort());
    const config = await Effect.runPromise(
      reloadConfigSnapshotStrict(env).pipe(
        Effect.provideService(
          ConfigProvider.ConfigProvider,
          ConfigProvider.fromEnvRecord(env, { preserveEmptyStrings: true }),
        ),
      ),
    );
    expect(config.paperTrading).toBe(true);
    expect(config.rwaMarketHoursGuardEnabled).toBe(true);
    expect(config.rwaPreCloseBufferMinutes).toBe(15);
    expect(config.blockStockLookalikes).toBe(true);
    expect(config.entryStrategyType).toBe("spot");
    expect(config.entryRangeHalfWidthBins).toBe(10);
    expect(config.volatilityAdaptiveRanges).toBe(false);
    expect(config.stopLossPct).toBe(0.1);
    expect(config.maxPositionLossPct).toBe(0.2);
    expect(config.autoCompoundFees).toBe(false);
    expect(config.maxOpenPositions).toBe(3);
    expect(config.maxPerPoolAllocationPct).toBe(0.25);
  });

  it("installs by bare name onto a fresh paper profile and refuses a live box", () => {
    vi.stubEnv("PAPER_TRADING", undefined);
    const configDir = mkdtempSync(join(tmpdir(), "prism-paper-rwa-"));
    tempDirs.push(configDir);
    const envPath = join(configDir, ".env");
    const installed = runProfileInstall("paper-rwa", { configDir, envPath, cwd: ROOT });
    expect(installed.ok, installed.messages.join("\n")).toBe(true);
    expect(installed.resolvedPath).toContain(join("profiles", "paper-rwa.toml"));

    const liveDir = mkdtempSync(join(tmpdir(), "prism-paper-rwa-live-"));
    tempDirs.push(liveDir);
    const liveEnvPath = join(liveDir, ".env");
    // A .env pin to live must refuse the paper-* profile by filename.
    writeFileSync(liveEnvPath, "PAPER_TRADING=false\n", { mode: 0o600 });
    const liveRefused = runProfileInstall("paper-rwa", {
      configDir: liveDir,
      envPath: liveEnvPath,
      cwd: ROOT,
    });
    expect(liveRefused.ok).toBe(false);
    expect(liveRefused.messages.join("\n")).toContain("Refusing to install paper profile");
  });
});
