/**
 * Subprocess worker for the SIGKILL chaos drills.
 *
 * Runs the real production scan `program` effect against a file-backed SQLite
 * DB and the deterministic recorded-chain adapter in `chain.ts`. The harness
 * arms a crash phase via PRISM_CHAOS_DRILL_PHASE / PRISM_CHAOS_DRILL_READY;
 * when the production code reaches that durable phase, engine/chaos-drill.ts
 * writes the ready marker and parks until the parent sends SIGKILL.
 */
import { fileURLToPath } from "node:url";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Cause from "effect/Cause";
import { DbLive } from "../../engine/db-service.js";
import { program } from "../../engine/program.js";
import { StrategyLive } from "../../engine/strategy-service.js";
import { MemoryLive } from "../../engine/memory-service.js";
import { RiskLive } from "../../engine/risk-service.js";
import { AuditLive } from "../../engine/audit-service.js";
import { AgentStateMutable } from "../../engine/state-service.js";
import { ConfigService, type AppConfig } from "../../engine/config-service.js";
import { subscribeCycleComplete } from "../../engine/cycle/cycle-signal.js";
import {
  AdapterService,
  BlacklistService,
  ScreenerService,
  DbService,
  RevenueConfigService,
  HttpStatusServerService,
  EntryPrepService,
  MeteoraDatapiService,
  GeckoTerminalService,
  AlertService,
} from "../../engine/services.js";
// oxlint-disable-next-line anti-slop-effect/no-service-constructor-imports -- bench chaos worker fixture, not runtime code.
import { defaultAppConfig, makeDatapiStats } from "../helpers.js";
import { CHAOS_POOL, CHAOS_TOKEN_Y, CHAOS_WALLET, createChaosAdapter } from "./chain.js";
import { ensureFakeShortfallBloodBinary } from "../fake-shortfall-blood-worker.js";

ensureFakeShortfallBloodBinary();

export const CHAOS_WORKER_PATH = fileURLToPath(new URL("./worker.ts", import.meta.url));

export type ChaosScenario = "enter" | "exit" | "settlement" | "claim";

interface FailureState {
  value: string | null;
}

interface WorkerArgs {
  readonly scenario: ChaosScenario;
  readonly dbPath: string;
  readonly chainPath: string;
  readonly cycles: number;
  readonly clockOffsetMs: number;
  readonly emptyWatchlist: boolean;
}

function parseScenario(value: string | undefined): ChaosScenario {
  switch (value) {
    case "enter":
    case "exit":
    case "settlement":
    case "claim":
      return value;
    default:
      throw new Error(`Unknown chaos scenario: ${String(value)}`);
  }
}

// oxlint-disable-next-line complexity -- small CLI flag parser for the chaos worker harness.
function parseArgs(argv: ReadonlyArray<string>): WorkerArgs {
  let scenario: ChaosScenario | null = null;
  let dbPath: string | null = null;
  let chainPath: string | null = null;
  let cycles = 1;
  let clockOffsetMs = 0;
  let emptyWatchlist = false;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--scenario") {
      scenario = parseScenario(argv[i + 1]);
      i += 1;
    } else if (arg === "--db") {
      dbPath = argv[i + 1] ?? null;
      i += 1;
    } else if (arg === "--chain") {
      chainPath = argv[i + 1] ?? null;
      i += 1;
    } else if (arg === "--cycles") {
      cycles = Number(argv[i + 1]);
      i += 1;
    } else if (arg === "--clock-offset-ms") {
      clockOffsetMs = Number(argv[i + 1]);
      i += 1;
    } else if (arg === "--empty-watchlist") {
      emptyWatchlist = true;
    }
  }
  if (scenario === null || dbPath === null || chainPath === null) {
    throw new Error("worker requires --scenario, --db and --chain");
  }
  return { scenario, dbPath, chainPath, cycles, clockOffsetMs, emptyWatchlist };
}

function scenarioConfig(args: WorkerArgs): AppConfig {
  return defaultAppConfig({
    scanIntervalMs: 20,
    paperTrading: false,
    autonomousTokenMode: "canary",
    agentHttpPort: 0,
    autoUpdate: false,
    enableSnapshotCapture: true,
    watchlistPools: args.emptyWatchlist ? [] : [CHAOS_POOL],
    minPoolTvlUsd: 10_000,
    maxEntrySizeUsd: 20,
    maxOpenPositions: 1,
    maxPositionsPerPool: 1,
    minEntrySizeUsd: 0,
    autoSwapEntry: false,
    feeClaimIntervalMs: args.scenario === "claim" ? 0 : 86_400_000,
    harvestMinNetUsd: 0.02,
    harvestMaxCostPct: 0.15,
    solPriceUsd: 150,
    maxPositionLossPct: 0.35,
    settlementMaxImpactPct: 5,
    settlementDustUsd: 0.1,
    settlementMaxPendingMs: 3_600_000,
    sqliteDbPath: args.dbPath,
  });
}

function buildWorkerLayer(config: AppConfig, chainPath: string) {
  const adapter = createChaosAdapter(chainPath);
  const dbLayer = DbLive(config.sqliteDbPath);
  const datapi = {
    getPoolData: (address: string) =>
      Effect.succeed(
        address === CHAOS_POOL
          ? makeDatapiStats({
              address: CHAOS_POOL,
              tvlUsd: 100_000,
              volume24hUsd: 150_000,
              fees24hUsd: 1_500,
              currentPrice: 150,
              tokenXSymbol: "SOL",
              tokenYSymbol: "TOKEN",
              tokenXPriceUsd: 150,
              tokenYPriceUsd: 1,
            })
          : null,
      ),
  };
  return Layer.mergeAll(
    Layer.succeed(ConfigService, config),
    Layer.succeed(AdapterService, adapter),
    StrategyLive,
    Layer.provide(MemoryLive, dbLayer),
    RiskLive({
      confidenceThreshold: config.confidenceThreshold,
      maxRebalanceRangeBins: config.maxRebalanceRangeBins,
      stopLossPct: config.stopLossPct,
      maxPerPoolAllocationPct: config.maxPerPoolAllocationPct,
      maxPositionsPerPool: config.maxPositionsPerPool,
    }),
    Layer.succeed(BlacklistService, {
      isDeployerBlacklisted: () => false,
      isTokenBlacklisted: () => false,
      checkPool: () => Effect.void,
    }),
    Layer.provide(AuditLive, dbLayer),
    Layer.succeed(ScreenerService, { screenPools: () => Effect.succeed([]) }),
    dbLayer,
    Layer.succeed(RevenueConfigService, {
      getConfig: () =>
        Effect.succeed({
          tier: "free",
          platformFeeRate: 0,
          revenueShareEnabled: false,
          revenueShareOperatorPct: 0,
          feeWalletAddress: "",
        }),
      refreshConfig: () =>
        Effect.succeed({
          tier: "free",
          platformFeeRate: 0,
          revenueShareEnabled: false,
          revenueShareOperatorPct: 0,
          feeWalletAddress: "",
        }),
    }),
    AgentStateMutable().layer,
    Layer.succeed(HttpStatusServerService, { start: () => Effect.void, stop: () => Effect.void }),
    Layer.succeed(EntryPrepService, { prepareEntryTokens: () => Effect.succeed(undefined) }),
    Layer.succeed(MeteoraDatapiService, datapi),
    Layer.succeed(GeckoTerminalService, { getPoolStats: () => Effect.succeed(null) }),
    Layer.succeed(AlertService, {
      sendAlert: () => Effect.void,
      recordFeeClaim: () => Effect.void,
    }),
  );
}

async function runCycles(
  layer: ReturnType<typeof buildWorkerLayer>,
  cycles: number,
): Promise<boolean> {
  let completed = 0;
  const failureState: FailureState = { value: null };
  const waitCycles = (): Effect.Effect<void> =>
    completed >= cycles
      ? Effect.void
      : Effect.flatMap(Effect.sleep(10), () => Effect.suspend(waitCycles));
  const driver = Effect.gen(function* () {
    const fiber = yield* Effect.forkChild(program);
    const awaitFiber = Fiber.await(fiber).pipe(
      Effect.tap((exit) =>
        Effect.sync(() => {
          if (exit._tag === "Failure") failureState.value = Cause.pretty(exit.cause);
          else failureState.value = "program exited before requested cycles completed";
        }),
      ),
    );
    yield* Effect.raceFirst(
      awaitFiber,
      Effect.raceFirst(Effect.suspend(waitCycles), Effect.sleep(30_000)),
    );
    yield* Fiber.interrupt(fiber);
  });
  const unsubscribe = subscribeCycleComplete(() => {
    completed += 1;
  });
  try {
    await Effect.runPromise(
      Effect.provide(driver, layer).pipe(Effect.catchCause(() => Effect.void)),
    );
  } finally {
    unsubscribe();
  }
  if (completed < cycles) {
    const detail = failureState.value === null ? "" : `: ${failureState.value}`;
    throw new Error(`chaos worker completed ${completed}/${cycles} cycle(s)${detail}`);
  }
  return true;
}

export async function runWorker(argv: ReadonlyArray<string>): Promise<void> {
  const args = parseArgs(argv);
  if (args.clockOffsetMs > 0) {
    const realNow = Date.now.bind(Date);
    Date.now = () => realNow() + args.clockOffsetMs;
  }
  // Ensure the DB schema exists before the program opens it.
  await Effect.runPromise(
    Effect.gen(function* () {
      yield* DbService;
    }).pipe(Effect.provide(DbLive(args.dbPath)), Effect.asVoid),
  );
  const config = scenarioConfig(args);
  const layer = buildWorkerLayer(config, args.chainPath);
  await runCycles(layer, args.cycles);
}

if (import.meta.main) {
  runWorker(process.argv.slice(2)).catch((error: Error) => {
    console.error(`chaos worker failed: ${error.message}`);
    process.exitCode = 1;
  });
}

// Re-exported constants used by the harness to avoid duplicating fixture ids.
export { CHAOS_POOL, CHAOS_TOKEN_Y, CHAOS_WALLET };
