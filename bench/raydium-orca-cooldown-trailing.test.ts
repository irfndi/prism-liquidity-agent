import { afterEach, describe, expect, it, vi } from "vitest";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  clearConfigWarnings,
  configWarnings,
  ConfigLive,
  ConfigService,
  reloadConfigSnapshotStrict,
  type AppConfig,
} from "../engine/config-service.js";
import { TIER2_RESEARCH_ENV_KEYS } from "../engine/config/tiers.js";
import { RESEARCH_FLAG_REGISTRY } from "../engine/config/research-registry.js";
import { isVenueConfigEnvKey, parseTier0TomlText } from "../engine/config/tier0.js";
import { createDatabase } from "../engine/db.js";
import { createPaperStore } from "../engine/db/paper.js";
import { logger } from "../engine/cycle/cycle-support.js";
import type { LiveProgramRuntime } from "../engine/cycle/live-program-types.js";
import { createUniversePaperLaneHelpers } from "../engine/cycle/universe-paper-lanes.js";
import { SOL_MINT, USDC_MINT } from "../engine/constants.js";
import {
  computeOrcaWhirlpoolLpValueUsd,
  evaluateOrcaPaperLane,
  orcaPaperConfigFrom,
} from "../engine/orca-paper-service.js";
import type { OrcaPoolObservation } from "../engine/orca-market-service.js";
import {
  computeRaydiumClmmLpValueUsd,
  evaluateRaydiumPaperLane,
  raydiumPaperConfigFrom,
} from "../engine/raydium-paper-service.js";
import { parseRaydiumPool, type RaydiumPoolObservation } from "../engine/raydium-market-service.js";
import type { OrcaMarketApi, RaydiumMarketApi } from "../engine/services.js";
import type { OrcaPaperPositionRecord, RaydiumPaperPositionRecord } from "../engine/types.js";
import { RBLX_SOL_CLMM_POOL } from "./fixtures/raydium.js";
import { asOwner, defaultAppConfig } from "./helpers.js";

const OBSERVED_AT = Date.parse("2026-12-15T00:00:00Z");
const HOUR_MS = 3_600_000;
const RAYDIUM_POOL = RBLX_SOL_CLMM_POOL.id;
const ORCA_POOL = "OrcaWhirlpoolPool111111111111111111111111111";

const tempDirs: string[] = [];

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  clearConfigWarnings();
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function mkdtemp(prefix: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function raydiumObservation(
  overrides: Partial<RaydiumPoolObservation> = {},
): RaydiumPoolObservation {
  const base = parseRaydiumPool(RBLX_SOL_CLMM_POOL, OBSERVED_AT);
  if (base === null) throw new Error("Raydium fixture must parse");
  return {
    ...base,
    poolAgeHours: base.poolAgeHours ?? 96,
    priceNative: 100,
    tvlUsd: 500_000,
    volume24hUsd: 100_000,
    fees24hUsd: 500,
    feeAprPct: 800,
    ...overrides,
  };
}

function orcaObservation(overrides: Partial<OrcaPoolObservation> = {}): OrcaPoolObservation {
  return {
    protocol: "orca",
    venue: "orca-whirlpool",
    poolAddress: ORCA_POOL,
    pairName: "SOL/USDC",
    tokenX: { mint: SOL_MINT, symbol: "SOL", decimals: 9 },
    tokenY: { mint: USDC_MINT, symbol: "USDC", decimals: 6 },
    tvlUsd: 500_000,
    volume24hUsd: 100_000,
    fees24hUsd: 500,
    feeAprPct: 800,
    feeRatePpm: 400,
    tickSpacing: 4,
    currentTick: 0,
    sqrtPriceX64: "18446744073709551616",
    activeLiquidity: "253850031014081",
    adaptiveFee: false,
    hasWarning: false,
    warnings: [],
    priceNative: 100,
    tokenXPriceUsd: 1,
    tokenYPriceUsd: 100,
    poolCreatedAtMs: OBSERVED_AT - 96 * HOUR_MS,
    poolAgeHours: 96,
    observedAt: OBSERVED_AT,
    statsSource: "orca-api-v2",
    ...overrides,
  };
}

function raydiumPosition(
  overrides: Partial<RaydiumPaperPositionRecord> = {},
): RaydiumPaperPositionRecord {
  return {
    positionId: "raydium-paper-1",
    poolAddress: RAYDIUM_POOL,
    venue: "raydium-clmm",
    pairName: "RBLX/WSOL",
    tokenAMint: RBLX_SOL_CLMM_POOL.mintA.address,
    tokenASymbol: RBLX_SOL_CLMM_POOL.mintA.symbol,
    tokenADecimals: RBLX_SOL_CLMM_POOL.mintA.decimals,
    tokenBMint: RBLX_SOL_CLMM_POOL.mintB.address,
    tokenBSymbol: RBLX_SOL_CLMM_POOL.mintB.symbol,
    tokenBDecimals: RBLX_SOL_CLMM_POOL.mintB.decimals,
    entryPriceNative: 100,
    entryQuotePriceUsd: null,
    lowerPrice: 50,
    upperPrice: 200,
    depositedUsd: 100,
    currentValueUsd: 100,
    cumulativeFeesUsd: 0,
    entryFeeAprPct: 800,
    entryTvlUsd: 500_000,
    entryFeeRate: 0.0015,
    entryPoolAgeHours: 96,
    openedAt: OBSERVED_AT - 60_000,
    lastAccruedAt: OBSERVED_AT - 60_000,
    closedAt: null,
    closeReason: null,
    realizedPnlUsd: null,
    peakEquityUsd: null,
    ...overrides,
  };
}

function orcaPosition(overrides: Partial<OrcaPaperPositionRecord> = {}): OrcaPaperPositionRecord {
  return {
    positionId: "orca-paper-1",
    poolAddress: ORCA_POOL,
    venue: "orca-whirlpool",
    pairName: "SOL/USDC",
    tokenXMint: SOL_MINT,
    tokenXSymbol: "SOL",
    tokenXDecimals: 9,
    tokenYMint: USDC_MINT,
    tokenYSymbol: "USDC",
    tokenYDecimals: 6,
    entryPriceNative: 100,
    entryQuotePriceUsd: null,
    entryTick: 0,
    lowerTick: null,
    upperTick: null,
    tickSpacing: 4,
    lowerPrice: 50,
    upperPrice: 200,
    depositedUsd: 100,
    currentValueUsd: 100,
    cumulativeFeesUsd: 0,
    entryFeeAprPct: 800,
    entryTvlUsd: 500_000,
    entryFeeRatePpm: 400,
    entryPoolAgeHours: 96,
    openedAt: OBSERVED_AT - 60_000,
    lastAccruedAt: OBSERVED_AT - 60_000,
    closedAt: null,
    closeReason: null,
    realizedPnlUsd: null,
    peakEquityUsd: null,
    ...overrides,
  };
}

function raydiumMarket(
  getObservations: () => ReadonlyArray<RaydiumPoolObservation>,
): RaydiumMarketApi {
  return {
    getPool: () => Effect.succeed(null),
    getTopPools: () => Effect.succeed([...getObservations()]),
  };
}

function orcaMarket(getObservations: () => ReadonlyArray<OrcaPoolObservation>): OrcaMarketApi {
  return {
    getPool: () => Effect.succeed(null),
    getTopPools: () => Effect.succeed([...getObservations()]),
  };
}

function laneRuntime(input: {
  readonly config: AppConfig;
  readonly store: ReturnType<typeof createPaperStore>;
  readonly raydium?: RaydiumMarketApi;
  readonly orca?: OrcaMarketApi;
}): LiveProgramRuntime {
  const rt = asOwner<LiveProgramRuntime>({
    config: input.config,
    db: input.store,
    raydiumMarketOption: input.raydium === undefined ? Option.none() : Option.some(input.raydium),
    orcaMarketOption: input.orca === undefined ? Option.none() : Option.some(input.orca),
  });
  Object.assign(rt, createUniversePaperLaneHelpers(rt));
  return rt;
}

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

async function loadStrictConfig(env: Record<string, string | undefined>) {
  return Effect.runPromise(
    reloadConfigSnapshotStrict(env).pipe(
      Effect.provideService(
        ConfigProvider.ConfigProvider,
        ConfigProvider.fromEnvRecord(env, { preserveEmptyStrings: true }),
      ),
    ),
  );
}

function expectedMark(
  compute: (params: {
    readonly depositedUsd: number;
    readonly entryPrice: number;
    readonly lowerPrice: number;
    readonly upperPrice: number;
    readonly currentPrice: number;
  }) => number,
  currentPrice: number,
): number {
  return compute({
    depositedUsd: 100,
    entryPrice: 100,
    lowerPrice: 50,
    upperPrice: 200,
    currentPrice,
  });
}

describe("Raydium/Orca paper cooldown/trailing config keys", () => {
  it("defaults all six keys to 0 and parses explicit values", async () => {
    const defaults = await loadStrictConfig({});
    expect(defaults.raydiumPaperLossCooldownMs).toBe(0);
    expect(defaults.raydiumPaperTrailingTpActivationPct).toBe(0);
    expect(defaults.raydiumPaperTrailingTpDropPct).toBe(0);
    expect(defaults.orcaPaperLossCooldownMs).toBe(0);
    expect(defaults.orcaPaperTrailingTpActivationPct).toBe(0);
    expect(defaults.orcaPaperTrailingTpDropPct).toBe(0);

    const explicit = await loadStrictConfig({
      RAYDIUM_PAPER_LOSS_COOLDOWN_MS: "3600000",
      RAYDIUM_PAPER_TRAILING_TP_ACTIVATION_PCT: "0.05",
      RAYDIUM_PAPER_TRAILING_TP_DROP_PCT: "0.02",
      ORCA_PAPER_LOSS_COOLDOWN_MS: "7200000",
      ORCA_PAPER_TRAILING_TP_ACTIVATION_PCT: "0.04",
      ORCA_PAPER_TRAILING_TP_DROP_PCT: "0.015",
    });
    expect(explicit.raydiumPaperLossCooldownMs).toBe(3_600_000);
    expect(explicit.raydiumPaperTrailingTpActivationPct).toBe(0.05);
    expect(explicit.raydiumPaperTrailingTpDropPct).toBe(0.02);
    expect(explicit.orcaPaperLossCooldownMs).toBe(7_200_000);
    expect(explicit.orcaPaperTrailingTpActivationPct).toBe(0.04);
    expect(explicit.orcaPaperTrailingTpDropPct).toBe(0.015);
  });

  it("clamps the cooldown to 7 days and rejects non-integer env values", async () => {
    vi.stubEnv("RAYDIUM_PAPER_LOSS_COOLDOWN_MS", "999999999");
    vi.stubEnv("ORCA_PAPER_LOSS_COOLDOWN_MS", "999999999");
    clearConfigWarnings();
    const clamped = await loadConfig();
    expect(clamped.raydiumPaperLossCooldownMs).toBe(604_800_000);
    expect(clamped.orcaPaperLossCooldownMs).toBe(604_800_000);
    expect(configWarnings.some((w) => w.name === "RAYDIUM_PAPER_LOSS_COOLDOWN_MS")).toBe(true);
    expect(configWarnings.some((w) => w.name === "ORCA_PAPER_LOSS_COOLDOWN_MS")).toBe(true);

    await expect(loadStrictConfig({ RAYDIUM_PAPER_LOSS_COOLDOWN_MS: "1.5" })).rejects.toThrow(
      /must be an integer/,
    );
    await expect(loadStrictConfig({ ORCA_PAPER_LOSS_COOLDOWN_MS: "1.5" })).rejects.toThrow(
      /must be an integer/,
    );
  });

  it("warns and keeps the trailing TP pair inert when inverted (strict reload rejects)", async () => {
    for (const prefix of ["RAYDIUM_PAPER", "ORCA_PAPER"] as const) {
      const activationKey = `${prefix}_TRAILING_TP_ACTIVATION_PCT`;
      const dropKey = `${prefix}_TRAILING_TP_DROP_PCT`;
      for (const [activationRaw, dropRaw] of [
        ["0.05", "0.1"],
        ["0.05", "0.05"],
      ] as const) {
        vi.stubEnv(activationKey, activationRaw);
        vi.stubEnv(dropKey, dropRaw);
        clearConfigWarnings();
        const config = await loadConfig();
        const activationField =
          prefix === "RAYDIUM_PAPER"
            ? config.raydiumPaperTrailingTpActivationPct
            : config.orcaPaperTrailingTpActivationPct;
        const dropField =
          prefix === "RAYDIUM_PAPER"
            ? config.raydiumPaperTrailingTpDropPct
            : config.orcaPaperTrailingTpDropPct;
        expect(activationField).toBe(0);
        expect(dropField).toBe(0);
        expect(configWarnings.some((w) => w.name === activationKey)).toBe(true);
        expect(configWarnings.some((w) => w.name === dropKey)).toBe(true);
        await expect(
          loadStrictConfig({ [activationKey]: activationRaw, [dropKey]: dropRaw }),
        ).rejects.toThrow(new RegExp(`${prefix}_TRAILING_TP`));
        vi.unstubAllEnvs();
      }
    }
  });

  it("warns only the configured key when only one trailing TP field is set", async () => {
    for (const prefix of ["RAYDIUM_PAPER", "ORCA_PAPER"] as const) {
      const activationKey = `${prefix}_TRAILING_TP_ACTIVATION_PCT`;
      const dropKey = `${prefix}_TRAILING_TP_DROP_PCT`;
      vi.stubEnv(activationKey, "0.05");
      vi.stubEnv(dropKey, "0");
      clearConfigWarnings();
      const activationOnly = await loadConfig();
      expect(
        prefix === "RAYDIUM_PAPER"
          ? activationOnly.raydiumPaperTrailingTpActivationPct
          : activationOnly.orcaPaperTrailingTpActivationPct,
      ).toBe(0);
      expect(configWarnings.some((w) => w.name === activationKey)).toBe(true);
      expect(configWarnings.some((w) => w.name === dropKey)).toBe(false);

      vi.stubEnv(activationKey, "0");
      vi.stubEnv(dropKey, "0.02");
      clearConfigWarnings();
      const dropOnly = await loadConfig();
      expect(
        prefix === "RAYDIUM_PAPER"
          ? dropOnly.raydiumPaperTrailingTpDropPct
          : dropOnly.orcaPaperTrailingTpDropPct,
      ).toBe(0);
      expect(configWarnings.some((w) => w.name === activationKey)).toBe(false);
      expect(configWarnings.some((w) => w.name === dropKey)).toBe(true);
      vi.unstubAllEnvs();
    }
  });

  it("supports the new leaves in prism.toml [venues.raydium] and [venues.orca] with shared env mapping", () => {
    const raydium = parseTier0TomlText(
      `schema_version = 1
[venues.raydium]
paper_loss_cooldown_ms = 60000
paper_trailing_tp_activation_pct = 0.05
paper_trailing_tp_drop_pct = 0.02
`,
    );
    expect(raydium.ok).toBe(true);
    if (!raydium.ok) return;
    expect(raydium.explicit.get("RAYDIUM_PAPER_LOSS_COOLDOWN_MS")).toBe("60000");
    expect(raydium.explicit.get("RAYDIUM_PAPER_TRAILING_TP_ACTIVATION_PCT")).toBe("0.05");
    expect(raydium.explicit.get("RAYDIUM_PAPER_TRAILING_TP_DROP_PCT")).toBe("0.02");
    expect(raydium.tomlKeys.get("RAYDIUM_PAPER_LOSS_COOLDOWN_MS")).toBe(
      "venues.raydium.paper_loss_cooldown_ms",
    );

    const orca = parseTier0TomlText(
      `schema_version = 1
[venues.orca]
paper_loss_cooldown_ms = 120000
paper_trailing_tp_activation_pct = 0.04
paper_trailing_tp_drop_pct = 0.015
`,
    );
    expect(orca.ok).toBe(true);
    if (!orca.ok) return;
    expect(orca.explicit.get("ORCA_PAPER_LOSS_COOLDOWN_MS")).toBe("120000");
    expect(orca.explicit.get("ORCA_PAPER_TRAILING_TP_ACTIVATION_PCT")).toBe("0.04");
    expect(orca.explicit.get("ORCA_PAPER_TRAILING_TP_DROP_PCT")).toBe("0.015");
    expect(orca.tomlKeys.get("ORCA_PAPER_TRAILING_TP_DROP_PCT")).toBe(
      "venues.orca.paper_trailing_tp_drop_pct",
    );

    for (const envKey of [
      "RAYDIUM_PAPER_LOSS_COOLDOWN_MS",
      "RAYDIUM_PAPER_TRAILING_TP_ACTIVATION_PCT",
      "RAYDIUM_PAPER_TRAILING_TP_DROP_PCT",
      "ORCA_PAPER_LOSS_COOLDOWN_MS",
      "ORCA_PAPER_TRAILING_TP_ACTIVATION_PCT",
      "ORCA_PAPER_TRAILING_TP_DROP_PCT",
    ]) {
      expect(isVenueConfigEnvKey(envKey), envKey).toBe(true);
    }
  });

  it("rejects NaN and Infinity for all six Raydium/Orca cooldown and trailing TP keys", async () => {
    for (const envKey of [
      "RAYDIUM_PAPER_LOSS_COOLDOWN_MS",
      "RAYDIUM_PAPER_TRAILING_TP_ACTIVATION_PCT",
      "RAYDIUM_PAPER_TRAILING_TP_DROP_PCT",
      "ORCA_PAPER_LOSS_COOLDOWN_MS",
      "ORCA_PAPER_TRAILING_TP_ACTIVATION_PCT",
      "ORCA_PAPER_TRAILING_TP_DROP_PCT",
    ]) {
      for (const raw of ["NaN", "Infinity", "-Infinity"]) {
        await expect(loadStrictConfig({ [envKey]: raw })).rejects.toThrow(envKey);
      }
    }
  });

  it("registers all six keys as paper-only Tier 2 research flags", () => {
    const keys = [
      "ORCA_PAPER_LOSS_COOLDOWN_MS",
      "ORCA_PAPER_TRAILING_TP_ACTIVATION_PCT",
      "ORCA_PAPER_TRAILING_TP_DROP_PCT",
      "RAYDIUM_PAPER_LOSS_COOLDOWN_MS",
      "RAYDIUM_PAPER_TRAILING_TP_ACTIVATION_PCT",
      "RAYDIUM_PAPER_TRAILING_TP_DROP_PCT",
    ] as const;
    const tier2 = new Set(TIER2_RESEARCH_ENV_KEYS);
    for (const key of keys) {
      expect(tier2.has(key), key).toBe(true);
      const entry = RESEARCH_FLAG_REGISTRY.find((candidate) => candidate.key === key);
      expect(entry, key).toBeDefined();
      expect(entry?.paperOnly, key).toBe(true);
      expect(entry?.expiresOn, key).toBe("2027-03-31");
      expect(entry?.doc, key).toContain("#integrations-data-providers-and-storage");
    }
  });
});

describe("raydiumPaperConfigFrom / orcaPaperConfigFrom mapping", () => {
  it("maps the loss cooldown and trailing TP fields into the shared CLMM config", () => {
    const rayConfig = raydiumPaperConfigFrom(
      defaultAppConfig({
        raydiumPaperLossCooldownMs: 2 * HOUR_MS,
        raydiumPaperTrailingTpActivationPct: 0.05,
        raydiumPaperTrailingTpDropPct: 0.02,
      }),
      60_000,
    );
    expect(rayConfig.lossCooldownMs).toBe(2 * HOUR_MS);
    expect(rayConfig.trailingTpActivationPct).toBe(0.05);
    expect(rayConfig.trailingTpDropPct).toBe(0.02);

    const orcaConfig = orcaPaperConfigFrom(
      defaultAppConfig({
        orcaPaperLossCooldownMs: HOUR_MS,
        orcaPaperTrailingTpActivationPct: 0.04,
        orcaPaperTrailingTpDropPct: 0.015,
      }),
      60_000,
    );
    expect(orcaConfig.lossCooldownMs).toBe(HOUR_MS);
    expect(orcaConfig.trailingTpActivationPct).toBe(0.04);
    expect(orcaConfig.trailingTpDropPct).toBe(0.015);

    const rayDefaults = raydiumPaperConfigFrom(defaultAppConfig(), 60_000);
    expect(rayDefaults.lossCooldownMs).toBe(0);
    expect(rayDefaults.trailingTpActivationPct).toBe(0);
    expect(rayDefaults.trailingTpDropPct).toBe(0);
    const orcaDefaults = orcaPaperConfigFrom(defaultAppConfig(), 60_000);
    expect(orcaDefaults.lossCooldownMs).toBe(0);
    expect(orcaDefaults.trailingTpActivationPct).toBe(0);
    expect(orcaDefaults.trailingTpDropPct).toBe(0);
  });

  it("stays inert by default in both lane evaluators (0 cooldown / 0 trailing)", async () => {
    const rayClosedLoss = raydiumPosition({
      positionId: "ray-loss",
      closedAt: OBSERVED_AT - 60_000,
      closeReason: "stop-loss",
      realizedPnlUsd: -5,
      currentValueUsd: 80,
    });
    const rayChanges = await evaluateRaydiumPaperLane({
      now: OBSERVED_AT,
      config: raydiumPaperConfigFrom(defaultAppConfig(), 60_000),
      positions: [rayClosedLoss],
      observations: [raydiumObservation()],
      makePositionId: (pool) => `paper-${pool}`,
    });
    expect(rayChanges.openedPositions).toHaveLength(1);
    expect(rayChanges.admissionSkips).toEqual([]);

    const orcaClosedLoss = orcaPosition({
      positionId: "orca-loss",
      closedAt: OBSERVED_AT - 60_000,
      closeReason: "stop-loss",
      realizedPnlUsd: -5,
      currentValueUsd: 80,
    });
    const orcaChanges = await evaluateOrcaPaperLane({
      now: OBSERVED_AT,
      config: orcaPaperConfigFrom(defaultAppConfig(), 60_000),
      positions: [orcaClosedLoss],
      observations: [orcaObservation()],
      makePositionId: (pool) => `paper-${pool}`,
    });
    expect(orcaChanges.openedPositions).toHaveLength(1);
    expect(orcaChanges.admissionSkips).toEqual([]);
  });
});

describe("Raydium paper lane cooldown/trailing integration (real SQLite)", () => {
  it("blocks re-entry inside the loss cooldown and logs admissionSkips on a skip-only cycle", async () => {
    const dir = mkdtemp("prism-raydium-cooldown-");
    const sqlite = createDatabase(path.join(dir, "paper.db"));
    try {
      const store = createPaperStore(sqlite);
      await Effect.runPromise(
        store.saveRaydiumPaperPosition(
          raydiumPosition({
            positionId: "ray-closed-loss",
            closedAt: OBSERVED_AT - 60_000,
            closeReason: "stop-loss",
            realizedPnlUsd: -5,
            currentValueUsd: 80,
          }),
        ),
      );
      const rt = laneRuntime({
        config: defaultAppConfig({
          raydiumPaperLossCooldownMs: HOUR_MS,
          raydiumPaperTopK: 5,
        }),
        store,
        raydium: raydiumMarket(() => [raydiumObservation()]),
      });
      const infoSpy = vi.spyOn(logger, "info");

      await Effect.runPromise(rt.refreshRaydiumPaperLane(OBSERVED_AT, 60_000));

      const rows = await Effect.runPromise(store.getRaydiumPaperPositions());
      expect(rows).toHaveLength(1);
      expect(rows.filter((row) => row.closedAt === null)).toEqual([]);
      expect(infoSpy).toHaveBeenCalledWith(
        "Raydium paper",
        expect.objectContaining({
          opened: [],
          closed: [],
          admissionSkips: [{ pool: RAYDIUM_POOL, reason: "loss-cooldown" }],
        }),
      );

      // Once the cooldown elapses the same pool is re-admitted.
      await Effect.runPromise(rt.refreshRaydiumPaperLane(OBSERVED_AT + HOUR_MS + 1, 60_000));
      const reAdmitted = await Effect.runPromise(store.getRaydiumPaperPositions());
      expect(reAdmitted.filter((row) => row.closedAt === null)).toHaveLength(1);
    } finally {
      sqlite.close();
    }
  });

  it("updates peak_equity_usd in SQLite and triggers trailing-take-profit after activation", async () => {
    const dir = mkdtemp("prism-raydium-trailing-");
    const sqlite = createDatabase(path.join(dir, "paper.db"));
    try {
      const store = createPaperStore(sqlite);
      await Effect.runPromise(store.saveRaydiumPaperPosition(raydiumPosition()));
      let observation = raydiumObservation({ priceNative: 120, fees24hUsd: 0 });
      const rt = laneRuntime({
        config: defaultAppConfig({
          raydiumPaperTopK: 5,
          raydiumPaperTakeProfitPct: 0.5,
          raydiumPaperTrailingTpActivationPct: 0.02,
          raydiumPaperTrailingTpDropPct: 0.01,
        }),
        store,
        raydium: raydiumMarket(() => [observation]),
      });

      await Effect.runPromise(rt.refreshRaydiumPaperLane(OBSERVED_AT, 60_000));
      const peak = expectedMark(computeRaydiumClmmLpValueUsd, 120);
      expect(peak / 100 - 1).toBeGreaterThan(0.02);
      const afterPeak = await Effect.runPromise(store.getRaydiumPaperPositions());
      expect(afterPeak).toHaveLength(1);
      expect(afterPeak[0]?.closedAt).toBeNull();
      expect(afterPeak[0]?.peakEquityUsd).toBeCloseTo(peak, 8);

      observation = raydiumObservation({ priceNative: 110, fees24hUsd: 0 });
      await Effect.runPromise(rt.refreshRaydiumPaperLane(OBSERVED_AT + 60_000, 60_000));
      const closed = await Effect.runPromise(store.getRaydiumPaperPositions());
      expect(closed).toHaveLength(1);
      expect(closed[0]?.closedAt).toBe(OBSERVED_AT + 60_000);
      expect(closed[0]?.closeReason).toBe("trailing-take-profit");
      expect(closed[0]?.peakEquityUsd).toBeCloseTo(peak, 8);
      expect(closed[0]?.realizedPnlUsd).toBeGreaterThan(0);
    } finally {
      sqlite.close();
    }
  });

  it("stays inert with default 0: closed loss re-admits and a peaked position never trailing-exits", async () => {
    const dir = mkdtemp("prism-raydium-default-off-");
    const reAdmitDb = createDatabase(path.join(dir, "readmit.db"));
    try {
      const store = createPaperStore(reAdmitDb);
      await Effect.runPromise(
        store.saveRaydiumPaperPosition(
          raydiumPosition({
            positionId: "ray-closed-loss",
            closedAt: OBSERVED_AT - 60_000,
            closeReason: "stop-loss",
            realizedPnlUsd: -5,
            currentValueUsd: 80,
          }),
        ),
      );
      const rt = laneRuntime({
        config: defaultAppConfig({ raydiumPaperTopK: 5 }),
        store,
        raydium: raydiumMarket(() => [raydiumObservation()]),
      });
      const infoSpy = vi.spyOn(logger, "info");
      await Effect.runPromise(rt.refreshRaydiumPaperLane(OBSERVED_AT, 60_000));
      const rows = await Effect.runPromise(store.getRaydiumPaperPositions());
      expect(rows).toHaveLength(2);
      expect(rows.filter((row) => row.closedAt === null)).toHaveLength(1);
      expect(infoSpy).toHaveBeenCalledWith(
        "Raydium paper",
        expect.objectContaining({ admissionSkips: [] }),
      );
    } finally {
      reAdmitDb.close();
    }

    const peekDb = createDatabase(path.join(dir, "peak.db"));
    try {
      const store = createPaperStore(peekDb);
      await Effect.runPromise(
        store.saveRaydiumPaperPosition(
          raydiumPosition({ positionId: "ray-peaked", peakEquityUsd: 130 }),
        ),
      );
      const rt = laneRuntime({
        config: defaultAppConfig({ raydiumPaperTopK: 5 }),
        store,
        raydium: raydiumMarket(() => [raydiumObservation({ priceNative: 100, fees24hUsd: 0 })]),
      });
      await Effect.runPromise(rt.refreshRaydiumPaperLane(OBSERVED_AT, 60_000));
      const rows = await Effect.runPromise(store.getRaydiumPaperPositions());
      expect(rows).toHaveLength(1);
      expect(rows[0]?.closedAt).toBeNull();
      expect(rows[0]?.closeReason).toBeNull();
      expect(rows[0]?.peakEquityUsd).toBe(130);
    } finally {
      peekDb.close();
    }
  });
});

describe("Orca paper lane cooldown/trailing integration (real SQLite)", () => {
  it("blocks re-entry inside the loss cooldown and logs admissionSkips on a skip-only cycle", async () => {
    const dir = mkdtemp("prism-orca-cooldown-");
    const sqlite = createDatabase(path.join(dir, "paper.db"));
    try {
      const store = createPaperStore(sqlite);
      await Effect.runPromise(
        store.saveOrcaPaperPosition(
          orcaPosition({
            positionId: "orca-closed-loss",
            closedAt: OBSERVED_AT - 60_000,
            closeReason: "stop-loss",
            realizedPnlUsd: -5,
            currentValueUsd: 80,
          }),
        ),
      );
      const rt = laneRuntime({
        config: defaultAppConfig({
          orcaPaperLossCooldownMs: HOUR_MS,
          orcaPaperTopK: 5,
        }),
        store,
        orca: orcaMarket(() => [orcaObservation()]),
      });
      const infoSpy = vi.spyOn(logger, "info");

      await Effect.runPromise(rt.refreshOrcaPaperLane(OBSERVED_AT, 60_000));

      const rows = await Effect.runPromise(store.getOrcaPaperPositions());
      expect(rows).toHaveLength(1);
      expect(rows.filter((row) => row.closedAt === null)).toEqual([]);
      expect(infoSpy).toHaveBeenCalledWith(
        "Orca paper",
        expect.objectContaining({
          opened: [],
          closed: [],
          admissionSkips: [{ pool: ORCA_POOL, reason: "loss-cooldown" }],
        }),
      );

      await Effect.runPromise(rt.refreshOrcaPaperLane(OBSERVED_AT + HOUR_MS + 1, 60_000));
      const reAdmitted = await Effect.runPromise(store.getOrcaPaperPositions());
      expect(reAdmitted.filter((row) => row.closedAt === null)).toHaveLength(1);
    } finally {
      sqlite.close();
    }
  });

  it("updates peak_equity_usd in SQLite and triggers trailing-take-profit after activation", async () => {
    const dir = mkdtemp("prism-orca-trailing-");
    const sqlite = createDatabase(path.join(dir, "paper.db"));
    try {
      const store = createPaperStore(sqlite);
      await Effect.runPromise(store.saveOrcaPaperPosition(orcaPosition()));
      let observation = orcaObservation({ priceNative: 120, fees24hUsd: 0 });
      const rt = laneRuntime({
        config: defaultAppConfig({
          orcaPaperTopK: 5,
          orcaPaperTakeProfitPct: 0.5,
          orcaPaperTrailingTpActivationPct: 0.02,
          orcaPaperTrailingTpDropPct: 0.01,
        }),
        store,
        orca: orcaMarket(() => [observation]),
      });

      await Effect.runPromise(rt.refreshOrcaPaperLane(OBSERVED_AT, 60_000));
      const peak = expectedMark(computeOrcaWhirlpoolLpValueUsd, 120);
      expect(peak / 100 - 1).toBeGreaterThan(0.02);
      const afterPeak = await Effect.runPromise(store.getOrcaPaperPositions());
      expect(afterPeak).toHaveLength(1);
      expect(afterPeak[0]?.closedAt).toBeNull();
      expect(afterPeak[0]?.peakEquityUsd).toBeCloseTo(peak, 8);

      observation = orcaObservation({ priceNative: 110, fees24hUsd: 0 });
      await Effect.runPromise(rt.refreshOrcaPaperLane(OBSERVED_AT + 60_000, 60_000));
      const closed = await Effect.runPromise(store.getOrcaPaperPositions());
      expect(closed).toHaveLength(1);
      expect(closed[0]?.closedAt).toBe(OBSERVED_AT + 60_000);
      expect(closed[0]?.closeReason).toBe("trailing-take-profit");
      expect(closed[0]?.peakEquityUsd).toBeCloseTo(peak, 8);
      expect(closed[0]?.realizedPnlUsd).toBeGreaterThan(0);
    } finally {
      sqlite.close();
    }
  });

  it("stays inert with default 0: closed loss re-admits and a peaked position never trailing-exits", async () => {
    const dir = mkdtemp("prism-orca-default-off-");
    const reAdmitDb = createDatabase(path.join(dir, "readmit.db"));
    try {
      const store = createPaperStore(reAdmitDb);
      await Effect.runPromise(
        store.saveOrcaPaperPosition(
          orcaPosition({
            positionId: "orca-closed-loss",
            closedAt: OBSERVED_AT - 60_000,
            closeReason: "stop-loss",
            realizedPnlUsd: -5,
            currentValueUsd: 80,
          }),
        ),
      );
      const rt = laneRuntime({
        config: defaultAppConfig({ orcaPaperTopK: 5 }),
        store,
        orca: orcaMarket(() => [orcaObservation()]),
      });
      const infoSpy = vi.spyOn(logger, "info");
      await Effect.runPromise(rt.refreshOrcaPaperLane(OBSERVED_AT, 60_000));
      const rows = await Effect.runPromise(store.getOrcaPaperPositions());
      expect(rows).toHaveLength(2);
      expect(rows.filter((row) => row.closedAt === null)).toHaveLength(1);
      expect(infoSpy).toHaveBeenCalledWith(
        "Orca paper",
        expect.objectContaining({ admissionSkips: [] }),
      );
    } finally {
      reAdmitDb.close();
    }

    const peakDb = createDatabase(path.join(dir, "peak.db"));
    try {
      const store = createPaperStore(peakDb);
      await Effect.runPromise(
        store.saveOrcaPaperPosition(
          orcaPosition({ positionId: "orca-peaked", peakEquityUsd: 130 }),
        ),
      );
      const rt = laneRuntime({
        config: defaultAppConfig({ orcaPaperTopK: 5 }),
        store,
        orca: orcaMarket(() => [orcaObservation({ priceNative: 100, fees24hUsd: 0 })]),
      });
      await Effect.runPromise(rt.refreshOrcaPaperLane(OBSERVED_AT, 60_000));
      const rows = await Effect.runPromise(store.getOrcaPaperPositions());
      expect(rows).toHaveLength(1);
      expect(rows[0]?.closedAt).toBeNull();
      expect(rows[0]?.closeReason).toBeNull();
      expect(rows[0]?.peakEquityUsd).toBe(130);
    } finally {
      peakDb.close();
    }
  });
});
