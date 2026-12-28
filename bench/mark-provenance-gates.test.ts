/**
 * Mark-provenance gates (2026-12-19 review follow-up).
 *
 * A valuation whose inputs were not read in the current cycle must never
 * raise the trailing peak, accrue/compound paper fees, fire launch take-profit
 * or drawdown, or invalidate a support-range thesis. The mark-INDEPENDENT
 * lanes (timebox, volume decay, support-range timebox) must keep running
 * during the same degraded cycle.
 */
import { describe, expect, it, vi } from "vitest";
import * as Effect from "effect/Effect";
import { program } from "../engine/program.js";
import { AuditService, DbService } from "../engine/services.js";
import type { AppConfig } from "../engine/config-service.js";
import type { PositionRecord } from "../engine/db-service.js";
import type { AdapterApi } from "../engine/services.js";
import {
  asOwner,
  makeAdapter,
  makeBinArray,
  makePool,
  makePosition,
  makeTestLayer,
  runProgramCycle,
  type DecisionRow,
} from "./helpers.js";
import { stringifySafe } from "../engine/bigint-json.js";

interface MarkProvenanceResult {
  readonly decisions: ReadonlyArray<DecisionRow>;
  readonly position: PositionRecord | null;
  readonly events: ReadonlyArray<{ readonly event: string; readonly metadata: string | null }>;
}

interface ScenarioOptions {
  readonly pool: string;
  readonly position: PositionRecord;
  readonly config: Partial<AppConfig>;
  /** Pool state per cycle; `null` = the live pool read failed. */
  readonly poolStateAt: (cycle: number) => ReturnType<typeof makePool> | null;
  readonly markAt?: (cycle: number) => number | null;
  readonly cycles: number;
  readonly seedSnapshotPrice?: number;
  readonly seedSnapshotFeesUsd?: number;
  readonly seedCloses?: ReadonlyArray<number>;
}

function runScenario(options: ScenarioOptions): Promise<MarkProvenanceResult> {
  let cycle = 0;
  const markAt = options.markAt;
  const markReader: Pick<Partial<AdapterApi>, "getPositionValueUsd"> = markAt === undefined
    ? {}
    : { getPositionValueUsd: () => Effect.succeed(markAt(cycle)) };
  const adapter = makeAdapter(
    {},
    {
      getPoolState: () => {
        const state = options.poolStateAt(cycle);
        return state === null ? Effect.fail(new Error("rpc down")) : Effect.succeed(state);
      },
      ...markReader,
    },
  );
  const layer = makeTestLayer({ adapter, configOverrides: options.config });
  const test = Effect.gen(function* () {
    const db = yield* DbService;
    const now = Date.now();
    if (options.seedCloses !== undefined) {
      for (const [index, close] of options.seedCloses.entries()) {
        yield* db.saveSnapshot({
          poolAddress: options.pool,
          timestamp: now - (options.seedCloses.length - index) * 30_000,
          activeBinId: 5000,
          tvlUsd: 100_000,
          volume24hUsd: 30_000,
          fees24hUsd: options.seedSnapshotFeesUsd ?? 4_000,
          apr: 60,
          currentPrice: close,
          binStep: 10,
          tokenXSymbol: "SOL",
          tokenYSymbol: "USDC",
          binArray: makeBinArray(),
          statsSource: "datapi",
        });
      }
    } else if (options.seedSnapshotPrice !== undefined) {
      yield* db.saveSnapshot({
        poolAddress: options.pool,
        timestamp: now - 60_000,
        activeBinId: 5000,
        tvlUsd: 100_000,
        volume24hUsd: 30_000,
        fees24hUsd: options.seedSnapshotFeesUsd ?? 4_000,
        apr: 60,
        currentPrice: options.seedSnapshotPrice,
        binStep: 10,
        tokenXSymbol: "SOL",
        tokenYSymbol: "USDC",
        binArray: makeBinArray(),
        statsSource: "datapi",
      });
    }
    yield* db.savePosition(options.position);
    const audit = yield* AuditService;
    const cycles: Array<ReadonlyArray<DecisionRow>> = [];
    for (let index = 0; index < options.cycles; index += 1) {
      cycle = index;
      yield* runProgramCycle(program, { cycles: 1, fallbackMs: 5_000, settleMs: 0 });
      cycles.push(asOwner<ReadonlyArray<DecisionRow>>(yield* audit.getRecentDecisions(200)));
    }
    return {
      decisions: cycles.flat(),
      position: yield* db.getPosition(options.position.positionId),
      events: yield* db.getPositionEvents(options.pool, 200),
    };
  });
  return Effect.runPromise(
    asOwner<Effect.Effect<MarkProvenanceResult, Error, never>>(Effect.provide(test, layer)),
  );
}

interface SingleProgramScenarioOptions {
  readonly position: PositionRecord;
  readonly config: Partial<AppConfig>;
  /** Mark returned per `getPositionValueUsd` read; the last value repeats. */
  readonly marks: ReadonlyArray<number>;
  /** Virtual wall clock per read epoch; the last value repeats. */
  readonly clockMs: ReadonlyArray<number>;
  readonly poolPrice: number;
  readonly cycles: number;
}

/**
 * Run ONE program (one runtime) for several scan cycles with a virtual clock,
 * so in-process state (the time-separated peak corroborator) survives across
 * cycles. The cycle-level `runScenario` above boots a fresh program per cycle,
 * which would reset that state.
 */
async function runSingleProgramScenario(
  options: SingleProgramScenarioOptions,
): Promise<MarkProvenanceResult> {
  const baseNow = Date.now();
  let readIndex = 0;
  const adapter = makeAdapter(
    {},
    {
      getPoolState: () => Effect.succeed(basePool(options.poolPrice)),
      getPositionValueUsd: () => {
        const mark =
          options.marks[Math.min(readIndex, options.marks.length - 1)] ?? options.marks[0] ?? 0;
        readIndex += 1;
        return Effect.succeed(mark);
      },
    },
  );
  const layer = makeTestLayer({ adapter, configOverrides: options.config });
  const clockAt = () => {
    const epoch = Math.min(Math.max(readIndex - 1, 0), options.clockMs.length - 1);
    return options.clockMs[epoch] ?? baseNow;
  };
  const nowSpy = vi.spyOn(Date, "now").mockImplementation(clockAt);
  try {
    return await Effect.runPromise(
      asOwner<Effect.Effect<MarkProvenanceResult, Error, never>>(
        Effect.provide(
          Effect.gen(function* () {
            const db = yield* DbService;
            yield* db.savePosition(options.position);
            yield* runProgramCycle(program, {
              cycles: options.cycles,
              fallbackMs: 15_000,
              settleMs: 0,
            });
            const audit = yield* AuditService;
            return {
              decisions: asOwner<ReadonlyArray<DecisionRow>>(yield* audit.getRecentDecisions(200)),
              position: yield* db.getPosition(options.position.positionId),
              events: yield* db.getPositionEvents(options.position.poolAddress, 200),
            };
          }),
          layer,
        ),
      ),
    );
  } finally {
    nowSpy.mockRestore();
  }
}

function eventKinds(events: ReadonlyArray<{ metadata: string | null }>): string[] {
  return events.flatMap((event) => {
    if (event.metadata === null) return [];
    try {
      const parsed: unknown = JSON.parse(event.metadata);
      if (Object.prototype.toString.call(parsed) !== "[object Object]") return [];
      // SAFETY: the JSON object membership was checked above; `kind` is read
      // as an optional member before its type is established at runtime.
      const kind = (parsed as { kind?: unknown }).kind;
      return Object.prototype.toString.call(kind) === "[object String]" ? [String(kind)] : [];
    } catch {
      return [];
    }
  });
}

const POOL = "MarkProvenancePool111111111111111111111111111";
const ENTRY_PRICE = 100;

function basePool(price: number) {
  return makePool({
    address: POOL,
    currentPrice: price,
    tvlUsd: 100_000,
    volume24hUsd: 30_000,
    fees24hUsd: 4_000,
    binStep: 10,
    activeBinId: 5000,
    statsSource: "datapi",
  });
}

function baseConfig(overrides: Partial<AppConfig> = {}): Partial<AppConfig> {
  return {
    watchlistPools: [POOL],
    scanIntervalMs: 300,
    maxPositionsPerPool: 1,
    maxOpenPositions: 3,
    maxPerPoolAllocationPct: 0.4,
    maxEntrySizeUsd: 500,
    entrySizeFloorUsd: 10,
    minEntrySizeUsd: 10,
    minPoolTvlUsd: 10_000,
    minFeeIlRatio: 0,
    volumeAuthThreshold: 0,
    minBinUtilization: 0,
    maxPositionLossPct: 0,
    trailingStopConfirmCycles: 1,
    taGateEnabled: false,
    ilProtectionEnabled: false,
    jupiterTokenRiskEnabled: false,
    exitImpactEnabled: false,
    autoUpdate: false,
    ...overrides,
  };
}

function paperPosition(overrides: Partial<PositionRecord> = {}): PositionRecord {
  return makePosition({
    poolAddress: POOL,
    positionId: "paper-mark-provenance",
    positionPubKey: null,
    depositedUsd: 1_000,
    currentValueUsd: 1_000,
    entryPriceUsd: ENTRY_PRICE,
    entryAmountXUsd: 500,
    entryAmountYUsd: 500,
    lowerBinId: 4980,
    upperBinId: 5020,
    timestamp: Date.now() - 3_600_000,
    ...overrides,
  });
}

describe("trailing peak provenance", () => {
  it("does not raise the trailing peak from an unknown live mark", async () => {
    const now = Date.now();
    const position = makePosition({
      poolAddress: POOL,
      positionId: "live-trailing-provenance",
      positionPubKey: "LiveTrailingProvenance1111111111111111111111",
      depositedUsd: 1_000,
      currentValueUsd: 1_000,
      entryPriceUsd: ENTRY_PRICE,
      entryAmountXUsd: 500,
      entryAmountYUsd: 500,
      lowerBinId: 4980,
      upperBinId: 5020,
      timestamp: now - 3_600_000,
    });
    const out = await runScenario({
      pool: POOL,
      position,
      cycles: 4,
      // Fresh pool price 150 => the blind HODL fallback would print $1,250,
      // 13.6% above the later verified $1,080 mark (a 10% trailing breach).
      poolStateAt: () => basePool(150),
      markAt: (cycle) => (cycle === 0 ? null : 1_080),
      config: baseConfig({ paperTrading: false, trailingStopPct: 0.1 }),
    });
    expect(
      out.decisions.some(
        (decision) => decision.action === "EXIT" && decision.reasoning.includes("[trailing-stop]"),
      ),
      stringifySafe(out.decisions),
    ).toBe(false);
    // The verified mark — not the blind fallback — becomes the peak.
    expect(out.position?.highestValueUsd ?? 0).toBeCloseTo(1_080, 6);
  });

  it("never latches a single-step 1,489× mark spike into the trailing peak", async () => {
    // Live HELP/SOL (2026-12-26): a $52.87 position saw a glitched
    // $78,750.28 mark, latched it as the peak, and exited on the next
    // verified mark via "[trailing-stop] value dropped 99.9%". The peak
    // guard must refuse that ratchet; the following verified mark still
    // advances normally.
    const now = Date.now();
    const position = makePosition({
      poolAddress: POOL,
      positionId: "live-peak-spike",
      positionPubKey: "LivePeakSpike11111111111111111111111111111",
      depositedUsd: 52.87,
      currentValueUsd: 52.87,
      entryPriceUsd: ENTRY_PRICE,
      entryAmountXUsd: 26.435,
      entryAmountYUsd: 26.435,
      lowerBinId: 4980,
      upperBinId: 5020,
      timestamp: now - 600_000,
    });
    const out = await runScenario({
      pool: POOL,
      position,
      cycles: 2,
      poolStateAt: () => basePool(ENTRY_PRICE),
      markAt: (cycle) => (cycle === 0 ? 78_750.28 : 53.5),
      config: baseConfig({ paperTrading: false, trailingStopPct: 0.1 }),
    });
    expect(
      out.decisions.some(
        (decision) => decision.action === "EXIT" && decision.reasoning.includes("[trailing-stop]"),
      ),
      stringifySafe(out.decisions),
    ).toBe(false);
    // The glitch never entered the peak; the next verified mark did.
    expect(out.position?.highestValueUsd ?? 0).toBeCloseTo(53.5, 6);
  });

  it("keeps an uncorroborated spike out of currentValueUsd, the peak, and every mark gate", async () => {
    const now = Date.now();
    const position = makePosition({
      poolAddress: POOL,
      positionId: "live-peak-spike-state",
      positionPubKey: "LivePeakSpikeState111111111111111111111111",
      depositedUsd: 52.87,
      currentValueUsd: 52.87,
      highestValueUsd: 52.87,
      entryPriceUsd: ENTRY_PRICE,
      entryAmountXUsd: 26.435,
      entryAmountYUsd: 26.435,
      lowerBinId: 4980,
      upperBinId: 5020,
      timestamp: now - 600_000,
    });
    const out = await runScenario({
      pool: POOL,
      position,
      cycles: 1,
      poolStateAt: () => basePool(ENTRY_PRICE),
      markAt: () => 78_750.28,
      config: baseConfig({ paperTrading: false, trailingStopPct: 0.1 }),
    });
    // The glitch never becomes the mark: the prior accepted $52.87 is kept
    // (compounding reads currentValueUsd) and the peak is unchanged.
    expect(out.position?.currentValueUsd).toBeCloseTo(52.87, 6);
    expect(out.position?.highestValueUsd).toBeCloseTo(52.87, 6);
    expect(
      out.decisions.some((decision) => decision.action === "EXIT"),
      stringifySafe(out.decisions),
    ).toBe(false);
  });

  it("keeps a >5× mark rejected across cached repeats inside the 60s window", async () => {
    // The adapter serves the same cached mark for 60s: neither the first read
    // nor a 5s replay may enter currentValueUsd or the peak.
    const now = Date.now();
    const position = makePosition({
      poolAddress: POOL,
      positionId: "live-cached-spike-repeats",
      positionPubKey: "LiveCachedSpikeRepeats111111111111111111111",
      depositedUsd: 100,
      currentValueUsd: 100,
      highestValueUsd: 100,
      entryPriceUsd: ENTRY_PRICE,
      entryAmountXUsd: 50,
      entryAmountYUsd: 50,
      lowerBinId: 4980,
      upperBinId: 5020,
      timestamp: now - 3_600_000,
    });
    const out = await runSingleProgramScenario({
      position,
      config: baseConfig({
        paperTrading: false,
        trailingStopPct: 0.05,
        trailingStopConfirmCycles: 1,
        positionRiskPollMs: 0,
        scanIntervalMs: 120,
      }),
      poolPrice: ENTRY_PRICE,
      marks: [600, 600],
      clockMs: [now, now + 5_000],
      cycles: 2,
    });
    expect(out.position?.currentValueUsd ?? 0).toBeCloseTo(100, 6);
    expect(out.position?.highestValueUsd ?? 0).toBeCloseTo(100, 6);
    expect(out.decisions.some((decision) => decision.action === "EXIT")).toBe(false);
  });

  it("corroborates legitimate >5× overnight appreciation with a second fresh read, then trips the trailing stop", async () => {
    // $100 → $600 while the process was stopped is a real >5× step that the
    // single-read guard alone would freeze at $100 forever. A cached repeat
    // 5s later must NOT confirm it; the read at +66s (past the 60s adapter
    // cache) does. A later $530 print (−11.7%) must then trip the stop.
    const now = Date.now();
    const position = makePosition({
      poolAddress: POOL,
      positionId: "live-overnight-appreciation",
      positionPubKey: "LiveOvernightAppreciation111111111111111111",
      depositedUsd: 100,
      currentValueUsd: 100,
      highestValueUsd: 100,
      entryPriceUsd: ENTRY_PRICE,
      entryAmountXUsd: 50,
      entryAmountYUsd: 50,
      lowerBinId: 4980,
      upperBinId: 5020,
      timestamp: now - 86_400_000,
    });
    const out = await runSingleProgramScenario({
      position,
      config: baseConfig({
        // Shadow profile: the protective EXIT is decided and audited but never
        // submitted (a live close would need a funded wallet).
        paperTrading: false,
        autonomousTokenMode: "shadow",
        trailingStopPct: 0.05,
        trailingStopConfirmCycles: 1,
        positionRiskPollMs: 0,
        scanIntervalMs: 120,
      }),
      poolPrice: ENTRY_PRICE,
      marks: [600, 600, 600, 530],
      clockMs: [now, now + 5_000, now + 66_000, now + 67_000],
      cycles: 4,
    });
    // The $600 only becomes the peak after the third, genuinely fresh read.
    expect(out.position?.highestValueUsd ?? 0).toBeCloseTo(600, 6);
    const trailing = out.decisions.filter(
      (decision) => decision.action === "EXIT" && decision.reasoning.includes("[trailing-stop]"),
    );
    expect(trailing).toHaveLength(1);
    expect(trailing[0]?.reasoning).toContain("peak $600.00");
    expect(trailing[0]?.reasoning).toContain("11.7%");
    // The drawdown breach is what triggers protection; execution is the
    // unchanged downstream path (shadow here).
    expect(trailing[0]?.action).toBe("EXIT");
  });
});

describe("launch lifecycle mark provenance", () => {
  it("requires a verified mark for launch take-profit", async () => {
    const now = Date.now();
    const position = makePosition({
      poolAddress: POOL,
      positionId: "live-launch-tp-provenance",
      positionPubKey: "LiveLaunchTpProvenance111111111111111111111",
      positionMode: "launch",
      depositedUsd: 1_000,
      currentValueUsd: 1_000,
      highestValueUsd: 1_000,
      entryPriceUsd: ENTRY_PRICE,
      entryAmountXUsd: 500,
      entryAmountYUsd: 500,
      lowerBinId: 4980,
      upperBinId: 5020,
      timestamp: now - 3_600_000,
    });
    const config = baseConfig({
      paperTrading: false,
      launchTakeProfitPct: 0.1,
      launchExitDrawdownPct: 0.9,
      launchTimeboxHours: 100,
      trailingStopPct: 0.99,
    });
    // Blind cycles: the HODL fallback at the fresh pool price prints +25%,
    // but the mark itself is unknown — TP must not vote.
    const blind = await runScenario({
      pool: POOL,
      position,
      cycles: 2,
      poolStateAt: () => basePool(150),
      markAt: () => null,
      config,
    });
    expect(
      blind.decisions.some(
        (decision) => decision.action === "EXIT" && decision.reasoning.includes("[launch-tp]"),
      ),
      stringifySafe(blind.decisions),
    ).toBe(false);

    // A verified mark of the same value still fires the rule.
    const verified = await runScenario({
      pool: POOL,
      position,
      cycles: 2,
      poolStateAt: () => basePool(150),
      markAt: () => 1_250,
      config,
    });
    expect(
      verified.decisions.some(
        (decision) => decision.action === "EXIT" && decision.reasoning.includes("[launch-tp]"),
      ),
      stringifySafe(verified.decisions),
    ).toBe(true);
  });

  it("disables launch drawdown on a cached pool price but fires on a fresh one", async () => {
    const position = paperPosition({
      positionId: "paper-launch-drawdown-provenance",
      positionMode: "launch",
      highestValueUsd: 1_000,
    });
    const out = await runScenario({
      pool: POOL,
      position,
      cycles: 2,
      // Both cycles fail the live pool read: the only price is the cached
      // snapshot crash (the market already recovered), so drawdown must not
      // vote.
      poolStateAt: () => null,
      seedSnapshotPrice: 50,
      config: baseConfig({
        paperTrading: true,
        launchExitDrawdownPct: 0.25,
        launchTimeboxHours: 100,
        launchTakeProfitPct: 0.2,
        trailingStopPct: 0.99,
      }),
    });
    expect(
      out.decisions.some(
        (decision) =>
          decision.action === "EXIT" && decision.reasoning.includes("[launch-drawdown]"),
      ),
      stringifySafe(out.decisions),
    ).toBe(false);

    // A fresh crash print still votes (the guard suppresses provenance, not
    // the rule).
    const fresh = await runScenario({
      pool: POOL,
      position,
      cycles: 2,
      poolStateAt: () => basePool(50),
      config: baseConfig({
        paperTrading: true,
        launchExitDrawdownPct: 0.25,
        launchTimeboxHours: 100,
        launchTakeProfitPct: 0.2,
        trailingStopPct: 0.99,
      }),
    });
    expect(
      fresh.decisions.some(
        (decision) =>
          decision.action === "EXIT" && decision.reasoning.includes("[launch-drawdown]"),
      ),
      stringifySafe(fresh.decisions),
    ).toBe(true);
  });
});

describe("launch fee/IL provenance", () => {
  it("keeps stale fee/IL inputs out of launch EXIT evaluation", async () => {
    const position = paperPosition({
      positionId: "paper-launch-fee-il-provenance",
      positionMode: "launch",
      highestValueUsd: 1_000,
    });
    const config = baseConfig({
      paperTrading: true,
      launchExitDrawdownPct: 0.9,
      launchTimeboxHours: 100,
      launchTakeProfitPct: 0.9,
      trailingStopPct: 0.99,
    });
    // The cached snapshot claims a datapi source, positive TVL and zero fees.
    // A source label is not an observation: the degraded cycle must not turn
    // that into a measured fee/IL ratio of 0 and exit every launch position.
    const stale = await runScenario({
      pool: POOL,
      position,
      cycles: 2,
      poolStateAt: () => null,
      seedSnapshotPrice: 100,
      seedSnapshotFeesUsd: 0,
      config,
    });
    expect(
      stale.decisions.some(
        (decision) => decision.action === "EXIT" && decision.reasoning.includes("[launch-fee-il]"),
      ),
      stringifySafe(stale.decisions),
    ).toBe(false);

    // A fresh zero-fee datapi observation still votes — the guard suppresses
    // stale inputs, not the rule.
    const fresh = await runScenario({
      pool: POOL,
      position,
      cycles: 2,
      poolStateAt: () =>
        makePool({
          ...basePool(100),
          fees24hUsd: 0,
          statsSource: "datapi",
        }),
      config,
    });
    expect(
      fresh.decisions.some(
        (decision) => decision.action === "EXIT" && decision.reasoning.includes("[launch-fee-il]"),
      ),
      stringifySafe(fresh.decisions),
    ).toBe(true);
  });
});

describe("TA profit-lock provenance", () => {
  // Scaled extended-top closes (%B >= 1, Supertrend down); latest price 141.195
  // lifts the paper CLMM mark above the $1,000 deposit so profit-lock would
  // vote if a cached mark were trusted.
  const TA_PROFIT_LOCK_CLOSES = [
    100, 98.975, 100.078, 99.28, 97.395, 98.735, 96.822, 96.433, 95.349, 94.886, 96.694, 96.35,
    95.207, 93.562, 94.122, 96.081, 97.649, 95.713, 94.395, 92.993, 92.578, 91.953, 92.71, 92.486,
    91.141, 92.873, 90.912, 91.783, 91.874, 91.279, 93.164, 92.01, 92.755, 92.193, 91.203, 92.354,
    91.701, 91.745, 92.702, 92.702, 94.13,
  ].map((price) => price * 1.5);
  const latestPrice = TA_PROFIT_LOCK_CLOSES.at(-1)!;

  it("requires a verified mark for TA profit-lock (cached paper mark stays silent, fresh fires)", async () => {
    const position = paperPosition({ positionId: "paper-ta-profit-lock-provenance" });
    const config = baseConfig({
      paperTrading: true,
      taGateEnabled: true,
      taExhaustionEnabled: false,
      maxPositionLossPct: 0,
      trailingStopPct: 0.99,
      launchTimeboxHours: 100,
    });
    const cached = await runScenario({
      pool: POOL,
      position,
      cycles: 2,
      poolStateAt: () => null,
      seedCloses: TA_PROFIT_LOCK_CLOSES,
      config,
    });
    expect(
      cached.decisions.some(
        (decision) => decision.action === "EXIT" && decision.reasoning.includes("[ta-profit-lock]"),
      ),
      stringifySafe(cached.decisions),
    ).toBe(false);

    const fresh = await runScenario({
      pool: POOL,
      position,
      cycles: 2,
      poolStateAt: () => basePool(latestPrice),
      seedCloses: TA_PROFIT_LOCK_CLOSES,
      config,
    });
    expect(
      fresh.decisions.some(
        (decision) => decision.action === "EXIT" && decision.reasoning.includes("[ta-profit-lock]"),
      ),
      stringifySafe(fresh.decisions),
    ).toBe(true);
  });
});

describe("paper fee accrual provenance", () => {
  it("does not accrue or compound paper fees from cached pool inputs", async () => {
    const position = paperPosition({ positionId: "paper-accrual-provenance" });
    const stale = await runScenario({
      pool: POOL,
      position,
      cycles: 2,
      poolStateAt: () => null,
      seedSnapshotPrice: 100,
      config: baseConfig({
        paperTrading: true,
        autoCompoundFees: true,
        feeDestination: "compound",
        feeClaimIntervalMs: 0,
        minCompoundFeesUsd: 0,
        compoundGasBufferUsd: 0,
        rebalanceGasCostSol: 0.00003,
        solPriceUsd: 150,
        maxPerPoolAllocationPct: 0.9,
      }),
    });
    expect(eventKinds(stale.events)).not.toContain("paper_accrual");
    expect(eventKinds(stale.events)).not.toContain("paper_compound");
    expect(stale.position?.cumulativeFeesClaimedUsd ?? 0).toBe(0);

    const fresh = await runScenario({
      pool: POOL,
      position,
      cycles: 2,
      poolStateAt: () => basePool(100),
      config: baseConfig({
        paperTrading: true,
        autoCompoundFees: true,
        feeDestination: "compound",
        feeClaimIntervalMs: 0,
        minCompoundFeesUsd: 0,
        compoundGasBufferUsd: 0,
        rebalanceGasCostSol: 0.00003,
        solPriceUsd: 150,
        maxPerPoolAllocationPct: 0.9,
      }),
    });
    expect(eventKinds(fresh.events)).toContain("paper_accrual");
    expect(fresh.position?.cumulativeFeesClaimedUsd ?? 0).toBeGreaterThan(0);
  });
});
