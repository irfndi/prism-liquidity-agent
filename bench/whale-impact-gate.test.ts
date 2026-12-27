import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as Effect from "effect/Effect";
import {
  ConfigLive,
  ConfigService,
  classifyConfigKeyForMigration,
  clearConfigWarnings,
} from "../engine/config-service.js";
import { isEnvOnlyConfigKey, isSecretConfigKey } from "../engine/config/fields.js";
import { findDbConfigSpec } from "../engine/db-config.js";
import {
  evaluateHolderClusterGate,
  holderClusterGateConfig,
  type HolderClusterConfigSource,
  type HolderClusterPoolFacts,
} from "../engine/cycle/holder-cluster-gate.js";
import { clearRugCheckReportCache } from "../engine/rugcheck-service.js";
import { SOL_MINT } from "../engine/market-gate.js";
import {
  MAX_SINGLE_HOLDER_DUMP_IMPACT_PCT_DEFAULT,
  MAX_SINGLE_HOLDER_DUMP_IMPACT_PCT_MAX,
  computeSingleBlockDumpImpact,
  evaluateWhalePoolImpact,
} from "../engine/whale-impact-gate.js";

const MEME_MINT = "MemeToken111111111111111111111111111111111111";
const TOKEN2_MINT = "TokenTwo1111111111111111111111111111111111111";

async function loadConfig() {
  return Effect.runPromise(
    Effect.provide(
      Effect.gen(function* () {
        return yield* ConfigService;
      }),
      ConfigLive,
      { local: true },
    ),
  );
}

interface RugCheckFixture {
  mint: string;
  score_normalised: number;
  rugged: boolean;
  token: { mintAuthority: string | null; freezeAuthority: string | null };
  tokenMeta: { mutable: boolean };
  totalHolders: number;
  topHolders: Array<{ address: string; owner: string; pct: number; insider: boolean }>;
  risks: Array<{ name: string; value: string | null; description: string | null; level: string }>;
  totalLPProviders: number;
  singleOwnerPct?: number | null;
  insiderPct?: number | null;
}

function baseRugCheckReport(): RugCheckFixture {
  return {
    mint: MEME_MINT,
    score_normalised: 5,
    rugged: false,
    token: { mintAuthority: null, freezeAuthority: null },
    tokenMeta: { mutable: false },
    totalHolders: 1_000,
    topHolders: [
      { address: "a", owner: "a", pct: 10, insider: false },
      { address: "b", owner: "b", pct: 5, insider: false },
    ],
    risks: [],
    totalLPProviders: 50,
    singleOwnerPct: null,
    insiderPct: null,
  };
}

function report(overrides: Partial<RugCheckFixture> = {}): RugCheckFixture {
  return { ...baseRugCheckReport(), ...overrides };
}

/** Pool fixture: SOL/meme, $40k TVL (p = 0.02 against a $1M mcap). */
function gatePool(overrides: Partial<HolderClusterPoolFacts> = {}): HolderClusterPoolFacts {
  return {
    tokenX: SOL_MINT,
    tokenY: MEME_MINT,
    tokenXSymbol: "SOL",
    tokenYSymbol: "MEME",
    tvlUsd: 40_000,
    ...overrides,
  };
}

function gateConfig(overrides: HolderClusterConfigSource = {}) {
  return holderClusterGateConfig({
    holderClusterScreeningEnabled: true,
    holderClusterMaxTop10Pct: 60,
    holderClusterMaxInsiderPct: 20,
    holderClusterMaxSingleOwnerPct: 15,
    holderClusterMinLpProviders: 8,
    holderClusterTicketTvlPct: 0.02,
    ...overrides,
  });
}

beforeEach(() => {
  clearConfigWarnings();
  clearRugCheckReportCache();
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("computeSingleBlockDumpImpact (closed form)", () => {
  it("s = p: a holder at exactly the pool supply share drops price 75%", () => {
    // p = (200k / 2) / 1M = 10%; s = 10% → r = 1 → 1 - 1/4 = 0.75.
    const metrics = computeSingleBlockDumpImpact({
      holderSharePct: 10,
      poolTvlUsd: 200_000,
      tokenMarketCapUsd: 1_000_000,
    });
    expect(metrics).not.toBeNull();
    expect(metrics?.poolSupplySharePct).toBeCloseTo(10, 10);
    expect(metrics?.sellToPoolRatio).toBeCloseTo(1, 10);
    expect(metrics?.priceDropPct).toBeCloseTo(0.75, 10);
  });

  it("thin pool: 10% holder into a 2% pool supply share drops ~97.2%", () => {
    const metrics = computeSingleBlockDumpImpact({
      holderSharePct: 10,
      poolTvlUsd: 40_000,
      tokenMarketCapUsd: 1_000_000,
    });
    expect(metrics?.poolSupplySharePct).toBeCloseTo(2, 10);
    expect(metrics?.sellToPoolRatio).toBeCloseTo(5, 10);
    expect(metrics?.priceDropPct).toBeCloseTo(0.9722, 4);
  });

  it("matches the Dec 25 largest-seller measurement (15.2% at a 31% pool share ≈ 55%)", () => {
    const metrics = computeSingleBlockDumpImpact({
      holderSharePct: 15.2,
      // p = (620k / 2) / 1M = 31%.
      poolTvlUsd: 620_000,
      tokenMarketCapUsd: 1_000_000,
    });
    expect(metrics?.poolSupplySharePct).toBeCloseTo(31, 10);
    expect(metrics?.sellToPoolRatio).toBeCloseTo(0.49032, 4);
    expect(metrics?.priceDropPct).toBeCloseTo(0.55, 2);
  });

  it("clamps a pool share above 100% to the whole supply", () => {
    const metrics = computeSingleBlockDumpImpact({
      holderSharePct: 100,
      poolTvlUsd: 10_000_000,
      tokenMarketCapUsd: 1_000_000,
    });
    expect(metrics?.poolSupplySharePct).toBe(100);
    expect(metrics?.sellToPoolRatio).toBe(1);
    expect(metrics?.priceDropPct).toBeCloseTo(0.75, 10);
  });

  it("fails open (null) on missing, non-finite or non-positive inputs", () => {
    const valid = { holderSharePct: 10, poolTvlUsd: 40_000, tokenMarketCapUsd: 1_000_000 };
    expect(computeSingleBlockDumpImpact({ ...valid, holderSharePct: 0 })).toBeNull();
    expect(computeSingleBlockDumpImpact({ ...valid, holderSharePct: -1 })).toBeNull();
    expect(computeSingleBlockDumpImpact({ ...valid, holderSharePct: Number.NaN })).toBeNull();
    expect(computeSingleBlockDumpImpact({ ...valid, holderSharePct: null })).toBeNull();
    expect(computeSingleBlockDumpImpact({ ...valid, poolTvlUsd: 0 })).toBeNull();
    expect(computeSingleBlockDumpImpact({ ...valid, poolTvlUsd: undefined })).toBeNull();
    expect(
      computeSingleBlockDumpImpact({ ...valid, tokenMarketCapUsd: Number.POSITIVE_INFINITY }),
    ).toBeNull();
    expect(computeSingleBlockDumpImpact({ ...valid, tokenMarketCapUsd: null })).toBeNull();
  });
});

describe("evaluateWhalePoolImpact", () => {
  it("keeps computed metrics while disabled (threshold 0 / non-finite)", () => {
    const input = {
      singleOwnerPct: 10,
      insiderPct: 5,
      poolTvlUsd: 40_000,
      tokenMarketCapUsd: 1_000_000,
    };
    const disabled = evaluateWhalePoolImpact({ ...input, maxDumpImpactPct: 0 });
    expect(disabled.allowed).toBe(true);
    expect(disabled.trigger).toBeNull();
    expect(disabled.reasoning).toBe("disabled");
    expect(disabled.metrics?.priceDropPct).toBeCloseTo(0.9722, 4);

    const nonFinite = evaluateWhalePoolImpact({ ...input, maxDumpImpactPct: Number.NaN });
    expect(nonFinite.allowed).toBe(true);
    expect(nonFinite.metrics?.priceDropPct).toBeCloseTo(0.9722, 4);
  });

  it("blocks a single-owner dump above the limit with [whale-dump-impact] reasoning", () => {
    const verdict = evaluateWhalePoolImpact({
      singleOwnerPct: 10,
      insiderPct: null,
      poolTvlUsd: 40_000,
      tokenMarketCapUsd: 1_000_000,
      maxDumpImpactPct: 0.9,
    });
    expect(verdict.allowed).toBe(false);
    expect(verdict.trigger).toBe("single-owner");
    expect(verdict.reasoning).toContain("[whale-dump-impact]");
    expect(verdict.metrics?.priceDropPct).toBeCloseTo(0.9722, 4);
  });

  it("blocks the insider cluster when it is the worse concentration", () => {
    const verdict = evaluateWhalePoolImpact({
      singleOwnerPct: 5,
      insiderPct: 30,
      poolTvlUsd: 40_000,
      tokenMarketCapUsd: 1_000_000,
      maxDumpImpactPct: 0.9,
    });
    expect(verdict.allowed).toBe(false);
    expect(verdict.trigger).toBe("insider-cluster");
    expect(verdict.holderSharePct).toBe(30);
  });

  it("evaluates the worse of single-owner and insider shares", () => {
    const verdict = evaluateWhalePoolImpact({
      singleOwnerPct: 20,
      insiderPct: 5,
      poolTvlUsd: 40_000,
      tokenMarketCapUsd: 1_000_000,
      maxDumpImpactPct: 0.9,
    });
    expect(verdict.trigger).toBe("single-owner");
    expect(verdict.holderSharePct).toBe(20);
  });

  it("uses a strict greater-than comparison at the limit", () => {
    // Exactly 0.75 at s = p; 0.75 is allowed, anything below blocks.
    const base = {
      singleOwnerPct: 10,
      poolTvlUsd: 200_000,
      tokenMarketCapUsd: 1_000_000,
    };
    expect(evaluateWhalePoolImpact({ ...base, maxDumpImpactPct: 0.75 }).allowed).toBe(true);
    expect(evaluateWhalePoolImpact({ ...base, maxDumpImpactPct: 0.74 }).allowed).toBe(false);
  });

  it("allows within the limit while still returning metrics", () => {
    const verdict = evaluateWhalePoolImpact({
      singleOwnerPct: 5,
      poolTvlUsd: 1_000_000,
      tokenMarketCapUsd: 1_000_000,
      maxDumpImpactPct: 0.5,
    });
    expect(verdict.allowed).toBe(true);
    expect(verdict.metrics?.priceDropPct).toBeCloseTo(0.1736, 4);
  });

  it("fails open when market cap or holder facts are unknown", () => {
    const noMcap = evaluateWhalePoolImpact({
      singleOwnerPct: 10,
      poolTvlUsd: 40_000,
      tokenMarketCapUsd: null,
      maxDumpImpactPct: 0.5,
    });
    expect(noMcap.allowed).toBe(true);
    expect(noMcap.metrics).toBeNull();

    const noShares = evaluateWhalePoolImpact({
      singleOwnerPct: null,
      insiderPct: null,
      poolTvlUsd: 40_000,
      tokenMarketCapUsd: 1_000_000,
      maxDumpImpactPct: 0.5,
    });
    expect(noShares.allowed).toBe(true);
    expect(noShares.metrics).toBeNull();
  });
});

describe("holder-cluster gate + whale dump impact", () => {
  it("defaults to 0 (disabled) and leaves the verdict byte-identical", async () => {
    expect(MAX_SINGLE_HOLDER_DUMP_IMPACT_PCT_DEFAULT).toBe(0);
    expect(holderClusterGateConfig({}).maxSingleHolderDumpImpactPct).toBe(0);

    const fetchImpl = async () => Response.json(report());
    const baseline = await evaluateHolderClusterGate({
      config: gateConfig(),
      pool: gatePool({ marketCapUsd: null }),
      stablecoinMints: new Set<string>(),
      ticketUsd: 200,
      fetchImpl,
    });
    const explicitOff = await evaluateHolderClusterGate({
      config: gateConfig({ maxSingleHolderDumpImpactPct: 0 }),
      pool: gatePool({ marketCapUsd: 1_000_000 }),
      stablecoinMints: new Set<string>(),
      ticketUsd: 200,
      fetchImpl,
    });
    expect(explicitOff).toEqual(baseline);
    expect(explicitOff.blocked).toBe(false);
  });

  it("blocks a thin-pool single-owner dump when the limit is enabled", async () => {
    const gate = await evaluateHolderClusterGate({
      config: gateConfig({ maxSingleHolderDumpImpactPct: 0.9 }),
      pool: gatePool({ marketCapUsd: 1_000_000 }),
      stablecoinMints: new Set<string>(),
      ticketUsd: 200,
      fetchImpl: async () => Response.json(report({ singleOwnerPct: 10 })),
    });
    expect(gate.blocked).toBe(true);
    expect(gate.verdict?.blockers.some((b) => b.includes("[whale-dump-impact]"))).toBe(true);
    expect(gate.reason).toContain("[whale-dump-impact]");
  });

  it("blocks an insider-cluster dump when the limit is enabled", async () => {
    const gate = await evaluateHolderClusterGate({
      config: gateConfig({ maxSingleHolderDumpImpactPct: 0.8 }),
      pool: gatePool({ marketCapUsd: 1_000_000 }),
      stablecoinMints: new Set<string>(),
      ticketUsd: 200,
      fetchImpl: async () => Response.json(report({ insiderPct: 25 })),
    });
    expect(gate.blocked).toBe(true);
    expect(gate.verdict?.blockers.some((b) => b.includes("insider cluster"))).toBe(true);
  });

  it("fails open when the market cap is unknown", async () => {
    const gate = await evaluateHolderClusterGate({
      config: gateConfig({ maxSingleHolderDumpImpactPct: 0.5 }),
      pool: gatePool({ marketCapUsd: null }),
      stablecoinMints: new Set<string>(),
      ticketUsd: 200,
      fetchImpl: async () => Response.json(report({ singleOwnerPct: 10 })),
    });
    expect(gate.blocked).toBe(false);
    expect(gate.reason).not.toContain("[whale-dump-impact]");
  });

  it("fails open when the RugCheck report is unavailable", async () => {
    const gate = await evaluateHolderClusterGate({
      config: gateConfig({ maxSingleHolderDumpImpactPct: 0.5 }),
      pool: gatePool({ marketCapUsd: 1_000_000 }),
      stablecoinMints: new Set<string>(),
      ticketUsd: 200,
      fetchImpl: async () => new Response("nope", { status: 503 }),
    });
    expect(gate.blocked).toBe(false);
    expect(gate.reason).not.toContain("[whale-dump-impact]");
  });

  it("screens both non-major legs against the shared conservative mcap", async () => {
    const twoLegPool = gatePool({
      tokenX: MEME_MINT,
      tokenY: TOKEN2_MINT,
      tokenXSymbol: "MEME",
      tokenYSymbol: "TWO",
      marketCapUsd: 1_000_000,
    });
    const gate = await evaluateHolderClusterGate({
      config: gateConfig({ maxSingleHolderDumpImpactPct: 0.9 }),
      pool: twoLegPool,
      stablecoinMints: new Set<string>(),
      ticketUsd: 200,
      fetchImpl: async (input) => {
        const url = input instanceof Request ? input.url : input.toString();
        const mint = url.includes(TOKEN2_MINT) ? TOKEN2_MINT : MEME_MINT;
        return Response.json(report({ mint, singleOwnerPct: 10 }));
      },
    });
    expect(gate.blocked).toBe(true);
    expect(gate.legs).toHaveLength(2);
    expect(gate.legs.every((leg) => leg.verdict.blockEnter)).toBe(true);
  });
});

describe("MAX_SINGLE_HOLDER_DUMP_IMPACT_PCT config", () => {
  it("defaults to 0 and clamps to 0..0.99", async () => {
    vi.stubEnv("MAX_SINGLE_HOLDER_DUMP_IMPACT_PCT", undefined);
    expect((await loadConfig()).maxSingleHolderDumpImpactPct).toBe(0);

    vi.stubEnv("MAX_SINGLE_HOLDER_DUMP_IMPACT_PCT", "0.55");
    expect((await loadConfig()).maxSingleHolderDumpImpactPct).toBe(0.55);

    vi.stubEnv("MAX_SINGLE_HOLDER_DUMP_IMPACT_PCT", "5");
    expect((await loadConfig()).maxSingleHolderDumpImpactPct).toBe(
      MAX_SINGLE_HOLDER_DUMP_IMPACT_PCT_MAX,
    );

    vi.stubEnv("MAX_SINGLE_HOLDER_DUMP_IMPACT_PCT", "-1");
    expect((await loadConfig()).maxSingleHolderDumpImpactPct).toBe(0);
  });

  it("is a non-secret, DB-settable number spec", () => {
    const key = "MAX_SINGLE_HOLDER_DUMP_IMPACT_PCT";
    expect(isSecretConfigKey(key)).toBe(false);
    expect(isEnvOnlyConfigKey(key)).toBe(false);
    expect(classifyConfigKeyForMigration(key)).toBe("db-settable");
    const spec = findDbConfigSpec(key);
    expect(spec?.field).toBe("maxSingleHolderDumpImpactPct");
    expect(spec?.kind).toBe("number");
    expect(spec?.min).toBe(0);
    expect(spec?.max).toBe(0.99);
    expect(spec?.default).toBe(0);
  });
});
