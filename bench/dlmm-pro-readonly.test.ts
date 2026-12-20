import { describe, expect, it } from "vitest";
import { buildVenueTriageReport } from "../engine/venue-triage.js";
import type { VenuePoolSnapshot } from "../engine/venue-model.js";
import {
  fetchDlmmProPoolReadOnly,
  fetchDlmmProPoolsReadOnly,
  expectedAverageFeePctFromNow,
  type DlmmProRequestOptions,
} from "../engine/venues/dlmm-pro-readonly.js";
import type { FetchLike } from "../engine/venues/readonly-http.js";
import { expectedAverageFeePct, feePctAt, type FeeSchedule } from "../engine/pool-kind.js";

const POOL = "DlmmProPool111111111111111111111111111111";
const OTHER_POOL = "DlmmProOtherPool1111111111111111111111111";
const MINT_X = "DlmmProMintX11111111111111111111111111111";
const MINT_Y = "DlmmProMintY11111111111111111111111111111";
const OBSERVED_AT = Date.parse("2026-12-15T00:00:00Z");
const PROGRAM_ID = "dPro1D5wiqnGMH8vMDG23jh35btTHoWdyqXjqkqxe8n";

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
    expect(calls).toEqual([`https://dlmm-pro-api.meteora.ag/pools/${POOL}`]);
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

  it("parses extreme exponential decay fractions without hanging and rejects unrepresentable decay", async () => {
    const schedule = (decayFractionPerPeriod: number) => ({
      mode: "time_exponential" as const,
      cliffFeePct: 10,
      floorFeePct: 0.1,
      periodSeconds: 3600,
      decayFractionPerPeriod,
    });
    const tiny = await fetchDlmmProPoolReadOnly(POOL, {
      fetchImpl: fetchJson(fixture({ feeSchedule: schedule(1e-16) })),
      nowMs: OBSERVED_AT,
    });
    expect(tiny?.dlmmPro?.feeSchedule).not.toBeNull();
    expect(Number.isFinite(tiny?.dlmmPro?.expectedAverageFeePct ?? Number.NaN)).toBe(true);
    const unrepresentable = await fetchDlmmProPoolReadOnly(POOL, {
      fetchImpl: fetchJson(fixture({ feeSchedule: schedule(1e-17) })),
      nowMs: OBSERVED_AT,
    });
    expect(unrepresentable?.dlmmPro?.feeSchedule).toBeNull();
    expect(unrepresentable?.dlmmPro?.expectedAverageFeePct).toBeNull();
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

  it("fails closed on unknown activation for decaying schedules and invalid horizons", () => {
    expect(expectedAverageFeePctFromNow(linear, null, 0, 60_000)).toBeNull();
    expect(expectedAverageFeePctFromNow(exponential, undefined, 0, 60_000)).toBeNull();
    expect(expectedAverageFeePctFromNow(fixed, null, 0, 60_000)).toBe(2);
    expect(expectedAverageFeePctFromNow(linear, 0, 0, 0)).toBeNull();
    expect(expectedAverageFeePctFromNow(linear, 0, 0, -1)).toBeNull();
    expect(expectedAverageFeePctFromNow(linear, 0, Number.NaN, 60_000)).toBeNull();
    expect(expectedAverageFeePctFromNow(linear, 0, Number.NaN, 60_000)).toBeNull();
    expect(expectedAverageFeePctFromNow({ ...linear, periodSeconds: 0 }, 0, 0, 60_000)).toBeNull();
  });

  it("averages only the active overlap when activation is after now (no horizon shift)", () => {
    // Horizon ends before activation → no active overlap → null.
    expect(expectedAverageFeePctFromNow(linear, 60_000, 0, 60_000)).toBeNull();
    expect(expectedAverageFeePctFromNow(linear, 60_000, 0, 30_000)).toBeNull();
    // Partial overlap [30s, 60s] is averaged over the active sub-interval only,
    // not silently shifted to [30s, 90s].
    expect(expectedAverageFeePctFromNow(linear, 30_000, 0, 60_000)).toBeCloseTo(
      expectedAverageFeePct(linear, 30) ?? Number.NaN,
      10,
    );
    expect(expectedAverageFeePctFromNow(linear, 30_000, 0, 60_000)).not.toBeCloseTo(
      expectedAverageFeePct(linear, 60) ?? Number.NaN,
      6,
    );
    // Fixed schedules stay activation-independent.
    expect(expectedAverageFeePctFromNow(fixed, 1_000_000, 0, 60_000)).toBe(2);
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
      { overrides: { activationTime: undefined }, warning: "activation time unknown" },
      {
        overrides: { activationTime: Math.floor((OBSERVED_AT + 3_600_000) / 1000) },
        warning: "activates at",
      },
      { overrides: { circuitBreakerTripped: undefined }, warning: "status unknown" },
      { overrides: { actionsDisabled: undefined }, warning: "status unknown" },
      { overrides: { circuitBreakerTripped: true }, warning: "circuit breaker tripped" },
      { overrides: { actionsDisabled: true }, warning: "actions disabled" },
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

  it("validates out-of-range activation timestamps instead of throwing in triage", async () => {
    const snapshot = await snapshotFor({ activationTimeMs: 1e20 });
    expect(snapshot.dlmmPro?.poolEnterEligibility.eligible).toBe(false);
    const report = buildVenueTriageReport(snapshot);
    expect(report.poolEnterEligible).toBe(false);
    expect(report.warnings).toEqual(
      expect.arrayContaining([expect.stringContaining("activation time is invalid")]),
    );
  });

  it("does not warn about a cliff once the scheduled fee has decayed to the floor", async () => {
    const schedule: FeeSchedule = {
      mode: "time_linear",
      cliffFeePct: 10,
      floorFeePct: 0.05,
      periodSeconds: 3_600,
      decayPerPeriodPct: 2,
    };
    const decayed = await snapshotFor(
      {
        activationTime: Math.floor((OBSERVED_AT - 10 * 3_600_000) / 1000),
        feeSchedule: schedule,
      },
      { holdHorizonMs: 2 * 3_600_000 },
    );
    expect(decayed.dlmmPro?.feePctNow).toBe(0.05);
    expect(decayed.dlmmPro?.expectedAverageFeePct).toBe(0.05);
    const report = buildVenueTriageReport(decayed);
    expect(report.warnings.some((warning) => warning.includes("scheduled fee is a cliff"))).toBe(
      false,
    );
  });

  it("flags a missing fee schedule or unknown scheduled average in triage", async () => {
    const noSchedule = await snapshotFor({ feeSchedule: null });
    expect(buildVenueTriageReport(noSchedule).warnings).toEqual(
      expect.arrayContaining([expect.stringContaining("scheduled fee schedule missing")]),
    );
    const decayingUnknownActivation = await snapshotFor({
      activationTime: undefined,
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

describe("dlmm-pro list endpoint parsing", () => {
  it("fetches a bounded list, skips malformed rows, and returns [] on failures", async () => {
    const { fetchImpl, calls } = capturingFetch(async () =>
      jsonResponse({ data: [fixture({}), null, { address: OTHER_POOL }, 42] }),
    );
    const pools = await fetchDlmmProPoolsReadOnly(5, {
      fetchImpl,
      nowMs: OBSERVED_AT,
      holdHorizonMs: 60_000,
    });
    expect(calls).toEqual(["https://dlmm-pro-api.meteora.ag/pools?limit=5"]);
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
