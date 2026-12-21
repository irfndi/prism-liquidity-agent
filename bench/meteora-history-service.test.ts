/**
 * meteora-history-service: gross-PnL provenance, cached/paced HTTP, and
 * capital-time analytics.
 *
 * Failure modes covered: presenting Data-API PnL as net-after-swap PnL; a
 * failed/!ok response crashing a caller; second-precision timestamps read as
 * milliseconds; cache misses inside the TTL; and capital-day math that
 * double-counts overlapping intervals or fabricates metrics with no history.
 */
import { beforeEach, describe, expect, it } from "vitest";
import {
  clearMeteoraHistoryCache,
  computeCapitalTimeMetrics,
  getMeteoraPoolTotalClaims,
  getMeteoraPortfolio,
  getMeteoraPortfolioTotal,
  getMeteoraPositionHistory,
  getMeteoraPositionPnl,
  METEORA_HISTORY_PROVENANCE,
  type CapitalInterval,
  type MeteoraHistoryClientOptions,
} from "../engine/meteora-history-service.js";
import type { JsonValue } from "../engine/types.js";

const WALLET = "SyntheticWallet111111111111111111111111111111";
const POOL = "SyntheticPool11111111111111111111111111111111";
const POSITION = "SyntheticPosition111111111111111111111111111";

const DAY_MS = 24 * 60 * 60 * 1000;

function requestUrl(input: string | URL | Request): string {
  if (input instanceof URL) return input.toString();
  if (input instanceof Request) return input.url;
  return input;
}

function jsonResponse(body: JsonValue, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

const noPacer = { wait: async () => undefined };

function clientOptions(
  fetchImpl: NonNullable<MeteoraHistoryClientOptions["fetchImpl"]>,
  nowMs: () => number = () => 0,
): MeteoraHistoryClientOptions {
  return { fetchImpl, pacer: noPacer, nowMs, ttlMs: 60_000 };
}

beforeEach(() => {
  clearMeteoraHistoryCache();
});

describe("getMeteoraPortfolioTotal", () => {
  it("maps the documented total response and tags provenance", async () => {
    const urls: string[] = [];
    const total = await getMeteoraPortfolioTotal(
      WALLET,
      clientOptions(async (input) => {
        urls.push(requestUrl(input));
        return jsonResponse({
          totalPnlUsd: "250",
          totalPnlSol: "1.5",
          totalPnlPctChange: "12.5",
          totalPnlSolPctChange: "3.2",
        });
      }),
    );
    expect(urls[0]).toContain(`/portfolio/total?user=${WALLET}`);
    expect(total).toMatchObject({
      wallet: WALLET,
      grossLpPnlUsd: 250,
      grossLpPnlSol: 1.5,
      pnlPctChange: 12.5,
      pnlSolPctChange: 3.2,
      provenance: METEORA_HISTORY_PROVENANCE,
    });
    expect(METEORA_HISTORY_PROVENANCE).toBe("meteora-datapi-gross");
  });

  it("caches for the TTL and refreshes at the boundary", async () => {
    let calls = 0;
    let now = 1_000;
    const options = clientOptions(
      async () => {
        calls += 1;
        return jsonResponse({ totalPnlUsd: String(calls) });
      },
      () => now,
    );
    const first = await getMeteoraPortfolioTotal(WALLET, options);
    const cached = await getMeteoraPortfolioTotal(WALLET, options);
    expect(first?.grossLpPnlUsd).toBe(1);
    expect(cached?.grossLpPnlUsd).toBe(1);
    expect(calls).toBe(1);
    now += 60_000;
    const refreshed = await getMeteoraPortfolioTotal(WALLET, options);
    expect(refreshed?.grossLpPnlUsd).toBe(2);
    expect(calls).toBe(2);
  });

  it("starts the TTL when the response is cached, not when the request began", async () => {
    let now = 0;
    let calls = 0;
    const options: MeteoraHistoryClientOptions = {
      ttlMs: 100,
      nowMs: () => now,
      pacer: { wait: async () => undefined },
      fetchImpl: async () => {
        calls += 1;
        now += 120; // slow round trip consumes more than the TTL
        return jsonResponse({ totalPnlUsd: String(calls) });
      },
    };
    expect((await getMeteoraPortfolioTotal(WALLET, options))?.grossLpPnlUsd).toBe(1);
    now += 50; // still inside the TTL measured from insertion
    expect((await getMeteoraPortfolioTotal(WALLET, options))?.grossLpPnlUsd).toBe(1);
    expect(calls).toBe(1);
  });

  it("fails open to null on error, non-OK, or a rejected request", async () => {
    expect(
      await getMeteoraPortfolioTotal(
        WALLET,
        clientOptions(async () => jsonResponse({ error: "down" }, 503)),
      ),
    ).toBeNull();
    expect(
      await getMeteoraPortfolioTotal(
        WALLET,
        clientOptions(async () => {
          throw new Error("network down");
        }),
      ),
    ).toBeNull();
    expect(
      await getMeteoraPortfolioTotal(
        "   ",
        clientOptions(async () => jsonResponse({})),
      ),
    ).toBeNull();
  });
});

describe("getMeteoraPositionPnl", () => {
  it("returns gross-tagged PnL records with pagination and seconds→ms timestamps", async () => {
    const urls: string[] = [];
    const page = await getMeteoraPositionPnl(
      POOL,
      WALLET,
      { page: 1, pageSize: 1, status: "closed" },
      clientOptions(async (input) => {
        urls.push(requestUrl(input));
        return jsonResponse({
          data: [
            {
              position: "pos-1",
              pool: POOL,
              status: "closed",
              deposited_usd: 100,
              withdrawn_usd: 110,
              fees_usd: 5,
              pnl_usd: 15,
              pnl_sol: 0.1,
              closed_at: 1_700_000_000,
            },
            {
              position: "pos-2",
              deposited_usd: 50,
              withdrawn_usd: 40,
              fees_usd: 2,
            },
          ],
          total_count: 2,
        });
      }),
    );
    expect(urls[0]).toContain(`/positions/${POOL}/pnl`);
    expect(urls[0]).toContain(`user=${WALLET}`);
    expect(urls[0]).toContain("status=closed");
    expect(urls[0]).toContain("page=1");
    expect(urls[0]).toContain("page_size=1");
    expect(page).not.toBeNull();
    expect(page?.hasNext).toBe(true);
    expect(page?.totalCount).toBe(2);
    expect(page?.records[0]).toMatchObject({
      position: "pos-1",
      grossLpPnlUsd: 15,
      grossLpPnlSol: 0.1,
      closedAtMs: 1_700_000_000_000,
      provenance: METEORA_HISTORY_PROVENANCE,
    });
    // No pnl scalar but all components present → gross identity, not null.
    expect(page?.records[1]?.grossLpPnlUsd).toBe(-8);
    expect(page?.records[1]?.closedAtMs).toBeNull();
  });

  it("decodes the documented nested position row and clamps page_size to 100", async () => {
    const urls: string[] = [];
    const page = await getMeteoraPositionPnl(
      POOL,
      WALLET,
      { pageSize: 500, status: "all" },
      clientOptions(async (input) => {
        urls.push(requestUrl(input));
        return jsonResponse({
          hasNext: false,
          page: 1,
          pageSize: 100,
          totalCount: 1,
          positions: [
            {
              positionAddress: "pos-1",
              isClosed: true,
              createdAt: 1_700_000_000,
              closedAt: 1_700_086_400,
              pnlUsd: "15",
              pnlSol: 0.1,
              allTimeDeposits: { total: { usd: "100", sol: "1" } },
              allTimeWithdrawals: { total: { usd: "110", sol: "1.1" } },
              allTimeFees: { total: { usd: "5", sol: "0.05" } },
            },
          ],
        });
      }),
    );
    expect(urls[0]).toContain("page_size=100");
    expect(page).toMatchObject({ page: 1, pageSize: 100, totalCount: 1, hasNext: false });
    expect(page?.records[0]).toMatchObject({
      position: "pos-1",
      status: "closed",
      openedAtMs: 1_700_000_000_000,
      closedAtMs: 1_700_086_400_000,
      depositedUsd: 100,
      withdrawnUsd: 110,
      feesUsd: 5,
      grossLpPnlUsd: 15,
      grossLpPnlSol: 0.1,
    });
  });

  it("does not fabricate PnL when components are incomplete", async () => {
    const page = await getMeteoraPositionPnl(
      POOL,
      WALLET,
      {},
      clientOptions(async () =>
        jsonResponse([{ position: "pos-1", deposited_usd: 100, withdrawn_usd: 110 }]),
      ),
    );
    expect(page?.records[0]?.grossLpPnlUsd).toBeNull();
    expect(page?.hasNext).toBe(false);
  });
});

describe("getMeteoraPortfolio + getMeteoraPositionHistory + total claims", () => {
  it("pages the portfolio pools with days_back and a has_next fallback", async () => {
    const urls: string[] = [];
    const page = await getMeteoraPortfolio(
      WALLET,
      { page: 2, pageSize: 5, daysBack: 7 },
      clientOptions(async (input) => {
        urls.push(requestUrl(input));
        return jsonResponse({
          page: 2,
          pageSize: 5,
          totalCount: 6,
          hasNext: true,
          pools: [
            {
              poolAddress: POOL,
              tokenX: "SOL",
              tokenY: "USDC",
              tokenXMint: "SyntheticSolMint11111111111111111111111111",
              tokenYMint: "SyntheticUsdcMint1111111111111111111111111",
              binStep: "20",
              baseFee: "0.25",
              collectFeeMode: 0,
              totalDeposit: "900",
              totalWithdrawal: "950",
              totalFee: "42.5",
              pnlUsd: "92.5",
              pnlSol: "0.9",
              lastClosedAt: 1_700_000_000,
            },
          ],
        });
      }),
    );
    expect(urls[0]).toContain("days_back=7");
    expect(urls[0]).toContain("page=2");
    expect(page).toMatchObject({ page: 2, pageSize: 5, totalCount: 6, hasNext: true });
    expect(page?.pools[0]).toMatchObject({
      pool: POOL,
      tokenX: "SOL",
      tokenY: "USDC",
      binStep: 20,
      baseFee: 0.25,
      collectFeeMode: 0,
      depositedUsd: 900,
      withdrawnUsd: 950,
      feesUsd: 42.5,
      grossLpPnlUsd: 92.5,
      grossLpPnlSol: 0.9,
      lastClosedAtMs: 1_700_000_000_000,
    });
  });

  it("returns null (not a fake-empty page) when a page request fails", async () => {
    const failing = clientOptions(async () => jsonResponse({ error: "down" }, 503));
    expect(await getMeteoraPortfolio(WALLET, {}, failing)).toBeNull();
    expect(await getMeteoraPositionPnl(POOL, WALLET, {}, failing)).toBeNull();
  });

  it("returns a non-null empty page for a successful empty response", async () => {
    const emptyPortfolio = await getMeteoraPortfolio(
      WALLET,
      {},
      clientOptions(async () => jsonResponse({ pools: [], totalCount: 0, hasNext: false })),
    );
    expect(emptyPortfolio?.pools).toEqual([]);
    const emptyPnl = await getMeteoraPositionPnl(
      POOL,
      WALLET,
      {},
      clientOptions(async () => jsonResponse({ positions: [], totalCount: 0, hasNext: false })),
    );
    expect(emptyPnl?.records).toEqual([]);
  });

  it("maps historical events and converts block-time seconds", async () => {
    const history = await getMeteoraPositionHistory(
      POSITION,
      clientOptions(async () =>
        jsonResponse({
          events: [
            {
              signature: "sig-1",
              eventType: "add",
              blockTime: 1_700_000_000,
              amountXUsd: "50",
              amountYUsd: "50",
              totalUsd: "100",
            },
            {
              signature: "sig-2",
              eventType: "claim_fee",
              createdAt: "2024-01-15T12:00:00Z",
              totalUsd: "1.5",
            },
          ],
        }),
      ),
    );
    expect(history?.position).toBe(POSITION);
    expect(history?.truncated).toBe(false);
    expect(history?.events[0]).toMatchObject({
      signature: "sig-1",
      eventType: "add",
      atMs: 1_700_000_000_000,
      amountXUsd: 50,
      amountYUsd: 50,
      totalUsd: 100,
    });
    expect(history?.events[1]?.atMs).toBe(Date.parse("2024-01-15T12:00:00Z"));
  });

  it("preserves a successful empty-array history instead of returning null", async () => {
    const emptyHistory = await getMeteoraPositionHistory(
      POSITION,
      clientOptions(async () => jsonResponse([])),
    );
    expect(emptyHistory).toMatchObject({ position: POSITION, events: [], truncated: false });
    const wrapped = await getMeteoraPositionHistory(
      POSITION,
      clientOptions(async () => jsonResponse({ data: [] })),
    );
    expect(wrapped).toMatchObject({ events: [], truncated: false });
  });

  it("maps the documented total-claims fields", async () => {
    const urls: string[] = [];
    const claims = await getMeteoraPoolTotalClaims(
      WALLET,
      POOL,
      clientOptions(async (input) => {
        urls.push(requestUrl(input));
        return jsonResponse({
          pool_address: POOL,
          user_address: WALLET,
          total_fee_x_usd: "10",
          total_fee_y_usd: "2.5",
          total_reward_x_usd: "2",
          total_reward_y_usd: "0.5",
          total_claims_usd: "15",
          total_claims_sol: "0.1",
          fee_claim_count: 3,
          reward_claim_count: 1,
        });
      }),
    );
    expect(urls[0]).toContain(`/wallets/${WALLET}/pools/${POOL}/total_claims`);
    expect(claims).toMatchObject({
      totalClaimedUsd: 15,
      totalClaimedSol: 0.1,
      feesUsd: 12.5,
      rewardsUsd: 2.5,
      feeClaimCount: 3,
      rewardClaimCount: 1,
      provenance: METEORA_HISTORY_PROVENANCE,
    });
  });
});

describe("computeCapitalTimeMetrics", () => {
  it("computes USD and SOL capital-time over a single interval", () => {
    const intervals: CapitalInterval[] = [
      {
        depositedUsd: 1_000,
        openedAtMs: 0,
        closedAtMs: 10 * DAY_MS,
        pnlUsd: 100,
        pnlSol: 1,
        entrySolPriceUsd: 100,
      },
    ];
    const metrics = computeCapitalTimeMetrics(intervals, { nowMs: 10 * DAY_MS });
    expect(metrics.windowDays).toBeCloseTo(10, 9);
    expect(metrics.averageDeployedUsd).toBeCloseTo(1_000, 9);
    expect(metrics.capitalDays).toBeCloseTo(10_000, 9);
    expect(metrics.timeInMarketPct).toBeCloseTo(100, 9);
    expect(metrics.totalPnlUsd).toBe(100);
    expect(metrics.returnOnCapitalDaysPct).toBeCloseTo(1, 9);
    expect(metrics.capitalDaysSol).toBeCloseTo(100, 9);
    expect(metrics.totalPnlSol).toBe(1);
    expect(metrics.returnOnCapitalDaysPctSol).toBeCloseTo(1, 9);
  });

  it("counts overlapping intervals once for time-in-market but sums capital-days", () => {
    const metrics = computeCapitalTimeMetrics(
      [
        { depositedUsd: 1_000, openedAtMs: 0, closedAtMs: 10 * DAY_MS, pnlUsd: 100 },
        { depositedUsd: 1_000, openedAtMs: 0, closedAtMs: 5 * DAY_MS, pnlUsd: 50 },
      ],
      { nowMs: 10 * DAY_MS },
    );
    expect(metrics.timeInMarketPct).toBeCloseTo(100, 9);
    expect(metrics.capitalDays).toBeCloseTo(15_000, 9);
    expect(metrics.averageDeployedUsd).toBeCloseTo(1_500, 9);
  });

  it("measures a gapped window and an open interval against now", () => {
    const gapped = computeCapitalTimeMetrics(
      [
        { depositedUsd: 1_000, openedAtMs: 0, closedAtMs: 5 * DAY_MS, pnlUsd: 10 },
        { depositedUsd: 1_000, openedAtMs: 10 * DAY_MS, closedAtMs: 15 * DAY_MS, pnlUsd: 20 },
      ],
      { nowMs: 15 * DAY_MS },
    );
    expect(gapped.timeInMarketPct).toBeCloseTo((10 / 15) * 100, 9);
    expect(gapped.averageDeployedUsd).toBeCloseTo(10_000 / 15, 9);

    const open = computeCapitalTimeMetrics(
      [{ depositedUsd: 500, openedAtMs: 0, closedAtMs: null, pnlUsd: 5 }],
      { nowMs: 4 * DAY_MS },
    );
    expect(open.capitalDays).toBeCloseTo(2_000, 9);
    expect(open.timeInMarketPct).toBeCloseTo(100, 9);
    expect(open.averageDeployedUsd).toBeCloseTo(500, 9);
  });

  it("returns nulls (not fabricated numbers) with no usable history", () => {
    const empty = computeCapitalTimeMetrics([], { nowMs: 5_000 });
    expect(empty).toMatchObject({
      averageDeployedUsd: null,
      capitalDays: null,
      timeInMarketPct: null,
      totalPnlUsd: null,
      returnOnCapitalDaysPct: null,
      capitalDaysSol: null,
      returnOnCapitalDaysPctSol: null,
    });
    const unknownPnl = computeCapitalTimeMetrics(
      [{ depositedUsd: 100, openedAtMs: 0, closedAtMs: DAY_MS }],
      { nowMs: DAY_MS },
    );
    expect(unknownPnl.totalPnlUsd).toBeNull();
    expect(unknownPnl.returnOnCapitalDaysPct).toBeNull();
    expect(unknownPnl.capitalDaysSol).toBeNull();
  });

  it("restricts PnL totals to the requested window", () => {
    const intervals: CapitalInterval[] = [
      { depositedUsd: 1_000, openedAtMs: 0, closedAtMs: DAY_MS, pnlUsd: 10 },
      { depositedUsd: 1_000, openedAtMs: 2 * DAY_MS, closedAtMs: 3 * DAY_MS, pnlUsd: 20 },
    ];
    const metrics = computeCapitalTimeMetrics(intervals, {
      nowMs: 4 * DAY_MS,
      windowStartMs: 2 * DAY_MS,
      windowEndMs: 3 * DAY_MS,
    });
    // The first close realized before the window; only the in-window close counts.
    expect(metrics.totalPnlUsd).toBe(20);
    expect(metrics.capitalDays).toBeCloseTo(1_000, 9);
    expect(metrics.returnOnCapitalDaysPct).toBeCloseTo(2, 9);
  });

  it("keeps the USD return numerator on the capital-days population", () => {
    const intervals: CapitalInterval[] = [
      // Realizes exactly AT the window start: inside the inclusive window check
      // but with zero in-window overlap, so it contributes no capital-days.
      { depositedUsd: 100, openedAtMs: -DAY_MS, closedAtMs: 2 * DAY_MS, pnlUsd: 100 },
      { depositedUsd: 100, openedAtMs: 2 * DAY_MS, closedAtMs: 3 * DAY_MS, pnlUsd: 0 },
    ];
    const metrics = computeCapitalTimeMetrics(intervals, {
      nowMs: 4 * DAY_MS,
      windowStartMs: 2 * DAY_MS,
      windowEndMs: 3 * DAY_MS,
    });
    expect(metrics.capitalDays).toBeCloseTo(100, 9);
    // The in-window known-PnL total still reports the boundary realization...
    expect(metrics.totalPnlUsd).toBe(100);
    // ...but the return only divides PnL by the population that supplied the
    // capital-days, so the zero-overlap interval cannot inflate it.
    expect(metrics.returnOnCapitalDaysPct).toBe(0);
  });

  it("excludes an open position's mark from a bounded window that ended before now", () => {
    const metrics = computeCapitalTimeMetrics(
      [{ depositedUsd: 500, openedAtMs: 0, closedAtMs: null, pnlUsd: 7 }],
      { nowMs: 5 * DAY_MS, windowStartMs: 0, windowEndMs: 2 * DAY_MS },
    );
    expect(metrics.capitalDays).toBeCloseTo(1_000, 9);
    // The mark realizes at now (day 5), outside the day-0..2 window: unknown, not 7.
    expect(metrics.totalPnlUsd).toBeNull();
    expect(metrics.returnOnCapitalDaysPct).toBeNull();
  });

  it("keeps the SOL return numerator on the SOL capital-days population", () => {
    const intervals: CapitalInterval[] = [
      // Realizes exactly AT the window start with a known SOL price: inside the
      // inclusive window check but with zero overlap, so it supplies no SOL
      // capital-days and must not inflate the SOL return.
      {
        depositedUsd: 100,
        openedAtMs: -DAY_MS,
        closedAtMs: 2 * DAY_MS,
        pnlSol: 5,
        entrySolPriceUsd: 100,
      },
      {
        depositedUsd: 100,
        openedAtMs: 2 * DAY_MS,
        closedAtMs: 3 * DAY_MS,
        pnlSol: 0,
        entrySolPriceUsd: 100,
      },
    ];
    const metrics = computeCapitalTimeMetrics(intervals, {
      nowMs: 4 * DAY_MS,
      windowStartMs: 2 * DAY_MS,
      windowEndMs: 3 * DAY_MS,
    });
    expect(metrics.capitalDaysSol).toBeCloseTo(1, 9);
    // The in-window SOL total still reports the boundary realization...
    expect(metrics.totalPnlSol).toBe(5);
    // ...but the SOL return only divides PnL by the population that supplied
    // the SOL capital-days, mirroring the USD return.
    expect(metrics.returnOnCapitalDaysPctSol).toBe(0);
  });

  it("keeps the SOL return numerator and denominator on the same population", () => {
    const metrics = computeCapitalTimeMetrics(
      [
        {
          depositedUsd: 1_000,
          openedAtMs: 0,
          closedAtMs: DAY_MS,
          pnlSol: 0,
          entrySolPriceUsd: 100,
        },
        // Unpriced interval: excluded from SOL capital-days AND the SOL return.
        { depositedUsd: 1_000, openedAtMs: 0, closedAtMs: DAY_MS, pnlSol: 1 },
      ],
      { nowMs: DAY_MS },
    );
    expect(metrics.capitalDaysSol).toBeCloseTo(10, 9);
    expect(metrics.totalPnlSol).toBe(1);
    expect(metrics.returnOnCapitalDaysPctSol).toBeCloseTo(0, 9);
  });

  it("collapses an inferred window when no interval is usable", () => {
    const metrics = computeCapitalTimeMetrics(
      [{ depositedUsd: 0, openedAtMs: 0, closedAtMs: DAY_MS, pnlUsd: 5 }],
      { nowMs: DAY_MS },
    );
    expect(metrics.windowStartMs).toBe(DAY_MS);
    expect(metrics.windowEndMs).toBe(DAY_MS);
    expect(metrics.windowDays).toBe(0);
    expect(metrics.totalPnlUsd).toBeNull();
    // Explicit caller bounds survive even when nothing was deployed inside them.
    const explicit = computeCapitalTimeMetrics(
      [{ depositedUsd: 0, openedAtMs: 0, closedAtMs: DAY_MS }],
      { nowMs: DAY_MS, windowStartMs: 0, windowEndMs: DAY_MS },
    );
    expect(explicit.windowDays).toBe(1);
  });

  it("excludes unpriced intervals from SOL capital-days only", () => {
    const metrics = computeCapitalTimeMetrics(
      [
        { depositedUsd: 1_000, openedAtMs: 0, closedAtMs: DAY_MS, entrySolPriceUsd: 100 },
        { depositedUsd: 1_000, openedAtMs: 0, closedAtMs: DAY_MS },
      ],
      { nowMs: DAY_MS },
    );
    expect(metrics.capitalDays).toBeCloseTo(2_000, 9);
    expect(metrics.capitalDaysSol).toBeCloseTo(10, 9);
  });

  it("reports priced/total interval counts for the same population as the PnL totals", () => {
    const intervals: CapitalInterval[] = [
      {
        depositedUsd: 1_000,
        openedAtMs: 0,
        closedAtMs: DAY_MS,
        pnlUsd: 10,
        pnlSol: 0.1,
        entrySolPriceUsd: 100,
      },
      // Priced in USD only: counts toward total + USD denominator, not SOL.
      { depositedUsd: 1_000, openedAtMs: 0, closedAtMs: DAY_MS, pnlUsd: -2 },
      // Unknown PnL in both currencies: total population only.
      { depositedUsd: 1_000, openedAtMs: 0, closedAtMs: DAY_MS },
      // Invalid (zero deposit) and outside-window intervals are not in the
      // PnL-total population, so they never inflate totalIntervals.
      {
        depositedUsd: 0,
        openedAtMs: 0,
        closedAtMs: DAY_MS,
        pnlUsd: 5,
        pnlSol: 5,
        entrySolPriceUsd: 100,
      },
      {
        depositedUsd: 1_000,
        openedAtMs: 0,
        closedAtMs: 3 * DAY_MS,
        pnlUsd: 99,
        pnlSol: 99,
        entrySolPriceUsd: 100,
      },
    ];
    const metrics = computeCapitalTimeMetrics(intervals, {
      nowMs: 3 * DAY_MS,
      windowStartMs: 0,
      windowEndMs: 2 * DAY_MS,
    });
    // Three deployment-valid intervals realized inside the window.
    expect(metrics.totalIntervals).toBe(3);
    expect(metrics.pricedIntervalsUsd).toBe(2);
    expect(metrics.pricedIntervalsSol).toBe(1);
    expect(metrics.totalPnlUsd).toBe(8);
    expect(metrics.totalPnlSol).toBe(0.1);

    const outside = computeCapitalTimeMetrics(
      [{ depositedUsd: 1_000, openedAtMs: 0, closedAtMs: 3 * DAY_MS, pnlUsd: 99, pnlSol: 99 }],
      { nowMs: 4 * DAY_MS, windowStartMs: 0, windowEndMs: 2 * DAY_MS },
    );
    expect(outside.totalIntervals).toBe(0);
    expect(outside.pricedIntervalsUsd).toBe(0);
    expect(outside.pricedIntervalsSol).toBe(0);
    expect(outside.totalPnlUsd).toBeNull();
  });
});
