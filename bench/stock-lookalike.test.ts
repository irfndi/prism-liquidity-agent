/**
 * Tokenized-stock vs stock-lookalike screening (Syra upgrade #5).
 *
 * The two facts this suite pins:
 *
 *   1. Symbol impersonation is NEVER provenance. A curated US ticker (with
 *      `$`, mixed case, or the xStocks `x` suffix) only classifies as a
 *      LOOKALIKE; only an operator-curated `RWA_MINTS` mint is a tokenized
 *      stock. The >= 3-character table keeps short crypto-looking tickers out
 *      and no listed ticker shadows a major Solana asset.
 *   2. `BLOCK_STOCK_LOOKALIKES` defaults OFF, so the admission chain stays
 *      byte-identical. Opting in rejects a lookalike pool with an audited
 *      `[stock-lookalike]` row while an official RWA mint keeps passing; the
 *      default only warns once per pool.
 *
 * The last block runs `prism scan-diag`'s projection with injected loaders so
 * the additive `isTokenizedStock` / `isStockLookalike` JSON flags are asserted
 * without the live Meteora universe.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import * as Effect from "effect/Effect";
import { runScanDiagReport } from "../cli/scan-diag.js";
import { resolveMarketScanConfig } from "../engine/market-gate.js";
import { gateAndRankMarketPoolsOracle } from "./market-gate-oracle-decisions.js";
import { ConfigLive, ConfigService, type AppConfig } from "../engine/config-service.js";
import { HOT_RELOADABLE_CONFIG_FIELD_NAMES, KNOWN_CONFIG_KEYS } from "../engine/config/fields.js";
import {
  applyDbConfigOverrides,
  dbConfigKey,
  findDbConfigSpec,
  parseDbConfigValue,
} from "../engine/db-config.js";
import { program } from "../engine/program.js";
import { AuditService, type AuditApi } from "../engine/services.js";
import { classifyPoolStockExposure, classifyTokenizedStockLeg } from "../engine/stock-lookalike.js";
import { discoveredPool } from "./fixtures/synthetic-universe.js";
import {
  asOwner,
  defaultAppConfig,
  makeAdapter,
  makePool,
  makeTestLayer,
  runProgramCycle,
} from "./helpers.js";

const POOL = "PoolStockLookalike111111111111111111111111111";
const MINT_X = "So11111111111111111111111111111111111111112";
const MINT_Y = "TslaLookalike1111111111111111111111111111111";
const RWA_MINT = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";

async function loadConfig(): Promise<AppConfig> {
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

describe("classifyTokenizedStockLeg", () => {
  it("treats an operator-curated RWA_MINTS mint as the only tokenized stock", () => {
    const official = classifyTokenizedStockLeg({
      symbol: "TSLAx",
      mint: RWA_MINT,
      rwaMints: new Set([RWA_MINT]),
    });
    expect(official).toEqual({
      isTokenizedStock: true,
      isStockLookalike: false,
      matchedTicker: "TSLA",
    });
    // Official provenance does not depend on the symbol matching the table.
    expect(
      classifyTokenizedStockLeg({
        symbol: "EQUITY",
        mint: RWA_MINT,
        rwaMints: new Set([RWA_MINT]),
      }),
    ).toEqual({ isTokenizedStock: true, isStockLookalike: false, matchedTicker: null });
  });

  it.each(["TSLA", "$TSLA", "TSLAx", "NVDAx", "AAPL", "SPYx", "MSTRx", "HOODx"])(
    "flags the unlisted %s symbol as a lookalike",
    (symbol) => {
      const verdict = classifyTokenizedStockLeg({ symbol, mint: MINT_Y, rwaMints: new Set() });
      expect(verdict.isTokenizedStock).toBe(false);
      expect(verdict.isStockLookalike).toBe(true);
      expect(verdict.matchedTicker).not.toBeNull();
    },
  );

  it("normalizes case and whitespace without inventing provenance", () => {
    expect(
      classifyTokenizedStockLeg({ symbol: "  tsla  ", mint: MINT_Y, rwaMints: new Set() }),
    ).toEqual({ isTokenizedStock: false, isStockLookalike: true, matchedTicker: "TSLA" });
    expect(
      classifyTokenizedStockLeg({ symbol: "$spyx", mint: MINT_Y, rwaMints: new Set() }),
    ).toEqual({ isTokenizedStock: false, isStockLookalike: true, matchedTicker: "SPY" });
  });

  it.each(["SOL", "USDC", "USDT", "BONK", "WIF", "JUP", "RAY", "PENGU", "MET", "ORCA"])(
    "never classifies the Solana/crypto symbol %s as a stock",
    (symbol) => {
      expect(classifyTokenizedStockLeg({ symbol, mint: MINT_Y, rwaMints: new Set() })).toEqual({
        isTokenizedStock: false,
        isStockLookalike: false,
        matchedTicker: null,
      });
    },
  );

  it("excludes collision-prone 1-2 letter tickers and unknown/empty symbols", () => {
    for (const symbol of ["V", "MA", "KO", "BA", "X", "", "   ", null, undefined]) {
      expect(
        classifyTokenizedStockLeg({ symbol, mint: MINT_Y, rwaMints: new Set() }),
        `symbol ${String(symbol)}`,
      ).toEqual({ isTokenizedStock: false, isStockLookalike: false, matchedTicker: null });
    }
  });
});

describe("classifyPoolStockExposure", () => {
  it("names the Y leg when only the Y symbol is a lookalike", () => {
    expect(
      classifyPoolStockExposure({
        tokenXSymbol: "SOL",
        tokenXMint: MINT_X,
        tokenYSymbol: "TSLA",
        tokenYMint: MINT_Y,
      }),
    ).toEqual({
      isTokenizedStock: false,
      isStockLookalike: true,
      lookalikeLeg: "y",
      lookalikeSymbol: "TSLA",
      matchedTicker: "TSLA",
    });
  });

  it("names the X leg when only the X symbol is a lookalike", () => {
    const exposure = classifyPoolStockExposure({
      tokenXSymbol: "$SPYx",
      tokenXMint: MINT_Y,
      tokenYSymbol: "SOL",
      tokenYMint: MINT_X,
    });
    expect(exposure.isStockLookalike).toBe(true);
    expect(exposure.lookalikeLeg).toBe("x");
    expect(exposure.lookalikeSymbol).toBe("SPYX");
    expect(exposure.matchedTicker).toBe("SPY");
  });

  it("prefers the X leg when both legs imitate a ticker", () => {
    const exposure = classifyPoolStockExposure({
      tokenXSymbol: "NVDA",
      tokenXMint: MINT_X,
      tokenYSymbol: "TSLAx",
      tokenYMint: MINT_Y,
    });
    expect(exposure.lookalikeLeg).toBe("x");
    expect(exposure.matchedTicker).toBe("NVDA");
  });

  it("admits an official RWA pair as a tokenized stock, not a lookalike", () => {
    expect(
      classifyPoolStockExposure({
        tokenXSymbol: "TSLA",
        tokenXMint: RWA_MINT,
        tokenYSymbol: "USDC",
        tokenYMint: MINT_X,
        rwaMints: new Set([RWA_MINT]),
      }),
    ).toEqual({
      isTokenizedStock: true,
      isStockLookalike: false,
      lookalikeLeg: null,
      lookalikeSymbol: null,
      matchedTicker: "TSLA",
    });
  });

  it("reports both facts when an official mint is paired with a fake ticker", () => {
    const exposure = classifyPoolStockExposure({
      tokenXSymbol: "NVDAx",
      tokenXMint: RWA_MINT,
      tokenYSymbol: "SPY",
      tokenYMint: MINT_Y,
      rwaMints: new Set([RWA_MINT]),
    });
    expect(exposure.isTokenizedStock).toBe(true);
    expect(exposure.isStockLookalike).toBe(true);
    expect(exposure.lookalikeLeg).toBe("y");
    expect(exposure.matchedTicker).toBe("SPY");
  });
});

type AuditDecisionRow = Effect.Success<ReturnType<AuditApi["getRecentDecisions"]>>[number];

/** One paper cycle with a TSLA-symbol pool, optionally blocked / RWA-curated. */
async function runOneCycle(opts: {
  block: boolean;
  rwaMints?: ReadonlySet<string>;
  symbol?: string;
}): Promise<ReadonlyArray<AuditDecisionRow>> {
  const tokenYSymbol = opts.symbol ?? "TSLA";
  const baseOverrides: Partial<AppConfig> = {
    watchlistPools: [POOL],
    marketScanEnabled: false,
    blockStockLookalikes: opts.block,
  };
  const configOverrides =
    opts.rwaMints === undefined ? baseOverrides : { ...baseOverrides, rwaMints: opts.rwaMints };
  const layer = makeTestLayer({
    adapter: makeAdapter({
      [POOL]: makePool({ address: POOL, tokenX: MINT_X, tokenY: MINT_Y, tokenYSymbol }),
    }),
    configOverrides,
  });
  const test = Effect.gen(function* () {
    yield* runProgramCycle(program);
    const audit = yield* AuditService;
    return yield* audit.getRecentDecisions(50);
  });
  return Effect.runPromise(
    asOwner<Effect.Effect<ReadonlyArray<AuditDecisionRow>, Error, never>>(
      Effect.provide(test, layer),
    ),
  );
}

function stockLookalikeRows(rows: ReadonlyArray<AuditDecisionRow>) {
  return rows.filter(
    (row) => row.poolAddress === POOL && row.reasoning.includes("[stock-lookalike]"),
  );
}

describe("BLOCK_STOCK_LOOKALIKES gate (E2E paper cycle)", () => {
  it("rejects an unlisted TSLA-symbol pool with a [stock-lookalike] audit row when enabled", async () => {
    const rows = await runOneCycle({ block: true });
    const rejected = stockLookalikeRows(rows);
    expect(rejected).toHaveLength(1);
    expect(rejected[0]!.riskResult.approved).toBe(false);
    expect(rejected[0]!.executed).toBe(false);
    expect(rejected[0]!.reasoning).toContain("TSLA");
    expect(rejected[0]!.reasoning).toContain("RWA_MINTS");
  }, 20_000);

  it("admits an official RWA_MINTS leg even while the screen is enabled", async () => {
    const rows = await runOneCycle({
      block: true,
      rwaMints: new Set([MINT_Y]),
    });
    expect(stockLookalikeRows(rows)).toEqual([]);
  }, 20_000);

  it("defaults to warn-only: no rejection row, one advisory warning per pool", async () => {
    const warnings: string[] = [];
    const warnSpy = vi.spyOn(console, "warn").mockImplementation((...args: unknown[]) => {
      warnings.push(
        args.map((arg) => (arg instanceof Object ? JSON.stringify(arg) : String(arg))).join(" "),
      );
    });
    try {
      const rows = await runOneCycle({ block: false });
      expect(stockLookalikeRows(rows)).toEqual([]);
    } finally {
      warnSpy.mockRestore();
    }
    const advisory = warnings.filter((line) => line.includes("Stock lookalike admitted"));
    expect(advisory).toHaveLength(1);
    expect(advisory[0]).toContain("TSLA");
    expect(advisory[0]).toContain("RWA_MINTS");
  }, 20_000);
});

describe("BLOCK_STOCK_LOOKALIKES config", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("defaults to false and loads true from the environment", async () => {
    vi.stubEnv("BLOCK_STOCK_LOOKALIKES", "");
    expect((await loadConfig()).blockStockLookalikes).toBe(false);
    vi.stubEnv("BLOCK_STOCK_LOOKALIKES", "true");
    expect((await loadConfig()).blockStockLookalikes).toBe(true);
  });

  it("is a known key and hot-reloadable", () => {
    expect(KNOWN_CONFIG_KEYS).toContain("BLOCK_STOCK_LOOKALIKES");
    expect([...KNOWN_CONFIG_KEYS]).toEqual([...KNOWN_CONFIG_KEYS].sort());
    expect(HOT_RELOADABLE_CONFIG_FIELD_NAMES.has("blockStockLookalikes")).toBe(true);
  });

  it("is DB-settable and round-trips through the sidecar allowlist", () => {
    vi.stubEnv("BLOCK_STOCK_LOOKALIKES", undefined);
    const spec = findDbConfigSpec("BLOCK_STOCK_LOOKALIKES");
    expect(spec).toBeDefined();
    expect(spec!.kind).toBe("boolean");
    expect(parseDbConfigValue(spec!, "true")).toBe(true);
    expect(parseDbConfigValue(spec!, "false")).toBe(false);
    const overridden = applyDbConfigOverrides(
      defaultAppConfig(),
      new Map([[dbConfigKey("BLOCK_STOCK_LOOKALIKES"), "true"]]),
    );
    expect(overridden.blockStockLookalikes).toBe(true);
  });
});

describe("scan-diag stock exposure flags", () => {
  it("reports isTokenizedStock / isStockLookalike per admitted pool row", async () => {
    const lookalikeAddress = "StockLookalikePool1111111111111111111111111";
    const officialAddress = "StockOfficialPool111111111111111111111111111";
    const officialMint = "EpjFakeOfficialRwa111111111111111111111111111";
    const universe = [
      discoveredPool({
        address: lookalikeAddress,
        tokenX: MINT_X,
        tokenY: MINT_Y,
        tokenXSymbol: "SOL",
        tokenYSymbol: "TSLAx",
      }),
      discoveredPool({
        address: officialAddress,
        tokenX: MINT_X,
        tokenY: officialMint,
        tokenXSymbol: "SOL",
        tokenYSymbol: "NVDAx",
      }),
    ];
    const report = await runScanDiagReport(
      { pages: 1, top: 10 },
      {
        loadAppConfig: async () =>
          defaultAppConfig({
            rwaMints: new Set([officialMint]),
          }),
        loadUniverse: async () => universe,
        loadHeldPoolAddresses: async () => [],
        gate: async (pools, appConfig) =>
          gateAndRankMarketPoolsOracle(pools, resolveMarketScanConfig(appConfig)),
      },
    );
    const byPool = new Map(report.top.map((row) => [row.pool, row]));
    const lookalike = byPool.get(lookalikeAddress);
    expect(lookalike?.isStockLookalike).toBe(true);
    expect(lookalike?.isTokenizedStock).toBe(false);
    const official = byPool.get(officialAddress);
    expect(official?.isTokenizedStock).toBe(true);
    expect(official?.isStockLookalike).toBe(false);
  });

  it("keeps the flags false for ordinary crypto pairs", async () => {
    const address = "CryptoPairPool111111111111111111111111111111";
    const report = await runScanDiagReport(
      { pages: 1, top: 10 },
      {
        loadAppConfig: async () => defaultAppConfig(),
        loadUniverse: async () => [
          discoveredPool({ address, tokenXSymbol: "SOL", tokenYSymbol: "USDC" }),
        ],
        loadHeldPoolAddresses: async () => [],
        gate: async (pools, appConfig) =>
          gateAndRankMarketPoolsOracle(pools, resolveMarketScanConfig(appConfig)),
      },
    );
    const row = report.top.find((candidate) => candidate.pool === address);
    expect(row?.isTokenizedStock).toBe(false);
    expect(row?.isStockLookalike).toBe(false);
  });
});
