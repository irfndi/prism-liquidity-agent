/**
 * Shared venue configuration parser (Issue #888 Phase 3 / D7).
 *
 * Raydium, Orca, and DLMM Pro each carry the same paper-book knob surface
 * (`<PREFIX>_PAPER_*`, plus Raydium's read-only `RAYDIUM_RADAR_*` knobs).
 * This module owns the canonical field registry (env key, friendly
 * `prism.toml` `[venues.<id>]` key, type, bounds, fallback) so the section
 * loader and the strict `prism.toml` schema read one table instead of three
 * copy-pasted blocks.
 */
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import type { ConfigLoadHelpers } from "../load-helpers.js";

type VenueId = "raydium" | "orca" | "dlmm_pro";
export type VenuePaperPrefix = "RAYDIUM" | "ORCA" | "DLMM_PRO";
type VenueConfigFieldKind = "boolean" | "number" | "pubkey-list";

export interface VenueConfigFieldSpec {
  readonly venue: VenueId;
  readonly envKey: string;
  readonly tomlKey: string;
  readonly kind: VenueConfigFieldKind;
  readonly min?: number;
  readonly max?: number;
  readonly integer?: boolean;
  readonly fallback?: number | boolean;
}

export interface VenuePaperBookDefaults {
  readonly enabled: boolean;
  readonly portfolioUsd: number;
  readonly entrySizeUsd: number;
  readonly maxOpenPositions: number;
  readonly topK: number;
  readonly refreshIntervalMs: number;
  readonly minTvlUsd: number;
  readonly minFeeAprPct: number;
  readonly minPoolAgeHours: number;
  readonly rangeHalfWidthPct: number;
  readonly takeProfitPct: number;
  readonly stopLossPct: number;
  readonly maxHoldHours: number;
}

export interface VenuePaperBookValues {
  readonly enabled: boolean;
  readonly portfolioUsd: number;
  readonly entrySizeUsd: number;
  readonly maxOpenPositions: number;
  readonly topK: number;
  readonly refreshIntervalMs: number;
  readonly minTvlUsd: number;
  readonly minFeeAprPct: number;
  readonly minPoolAgeHours: number;
  readonly rangeHalfWidthPct: number;
  readonly takeProfitPct: number;
  readonly stopLossPct: number;
  readonly maxHoldHours: number;
  readonly holdHorizonHours?: number;
  readonly pools?: ReadonlyArray<string>;
  readonly poolsRaw?: string;
}

export interface RaydiumRadarValues {
  readonly enabled: boolean;
  readonly refreshIntervalMs: number;
  readonly topK: number;
}

interface VenueNumberFieldTemplate {
  readonly envSuffix: string;
  readonly tomlLeaf: string;
  readonly min: number;
  readonly fallback: number;
  readonly max?: number;
}

const VENUE_ENV_PREFIX: Readonly<Record<VenueId, VenuePaperPrefix>> = {
  raydium: "RAYDIUM",
  orca: "ORCA",
  dlmm_pro: "DLMM_PRO",
};

const VENUE_IDS: ReadonlyArray<VenueId> = ["raydium", "orca", "dlmm_pro"];

const PAPER_NUMBER_FIELDS = {
  portfolioUsd: {
    envSuffix: "PAPER_PORTFOLIO_USD",
    tomlLeaf: "paper_portfolio_usd",
    min: 10,
    fallback: 1000,
    max: 1_000_000,
  },
  entrySizeUsd: {
    envSuffix: "PAPER_ENTRY_SIZE_USD",
    tomlLeaf: "paper_entry_size_usd",
    min: 10,
    fallback: 100,
    max: 100_000,
  },
  maxOpenPositions: {
    envSuffix: "PAPER_MAX_OPEN_POSITIONS",
    tomlLeaf: "paper_max_open_positions",
    min: 1,
    fallback: 3,
    max: 20,
  },
  topK: {
    envSuffix: "PAPER_TOP_K",
    tomlLeaf: "paper_top_k",
    min: 1,
    fallback: 20,
    max: 100,
  },
  refreshIntervalMs: {
    envSuffix: "PAPER_REFRESH_INTERVAL_MS",
    tomlLeaf: "paper_refresh_interval_ms",
    min: 10_000,
    fallback: 60_000,
    max: 86_400_000,
  },
  minTvlUsd: {
    envSuffix: "PAPER_MIN_TVL_USD",
    tomlLeaf: "paper_min_tvl_usd",
    min: 0,
    fallback: 20_000,
  },
  minFeeAprPct: {
    envSuffix: "PAPER_MIN_FEE_APR_PCT",
    tomlLeaf: "paper_min_fee_apr_pct",
    min: 0,
    fallback: 50,
  },
  minPoolAgeHours: {
    envSuffix: "PAPER_MIN_POOL_AGE_HOURS",
    tomlLeaf: "paper_min_pool_age_hours",
    min: 0,
    fallback: 24,
  },
  rangeHalfWidthPct: {
    envSuffix: "PAPER_RANGE_HALF_WIDTH_PCT",
    tomlLeaf: "paper_range_half_width_pct",
    min: 0.01,
    fallback: 0.15,
    max: 0.99,
  },
  takeProfitPct: {
    envSuffix: "PAPER_TAKE_PROFIT_PCT",
    tomlLeaf: "paper_take_profit_pct",
    min: 0.01,
    fallback: 0.1,
    max: 10,
  },
  stopLossPct: {
    envSuffix: "PAPER_STOP_LOSS_PCT",
    tomlLeaf: "paper_stop_loss_pct",
    min: 0.01,
    fallback: 0.15,
    max: 1,
  },
  maxHoldHours: {
    envSuffix: "PAPER_MAX_HOLD_HOURS",
    tomlLeaf: "paper_max_hold_hours",
    min: 1,
    fallback: 12,
    max: 720,
  },
} as const satisfies Record<string, VenueNumberFieldTemplate>;

const DLMM_PRO_EXTRA_NUMBER_FIELDS = {
  holdHorizonHours: {
    envSuffix: "PAPER_HOLD_HORIZON_HOURS",
    tomlLeaf: "paper_hold_horizon_hours",
    min: 1,
    fallback: 12,
    max: 720,
  },
} as const satisfies Record<string, VenueNumberFieldTemplate>;

const RAYDIUM_RADAR_NUMBER_FIELDS = {
  refreshIntervalMs: {
    envSuffix: "RADAR_REFRESH_INTERVAL_MS",
    tomlLeaf: "radar_refresh_interval_ms",
    min: 10_000,
    fallback: 300_000,
    max: 86_400_000,
  },
  topK: {
    envSuffix: "RADAR_TOP_K",
    tomlLeaf: "radar_top_k",
    min: 1,
    fallback: 20,
    max: 100,
  },
} as const satisfies Record<string, VenueNumberFieldTemplate>;

const VENUE_PAPER_DEFAULTS: VenuePaperBookDefaults = {
  enabled: false,
  portfolioUsd: PAPER_NUMBER_FIELDS.portfolioUsd.fallback,
  entrySizeUsd: PAPER_NUMBER_FIELDS.entrySizeUsd.fallback,
  maxOpenPositions: PAPER_NUMBER_FIELDS.maxOpenPositions.fallback,
  topK: PAPER_NUMBER_FIELDS.topK.fallback,
  refreshIntervalMs: PAPER_NUMBER_FIELDS.refreshIntervalMs.fallback,
  minTvlUsd: PAPER_NUMBER_FIELDS.minTvlUsd.fallback,
  minFeeAprPct: PAPER_NUMBER_FIELDS.minFeeAprPct.fallback,
  minPoolAgeHours: PAPER_NUMBER_FIELDS.minPoolAgeHours.fallback,
  rangeHalfWidthPct: PAPER_NUMBER_FIELDS.rangeHalfWidthPct.fallback,
  takeProfitPct: PAPER_NUMBER_FIELDS.takeProfitPct.fallback,
  stopLossPct: PAPER_NUMBER_FIELDS.stopLossPct.fallback,
  maxHoldHours: PAPER_NUMBER_FIELDS.maxHoldHours.fallback,
};

function numberFieldSpec(venue: VenueId, template: VenueNumberFieldTemplate): VenueConfigFieldSpec {
  const prefix = VENUE_ENV_PREFIX[venue];
  const base: VenueConfigFieldSpec = {
    venue,
    envKey: `${prefix}_${template.envSuffix}`,
    tomlKey: `venues.${venue}.${template.tomlLeaf}`,
    kind: "number",
    min: template.min,
    fallback: template.fallback,
  };
  return template.max === undefined ? base : { ...base, max: template.max };
}

function booleanFieldSpec(
  venue: VenueId,
  envSuffix: string,
  tomlLeaf: string,
  fallback: boolean,
): VenueConfigFieldSpec {
  const prefix = VENUE_ENV_PREFIX[venue];
  return {
    venue,
    envKey: `${prefix}_${envSuffix}`,
    tomlKey: `venues.${venue}.${tomlLeaf}`,
    kind: "boolean",
    fallback,
  };
}

function poolsFieldSpec(venue: VenueId): VenueConfigFieldSpec {
  const prefix = VENUE_ENV_PREFIX[venue];
  return {
    venue,
    envKey: `${prefix}_PAPER_POOLS`,
    tomlKey: `venues.${venue}.paper_pools`,
    kind: "pubkey-list",
  };
}

function buildVenueConfigFields(): VenueConfigFieldSpec[] {
  const fields: VenueConfigFieldSpec[] = [];
  for (const venue of VENUE_IDS) {
    fields.push(booleanFieldSpec(venue, "PAPER_ENABLED", "paper_enabled", false));
    for (const template of Object.values(PAPER_NUMBER_FIELDS)) {
      fields.push(numberFieldSpec(venue, template));
    }
    if (venue === "orca" || venue === "dlmm_pro") {
      fields.push(poolsFieldSpec(venue));
    }
    if (venue === "dlmm_pro") {
      for (const template of Object.values(DLMM_PRO_EXTRA_NUMBER_FIELDS)) {
        fields.push(numberFieldSpec(venue, template));
      }
    }
    if (venue === "raydium") {
      fields.push(booleanFieldSpec(venue, "RADAR_ENABLED", "radar_enabled", false));
      for (const template of Object.values(RAYDIUM_RADAR_NUMBER_FIELDS)) {
        fields.push(numberFieldSpec(venue, template));
      }
    }
  }
  return fields;
}

/** Canonical venue field registry shared by the loader and `prism.toml` schema. */
export const VENUE_CONFIG_FIELDS: ReadonlyArray<VenueConfigFieldSpec> = buildVenueConfigFields();

function readVenueNumber(
  helpers: ConfigLoadHelpers,
  envKey: string,
  template: VenueNumberFieldTemplate,
  fallback: number,
): Effect.Effect<number, never, never> {
  return Effect.gen(function* () {
    const raw = yield* Config.String(envKey).pipe(Effect.orElseSucceed(() => ""));
    yield* helpers.dieIfNonFiniteNumberEnv(envKey, raw);
    return yield* helpers.validatedNumber(envKey, template.min, fallback, template.max);
  });
}

function readVenuePools(
  helpers: ConfigLoadHelpers,
  envKey: string,
): Effect.Effect<{ readonly pools: ReadonlyArray<string>; readonly raw: string }, never, never> {
  return Effect.gen(function* () {
    const raw = yield* Config.String(envKey).pipe(Effect.orElseSucceed(() => ""));
    const pools = yield* helpers.parsePublicKeyList(raw, envKey);
    return { pools, raw };
  });
}

/**
 * Parse one venue's paper-book knobs through the shared registry.
 *
 * Every numeric key rejects a non-finite explicit value (the existing Orca
 * fail-closed contract, now uniform across venues) before the normal
 * validatedNumber clamp/fallback path runs.
 */
export function parseVenuePaperBookConfig(
  helpers: ConfigLoadHelpers,
  prefix: VenuePaperPrefix,
  defaults: VenuePaperBookDefaults = VENUE_PAPER_DEFAULTS,
): Effect.Effect<VenuePaperBookValues, never, never> {
  return Effect.gen(function* () {
    const envKey = (suffix: string): string => `${prefix}_${suffix}`;
    const readNumber = (field: keyof typeof PAPER_NUMBER_FIELDS) => {
      const template = PAPER_NUMBER_FIELDS[field];
      return readVenueNumber(helpers, envKey(template.envSuffix), template, defaults[field]);
    };
    const base: VenuePaperBookValues = {
      enabled: yield* helpers.validatedBoolean(envKey("PAPER_ENABLED"), defaults.enabled),
      portfolioUsd: yield* readNumber("portfolioUsd"),
      entrySizeUsd: yield* readNumber("entrySizeUsd"),
      maxOpenPositions: yield* readNumber("maxOpenPositions"),
      topK: yield* readNumber("topK"),
      refreshIntervalMs: yield* readNumber("refreshIntervalMs"),
      minTvlUsd: yield* readNumber("minTvlUsd"),
      minFeeAprPct: yield* readNumber("minFeeAprPct"),
      minPoolAgeHours: yield* readNumber("minPoolAgeHours"),
      rangeHalfWidthPct: yield* readNumber("rangeHalfWidthPct"),
      takeProfitPct: yield* readNumber("takeProfitPct"),
      stopLossPct: yield* readNumber("stopLossPct"),
      maxHoldHours: yield* readNumber("maxHoldHours"),
    };
    if (prefix === "ORCA") {
      const pools = yield* readVenuePools(helpers, envKey("PAPER_POOLS"));
      return { ...base, pools: pools.pools, poolsRaw: pools.raw };
    }
    if (prefix === "DLMM_PRO") {
      const holdHorizon = DLMM_PRO_EXTRA_NUMBER_FIELDS.holdHorizonHours;
      const holdHorizonHours = yield* readVenueNumber(
        helpers,
        envKey(holdHorizon.envSuffix),
        holdHorizon,
        holdHorizon.fallback,
      );
      const pools = yield* readVenuePools(helpers, envKey("PAPER_POOLS"));
      return {
        ...base,
        holdHorizonHours,
        pools: pools.pools,
        poolsRaw: pools.raw,
      };
    }
    return base;
  });
}

/** Parse Raydium's read-only observability radar knobs (`RAYDIUM_RADAR_*`). */
export function parseRaydiumRadarConfig(
  helpers: ConfigLoadHelpers,
): Effect.Effect<RaydiumRadarValues, never, never> {
  return Effect.gen(function* () {
    const enabled = yield* helpers.validatedBoolean("RAYDIUM_RADAR_ENABLED", false);
    const refreshIntervalMs = yield* readVenueNumber(
      helpers,
      "RAYDIUM_RADAR_REFRESH_INTERVAL_MS",
      RAYDIUM_RADAR_NUMBER_FIELDS.refreshIntervalMs,
      RAYDIUM_RADAR_NUMBER_FIELDS.refreshIntervalMs.fallback,
    );
    const topK = yield* readVenueNumber(
      helpers,
      "RAYDIUM_RADAR_TOP_K",
      RAYDIUM_RADAR_NUMBER_FIELDS.topK,
      RAYDIUM_RADAR_NUMBER_FIELDS.topK.fallback,
    );
    return { enabled, refreshIntervalMs, topK };
  });
}
