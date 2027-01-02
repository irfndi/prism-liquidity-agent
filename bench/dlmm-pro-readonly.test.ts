import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { buildVenueTriageReport } from "../engine/venue-triage.js";
import type { VenuePoolSnapshot } from "../engine/venue-model.js";
import {
  fetchDlmmProPoolReadOnly,
  fetchDlmmProPoolsReadOnly,
  expectedAverageFeePctFromNow,
  type DlmmProRequestOptions,
} from "../engine/venues/dlmm-pro-readonly.js";
import { readString, type FetchLike } from "../engine/venues/readonly-http.js";
import type { JsonValue } from "../engine/types.js";
import { expectedAverageFeePct, feePctAt, type FeeSchedule } from "../engine/pool-kind.js";

const POOL = "DlmmProPool111111111111111111111111111111";
const OTHER_POOL = "DlmmProOtherPool1111111111111111111111111";
const MINT_X = "DlmmProMintX11111111111111111111111111111";
const MINT_Y = "DlmmProMintY11111111111111111111111111111";
const OBSERVED_AT = Date.parse("2026-12-15T00:00:00Z");
const PROGRAM_ID = "dPro1D5wiqnGMH8vMDG23jh35btTHoWdyqXjqkqxe8n";
const DEFAULT_HOST = "https://dlmm-pro.datapi.meteora.ag";

// Real captured payloads (live probe 2026-12-26, `GET /pools` and
// `GET /pools/<address>`). Kept verbatim so the parser is tested against the
// live field names, not a hand-shaped guess.
const REAL_OBSERVED_AT = Date.parse("2026-12-26T00:00:00Z");
const REAL_SOL_USDC = "2PraS1oYLZX24eT96wbCEosd7GHULPAiMoF7sj1HDjkF";
const REAL_SCHEDULER_POOL = "6hskvK8YLRGDKgAkswpiop4HQr9js4BHLwA8NrYPpLve";

type JsonObject = Record<string, JsonValue>;

interface CapturedListPage {
  readonly data: ReadonlyArray<JsonObject>;
  readonly pages?: number;
}

function readFixture<T>(name: string): T {
  // SAFETY: committed fixture JSON is trusted test data with the requested shape.
  return JSON.parse(
    readFileSync(new URL(`./fixtures/dlmm-pro/${name}`, import.meta.url), "utf8"),
  ) as T;
}

function readListFixture(name: string): CapturedListPage {
  const document = readFixture<CapturedListPage>(name);
  if (!Array.isArray(document.data)) {
    throw new Error(`fixture ${name} has no data array`);
  }
  return document;
}

const REAL_POOL = readFixture<JsonObject>("pool-sol-usdc.json");
const REAL_BLACKLISTED_POOL = readFixture<JsonObject>("pool-blacklisted.json");
const REAL_PAGE_1 = readListFixture("pools-page-1.json");
const REAL_PAGE_2 = readListFixture("pools-page-2.json");

const BASE_FIXTURE = {
  address: POOL,
  programId: PROGRAM_ID,
  tokenX: { mint: MINT_X, symbol: "SOL", decimals: 9, priceUsd: 100 },
  tokenY: { mint: MINT_Y, symbol: "USDC", decimals: 6, priceUsd: 1 },
  price: 100,
  currentTick: 0,
  tickSpacing: 4,
  sqrtPrice: "18446744073709551616",
  liquidity: "253850031014081",
  tvl: 500_000,
  volume: { "24h": 100_000 },
  fees: { "24h": 500 },
  feeSchedule: { mode: "fixed", cliffFeePct: 1, floorFeePct: 1 },
  activationTime: Math.floor((OBSERVED_AT - 60_000) / 1000),
  isActive: true,
  circuitBreakerTripped: false,
  actionsDisabled: false,
  createdAt: Math.floor((OBSERVED_AT - 96 * 3_600_000) / 1000),
} as const;

function fixture<T extends object>(overrides: T) {
  return { ...BASE_FIXTURE, ...overrides };
}

function jsonResponse<T>(body: T, status = 200): Response {
  return new Response(JSON.stringify(body) ?? "null", { status });
}

function requestUrl(input: string | URL | Request): string {
  if (input instanceof URL) return input.href;
  if (input instanceof Request) return input.url;
  return input;
}

function capturingFetch(respond: () => Promise<Response>) {
  const calls: string[] = [];
  const fetchImpl: FetchLike = async (input) => {
    calls.push(requestUrl(input));
    return respond();
  };
  return { fetchImpl, calls };
}

function fetchJson<T>(body: T): FetchLike {
  return capturingFetch(async () => jsonResponse(body)).fetchImpl;
}

const rejectingFetch: FetchLike = async () => {
  throw new TypeError("network down");
};

const invalidJsonFetch: FetchLike = async () => new Response("{not json", { status: 200 });

const httpErrorFetch =
  (status: number): FetchLike =>
  async () =>
    jsonResponse({ error: "upstream failed" }, status);

describe("dlmm-pro-readonly fetch + parsing", () => {
  it("parses a complete pool fixture, scheduled fee metrics, access state, and provenance", async () => {
    const { fetchImpl, calls } = capturingFetch(async () => jsonResponse(fixture({})));
    const snapshot = await fetchDlmmProPoolReadOnly(POOL, {
      fetchImpl,
      nowMs: OBSERVED_AT,
    });
    expect(snapshot).not.toBeNull();
    if (snapshot === null) return;
    expect(calls).toEqual([`${DEFAULT_HOST}/pools/${POOL}`]);
    expect(snapshot.venue).toBe("meteora-dlmm-pro");
    expect(snapshot.programId).toBe(PROGRAM_ID);
    expect(snapshot.poolAddress).toBe(POOL);
    expect(snapshot.source).toBe(calls[0]);
    expect(snapshot.observedAt).toBe(OBSERVED_AT);
    expect(snapshot.statsSource).toBe("dlmm-pro-api");
    expect(snapshot.statsSource).not.toBe("datapi");
    expect(snapshot.tokenX).toEqual({
      mint: MINT_X,
      symbol: "SOL",
      decimals: 9,
      priceUsd: 100,
    });
    expect(snapshot.tokenY).toEqual({
      mint: MINT_Y,
      symbol: "USDC",
      decimals: 6,
      priceUsd: 1,
    });
    expect(snapshot.tvlUsd).toBe(500_000);
    expect(snapshot.volume24hUsd).toBe(100_000);
    expect(snapshot.fees24hUsd).toBe(500);
    expect(snapshot.aprPct).toBeCloseTo((500 * 365 * 100) / 500_000, 8);
    expect(snapshot.feeRatePpm).toBe(10_000);
    expect(snapshot.safety).toEqual({
      blacklisted: null,
      verifiedX: null,
      verifiedY: null,
      freezeDisabledX: null,
      freezeDisabledY: null,
      hasWarning: null,
    });
    expect(snapshot.liquidity).toEqual({
      kind: "ticks",
      currentTick: 0,
      tickSpacing: 4,
      sqrtPriceX64: "18446744073709551616",
      activeLiquidity: "253850031014081",
      feeTierPpm: 10_000,
      adaptiveFee: null,
    });
    const details = snapshot.dlmmPro;
    expect(details).toBeDefined();
    expect(details).toMatchObject({
      priceNative: 100,
      tickSpacing: 4,
      spacingBps: 4,
      feeSchedule: { mode: "fixed", cliffFeePct: 1, floorFeePct: 1 },
      feePctNow: 1,
      expectedAverageFeePct: 1,
      holdHorizonMs: 12 * 3_600_000,
      activationTimeMs: OBSERVED_AT - 60_000,
      isActive: true,
      circuitBreakerTripped: false,
      actionsDisabled: false,
      poolEnterEligibility: { eligible: true, reasons: [] },
      supportsNativeLimitOrders: true,
      expectedFees24hUsd: 1_000,
      expectedFeeAprPct: (1_000 * 365 * 100) / 500_000,
      poolCreatedAtMs: OBSERVED_AT - 96 * 3_600_000,
    });
    expect(snapshot.warnings).toEqual([]);
  });

  it("parses short-window volume/fee-TVL, fee-scheduler flags, and launchpad provenance", async () => {
    const raw = fixture({
      feeSchedule: undefined,
      pool_config: {
        tick_spacing: 4,
        base_fee_pct: 2,
        collect_fee_mode: 1,
        has_fee_scheduler: true,
        is_fee_scheduler_active: true,
        is_activated: true,
      },
      add_liquidity_enabled: true,
      swap_enabled: true,
      volume: { "30m": 12_000, "1h": 25_000, "24h": 100_000 },
      fee_tvl_ratio: { "30m": 3.5, "1h": 2.5, "24h": 1.0 },
      launchpad: "pump.fun",
    });
    const snapshot = await fetchDlmmProPoolReadOnly(POOL, {
      fetchImpl: fetchJson(raw),
      nowMs: OBSERVED_AT,
    });
    expect(snapshot).not.toBeNull();
    if (snapshot === null) return;
    expect(snapshot.dlmmPro).toMatchObject({
      volume30mUsd: 12_000,
      volume1hUsd: 25_000,
      feeTvlRatio30mPct: 3.5,
      feeTvlRatio1hPct: 2.5,
      hasFeeScheduler: true,
      feeSchedulerActive: true,
      launchpad: "pump.fun",
      baseFeePct: 2,
      collectFeeMode: 1,
    });
  });

  it("honors baseUrl, hold horizon, and now overrides; derives price from tick when absent", async () => {
    const raw = fixture({
      address: OTHER_POOL,
      price: undefined,
      tickSpacing: undefined,
      tick_spacing: 10,
      feeSchedule: undefined,
      fees: undefined,
      volume: undefined,
      tvl: undefined,
      isActive: undefined,
      circuitBreakerTripped: undefined,
      createdAt: undefined,
      created_at: Math.floor((OBSERVED_AT - 48 * 3_600_000) / 1000),
    });
    const { fetchImpl, calls } = capturingFetch(async () => jsonResponse(raw));
    const snapshot = await fetchDlmmProPoolReadOnly(OTHER_POOL, {
      baseUrl: "https://dlmm-pro.example.test/",
      fetchImpl,
      nowMs: OBSERVED_AT,
      holdHorizonMs: 3_600_000,
    });
    expect(calls).toEqual([`https://dlmm-pro.example.test/pools/${OTHER_POOL}`]);
    expect(snapshot).not.toBeNull();
    if (snapshot === null) return;
    const details = snapshot.dlmmPro;
    expect(details).toBeDefined();
    if (details === undefined) return;
    // tick 0 × 10^(9−6) = 1000.
    expect(details.priceNative).toBe(1_000);
    expect(details.tickSpacing).toBe(10);
    expect(details.spacingBps).toBe(10);
    expect(details.holdHorizonMs).toBe(3_600_000);
    expect(details.poolCreatedAtMs).toBe(OBSERVED_AT - 48 * 3_600_000);
    // Missing fields stay explicit null — never fabricated.
    expect(snapshot.tvlUsd).toBeNull();
    expect(snapshot.volume24hUsd).toBeNull();
    expect(snapshot.fees24hUsd).toBeNull();
    expect(snapshot.aprPct).toBeNull();
    expect(snapshot.feeRatePpm).toBeNull();
    expect(details.collectFeeMode).toBeNull();
    expect(details.feeSchedule).toBeNull();
    expect(details.feePctNow).toBeNull();
    expect(details.expectedAverageFeePct).toBeNull();
    expect(details.expectedFees24hUsd).toBeNull();
    expect(details.expectedFeeAprPct).toBeNull();
    // Missing access state stays fail-closed.
    expect(details.poolEnterEligibility.eligible).toBe(false);
  });

  it("parses snake_case and envelope token/mint shapes without fabricating decimals", async () => {
    const raw = fixture({
      address: undefined,
      pool_address: POOL,
      program_id: PROGRAM_ID,
      tokenX: undefined,
      token_x: MINT_X,
      tokenY: undefined,
      token_y: { address: MINT_Y, symbol: "USDC", decimals: undefined, price: 1 },
      currentTick: undefined,
      current_tick: 100,
      tickSpacing: undefined,
      tick_spacing: 20,
      price: undefined,
      price_native: undefined,
      tvl: undefined,
      tvl_usd: 25_000,
      volume: { "24h": 10_000 },
      fees: undefined,
      fees_24h: 25,
      feeSchedule: undefined,
      fee_schedule: {
        mode: "fixed",
        base_fee_pct: 0.5,
        floor_fee_pct: 0.5,
      },
      activationTime: undefined,
      activation_time: Math.floor((OBSERVED_AT - 3_600_000) / 1000),
      isActive: undefined,
      is_active: true,
      circuitBreakerTripped: undefined,
      circuit_breaker_tripped: false,
      actionsDisabled: undefined,
      actions_disabled: false,
      createdAt: undefined,
      created_at: Math.floor((OBSERVED_AT - 24 * 3_600_000) / 1000),
    });
    const snapshot = await fetchDlmmProPoolReadOnly(POOL, {
      fetchImpl: fetchJson(raw),
      nowMs: OBSERVED_AT,
    });
    expect(snapshot).not.toBeNull();
    if (snapshot === null) return;
    expect(snapshot.tokenX).toEqual({
      mint: MINT_X,
      symbol: null,
      decimals: null,
      priceUsd: null,
    });
    expect(snapshot.tokenY.decimals).toBeNull();
    expect(snapshot.feeRatePpm).toBe(5_000);
    expect(snapshot.liquidity).toMatchObject({ kind: "ticks", currentTick: 100, tickSpacing: 20 });
    // Price derivation requires both decimals; unknown decimals → null price.
    expect(snapshot.dlmmPro?.priceNative).toBeNull();
    expect(snapshot.dlmmPro?.expectedAverageFeePct).toBe(0.5);
  });

  it("keeps an unknown collect-fee mode null instead of assuming a fee token", async () => {
    for (const [collect_fee_mode, expected] of [
      [2, null],
      [9, null],
      [null, null],
      [undefined, null],
      ["1", 1],
      [0, 0],
    ] as const) {
      const snapshot = await fetchDlmmProPoolReadOnly(POOL, {
        fetchImpl: fetchJson(
          fixture({
            pool_config: { collect_fee_mode, is_activated: true },
            add_liquidity_enabled: true,
            remove_liquidity_enabled: true,
            swap_enabled: true,
          }),
        ),
        nowMs: OBSERVED_AT,
      });
      expect(snapshot).not.toBeNull();
      expect(snapshot?.dlmmPro?.collectFeeMode ?? null).toBe(expected);
    }
  });

  it("keeps malformed fee schedules/numbers explicit null and never throws", async () => {
    for (const badSchedule of [
      { mode: "unknown", cliffFeePct: 1, floorFeePct: 0 },
      {
        mode: "time_linear",
        cliffFeePct: 1,
        floorFeePct: 0,
        periodSeconds: 0,
        decayPerPeriodPct: 1,
      },
      { mode: "time_exponential", cliffFeePct: 1, floorFeePct: 0, periodSeconds: 10 },
      {
        mode: "time_exponential",
        cliffFeePct: 10,
        floorFeePct: 0.1,
        periodSeconds: 10,
        decayFractionPerPeriod: 1e-17,
      },
      {
        mode: "time_linear",
        cliffFeePct: 0.1,
        floorFeePct: 0.2,
        periodSeconds: 10,
        decayPerPeriodPct: 0.1,
      },
      null,
    ]) {
      const snapshot = await fetchDlmmProPoolReadOnly(POOL, {
        fetchImpl: fetchJson(
          fixture({
            feeSchedule: badSchedule,
            tvl: "NaN",
            volume: { "24h": -1 },
            fees: "bad",
            currentTick: "not-an-int",
            tickSpacing: 0,
          }),
        ),
        nowMs: OBSERVED_AT,
        holdHorizonMs: 60_000,
      });
      expect(snapshot).not.toBeNull();
      if (snapshot === null) continue;
      expect(snapshot.tvlUsd).toBeNull();
      expect(snapshot.volume24hUsd).toBeNull();
      expect(snapshot.fees24hUsd).toBeNull();
      expect(snapshot.aprPct).toBeNull();
      expect(snapshot.dlmmPro?.feeSchedule).toBeNull();
      expect(snapshot.dlmmPro?.expectedAverageFeePct).toBeNull();
      expect(snapshot.dlmmPro?.expectedFees24hUsd).toBeNull();
      expect(snapshot.dlmmPro?.expectedFeeAprPct).toBeNull();
      expect(snapshot.liquidity).toEqual({
        kind: "unknown",
        reason: "dlmm-pro-api payload missing valid currentTick/tickSpacing",
      });
    }
  });

  it("returns null on malformed/wrong-program/mismatched payloads and transport failures", async () => {
    const badBodies: ReadonlyArray<unknown> = [
      null,
      [],
      {},
      "text",
      fixture({ address: undefined }),
      fixture({ tokenX: undefined }),
      fixture({ tokenY: { symbol: "NO_MINT" } }),
      fixture({ programId: "UnknownProgram111111111111111111111111111111" }),
      fixture({ address: OTHER_POOL }),
    ];
    for (const body of badBodies) {
      await expect(
        fetchDlmmProPoolReadOnly(POOL, { fetchImpl: fetchJson(body), nowMs: OBSERVED_AT }),
      ).resolves.toBeNull();
    }
    await expect(
      fetchDlmmProPoolReadOnly(POOL, { fetchImpl: httpErrorFetch(500), nowMs: OBSERVED_AT }),
    ).resolves.toBeNull();
    await expect(
      fetchDlmmProPoolReadOnly(POOL, { fetchImpl: rejectingFetch, nowMs: OBSERVED_AT }),
    ).resolves.toBeNull();
    await expect(
      fetchDlmmProPoolReadOnly(POOL, { fetchImpl: invalidJsonFetch, nowMs: OBSERVED_AT }),
    ).resolves.toBeNull();
    // Omitted programId is accepted (identity address must still match).
    await expect(
      fetchDlmmProPoolReadOnly(POOL, {
        fetchImpl: fetchJson(fixture({ programId: undefined })),
        nowMs: OBSERVED_AT,
      }),
    ).resolves.not.toBeNull();
  });

  it("does not fetch for blank/invalid addresses", async () => {
    const { fetchImpl, calls } = capturingFetch(async () => jsonResponse(fixture({})));
    await expect(fetchDlmmProPoolReadOnly("   ", { fetchImpl })).resolves.toBeNull();
    await expect(fetchDlmmProPoolReadOnly("\uD800", { fetchImpl })).resolves.toBeNull();
    expect(calls).toEqual([]);
  });
});

describe("dlmm-pro scheduled fee curve", () => {
  const linear: FeeSchedule = {
    mode: "time_linear",
    cliffFeePct: 10,
    floorFeePct: 1,
    periodSeconds: 10,
    decayPerPeriodPct: 1,
  };
  const exponential: FeeSchedule = {
    mode: "time_exponential",
    cliffFeePct: 8,
    floorFeePct: 0.5,
    periodSeconds: 10,
    decayFractionPerPeriod: 0.5,
  };
  const fixed: FeeSchedule = { mode: "fixed", cliffFeePct: 2, floorFeePct: 2 };

  it("uses time-weighted averages (cliff never masquerades as the expected fee)", () => {
    expect(expectedAverageFeePctFromNow(linear, 0, 0, 25_000)).toBeCloseTo(
      expectedAverageFeePct(linear, 25) ?? Number.NaN,
      12,
    );
    expect(expectedAverageFeePctFromNow(linear, 0, 0, 25_000)).toBeLessThan(10);
    expect(expectedAverageFeePctFromNow(fixed, null, 0, 3_600_000)).toBe(2);
    expect(expectedAverageFeePctFromNow(fixed, 123, 0, 3_600_000)).toBe(2);

    // Average over [elapsed, elapsed + horizon] via the closed-form identity.
    for (const schedule of [linear, exponential]) {
      for (const [elapsedMs, horizonMs] of [
        [0, 10_000],
        [10_000, 25_000],
        [35_000, 60_000],
        [300_000, 3_600_000],
      ] as const) {
        const elapsed = elapsedMs / 1000;
        const horizon = horizonMs / 1000;
        const endAvg = expectedAverageFeePct(schedule, elapsed + horizon) ?? Number.NaN;
        const startAvg = expectedAverageFeePct(schedule, elapsed) ?? Number.NaN;
        const expected = (endAvg * (elapsed + horizon) - startAvg * elapsed) / horizon;
        expect(expectedAverageFeePctFromNow(schedule, 0, elapsedMs, horizonMs)).toBeCloseTo(
          expected,
          10,
        );
        if (elapsed > 0) {
          expect(
            expectedAverageFeePctFromNow(schedule, 0, elapsedMs, horizonMs),
          ).toBeLessThanOrEqual(feePctAt(schedule, elapsed) ?? Number.POSITIVE_INFINITY);
        }
      }
    }
  });

  it("fails closed on unknown/pre-activation activation for decaying schedules and invalid horizons", () => {
    expect(expectedAverageFeePctFromNow(linear, null, 0, 60_000)).toBeNull();
    expect(expectedAverageFeePctFromNow(exponential, undefined, 0, 60_000)).toBeNull();
    expect(expectedAverageFeePctFromNow(fixed, null, 0, 60_000)).toBe(2);
    expect(expectedAverageFeePctFromNow(linear, 0, 0, 0)).toBeNull();
    expect(expectedAverageFeePctFromNow(linear, 0, 0, -1)).toBeNull();
    expect(expectedAverageFeePctFromNow(linear, 0, Number.NaN, 60_000)).toBeNull();
    expect(expectedAverageFeePctFromNow({ ...linear, periodSeconds: 0 }, 0, 0, 60_000)).toBeNull();
    // Pre-activation horizon fails closed instead of shifting to activation.
    expect(expectedAverageFeePctFromNow(linear, 10_000, 9_999, 60_000)).toBeNull();
    expect(expectedAverageFeePctFromNow(fixed, 10_000, 9_999, 60_000)).toBe(2);
    expect(expectedAverageFeePctFromNow(linear, 10_000, 10_000, 60_000)).toBeCloseTo(
      expectedAverageFeePct(linear, 60) ?? Number.NaN,
      12,
    );
  });

  it("reads the current scheduled fee and average at observation time through the snapshot", async () => {
    const activationMs = OBSERVED_AT - 25_000;
    const schedule: FeeSchedule = {
      mode: "time_linear",
      cliffFeePct: 10,
      floorFeePct: 1,
      periodSeconds: 10,
      decayPerPeriodPct: 1,
    };
    const snapshot = await fetchDlmmProPoolReadOnly(POOL, {
      fetchImpl: fetchJson(
        fixture({
          feeSchedule: schedule,
          activationTime: Math.floor(activationMs / 1000),
        }),
      ),
      nowMs: OBSERVED_AT,
      holdHorizonMs: 25_000,
    });
    expect(snapshot).not.toBeNull();
    if (snapshot === null) return;
    expect(snapshot.dlmmPro?.feePctNow).toBeCloseTo(feePctAt(schedule, 25) ?? Number.NaN, 12);
    expect(snapshot.dlmmPro?.expectedAverageFeePct).toBeCloseTo(
      expectedAverageFeePctFromNow(schedule, activationMs, OBSERVED_AT, 25_000) ?? Number.NaN,
      12,
    );
    expect(snapshot.feeRatePpm).toBe(Math.round((feePctAt(schedule, 25) ?? 0) * 10_000));
  });
});

describe("dlmm-pro fail-closed enter eligibility + triage warnings", () => {
  async function snapshotFor<T extends object>(overrides: T, options: DlmmProRequestOptions = {}) {
    const snapshot = await fetchDlmmProPoolReadOnly(POOL, {
      nowMs: OBSERVED_AT,
      ...options,
      fetchImpl: fetchJson(fixture(overrides)),
    });
    if (snapshot === null) throw new Error("fixture must parse");
    return snapshot;
  }

  it("blocks ENTER when activation or circuit-breaker state is unknown, closed, or tripped", async () => {
    const cases = [
      { overrides: { isActive: false }, warning: "not active/activated" },
      { overrides: { isActive: undefined }, warning: "activation status unknown" },
      {
        overrides: { activationTime: Math.floor((OBSERVED_AT + 3_600_000) / 1000) },
        warning: "activates at",
      },
      { overrides: { circuitBreakerTripped: undefined }, warning: "status unknown" },
      { overrides: { actionsDisabled: undefined }, warning: "status unknown" },
      { overrides: { circuitBreakerTripped: true }, warning: "circuit breaker tripped" },
      { overrides: { actionsDisabled: true }, warning: "actions disabled" },
      { overrides: { is_blacklisted: true }, warning: "is_blacklisted=true" },
    ];
    for (const testCase of cases) {
      const snapshot = await snapshotFor(testCase.overrides);
      expect(snapshot.dlmmPro?.poolEnterEligibility.eligible).toBe(false);
      expect(snapshot.dlmmPro?.poolEnterEligibility.reasons.length).toBeGreaterThan(0);
      const report = buildVenueTriageReport(snapshot);
      expect(report.poolEnterEligible).toBe(false);
      expect(report.warnings).toEqual(
        expect.arrayContaining([expect.stringContaining(testCase.warning)]),
      );
    }
    const unknownBreaker = await snapshotFor({ circuitBreakerTripped: undefined });
    expect(unknownBreaker.dlmmPro?.poolEnterEligibility.reasons).toEqual(
      expect.arrayContaining(["remove-liquidity not confirmed enabled (circuit breaker)"]),
    );
  });

  it("anchors an activated pool without an explicit activation timestamp at created_at, and fails closed out of range", async () => {
    // The live payload has no activation timestamp; `is_activated` + `created_at` anchor it.
    const noActivation = await snapshotFor({ activationTime: undefined });
    expect(noActivation.dlmmPro?.activationTimeMs).toBe(OBSERVED_AT - 96 * 3_600_000);
    expect(noActivation.dlmmPro?.activationTimeMs).toBe(noActivation.dlmmPro?.poolCreatedAtMs);
    expect(noActivation.dlmmPro?.poolEnterEligibility.eligible).toBe(true);
    expect(
      buildVenueTriageReport(noActivation).warnings.some((warning) =>
        warning.includes("deposits fail closed"),
      ),
    ).toBe(false);

    const invalidActivation = await snapshotFor({
      activationTimeMs: 1e20,
      activationTime: undefined,
    });
    // An invalid explicit value is treated as absent and falls back to created_at.
    expect(invalidActivation.dlmmPro?.activationTimeMs).toBe(OBSERVED_AT - 96 * 3_600_000);
    expect(invalidActivation.dlmmPro?.poolEnterEligibility.eligible).toBe(true);
    // Defense in depth: a manually-built snapshot carrying the invalid value
    // must not crash buildVenueTriageReport via Date#toISOString.
    const details = invalidActivation.dlmmPro;
    if (details === undefined) expect.fail("fixture must include dlmmPro details");
    const invalid = { ...invalidActivation, dlmmPro: { ...details, activationTimeMs: 1e20 } };
    const invalidReport = buildVenueTriageReport(invalid);
    expect(invalidReport.warnings).toEqual(
      expect.arrayContaining([expect.stringContaining("invalid or out of range")]),
    );
  });

  it("does not emit a cliff-fee warning once the schedule has decayed to its floor", async () => {
    const schedule: FeeSchedule = {
      mode: "time_linear",
      cliffFeePct: 10,
      floorFeePct: 1,
      periodSeconds: 10,
      decayPerPeriodPct: 1,
    };
    const snapshot = await snapshotFor(
      {
        feeSchedule: schedule,
        activationTime: Math.floor((OBSERVED_AT - 120_000) / 1000),
      },
      { holdHorizonMs: 60_000 },
    );
    const report = buildVenueTriageReport(snapshot);
    expect(snapshot.dlmmPro?.feePctNow).toBe(1);
    expect(snapshot.dlmmPro?.expectedAverageFeePct).toBe(1);
    expect(report.warnings.some((warning) => warning.includes("scheduled fee is a cliff"))).toBe(
      false,
    );
  });

  it("fails scheduled average closed for a pre-activation observation", async () => {
    const schedule: FeeSchedule = {
      mode: "time_linear",
      cliffFeePct: 10,
      floorFeePct: 1,
      periodSeconds: 10,
      decayPerPeriodPct: 1,
    };
    const snapshot = await snapshotFor({
      feeSchedule: schedule,
      activationTime: Math.floor((OBSERVED_AT + 60_000) / 1000),
    });
    expect(snapshot.dlmmPro?.feePctNow).toBeNull();
    expect(snapshot.dlmmPro?.expectedAverageFeePct).toBeNull();
    expect(snapshot.dlmmPro?.poolEnterEligibility.eligible).toBe(false);
    expect(buildVenueTriageReport(snapshot).warnings).toEqual(
      expect.arrayContaining([expect.stringContaining("activates at")]),
    );
  });

  it("reports scheduled average/tick spacing/limit orders and cliff-fee warnings in triage", async () => {
    const schedule: FeeSchedule = {
      mode: "time_linear",
      cliffFeePct: 10,
      floorFeePct: 0.05,
      periodSeconds: 3_600,
      decayPerPeriodPct: 2,
    };
    const snapshot = await snapshotFor({ feeSchedule: schedule }, { holdHorizonMs: 2 * 3_600_000 });
    const report = buildVenueTriageReport(snapshot);
    expect(report.venueLabel).toBe("Meteora DLMM Pro");
    expect(report.supportsNativeLimitOrders).toBe(true);
    expect(report.tickSpacing).toBe(4);
    expect(report.spacingBps).toBe(4);
    expect(report.scheduledFeeHoldHorizonHours).toBe(2);
    expect(report.scheduledFeeAveragePct).toBe(
      snapshot.dlmmPro?.expectedAverageFeePct ?? Number.NaN,
    );
    expect(report.scheduledFeeAveragePct).toBeLessThan(10);
    expect(report.warnings).toEqual(
      expect.arrayContaining([expect.stringContaining("scheduled fee is a cliff")]),
    );
    expect(report.warnings).toEqual(
      expect.arrayContaining([
        expect.stringContaining("safety metadata incomplete for this venue"),
        expect.stringContaining("non-Meteora stats provenance"),
        expect.stringContaining("no atomic rebalance"),
      ]),
    );
  });

  it("flags a missing fee schedule or unknown scheduled average in triage", async () => {
    const noSchedule = await snapshotFor({ feeSchedule: null });
    expect(buildVenueTriageReport(noSchedule).warnings).toEqual(
      expect.arrayContaining([expect.stringContaining("scheduled fee schedule missing")]),
    );
    const decayingUnknownActivation = await snapshotFor({
      activationTime: undefined,
      createdAt: undefined,
      created_at: undefined,
      feeSchedule: {
        mode: "time_linear",
        cliffFeePct: 10,
        floorFeePct: 1,
        periodSeconds: 10,
        decayPerPeriodPct: 1,
      },
    });
    expect(buildVenueTriageReport(decayingUnknownActivation).warnings).toEqual(
      expect.arrayContaining([
        expect.stringContaining("scheduled-fee average over the hold horizon unknown"),
      ]),
    );
  });
});

describe("dlmm-pro live payload contract (captured 2026-12-26)", () => {
  it("parses the real single-pool payload: identity, config ticks, price, base fee, and measured stats", async () => {
    const { fetchImpl, calls } = capturingFetch(async () => jsonResponse(REAL_POOL));
    const snapshot = await fetchDlmmProPoolReadOnly(REAL_SOL_USDC, {
      fetchImpl,
      nowMs: REAL_OBSERVED_AT,
    });
    expect(calls).toEqual([`${DEFAULT_HOST}/pools/${REAL_SOL_USDC}`]);
    expect(snapshot).not.toBeNull();
    if (snapshot === null) return;
    expect(snapshot.venue).toBe("meteora-dlmm-pro");
    expect(snapshot.poolAddress).toBe(REAL_SOL_USDC);
    expect(snapshot.programId).toBe(PROGRAM_ID);
    expect(snapshot.statsSource).toBe("dlmm-pro-api");
    expect(snapshot.tokenX.symbol).toBe("SOL");
    expect(snapshot.tokenX.decimals).toBe(9);
    expect(snapshot.tokenY.symbol).toBe("USDC");
    expect(snapshot.tokenY.decimals).toBe(6);
    expect(snapshot.liquidity).toMatchObject({
      kind: "ticks",
      currentTick: -28_050,
      tickSpacing: 1,
      sqrtPriceX64: null,
      activeLiquidity: null,
      feeTierPpm: 100,
    });
    expect(snapshot.dlmmPro?.tickSpacing).toBe(1);
    expect(snapshot.dlmmPro?.spacingBps).toBe(1);
    expect(snapshot.dlmmPro?.priceNative).toBeCloseTo(60.51525727657594, 10);
    expect(snapshot.dlmmPro?.feeSchedule).toEqual({
      mode: "fixed",
      cliffFeePct: 0.01,
      floorFeePct: 0.01,
    });
    expect(snapshot.dlmmPro?.feePctNow).toBe(0.01);
    expect(snapshot.dlmmPro?.expectedAverageFeePct).toBe(0.01);
    // The captured SOL/USDC pool is OutputToken mode (`collect_fee_mode: 0`).
    expect(snapshot.dlmmPro?.collectFeeMode).toBe(0);
    expect(snapshot.feeRatePpm).toBe(100);
    expect(snapshot.tvlUsd).toBeCloseTo(1_549.1149414941865, 8);
    expect(snapshot.volume24hUsd).toBeCloseTo(1_144_907.5761623753, 6);
    expect(snapshot.fees24hUsd).toBeCloseTo(57.2476777505826, 10);
    expect(snapshot.aprPct).toBeCloseTo((57.2476777505826 * 365 * 100) / 1_549.1149414941865, 6);
    expect(snapshot.warnings).toEqual([]);
  });

  it("maps the real pool's millisecond created_at, safety fields, and access flags to eligibility", async () => {
    const snapshot = await fetchDlmmProPoolReadOnly(REAL_SOL_USDC, {
      fetchImpl: fetchJson(REAL_POOL),
      nowMs: REAL_OBSERVED_AT,
    });
    expect(snapshot).not.toBeNull();
    if (snapshot === null) return;
    // `created_at` is already milliseconds: it must NOT be multiplied by 1000.
    expect(snapshot.dlmmPro?.poolCreatedAtMs).toBe(1_796_530_120_000);
    expect(snapshot.dlmmPro?.poolCreatedAtMs).toBeGreaterThanOrEqual(
      Date.parse("2026-01-01T00:00:00Z"),
    );
    expect(snapshot.dlmmPro?.poolCreatedAtMs).toBeLessThan(Date.parse("2027-01-01T00:00:00Z"));
    expect(snapshot.safety).toEqual({
      blacklisted: false,
      verifiedX: true,
      verifiedY: true,
      freezeDisabledX: true,
      freezeDisabledY: false,
      hasWarning: null,
    });
    expect(snapshot.dlmmPro?.isActive).toBe(true);
    // No explicit activation timestamp: the activated pool is anchored at created_at.
    expect(snapshot.dlmmPro?.activationTimeMs).toBe(1_796_530_120_000);
    expect(snapshot.dlmmPro?.circuitBreakerTripped).toBe(false);
    expect(snapshot.dlmmPro?.actionsDisabled).toBe(false);
    expect(snapshot.dlmmPro?.poolEnterEligibility).toEqual({ eligible: true, reasons: [] });
  });

  it("parses the real list page and yields at least one ENTER-eligible pool", async () => {
    const pools = await fetchDlmmProPoolsReadOnly(10, {
      fetchImpl: fetchJson(REAL_PAGE_1),
      nowMs: REAL_OBSERVED_AT,
    });
    expect(pools).toHaveLength(10);
    const eligible = pools.filter((pool) => pool.dlmmPro?.poolEnterEligibility.eligible === true);
    expect(eligible.length).toBeGreaterThanOrEqual(1);
    for (const pool of pools) {
      expect(pool.dlmmPro?.tickSpacing).not.toBeNull();
      expect(pool.dlmmPro?.poolCreatedAtMs).not.toBeNull();
      expect(pool.dlmmPro?.poolCreatedAtMs ?? 0).toBeGreaterThanOrEqual(
        Date.parse("2026-01-01T00:00:00Z"),
      );
      expect(pool.dlmmPro?.poolCreatedAtMs ?? Number.MAX_SAFE_INTEGER).toBeLessThan(
        Date.parse("2027-01-01T00:00:00Z"),
      );
      expect(pool.statsSource).toBe("dlmm-pro-api");
    }
  });

  it("keeps a scheduler-enabled pool's schedule unknown but still reports its base fee now", async () => {
    const scheduler = REAL_PAGE_1.data.find(
      (row) => readString(row.address) === REAL_SCHEDULER_POOL,
    );
    if (scheduler === undefined) expect.fail("captured page must include the scheduler pool");
    const snapshot = await fetchDlmmProPoolReadOnly(REAL_SCHEDULER_POOL, {
      fetchImpl: fetchJson(scheduler),
      nowMs: REAL_OBSERVED_AT,
    });
    expect(snapshot).not.toBeNull();
    if (snapshot === null) return;
    // No fake decay curve is synthesized from `base_fee_pct` when the pool
    // declares a fee scheduler but does not expose its parameters.
    expect(snapshot.dlmmPro?.feeSchedule).toBeNull();
    expect(snapshot.dlmmPro?.expectedAverageFeePct).toBeNull();
    expect(snapshot.dlmmPro?.expectedFees24hUsd).toBeNull();
    expect(snapshot.dlmmPro?.feePctNow).toBe(0.010054);
    expect(snapshot.feeRatePpm).toBe(Math.round(0.010054 * 10_000));
    expect(snapshot.dlmmPro?.poolEnterEligibility.eligible).toBe(true);
  });

  it("fail-closes a blacklisted pool: never treat is_blacklisted=true as unknown/eligible", async () => {
    const snapshot = await fetchDlmmProPoolReadOnly(REAL_SOL_USDC, {
      fetchImpl: fetchJson(REAL_BLACKLISTED_POOL),
      nowMs: REAL_OBSERVED_AT,
    });
    expect(snapshot).not.toBeNull();
    if (snapshot === null) return;
    expect(snapshot.safety.blacklisted).toBe(true);
    expect(snapshot.dlmmPro?.poolEnterEligibility.eligible).toBe(false);
    expect(snapshot.dlmmPro?.poolEnterEligibility.reasons).toEqual(
      expect.arrayContaining(["pool is blacklisted"]),
    );
    expect(snapshot.warnings).toEqual(["pool is blacklisted"]);
    expect(buildVenueTriageReport(snapshot).warnings).toEqual(
      expect.arrayContaining([expect.stringContaining("is_blacklisted=true")]),
    );
  });
});

describe("dlmm-pro list paging (limit is ignored; page_size + page are honored)", () => {
  it("walks pages until the requested limit is satisfied and dedupes by address", async () => {
    const bodies = [REAL_PAGE_1, REAL_PAGE_2];
    const calls: string[] = [];
    const fetchImpl: FetchLike = async (input) => {
      calls.push(requestUrl(input));
      const body = bodies[calls.length - 1] ?? { data: [] };
      return jsonResponse(body);
    };
    const pools = await fetchDlmmProPoolsReadOnly(15, {
      fetchImpl,
      nowMs: REAL_OBSERVED_AT,
    });
    expect(calls).toEqual([
      `${DEFAULT_HOST}/pools?page=1&page_size=15`,
      `${DEFAULT_HOST}/pools?page=2&page_size=15`,
    ]);
    expect(pools).toHaveLength(15);
    expect(new Set(pools.map((pool) => pool.poolAddress)).size).toBe(15);
    expect(pools[0]?.source).toBe(calls[0]);
    expect(pools[10]?.source).toBe(calls[1]);
  });

  it("caps page_size, stops at the envelope page count, and returns collected pages on a later failure", async () => {
    const onePage = { ...REAL_PAGE_1, pages: 1 };
    const first = capturingFetch(async () => jsonResponse(onePage));
    const capped = await fetchDlmmProPoolsReadOnly(100, {
      fetchImpl: first.fetchImpl,
      nowMs: REAL_OBSERVED_AT,
    });
    expect(first.calls).toEqual([`${DEFAULT_HOST}/pools?page=1&page_size=100`]);
    expect(capped).toHaveLength(10);

    const partial: string[] = [];
    const partialFetch: FetchLike = async (input) => {
      partial.push(requestUrl(input));
      return partial.length === 1
        ? jsonResponse(REAL_PAGE_1)
        : jsonResponse({ error: "down" }, 503);
    };
    const collected = await fetchDlmmProPoolsReadOnly(25, {
      fetchImpl: partialFetch,
      nowMs: REAL_OBSERVED_AT,
    });
    expect(partial).toHaveLength(2);
    expect(collected).toHaveLength(10);
  });

  it("fetches a bounded list, skips malformed rows, and returns [] on failures", async () => {
    const { fetchImpl, calls } = capturingFetch(async () =>
      jsonResponse({ data: [fixture({}), null, { address: OTHER_POOL }, 42] }),
    );
    const pools = await fetchDlmmProPoolsReadOnly(5, {
      fetchImpl,
      nowMs: OBSERVED_AT,
      holdHorizonMs: 60_000,
    });
    expect(calls).toEqual([`${DEFAULT_HOST}/pools?page=1&page_size=5`]);
    expect(pools).toHaveLength(1);
    expect(pools[0]?.poolAddress).toBe(POOL);
    expect(pools[0]?.source).toBe(calls[0]);
    expect(pools[0]?.dlmmPro?.holdHorizonMs).toBe(60_000);

    await expect(
      fetchDlmmProPoolsReadOnly(0, { fetchImpl: fetchJson({ data: [] }) }),
    ).resolves.toEqual([]);
    await expect(
      fetchDlmmProPoolsReadOnly(Number.NaN, { fetchImpl: fetchJson({ data: [] }) }),
    ).resolves.toEqual([]);
    await expect(
      fetchDlmmProPoolsReadOnly(5, { fetchImpl: fetchJson({ data: "bad" }) }),
    ).resolves.toEqual([]);
    await expect(fetchDlmmProPoolsReadOnly(5, { fetchImpl: jsonErrorFetch() })).resolves.toEqual(
      [],
    );
    await expect(fetchDlmmProPoolsReadOnly(5, { fetchImpl: rejectingFetch })).resolves.toEqual([]);
    await expect(fetchDlmmProPoolsReadOnly(5, { fetchImpl: invalidJsonFetch })).resolves.toEqual(
      [],
    );
  });

  function jsonErrorFetch(): FetchLike {
    return async () => jsonResponse({ error: "down" }, 503);
  }
});

describe("dlmm-pro snapshot typing", () => {
  it("keeps stats provenance separate from classic DLMM and never claims metro-datapi", async () => {
    const snapshot: VenuePoolSnapshot | null = await fetchDlmmProPoolReadOnly(POOL, {
      fetchImpl: fetchJson(fixture({})),
      nowMs: OBSERVED_AT,
    });
    expect(snapshot?.statsSource).toBe("dlmm-pro-api");
    expect(snapshot?.statsSource).not.toBe("meteora-datapi");
  });
});
