/**
 * Program-level wiring for the opt-in RWA market-hours guard (#573).
 *
 * Failure modes enumerated before the code:
 * - enabled guard + closed US session on an enabled RWA pool must reject every
 *   ENTER with an audited `[rwa-market-closed]` reason (no position created);
 * - disabled guard, non-RWA pool, or an open session must remain fully inert
 *   (the same fixture still enters);
 * - pre-close buffer and NYSE holiday must both count as closed;
 * - a held position in a closed-session RWA pool must exit deterministically
 *   at confidence 1 via `[rwa-market-closed]`, while open/disabled sessions do
 *   not fire the guard exit.
 */
import { describe, it, expect, vi } from "vitest";
import * as Effect from "effect/Effect";
import { program } from "../engine/program.js";
import { rwaMarketHoursGuardInertWarning } from "../engine/market-hours.js";
import {
  AuditService,
  DbService,
  type AdapterApi,
  type DbApi,
  type MeteoraPoolStats,
} from "../engine/services.js";
import type { AppConfig } from "../engine/config-service.js";
import type { PositionRecord } from "../engine/db-service.js";
import type { PoolState } from "../engine/types.js";
import { SOL_MINT } from "../engine/constants.js";
import {
  asOwner,
  makeAdapter,
  makeDatapiStats,
  makePool,
  makePosition,
  makeTestLayer,
  runProgramCycle,
  type DecisionRow,
} from "./helpers.js";

const POOL = "RwaGuardPool111111111111111111111111111111111";
const MEME_MINT = "MemeMintV08Wiring1111111111111111111111111111";
const OTHER_MINT = "OtherRwaMint11111111111111111111111111111111";

const OPEN_NOW = Date.UTC(2026, 0, 15, 15, 0); // Thu 10:00 EST
const CLOSED_NOW = Date.UTC(2026, 0, 17, 15, 0); // Sat 10:00 EST
const PRE_CLOSE_NOW = Date.UTC(2026, 0, 15, 20, 50); // Thu 15:50 EST (15m buffer)
const HOLIDAY_NOW = Date.UTC(2026, 10, 26, 15, 0); // Thanksgiving (NYSE closed)

function rwaPool(overrides: Partial<PoolState> = {}): PoolState {
  return makePool({
    address: POOL,
    tokenX: SOL_MINT,
    tokenY: MEME_MINT,
    tokenYSymbol: "MEME",
    tvlUsd: 100_000,
    fees24hUsd: 5_000,
    volume24hUsd: 500_000,
    ...overrides,
  });
}

function rwaStats(overrides: Partial<MeteoraPoolStats> = {}): MeteoraPoolStats {
  return makeDatapiStats({
    address: POOL,
    tvlUsd: 100_000,
    fees24hUsd: 5_000,
    volume24hUsd: 500_000,
    tokenXFreezeAuthorityDisabled: true,
    tokenYFreezeAuthorityDisabled: true,
    tokenXPriceUsd: 150,
    tokenYPriceUsd: 1,
    ...overrides,
  });
}

function rwaConfig(overrides: Partial<AppConfig> = {}): Partial<AppConfig> {
  return {
    watchlistPools: [POOL],
    paperTrading: true,
    paperPortfolioUsd: 10_000,
    autoUpdate: false,
    scanIntervalMs: 600_000,
    maxPositionsPerPool: 2,
    maxOpenPositions: 5,
    minPoolTvlUsd: 10_000,
    marketScanEnabled: false,
    marketScanRunnerEnabled: true,
    marketScanRunnerMinFeeApr: 500,
    marketScanRunnerConfirmCycles: 1,
    dustExitUsd: 0,
    ...overrides,
  };
}

function guardConfig(enabled: boolean, mints: ReadonlyArray<string>): Partial<AppConfig> {
  return {
    rwaMarketHoursGuardEnabled: enabled,
    rwaMints: new Set(mints),
    rwaPreCloseBufferMinutes: 15,
  };
}

function liveAdapter(overrides: Partial<AdapterApi> = {}): AdapterApi {
  return makeAdapter(
    { [POOL]: rwaPool() },
    {
      hasWallet: () => true,
      getWalletAddress: () => "MockWallet111111111111111111111111111111111",
      getWalletBalanceUsd: () => Effect.succeed(10_000),
      getWalletHoldings: () =>
        Effect.succeed(new Map<string, { amountAtomic: bigint; decimals: number }>()),
      getNativeSolBalance: () => Effect.succeed(10_000_000_000n),
      getTokenPrices: () => Effect.succeed({ [SOL_MINT]: 150, [MEME_MINT]: 1 }),
      getTokenDecimals: () => Effect.succeed(9),
      getTokenBalance: () => Effect.succeed(0n),
      ...overrides,
    },
  );
}

type GuardDecisionRow = DecisionRow & { readonly confidence: number };

type CycleOutcome = {
  readonly decisions: ReadonlyArray<GuardDecisionRow>;
  readonly openPositions: ReadonlyArray<PositionRecord>;
  readonly closedPositions: ReadonlyArray<PositionRecord>;
};

async function runGuardCycle(options: {
  readonly nowMs: number;
  readonly config?: Partial<AppConfig>;
  readonly adapter?: AdapterApi;
  readonly seedPosition?: boolean;
}): Promise<CycleOutcome> {
  const layer = makeTestLayer({
    adapter: options.adapter ?? makeAdapter({ [POOL]: rwaPool() }),
    datapi: { getPoolData: () => Effect.succeed(rwaStats()) },
    configOverrides: rwaConfig(options.config),
  });
  const spy = vi.spyOn(Date, "now").mockReturnValue(options.nowMs);
  try {
    const test = Effect.gen(function* () {
      const db: DbApi = yield* DbService;
      if (options.seedPosition === true) {
        yield* db.savePosition(
          makePosition({
            poolAddress: POOL,
            positionPubKey: null,
            timestamp: options.nowMs - 3_600_000,
            depositedUsd: 100,
            currentValueUsd: 100,
          }),
        );
      }
      yield* runProgramCycle(program);
      const audit = yield* AuditService;
      return {
        decisions: yield* audit.getRecentDecisions(300),
        openPositions: yield* db.getAllPositions(),
        closedPositions: yield* db.getClosedPositions(),
      };
    });
    return await Effect.runPromise(
      asOwner<Effect.Effect<CycleOutcome, Error, never>>(Effect.provide(test, layer)),
    );
  } finally {
    spy.mockRestore();
  }
}

describe("RWA market-hours guard empty-list warning helper", () => {
  it("warns only when enabled with no curated RWA mints and never invents defaults", () => {
    expect(rwaMarketHoursGuardInertWarning({ enabled: false, rwaMints: new Set() })).toBeNull();
    expect(
      rwaMarketHoursGuardInertWarning({ enabled: true, rwaMints: new Set([MEME_MINT]) }),
    ).toBeNull();
    expect(rwaMarketHoursGuardInertWarning({ enabled: true })).toContain("RWA_MINTS is empty");
    const warning = rwaMarketHoursGuardInertWarning({ enabled: true, rwaMints: new Set() });
    expect(warning).toContain("inert");
    expect(warning).toContain("RWA_MARKET_HOURS_GUARD_ENABLED=true");
    expect(warning).toContain("operator-curated");
  });
});

describe("RWA market-hours guard program wiring (paper)", () => {
  it("rejects RWA ENTER while closed with an audited [rwa-market-closed] risk reason", async () => {
    const outcome = await runGuardCycle({
      nowMs: CLOSED_NOW,
      config: guardConfig(true, [MEME_MINT]),
    });
    expect(outcome.decisions.some((d) => d.action === "ENTER" && d.executed)).toBe(false);
    expect(outcome.openPositions).toHaveLength(0);
    const rejected = outcome.decisions.find(
      (d) => d.action === "ENTER" && !d.executed && d.reasoning.includes("[rwa-market-closed]"),
    );
    expect(
      rejected,
      `expected audited [rwa-market-closed] ENTER rejection, got: ${JSON.stringify(
        outcome.decisions.map((d) => `${d.action}:${d.executed}:${d.reasoning}`),
      )}`,
    ).toBeDefined();
    expect(rejected?.riskResult.approved).toBe(false);
    expect(rejected?.riskResult.reason).toContain("[rwa-market-closed]");
  }, 20_000);

  it("is inert when the guard is disabled on a closed-session RWA pool", async () => {
    const outcome = await runGuardCycle({
      nowMs: CLOSED_NOW,
      config: guardConfig(false, [MEME_MINT]),
    });
    expect(outcome.decisions.some((d) => d.action === "ENTER" && d.executed)).toBe(true);
    expect(
      outcome.decisions.some((d) => d.reasoning.includes("[rwa-market-closed]")),
      "disabled guard must never emit the RWA tag",
    ).toBe(false);
  }, 20_000);

  it("is inert on a non-RWA pool while closed", async () => {
    const outcome = await runGuardCycle({
      nowMs: CLOSED_NOW,
      config: guardConfig(true, [OTHER_MINT]),
    });
    expect(outcome.decisions.some((d) => d.action === "ENTER" && d.executed)).toBe(true);
    expect(outcome.decisions.some((d) => d.reasoning.includes("[rwa-market-closed]"))).toBe(false);
  }, 20_000);

  it("allows RWA ENTER during the open US equity session", async () => {
    const outcome = await runGuardCycle({
      nowMs: OPEN_NOW,
      config: guardConfig(true, [MEME_MINT]),
    });
    expect(outcome.decisions.some((d) => d.action === "ENTER" && d.executed)).toBe(true);
    expect(
      outcome.decisions.some(
        (d) => d.action === "ENTER" && d.reasoning.includes("[rwa-market-closed]"),
      ),
    ).toBe(false);
  }, 20_000);

  it("treats the pre-close buffer and NYSE holiday as closed", async () => {
    for (const nowMs of [PRE_CLOSE_NOW, HOLIDAY_NOW]) {
      const outcome = await runGuardCycle({
        nowMs,
        config: guardConfig(true, [MEME_MINT]),
      });
      expect(
        outcome.decisions.some((d) => d.action === "ENTER" && d.executed),
        `closed session at ${new Date(nowMs).toISOString()} must not ENTER`,
      ).toBe(false);
      expect(
        outcome.decisions.some(
          (d) => d.action === "ENTER" && !d.executed && d.reasoning.includes("[rwa-market-closed]"),
        ),
        `expected audited [rwa-market-closed] rejection at ${new Date(nowMs).toISOString()}`,
      ).toBe(true);
    }
  }, 30_000);

  it("exits an open RWA position deterministically at confidence 1 while closed", async () => {
    const outcome = await runGuardCycle({
      nowMs: CLOSED_NOW,
      config: guardConfig(true, [MEME_MINT]),
      seedPosition: true,
    });
    const rwaExit = outcome.decisions.find(
      (d) =>
        d.action === "EXIT" &&
        d.executed &&
        d.reasoning.includes("[rwa-market-closed]") &&
        d.confidence === 1,
    );
    expect(
      rwaExit,
      `expected deterministic [rwa-market-closed] EXIT, got: ${JSON.stringify(
        outcome.decisions.map((d) => `${d.action}:${d.executed}:${d.confidence}:${d.reasoning}`),
      )}`,
    ).toBeDefined();
    expect(outcome.closedPositions.length).toBeGreaterThan(0);
  }, 20_000);

  it("does not fire the RWA EXIT while disabled or while the session is open", async () => {
    for (const scenario of [
      { nowMs: OPEN_NOW, config: guardConfig(true, [MEME_MINT]) },
      { nowMs: CLOSED_NOW, config: guardConfig(false, [MEME_MINT]) },
    ] as const) {
      const outcome = await runGuardCycle({
        nowMs: scenario.nowMs,
        config: scenario.config,
        seedPosition: true,
      });
      expect(
        outcome.decisions.some(
          (d) => d.action === "EXIT" && d.reasoning.includes("[rwa-market-closed]"),
        ),
      ).toBe(false);
    }
  }, 30_000);
});

describe("RWA market-hours guard program wiring (live mock)", () => {
  it("blocks RWA ENTER while closed without calling adapter.enterPosition", async () => {
    let enterCalls = 0;
    const adapter = liveAdapter({
      enterPosition: () => {
        enterCalls += 1;
        return Effect.succeed({
          positionPubKey: "mock-pos",
          txSignature: "mock-tx",
          depositMode: "two-sided" as const,
          amountXUsd: 50,
          amountYUsd: 50,
          entryOverheadUsd: 2,
        });
      },
    });
    const closed = await runGuardCycle({
      nowMs: CLOSED_NOW,
      config: { ...rwaConfig({ paperTrading: false }), ...guardConfig(true, [MEME_MINT]) },
      adapter,
    });
    expect(enterCalls).toBe(0);
    expect(
      closed.decisions.some(
        (d) =>
          d.action === "ENTER" &&
          !d.executed &&
          d.reasoning.includes("[rwa-market-closed]") &&
          d.riskResult.reason.includes("[rwa-market-closed]"),
      ),
    ).toBe(true);

    const open = await runGuardCycle({
      nowMs: OPEN_NOW,
      config: { ...rwaConfig({ paperTrading: false }), ...guardConfig(true, [MEME_MINT]) },
      adapter,
    });
    expect(
      open.decisions.some(
        (d) => d.action === "ENTER" && d.reasoning.includes("[rwa-market-closed]"),
      ),
    ).toBe(false);
  }, 30_000);
});
