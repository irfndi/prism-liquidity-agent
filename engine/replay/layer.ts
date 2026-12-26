/**
 * The replay service graph.
 *
 * Same services the live scan loop resolves, assembled the same way, except the
 * ten services that leave the machine (chain adapter, Data API, GeckoTerminal,
 * DexScreener, the three venue market clients, revenue config, alerts, copy
 * signals) are supplied by the caller — a recording proxy during capture, a
 * recording player during replay. Everything that decides — strategy, risk,
 * blacklist, screening, entry prep, memory, audit, the SQLite store — is the
 * production implementation, so a replayed cycle is the live decision chain and
 * not a second copy of it.
 */
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { AuditLive } from "../audit-service.js";
import type { AppConfig } from "../config-service.js";
import { ConfigService } from "../config-service.js";
import { DbLive } from "../db-service.js";
import { EntryPrepLive } from "../entry-prep-service.js";
import { MemoryLive } from "../memory-service.js";
import { RiskLiveFromConfig } from "../risk-service.js";
import { ScreenerLiveFromConfig } from "../screener-service.js";
import { AgentStateMutable } from "../state-service.js";
import { StrategyLive } from "../strategy-service.js";
import {
  AdapterService,
  AlertService,
  BlacklistService,
  CopySignalService,
  DexScreenerService,
  DlmmProMarketService,
  GeckoTerminalService,
  HttpStatusServerService,
  MeteoraDatapiService,
  OrcaMarketService,
  RaydiumMarketService,
  RevenueConfigService,
} from "../services.js";
import type {
  AdapterApi,
  AlertApi,
  BlacklistApi,
  CopySignalApi,
  DexScreenerApi,
  DlmmProMarketApi,
  GeckoTerminalApi,
  MeteoraDatapiApi,
  OrcaMarketApi,
  RaydiumMarketApi,
  RevenueConfigApi,
} from "../services.js";
import type { AllServices } from "../cycle/program-runtime.js";

/** The services that reach outside the machine, supplied by the recording. */
export interface BoundaryServices {
  readonly adapter: AdapterApi;
  readonly datapi: MeteoraDatapiApi;
  readonly gecko: GeckoTerminalApi;
  readonly dexscreener: DexScreenerApi;
  readonly raydium: RaydiumMarketApi;
  readonly orca: OrcaMarketApi;
  readonly dlmmPro: DlmmProMarketApi;
  readonly revenueConfig: RevenueConfigApi;
  readonly alert: AlertApi;
  readonly copySignals: CopySignalApi;
  /**
   * Operator blacklists live in JSON files beside the profile, not in the seeded
   * table, so they are an external input like any other: recorded at capture and
   * answered from the fixture on replay (a file edited afterwards cannot change
   * a captured verdict).
   */
  readonly blacklist: BlacklistApi;
}

/** Service name a boundary method is recorded under (must match the fixture). */
export const BOUNDARY_SERVICE_NAMES = {
  adapter: "AdapterService",
  datapi: "MeteoraDatapiService",
  gecko: "GeckoTerminalService",
  dexscreener: "DexScreenerService",
  raydium: "RaydiumMarketService",
  orca: "OrcaMarketService",
  dlmmPro: "DlmmProMarketService",
  revenueConfig: "RevenueConfigService",
  alert: "AlertService",
  copySignals: "CopySignalService",
  blacklist: "BlacklistService",
} as const satisfies Record<keyof BoundaryServices, string>;

/** Inert alert surface: delivery is observability, never a decision input. */
export function inertAlertApi(): AlertApi {
  return { sendAlert: () => Effect.void, recordFeeClaim: () => Effect.void };
}

/**
 * Build the full program layer. `dbPath` must already hold the fixture's seed
 * rows (see restoreSeed) when replaying.
 */
export function buildReplayLayer(args: {
  readonly config: AppConfig;
  readonly dbPath: string;
  readonly boundary: BoundaryServices;
}): Layer.Layer<AllServices, never, never> {
  const { config, boundary } = args;
  const configLayer = Layer.succeed(ConfigService, config);
  const dbLayer = DbLive(args.dbPath);

  const adapterLayer = Layer.succeed(AdapterService, boundary.adapter);
  const screener = Layer.provide(
    ScreenerLiveFromConfig,
    Layer.mergeAll(adapterLayer, StrategyLive, configLayer),
  );
  const entryPrep = Layer.provide(
    EntryPrepLive,
    Layer.mergeAll(adapterLayer, configLayer, dbLayer),
  );

  return Layer.mergeAll(
    configLayer,
    adapterLayer,
    StrategyLive,
    Layer.provide(MemoryLive, dbLayer),
    Layer.provide(RiskLiveFromConfig, configLayer),
    Layer.succeed(BlacklistService, boundary.blacklist),
    Layer.provide(AuditLive, dbLayer),
    screener,
    dbLayer,
    Layer.succeed(RevenueConfigService, boundary.revenueConfig),
    AgentStateMutable().layer,
    // A replay never serves HTTP: binding a port would make the harness depend
    // on the host, and the status server cannot influence a decision.
    Layer.succeed(HttpStatusServerService, {
      start: () => Effect.void,
      stop: () => Effect.void,
    }),
    entryPrep,
    Layer.succeed(MeteoraDatapiService, boundary.datapi),
    Layer.succeed(GeckoTerminalService, boundary.gecko),
    Layer.succeed(DexScreenerService, boundary.dexscreener),
    Layer.succeed(RaydiumMarketService, boundary.raydium),
    Layer.succeed(OrcaMarketService, boundary.orca),
    Layer.succeed(DlmmProMarketService, boundary.dlmmPro),
    Layer.succeed(AlertService, boundary.alert),
    Layer.succeed(CopySignalService, boundary.copySignals),
  );
}
