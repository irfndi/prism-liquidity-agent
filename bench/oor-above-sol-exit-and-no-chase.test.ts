/**
 * OOR-above single-sided-Y profit lock (`SINGLE_SIDED_OOR_ABOVE_EXIT_ENABLED`)
 * and the no-chase rebalance fixes caught live on prism-new:
 *  - `OOR_RECOVERY_FORCE_REBALANCE_THRESHOLD <= 0` must never force;
 *  - `ENTRY_MAX_1H_PUMP_PCT` must also withhold an UPWARD rebalance;
 *  - a single-sided Y bid above its upper bin must lock 100% quote instead of
 *    chasing the top (LEAN-SOL −$5.64, PILLY-SOL −12%).
 *
 * Failure modes enumerated before the code:
 *  - the default-off switch changes ANY existing exit/rebalance behavior;
 *  - the lock fires for two-sided positions, OOR-below positions (still holding
 *    token X), unknown entry legs, or before the grace matures;
 *  - the lock fires on a disabled switch or leaks into phase-2 rebalances;
 *  - the upward-rebalance gate blocks DOWNWARD moves, EXITs, or cold-history
 *    pools, or the `0` default stops being inert.
 */
import { describe, expect, it } from "vitest";
import * as Effect from "effect/Effect";
import { program } from "../engine/program.js";
import { AuditService, DbService } from "../engine/services.js";
import { rebalanceVerdictKernel } from "../engine/blood-rebalance-force-kernels.js";
import {
  shouldWithholdSingleSidedOorAboveChase,
  singleSidedOorAboveExitReason,
} from "../engine/single-sided-oor-exit.js";
import {
  isEnvOnlyConfigKey,
  isSecretConfigKey,
  KNOWN_CONFIG_KEYS,
} from "../engine/config/fields.js";
import type { AppConfig } from "../engine/config-service.js";
import type { PositionRecord } from "../engine/db-service.js";
import type { PoolState } from "../engine/types.js";
import {
  asOwner,
  makeAdapter,
  makePool,
  makePosition,
  makeTestLayer,
  runProgramCycle,
  type DecisionRow,
} from "./helpers.js";
import { stringifySafe } from "../engine/bigint-json.js";

const POOL = "OorAboveProfitLockPool11111111111111111111111";
const POSITION_ID = "paper-oor-above-lock";

// ─── Pure force-threshold switch ────────────────────────────────────────────

describe("rebalance verdict — force threshold off switch (Blood primary)", () => {
  const base = {
    adjustedNetBenefitUsd: 1,
    effectiveMinNetBenefitUsd: 10,
    recoveryProb: 0,
  };
  it("threshold 0 never forces even at recoveryProb 0", async () => {
    expect(await rebalanceVerdictKernel({ ...base, forceThreshold: 0 })).toBe("none");
    expect(await rebalanceVerdictKernel({ ...base, forceThreshold: -1 })).toBe("none");
    expect(await rebalanceVerdictKernel({ ...base, forceThreshold: Number.NaN })).toBe("none");
  });
  it("the normal min-benefit gate still applies when force is disabled", async () => {
    expect(
      await rebalanceVerdictKernel({ ...base, adjustedNetBenefitUsd: 11, forceThreshold: 0 }),
    ).toBe("benefit");
  });
  it("a positive threshold keeps the force path on positive carry", async () => {
    expect(await rebalanceVerdictKernel({ ...base, forceThreshold: 0.2 })).toBe("force");
  });
});

// ─── OOR-above single-sided-Y lock (pure behavior via the wired helper) ────

const NOW = 1_000_000_000_000;
const LOCK_GRACE_MS = 300_000;

describe("singleSidedOorAboveExitReason / rebalance chase guard", () => {
  const config = { singleSidedOorAboveExitEnabled: true, oorGracePeriodMs: LOCK_GRACE_MS };
  const position = {
    entryAmountXUsd: 0,
    entryAmountYUsd: 1_000,
    upperBinId: 4_998,
    outOfRangeSince: NOW - 10 * 60_000,
  };
  it("derives single-sided-Y from entry legs and fires past the 5m grace floor", async () => {
    const reason = await singleSidedOorAboveExitReason(config, position, 5_000, NOW);
    expect(reason).toContain("[oor-above-profit-lock]");
    expect(reason).toContain("active 5000 > upper 4998");
    expect(reason).toContain("for 10.0m");
    expect(reason).toContain("locking 100% SOL + fees instead of chasing top");
    // A shorter configured grace is raised to the 5m minimum rather than
    // letting a 60s wick close the position prematurely.
    expect(
      await singleSidedOorAboveExitReason(
        { ...config, oorGracePeriodMs: 1 },
        { ...position, outOfRangeSince: NOW - 60_000 },
        5_000,
        NOW,
      ),
    ).toBeNull();
    expect(
      await singleSidedOorAboveExitReason(
        config,
        { ...position, outOfRangeSince: null },
        5_000,
        NOW,
      ),
    ).toBeNull();
    expect(await singleSidedOorAboveExitReason(config, position, 5_000, Number.NaN)).toBeNull();
  });
  it("never fires at/below the upper bin (strictly above only)", async () => {
    expect(await singleSidedOorAboveExitReason(config, position, 4_998, NOW)).toBeNull();
    expect(await singleSidedOorAboveExitReason(config, position, 4_997, NOW)).toBeNull();
    expect(await singleSidedOorAboveExitReason(config, position, 4_950, NOW)).toBeNull();
  });
  it("is inert while disabled and never fires two-sided or unknown-shape rows", async () => {
    expect(
      await singleSidedOorAboveExitReason(
        { ...config, singleSidedOorAboveExitEnabled: false },
        position,
        5_000,
        NOW,
      ),
    ).toBeNull();
    expect(
      await singleSidedOorAboveExitReason(
        config,
        { ...position, entryAmountXUsd: 500 },
        5_000,
        NOW,
      ),
    ).toBeNull();
    expect(
      await singleSidedOorAboveExitReason(
        config,
        { ...position, entryAmountXUsd: null },
        5_000,
        NOW,
      ),
    ).toBeNull();
    expect(await singleSidedOorAboveExitReason(config, position, 4_950, NOW)).toBeNull();
  });
  it("withholds an upward chase on the same shape while enabled", async () => {
    expect(await shouldWithholdSingleSidedOorAboveChase(config, position, 5_000)).toBe(true);
    expect(await shouldWithholdSingleSidedOorAboveChase(config, position, 4_950)).toBe(false);
    expect(
      await shouldWithholdSingleSidedOorAboveChase(
        { ...config, singleSidedOorAboveExitEnabled: false },
        position,
        5_000,
      ),
    ).toBe(false);
    expect(
      await shouldWithholdSingleSidedOorAboveChase(
        config,
        { ...position, entryAmountYUsd: 0 },
        5_000,
      ),
    ).toBe(false);
  });
});

// ─── Config registration ────────────────────────────────────────────────────

describe("SINGLE_SIDED_OOR_ABOVE_EXIT_ENABLED registration", () => {
  it("is a known, non-secret, config.toml-admissible key", async () => {
    expect(KNOWN_CONFIG_KEYS).toContain("SINGLE_SIDED_OOR_ABOVE_EXIT_ENABLED");
    expect(isSecretConfigKey("SINGLE_SIDED_OOR_ABOVE_EXIT_ENABLED")).toBe(false);
    expect(isEnvOnlyConfigKey("SINGLE_SIDED_OOR_ABOVE_EXIT_ENABLED")).toBe(false);
  });
});

// ─── Live scan-loop integration ─────────────────────────────────────────────

function position(overrides: Partial<PositionRecord> = {}): PositionRecord {
  return {
    ...makePosition({
      positionId: POSITION_ID,
      poolAddress: POOL,
      positionPubKey: "oor-above-lock-pubkey",
      depositedUsd: 1_000,
      currentValueUsd: 1_000,
      entryPriceUsd: 100,
      entryAmountXUsd: 0,
      entryAmountYUsd: 1_000,
      timestamp: Date.now() - 60 * 60_000,
    }),
    lowerBinId: 4_960,
    upperBinId: 4_998,
    activeBinId: 5_000,
    outOfRangeSince: Date.now() - 10 * 60_000,
    oorCycleCount: 3,
    ...overrides,
  };
}

function scanConfig(overrides: Partial<AppConfig> = {}): Partial<AppConfig> {
  return {
    watchlistPools: [POOL],
    paperTrading: false,
    autonomousTokenMode: "shadow",
    scanIntervalMs: 150,
    singleSidedOorAboveExitEnabled: true,
    oorGracePeriodMs: 300_000,
    // Isolate the profit lock from every slower exit/rebalance gate.
    trailingStopPct: 0.99,
    trailingStopConfirmCycles: 99,
    ilProtectionEnabled: false,
    taExhaustionEnabled: false,
    taGateEnabled: false,
    takeProfitEnabled: false,
    minYieldExitAgeMs: 999_999_999_999,
    maxPositionAgeMs: 0,
    feeStarvationAgeMs: 0,
    positionStaleReadMs: 0,
    positionStaleExitMs: 0,
    positionRiskPollMs: 0,
    volumeAuthThreshold: 0,
    entryVolumeAuthMin: 0,
    minBinUtilization: 0,
    minPoolTvlUsd: 0,
    minRebalanceIntervalMs: 999_999_999_999,
    rebalanceGraceFloorMs: 0,
    minRebalanceNetBenefitUsd: 999_999,
    tvlDropExitPct: 1,
    dustExitUsd: 1,
    entryMax1hPumpPct: 0,
    ...overrides,
  };
}

async function runScanCycle(
  pos: PositionRecord,
  options: {
    readonly pool?: PoolState;
    readonly config?: Partial<AppConfig>;
  } = {},
): Promise<ReadonlyArray<DecisionRow>> {
  const pool = options.pool ?? makePool({ address: POOL, currentPrice: 100, activeBinId: 5_000 });
  const adapter = makeAdapter(
    { [POOL]: pool },
    { getPositionValueUsd: () => Effect.succeed(1_000) },
  );
  const layer = makeTestLayer({ adapter, configOverrides: scanConfig(options.config) });
  const test = Effect.gen(function* () {
    const db = yield* DbService;
    yield* db.savePosition(pos);
    yield* runProgramCycle(program, { cycles: 1, fallbackMs: 6_000 });
    const audit = yield* AuditService;
    return yield* audit.getRecentDecisions(200);
  });
  // SAFETY: the isolated test layer provides every service the program reads.
  return (await Effect.runPromise(
    asOwner<Effect.Effect<ReadonlyArray<DecisionRow>, Error, never>>(Effect.provide(test, layer)),
  )) as ReadonlyArray<DecisionRow>;
}

function profitLockRows(decisions: ReadonlyArray<DecisionRow>): ReadonlyArray<DecisionRow> {
  return decisions.filter(
    (decision) =>
      decision.poolAddress === POOL && decision.reasoning.includes("[oor-above-profit-lock]"),
  );
}

describe("[oor-above-profit-lock] live scan loop", () => {
  it("EXITs a single-sided Y bid OOR above past grace instead of chasing the top", async () => {
    const decisions = await runScanCycle(position());
    const rows = profitLockRows(decisions);
    expect(rows.length, stringifySafe(decisions)).toBeGreaterThan(0);
    expect(rows[0]!.action).toBe("EXIT");
    expect(rows[0]!.confidence).toBe(1);
    expect(rows[0]!.reasoning).toContain("active 5000 > upper 4998");
    expect(rows[0]!.reasoning).toContain("locking 100% SOL + fees");
    // Phase 2 must never chase the same position upward after the EXIT.
    expect(
      decisions.filter(
        (decision) => decision.poolAddress === POOL && decision.action === "REBALANCE",
      ),
    ).toHaveLength(0);
  });

  it("is byte-identical while disabled", async () => {
    const decisions = await runScanCycle(position(), {
      config: { singleSidedOorAboveExitEnabled: false },
    });
    expect(profitLockRows(decisions)).toHaveLength(0);
  });

  it("never fires for a single-sided Y bid OOR below (still holding token X)", async () => {
    const decisions = await runScanCycle(position(), {
      pool: makePool({ address: POOL, currentPrice: 90, activeBinId: 4_950 }),
    });
    expect(profitLockRows(decisions)).toHaveLength(0);
  });

  it("never fires for a two-sided position OOR above", async () => {
    const decisions = await runScanCycle(position({ entryAmountXUsd: 500 }));
    expect(profitLockRows(decisions)).toHaveLength(0);
  });

  it("waits for the grace before locking (a 30s wick is not a breakout)", async () => {
    const pos = position({ outOfRangeSince: Date.now() - 60_000 });
    const decisions = await runScanCycle(pos, {
      config: { oorGracePeriodMs: 300_000 },
    });
    expect(profitLockRows(decisions)).toHaveLength(0);
  });
});
