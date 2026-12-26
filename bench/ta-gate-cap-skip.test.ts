import { describe, it, expect } from "vitest";
import { Effect } from "effect";
import { program } from "../engine/program.js";
import { AuditService, DbService } from "../engine/services.js";
import { resetGeckoOhlcvCache } from "../engine/gecko-ohlcv-service.js";
import { setGeckoRequestIntervalMsForTest } from "../engine/gecko-pacer.js";
import type { AppConfig } from "../engine/config-service.js";
import {
  asOwner,
  makeAdapter,
  makeDatapiStats,
  makePosition,
  makePool,
  makeTestLayer,
  mockFetch,
  runProgramCycle,
  type DecisionRow,
} from "./helpers.js";

const POOL = "TaGateCapPool111111111111111111111111111111";
const TOKEN_X = "So11111111111111111111111111111111111111112";
const TOKEN_Y = "TaGateQuoteMint111111111111111111111111111";
const ACTIVE_BIN = 5000;
const BIN_STEP = 100;
const POOL_PRICE = 190;

const BASE_CONFIG: Partial<AppConfig> = {
  watchlistPools: [POOL],
  paperTrading: true,
  paperPortfolioUsd: 300,
  maxOpenPositions: 3,
  maxPositionsPerPool: 1,
  maxPerPoolAllocationPct: 0.4,
  maxEntrySizeUsd: 100,
  maxEntrySizePct: 0.4,
  entrySizeFloorUsd: 10,
  minEntrySizeUsd: 10,
  maxRebalanceRangeBins: 200,
  volatilityAdaptiveRanges: false,
  entryRangeHalfWidthBins: 0,
  taGateEnabled: true,
  ilProtectionEnabled: false,
  jupiterTokenRiskEnabled: false,
  exitImpactEnabled: false,
};

interface DailyBars {
  readonly closes: ReadonlyArray<number>;
}

const FLAT_BARS: DailyBars = {
  closes: Array.from({ length: 30 }, (_, i) => 150 + (i % 3) * 0.5),
};

const EXTENDED_TOP_BARS: DailyBars = (() => {
  const closes = Array.from({ length: 40 }, (_, i) => 200 - 2.5 * i);
  closes.push(185);
  return { closes };
})();

function mockOhlcv(bars: DailyBars) {
  let calls = 0;
  const restore = mockFetch((url: string | URL | Request) => {
    const href = url instanceof URL ? url.href : url instanceof Request ? url.url : url;
    if (href.includes("/ohlcv/day")) {
      calls += 1;
      const baseTs = 1_800_000_000;
      const rows = bars.closes
        .map((close, i) => {
          const open = i === 0 ? close : bars.closes[i - 1]!;
          const high = Math.max(open, close) + (bars === EXTENDED_TOP_BARS ? 30 : 1);
          const low = Math.min(open, close) - 1;
          return [baseTs + i * 86_400, open, high, low, close, 1_000];
        })
        .reverse();
      return Promise.resolve(
        new Response(
          JSON.stringify({
            data: { attributes: { ohlcv_list: rows } },
            meta: { base: { address: TOKEN_X }, quote: { address: TOKEN_Y } },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
      );
    }
    return Promise.resolve(new Response("{}", { status: 404 }));
  });
  return { restore, calls: () => calls };
}

function candidatePool() {
  return makePool({
    address: POOL,
    tokenX: TOKEN_X,
    tokenY: TOKEN_Y,
    binStep: BIN_STEP,
    activeBinId: ACTIVE_BIN,
    currentPrice: POOL_PRICE,
    tvlUsd: 200_000,
    volume24hUsd: 800_000,
    fees24hUsd: 15_000,
  });
}

function runCycle(opts: {
  readonly bars: DailyBars;
  readonly config?: Partial<AppConfig>;
  readonly seedPosition?: boolean;
}) {
  const fetchMock = mockOhlcv(opts.bars);
  const layer = makeTestLayer({
    adapter: makeAdapter({ [POOL]: candidatePool() }),
    datapi: {
      getPoolData: (addr: string) =>
        Effect.succeed(
          addr === POOL
            ? makeDatapiStats({
                address: POOL,
                tvlUsd: 200_000,
                volume24hUsd: 800_000,
                fees24hUsd: 15_000,
                tokenXPriceUsd: POOL_PRICE,
                tokenYPriceUsd: 1,
              })
            : null,
        ),
    },
    configOverrides: { ...BASE_CONFIG, ...opts.config },
  });
  const test = Effect.gen(function* () {
    const db = yield* DbService;
    if (opts.seedPosition) {
      yield* db.savePosition(makePosition({ poolAddress: POOL }));
    }
    yield* runProgramCycle(program, { fallbackMs: 3_000 });
    const audit = yield* AuditService;
    const decisions = yield* audit.getRecentDecisions(200);
    return { decisions, ohlcvCalls: fetchMock.calls() };
  });
  setGeckoRequestIntervalMsForTest(0);
  return Effect.runPromise(
    asOwner<
      Effect.Effect<{ decisions: ReadonlyArray<DecisionRow>; ohlcvCalls: number }, Error, never>
    >(Effect.provide(test, layer)),
  ).finally(() => {
    fetchMock.restore();
    resetGeckoOhlcvCache();
    setGeckoRequestIntervalMsForTest(2_100);
  });
}

describe("TA gate skips the Gecko fetch for cap-blocked normal entries", () => {
  it("issues no Gecko request when the open-position cap is full and rotation is off", async () => {
    const { decisions, ohlcvCalls } = await runCycle({
      bars: EXTENDED_TOP_BARS,
      config: { maxOpenPositions: 1, maxPositionsPerPool: 2 },
      seedPosition: true,
    });
    expect(ohlcvCalls).toBe(0);
    const rejections = decisions.filter(
      (d) => d.poolAddress === POOL && d.action === "ENTER" && !d.executed,
    );
    expect(
      rejections.some(
        (d) => d.reasoning.startsWith("[alloc-gate]") || d.reasoning.startsWith("[entry-size]"),
      ),
    ).toBe(true);
    expect(decisions.some((d) => d.action === "ENTER" && d.executed)).toBe(false);
    expect(decisions.some((d) => d.reasoning.includes("[ta-gate]"))).toBe(false);
  });

  it("reaches the TA gate when the book has room", async () => {
    const { decisions, ohlcvCalls } = await runCycle({
      bars: EXTENDED_TOP_BARS,
      config: { maxOpenPositions: 1 },
    });
    expect(ohlcvCalls).toBeGreaterThan(0);
    expect(
      decisions.some(
        (d) =>
          d.poolAddress === POOL &&
          d.action === "ENTER" &&
          !d.executed &&
          d.reasoning.includes("[ta-gate]"),
      ),
    ).toBe(true);
    expect(decisions.some((d) => d.action === "ENTER" && d.executed)).toBe(false);
  });

  it("keeps the Gecko TA fetch at the cap when normal-lane rotation is enabled", async () => {
    const { ohlcvCalls } = await runCycle({
      bars: FLAT_BARS,
      config: {
        maxOpenPositions: 1,
        maxPositionsPerPool: 2,
        normalLaneRotationEnabled: true,
      },
      seedPosition: true,
    });
    expect(ohlcvCalls).toBeGreaterThan(0);
  });
});
