/**
 * Wave-riding exit wiring tests (Issue #554 Slice 2).
 *
 * Covers the opt-in `WAVE_RIDING_EXIT_ENABLED` gate:
 *   - default OFF is inert (no exit, persisted state untouched);
 *   - persisted per-position state resumes after restart (peak/floor ratchet
 *     never reset) and is written back on advance;
 *   - armed trailing-floor exit emits `[wave-riding] EXIT:wave-trailing-floor`
 *     and the metadata key is cleaned when the paper position closes;
 *   - 4h max-hold exit fires on a fresh state created at the position open;
 *   - malformed persisted state fails closed without overwriting the blob;
 *   - hard position-loss-cap stays sovereign over the wave exit.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import * as Effect from "effect/Effect";
import { program } from "../engine/program.js";
import { AuditService, DbService } from "../engine/services.js";
import {
  ConfigLive,
  ConfigService,
  clearConfigWarnings,
  type AppConfig,
} from "../engine/config-service.js";
import type { PositionRecord } from "../engine/db-service.js";
import {
  asOwner,
  makeAdapter,
  makePool,
  makePosition,
  makeTestLayer,
  runProgramCycle,
} from "./helpers.js";

const POOL = "WaveRidingPool1111111111111111111111111111";
const MINUTE_MS = 60_000;

type DecisionRow = {
  poolAddress: string;
  action: string;
  reasoning: string;
  executed: boolean;
};

type TestLayer = ReturnType<typeof makeTestLayer>;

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

function waveLayer(overrides: Partial<AppConfig> = {}): TestLayer {
  return makeTestLayer({
    adapter: makeAdapter({
      [POOL]: makePool({
        address: POOL,
        tvlUsd: 200_000,
        volume24hUsd: 200_000,
        fees24hUsd: 2_000,
        currentPrice: 150,
      }),
    }),
    configOverrides: {
      watchlistPools: [POOL],
      maxOpenPositions: 1,
      scanIntervalMs: 100,
      taGateEnabled: false,
      waveRidingExitEnabled: true,
      ...overrides,
    },
  });
}

function wavePosition(overrides: Partial<PositionRecord> = {}): PositionRecord {
  return makePosition({
    poolAddress: POOL,
    positionId: "wave-pos-1",
    positionPubKey: null,
    depositedUsd: 1_000,
    currentValueUsd: 1_000,
    cumulativeFeesClaimedUsd: 200,
    timestamp: Date.now() - 10 * MINUTE_MS,
    ...overrides,
  });
}

function stateBlob(input: {
  readonly peakPnlBps: number;
  readonly floorBps: number;
  readonly waveArmed: boolean;
  readonly openedAtMs: number;
  readonly peakFees1hUsd?: number | null;
}): string {
  return JSON.stringify({
    version: 1,
    state: {
      peakPnlBps: input.peakPnlBps,
      floorBps: input.floorBps,
      waveArmed: input.waveArmed,
      openedAtMs: input.openedAtMs,
    },
    peakFees1hUsd: input.peakFees1hUsd ?? null,
  });
}

const metadataKey = (positionId: string): string => `wave-riding:${positionId}`;

async function runOneCycle(
  layer: TestLayer,
  position: PositionRecord,
  seedMetadata?: { readonly key: string; readonly value: string },
): Promise<{
  readonly decisions: ReadonlyArray<DecisionRow>;
  readonly metadata: string | null;
}> {
  const test = Effect.gen(function* () {
    const db = yield* DbService;
    if (seedMetadata !== undefined) {
      yield* db.setMetadata(seedMetadata.key, seedMetadata.value);
    }
    yield* db.savePosition(position);
    yield* runProgramCycle(program, { cycles: 1, fallbackMs: 5_000 });
    const audit = yield* AuditService;
    const decisions = yield* audit.getRecentDecisions(200);
    const metadata = yield* db
      .getMetadata(metadataKey(position.positionId))
      .pipe(Effect.catch(() => Effect.succeed(null)));
    return { decisions, metadata };
  });
  return Effect.runPromise(
    asOwner<
      Effect.Effect<
        {
          readonly decisions: ReadonlyArray<DecisionRow>;
          readonly metadata: string | null;
        },
        Error,
        never
      >
    >(Effect.provide(test, layer)),
  );
}

function waveExits(decisions: ReadonlyArray<DecisionRow>): ReadonlyArray<DecisionRow> {
  return decisions.filter((d) => d.action === "EXIT" && d.reasoning.startsWith("[wave-riding]"));
}

describe("wave-riding exit config flag", () => {
  it("defaults OFF", async () => {
    vi.stubEnv("WAVE_RIDING_EXIT_ENABLED", undefined);
    const config = await loadConfig();
    expect(config.waveRidingExitEnabled).toBe(false);
    vi.stubEnv("WAVE_RIDING_EXIT_ENABLED", "true");
    const enabled = await loadConfig();
    expect(enabled.waveRidingExitEnabled).toBe(true);
  });
});

describe("wave-riding exit wiring (paper)", () => {
  it("is inert when the flag is left at its default", async () => {
    const layer = waveLayer({ waveRidingExitEnabled: false });
    const openedAtMs = Date.now() - 10 * MINUTE_MS;
    const blob = stateBlob({
      peakPnlBps: 4_000,
      floorBps: 3_000,
      waveArmed: true,
      openedAtMs,
    });
    const result = await runOneCycle(layer, wavePosition(), {
      key: metadataKey("wave-pos-1"),
      value: blob,
    });
    expect(waveExits(result.decisions)).toHaveLength(0);
    expect(result.metadata).toBe(blob);
  }, 20_000);

  it("resumes persisted peak/floor and advances the ratchet on HOLD", async () => {
    const layer = waveLayer();
    const openedAtMs = Date.now() - 10 * MINUTE_MS;
    const result = await runOneCycle(layer, wavePosition(), {
      key: metadataKey("wave-pos-1"),
      value: stateBlob({
        peakPnlBps: 1_600,
        floorBps: 600,
        waveArmed: true,
        openedAtMs,
      }),
    });
    expect(waveExits(result.decisions)).toHaveLength(0);
    expect(result.metadata).not.toBeNull();
    // SAFETY: the metadata blob is the serializer output written by the gate in this run.
    const parsed = JSON.parse(result.metadata ?? "{}") as {
      state: { peakPnlBps: number; floorBps: number; waveArmed: boolean };
    };
    // The prior peak/floor are never reset; the new pnl (~+20%) ratchets the
    // peak and tightens the floor to peak - 1000bps.
    expect(parsed.state.peakPnlBps).toBeGreaterThanOrEqual(2_000);
    expect(parsed.state.floorBps).toBe(parsed.state.peakPnlBps - 1_000);
    expect(parsed.state.waveArmed).toBe(true);
  }, 20_000);

  it("fires the armed trailing-floor exit and cleans the metadata on close", async () => {
    const layer = waveLayer();
    const openedAtMs = Date.now() - 10 * MINUTE_MS;
    const result = await runOneCycle(layer, wavePosition(), {
      key: metadataKey("wave-pos-1"),
      value: stateBlob({
        peakPnlBps: 4_000,
        floorBps: 3_000,
        waveArmed: true,
        openedAtMs,
      }),
    });
    const exits = waveExits(result.decisions);
    expect(exits, JSON.stringify(result.decisions.map((d) => d.reasoning))).toHaveLength(1);
    expect(exits[0]?.reasoning).toContain("EXIT:wave-trailing-floor");
    expect(result.metadata).toBeNull();
  }, 20_000);

  it("fires the 4h max-hold exit on a fresh state", async () => {
    const layer = waveLayer();
    const position = wavePosition({
      positionId: "wave-pos-old",
      cumulativeFeesClaimedUsd: 0,
      timestamp: Date.now() - 5 * 60 * MINUTE_MS,
    });
    const result = await runOneCycle(layer, position);
    const exits = waveExits(result.decisions);
    expect(exits, JSON.stringify(result.decisions.map((d) => d.reasoning))).toHaveLength(1);
    expect(exits[0]?.reasoning).toContain("EXIT:max-hold");
  }, 20_000);

  it("fails closed on malformed persisted state without overwriting it", async () => {
    const layer = waveLayer();
    const position = wavePosition({
      positionId: "wave-pos-bad",
      cumulativeFeesClaimedUsd: 0,
      timestamp: Date.now() - 5 * 60 * MINUTE_MS,
    });
    const result = await runOneCycle(layer, position, {
      key: metadataKey("wave-pos-bad"),
      value: "not-json",
    });
    expect(waveExits(result.decisions)).toHaveLength(0);
    expect(result.metadata).toBe("not-json");
  }, 20_000);

  it("keeps the hard position-loss-cap sovereign over the wave exit", async () => {
    const layer = makeTestLayer({
      adapter: makeAdapter({
        [POOL]: makePool({ address: POOL, currentPrice: 30 }),
      }),
      configOverrides: {
        watchlistPools: [POOL],
        maxOpenPositions: 1,
        scanIntervalMs: 100,
        taGateEnabled: false,
        waveRidingExitEnabled: true,
      },
    });
    const openedAtMs = Date.now() - 10 * MINUTE_MS;
    const losing = wavePosition({
      positionId: "wave-pos-loss",
      depositedUsd: 1_000,
      currentValueUsd: 1_000,
      cumulativeFeesClaimedUsd: 0,
      entryPriceUsd: 150,
      entryAmountXUsd: 500,
      entryAmountYUsd: 500,
      timestamp: openedAtMs,
    });
    const result = await runOneCycle(layer, losing, {
      key: metadataKey("wave-pos-loss"),
      value: stateBlob({
        peakPnlBps: 4_000,
        floorBps: 3_000,
        waveArmed: true,
        openedAtMs,
      }),
    });
    const exit = result.decisions.find((d) => d.action === "EXIT" && d.poolAddress === POOL);
    expect(exit, JSON.stringify(result.decisions.map((d) => d.reasoning))).toBeDefined();
    expect(exit?.reasoning).toMatch(/\[position-loss-cap\]/);
    expect(exit?.reasoning).not.toContain("[wave-riding]");
  }, 20_000);
});

afterEach(() => {
  vi.unstubAllEnvs();
  clearConfigWarnings();
});
