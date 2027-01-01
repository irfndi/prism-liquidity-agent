// Generates the parity fixture for the Blood-hosted shadow scheduler
// (`native/blood/orchestrate.blood`, orchestrator protocol v1).
//
// The fixture freezes one scheduler cadence and four tick inputs: a startup
// tick, a market-refresh tick carrying the exact batch the TS market-gate path
// dispatches (`engine/cycle/market-gate-kernel-batch.ts`), a non-refresh tick,
// and a second refresh tick. `scripts/blood/parity-orchestrator.ts` drives the
// Blood binary with these inputs and diffs every decision against the TS
// decoder and the existing `serve` batch path.
//
// Regenerate with: bun run scripts/blood/gen-orchestrator-fixtures.ts

import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { buildMarketGateKernelBatch, type MarketGateConfig } from "../../engine/market-gate.js";
import type { DiscoveredPool } from "../../engine/contracts/adapter-types.js";
import {
  planOrchestratorSchedule,
  type OrchestratorSchedulePlan,
} from "../../engine/blood-orchestrator-scheduler.js";

const FIXTURE_PATH = join(
  fileURLToPath(new URL(".", import.meta.url)),
  "../../native/blood/fixtures/orchestrator-ticks.json",
);

const STABLECOIN = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
const SOL_MINT = "So11111111111111111111111111111111111111112";

function pool(
  index: number,
  overrides: Partial<DiscoveredPool> & {
    readonly tvlUsd: number;
    readonly volume24hUsd: number;
    readonly fees24hUsd: number;
  },
): DiscoveredPool {
  const mint = (suffix: string) => `FixtureMint${index}${suffix}1111111111111111111111111`;
  return {
    address: `PoolFixture${index}111111111111111111111111111111`,
    apr: 120,
    binStep: 20,
    tokenX: mint("X"),
    tokenY: index % 2 === 0 ? SOL_MINT : STABLECOIN,
    tokenXSymbol: `T${index}`,
    tokenYSymbol: index % 2 === 0 ? "SOL" : "USDC",
    tokenXVerified: true,
    tokenYVerified: true,
    tokenXFreezeDisabled: true,
    tokenYFreezeDisabled: true,
    tokenXHolders: 800,
    tokenYHolders: 5_000,
    tokenXMarketCapUsd: 2_000_000,
    tokenYMarketCapUsd: 2_000_000,
    tokenXPriceUsd: 1.25,
    tokenYPriceUsd: 150,
    tokenXPriceChange1hPct: 0.01,
    tokenXPriceChange24hPct: 0.05,
    tokenYPriceChange1hPct: -0.01,
    tokenYPriceChange24hPct: -0.02,
    tokenXDrawdownFrom24hHighPct: 0.08,
    tokenYDrawdownFrom24hHighPct: 0.04,
    ...overrides,
  };
}

const CONFIG: MarketGateConfig = {
  minTvlUsd: 10_000,
  maxTvlUsd: 0,
  minFeeApr: 100,
  majorMinFeeApr: 0,
  minFees24hUsd: 0,
  minVolumeTurnover: 0.5,
  maxVolumeTurnover: 50,
  minVolume24hUsd: 0,
  minHolders: 50,
  minTokenMarketCapUsd: 500_000,
  deadCatBounceGuardEnabled: true,
  minPoolAgeHours: 0,
  minBinStep: 1,
  maxBinStep: 400,
  stablecoinMints: new Set([STABLECOIN]),
  allowTransferFeeTokens: false,
  maxPoolsPerPair: 2,
  excludeStablePairs: false,
  safetyExclusions: new Map(),
  safetyExclusionNowMs: 1_700_000_000_000,
};

function fixturePools(): DiscoveredPool[] {
  return [
    pool(1, { tvlUsd: 120_000, volume24hUsd: 480_000, fees24hUsd: 900 }),
    pool(2, { tvlUsd: 60_000, volume24hUsd: 150_000, fees24hUsd: 40 }),
    pool(3, { tvlUsd: 300_000, volume24hUsd: 1_200_000, fees24hUsd: 2_500 }),
    pool(4, {
      tvlUsd: 45_000,
      volume24hUsd: 900,
      fees24hUsd: 30,
      tokenXPriceChange24hPct: -0.35,
      tokenXDrawdownFrom24hHighPct: 0.42,
    }),
  ];
}

export interface OrchestratorBatchItemFixture {
  readonly key: string;
  readonly family: string;
  readonly args: string;
}

export interface OrchestratorSchedulerFixture {
  readonly nextStartAtMs: number;
  readonly cycleInFlight: boolean;
  readonly trackedPositions: number;
  readonly lastHeartbeatAtMs: number | null;
  readonly cycleElapsedMs: number | null;
  readonly shuttingDown: boolean;
}

export interface OrchestratorTickFixture {
  readonly seq: number;
  readonly reason: "startup" | "interval" | "risk_subtick";
  readonly tickStartedAtMs: number;
  readonly expectBatch: boolean;
  readonly expectedNextStartAtMs: number;
  readonly scheduler: OrchestratorSchedulerFixture;
  readonly expectedSchedule: OrchestratorSchedulePlan;
  readonly batch?: { readonly items: readonly OrchestratorBatchItemFixture[] };
}

export interface OrchestratorFixture {
  readonly v: 1;
  readonly scanIntervalMs: number;
  readonly firstTickAtMs: number;
  readonly resumeSeq: number;
  readonly riskSubTickMs: number;
  readonly ticks: readonly OrchestratorTickFixture[];
}

function marketGateBatchItems(): OrchestratorBatchItemFixture[] {
  const batch = buildMarketGateKernelBatch(fixturePools(), CONFIG);
  return batch.requests.map((request) => ({
    key: request.key,
    family: request.task.family,
    args: JSON.stringify(request.task.args),
  }));
}

export function buildOrchestratorMarketGateBatch() {
  return buildMarketGateKernelBatch(fixturePools(), CONFIG);
}

export function buildOrchestratorFixture(): OrchestratorFixture {
  const scanIntervalMs = 600_000;
  const riskSubTickMs = 30_000;
  const firstTickAtMs = 1_700_000_000_000;
  const items = marketGateBatchItems();
  const batch = { items };
  const tick = (input: {
    readonly seq: number;
    readonly reason: OrchestratorTickFixture["reason"];
    readonly tickStartedAtMs: number;
    readonly scheduler: OrchestratorSchedulerFixture;
    readonly withBatch?: boolean;
  }): OrchestratorTickFixture => {
    const scheduler = input.scheduler;
    const withBatch = input.withBatch === true;
    const plan = planOrchestratorSchedule({
      nowMs: input.tickStartedAtMs,
      scanIntervalMs,
      riskSubTickMs,
      nextStartAtMs: scheduler.nextStartAtMs,
      cycleInFlight: scheduler.cycleInFlight,
      trackedPositions: scheduler.trackedPositions,
      lastHeartbeatAtMs: scheduler.lastHeartbeatAtMs,
      cycleElapsedMs: scheduler.cycleElapsedMs,
      shuttingDown: scheduler.shuttingDown,
    });
    const fixtureTick: OrchestratorTickFixture = {
      seq: input.seq,
      reason: input.reason,
      tickStartedAtMs: input.tickStartedAtMs,
      expectBatch: withBatch,
      expectedNextStartAtMs:
        input.reason === "risk_subtick"
          ? scheduler.nextStartAtMs
          : input.tickStartedAtMs + scanIntervalMs,
      scheduler,
      expectedSchedule: plan,
    };
    return withBatch ? { ...fixtureTick, batch } : fixtureTick;
  };
  const anchorAfter = (tickStartedAtMs: number) => tickStartedAtMs + scanIntervalMs;
  const t0 = firstTickAtMs;
  const intervalAnchor = t0 + scanIntervalMs;
  const secondAnchor = t0 + 2 * scanIntervalMs;
  return {
    v: 1,
    scanIntervalMs,
    firstTickAtMs,
    resumeSeq: 0,
    riskSubTickMs,
    ticks: [
      tick({
        seq: 1,
        reason: "startup",
        tickStartedAtMs: t0,
        scheduler: {
          nextStartAtMs: anchorAfter(t0),
          cycleInFlight: false,
          trackedPositions: 0,
          lastHeartbeatAtMs: t0,
          cycleElapsedMs: null,
          shuttingDown: false,
        },
      }),
      tick({
        seq: 2,
        reason: "risk_subtick",
        tickStartedAtMs: t0 + riskSubTickMs,
        scheduler: {
          nextStartAtMs: intervalAnchor,
          cycleInFlight: false,
          trackedPositions: 2,
          lastHeartbeatAtMs: null,
          cycleElapsedMs: null,
          shuttingDown: false,
        },
      }),
      tick({
        seq: 3,
        reason: "risk_subtick",
        tickStartedAtMs: t0 + 3 * riskSubTickMs,
        scheduler: {
          nextStartAtMs: intervalAnchor,
          cycleInFlight: true,
          trackedPositions: 2,
          lastHeartbeatAtMs: null,
          cycleElapsedMs: null,
          shuttingDown: false,
        },
      }),
      tick({
        seq: 4,
        reason: "risk_subtick",
        tickStartedAtMs: intervalAnchor - 20_000,
        scheduler: {
          nextStartAtMs: intervalAnchor,
          cycleInFlight: false,
          trackedPositions: 2,
          lastHeartbeatAtMs: null,
          cycleElapsedMs: null,
          shuttingDown: false,
        },
      }),
      tick({
        seq: 5,
        reason: "interval",
        tickStartedAtMs: intervalAnchor,
        withBatch: true,
        scheduler: {
          nextStartAtMs: secondAnchor,
          cycleInFlight: false,
          trackedPositions: 2,
          lastHeartbeatAtMs: intervalAnchor,
          cycleElapsedMs: scanIntervalMs + 60_000,
          shuttingDown: false,
        },
      }),
      tick({
        seq: 6,
        reason: "risk_subtick",
        tickStartedAtMs: intervalAnchor + riskSubTickMs,
        scheduler: {
          nextStartAtMs: secondAnchor,
          cycleInFlight: false,
          trackedPositions: 1,
          lastHeartbeatAtMs: t0 - 2_000_000,
          cycleElapsedMs: null,
          shuttingDown: false,
        },
      }),
      tick({
        seq: 7,
        reason: "interval",
        tickStartedAtMs: secondAnchor,
        scheduler: {
          nextStartAtMs: anchorAfter(secondAnchor),
          cycleInFlight: false,
          trackedPositions: 0,
          lastHeartbeatAtMs: secondAnchor,
          cycleElapsedMs: 1_000,
          shuttingDown: true,
        },
      }),
    ],
  };
}

if (import.meta.main) {
  const fixture = buildOrchestratorFixture();
  writeFileSync(FIXTURE_PATH, `${JSON.stringify(fixture, null, 2)}\n`, "utf8");
  process.stdout.write(`wrote ${FIXTURE_PATH}\n`);
}

export { FIXTURE_PATH };
