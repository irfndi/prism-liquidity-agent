import { Command } from "commander";
import * as Effect from "effect/Effect";
import { ConfigLive, ConfigService, type AppConfig } from "../engine/config-service.js";
import { normalizeSolanaPublicKey } from "../engine/solana-public-key.js";
import type { FetchLike } from "../engine/venues/readonly-http.js";
import {
  inspectVenuePool,
  INSPECTABLE_VENUES,
  type VenueInspectFound,
  type VenueInspectNotFound,
  type VenueInspectResult,
} from "../engine/venue-inspect.js";
import type { VenueId } from "../engine/venue.js";

const SUPPORTED_VENUES: ReadonlyArray<VenueId> = [
  "raydium-amm-v4",
  "raydium-cpmm",
  "raydium-clmm",
  "orca-whirlpool",
  "meteora-damm-v2",
  "meteora-dlmm-pro",
];

function parsePubkey(value: string): string {
  const normalized = normalizeSolanaPublicKey(value);
  if (normalized === null) {
    throw new Error(`Pool address is not a valid Solana address: ${value}`);
  }
  return normalized;
}

function parseVenue(value: string | undefined): VenueId | undefined {
  if (value === undefined) return undefined;
  const supported = SUPPORTED_VENUES.find((venue) => venue === value);
  if (supported !== undefined) return supported;
  throw new Error(
    `Unsupported venue for read-only inspect: ${value}. Supported: ${SUPPORTED_VENUES.join(", ")} (DLMM: use prism pool)`,
  );
}

function unknownOr(value: number | null, suffix = ""): string {
  return value === null ? "unknown" : `${value.toFixed(4)}${suffix}`;
}

function formatWarningSection(label: string, warnings: ReadonlyArray<string>): string[] {
  if (warnings.length === 0) return [];
  return [label, ...warnings.map((warning) => `  - ${warning}`)];
}

function formatNotFound(result: VenueInspectNotFound): string {
  const attempted = result.attempted.length > 0 ? result.attempted.join(", ") : "none";
  return [
    `No readable pool snapshot found for ${result.poolAddress || "(blank)"}`,
    `attempted venues: ${attempted}`,
    "Note: Meteora DLMM pools are inspected with `prism pool <address>`.",
  ].join("\n");
}

function formatTriageMetricLines(triage: VenueInspectFound["triage"]): string[] {
  const tickSpacing = triage.tickSpacing === null ? "—" : String(triage.tickSpacing);
  const spacingBps = triage.spacingBps === null ? "—" : String(triage.spacingBps);
  const scheduledFee =
    triage.scheduledFeeAveragePct === null ? "—" : `${triage.scheduledFeeAveragePct.toFixed(4)}%`;
  const horizon =
    triage.scheduledFeeHoldHorizonHours === null
      ? "—"
      : `${triage.scheduledFeeHoldHorizonHours.toFixed(1)}h`;
  const eligibility =
    triage.poolEnterEligible === null ? "n/a" : triage.poolEnterEligible ? "eligible" : "blocked";
  return [
    `ticks: spacing=${tickSpacing} spacingBps=${spacingBps} nativeLimitOrders=${triage.supportsNativeLimitOrders ? "yes" : "no"}`,
    `scheduled fee: average=${scheduledFee} over ${horizon} hold horizon`,
    `enter eligibility: ${eligibility}`,
  ];
}

function formatFound(result: VenueInspectFound): string {
  const { snapshot, triage } = result;
  const lines = [
    `${triage.venueLabel} — ${snapshot.poolAddress}`,
    `program: ${snapshot.programId}`,
    `mechanics: pricing=${triage.mechanics.pricingModel} position=${triage.mechanics.positionModel} fees=${triage.mechanics.feeAccounting}`,
    `capabilities: ranged=${triage.mechanics.ranged} atomicRebalance=${triage.mechanics.atomicRebalance} lockOrVesting=${triage.mechanics.supportsLockOrVesting}`,
    `stats: source=${snapshot.statsSource} tvl=${unknownOr(snapshot.tvlUsd)} volume24h=${unknownOr(snapshot.volume24hUsd)} fees24h=${unknownOr(snapshot.fees24hUsd)} apr=${unknownOr(snapshot.aprPct, "%")}`,
    `tokens: X=${snapshot.tokenX.symbol ?? "unknown"}(${snapshot.tokenX.mint}) Y=${snapshot.tokenY.symbol ?? "unknown"}(${snapshot.tokenY.mint})`,
    `liquidity: ${triage.liquidityKind}`,
    ...formatTriageMetricLines(triage),
    `safety metadata complete: ${triage.safetyMetadataComplete ? "yes" : "no"}`,
    ...formatWarningSection("source warnings:", snapshot.warnings),
    ...formatWarningSection("triage warnings:", triage.warnings),
  ];
  return lines.join("\n");
}

/** Pure formatter for the read-only inspect human output (testable). */
export function formatVenueInspection(result: VenueInspectResult): string {
  return result.found ? formatFound(result) : formatNotFound(result);
}

export interface VenueInspectDeps {
  readonly fetchImpl?: FetchLike | undefined;
  readonly dlmmProApiUrl?: string | undefined;
  readonly loadConfig?: () => Promise<Pick<AppConfig, "dlmmProApiUrl">>;
}

async function loadVenueConfig(): Promise<Pick<AppConfig, "dlmmProApiUrl">> {
  return Effect.runPromise(
    Effect.provide(
      Effect.gen(function* () {
        return yield* ConfigService;
      }),
      ConfigLive,
    ),
  );
}

interface InspectInvocationOptions {
  venue?: VenueId;
  fetchImpl?: FetchLike;
  dlmmProApiUrl?: string;
}

function reportInspectInputError(error: Error, json: boolean): void {
  const message = error.message;
  if (json) {
    console.log(JSON.stringify({ ok: false, error: "invalid_input", message }));
  } else {
    console.error(message);
  }
  process.exitCode = 1;
}

function printInspectResult(result: VenueInspectResult, json: boolean): void {
  if (json) {
    console.log(JSON.stringify(result));
  } else {
    console.log(formatVenueInspection(result));
  }
  if (!result.found) process.exitCode = 1;
}

export async function runInspect(
  poolAddress: string,
  options: { venue?: string; json?: boolean },
  deps: VenueInspectDeps = {},
): Promise<void> {
  let address: string;
  let venue: VenueId | undefined;
  try {
    address = parsePubkey(poolAddress);
    venue = parseVenue(options.venue);
  } catch (error) {
    const normalized = error instanceof Error ? error : new Error(String(error));
    reportInspectInputError(normalized, options.json === true);
    return;
  }
  const config = await (deps.loadConfig ?? loadVenueConfig)();
  const dlmmProApiUrl = deps.dlmmProApiUrl ?? config.dlmmProApiUrl;
  const inspectOptions: InspectInvocationOptions = {};
  if (venue !== undefined) inspectOptions.venue = venue;
  if (deps.fetchImpl !== undefined) inspectOptions.fetchImpl = deps.fetchImpl;
  if (dlmmProApiUrl !== undefined) inspectOptions.dlmmProApiUrl = dlmmProApiUrl;
  const result = await inspectVenuePool(address, inspectOptions);
  printInspectResult(result, options.json === true);
}

export const venueCommand = new Command("venue")
  .description("Read-only multi-venue pool inspection (Raydium, Orca, Meteora DLMM Pro, DAMM v2)")
  .addCommand(
    new Command("inspect")
      .description("Inspect one pool read-only through official venue APIs (no wallet, no tx)")
      .argument("<address>", "Pool address")
      .option("--venue <venue>", `Restrict to one venue (${INSPECTABLE_VENUES.join("|")})`)
      .option("-j, --json", "Emit the result as JSON")
      .action(async (address: string, options: { venue?: string; json?: boolean }) => {
        await runInspect(address, options);
      }),
  );
