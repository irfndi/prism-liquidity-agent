import { Command } from "commander";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { DbLive } from "../engine/db-service.js";
import { AdapterService, DbService } from "../engine/services.js";
import { AdapterLive } from "../engine/adapter-service.js";
import { ConfigLive, ConfigService } from "../engine/config-service.js";
import { getPrismDbPath } from "../engine/paths.js";
import { normalizeAtaReclaimBatchSize } from "../engine/ata-rent-reclaim.js";
import { createLogger } from "../engine/logger.js";

const logger = createLogger("reclaim-rent-cli");

function buildProgram(): Layer.Layer<DbService | AdapterService | ConfigService, Error, never> {
  const dbPath = process.env.SQLITE_DB_PATH ?? getPrismDbPath();
  const dbLayer = DbLive(dbPath);
  const configLayer = ConfigLive;
  const adapterLayer = Layer.provide(AdapterLive, Layer.merge(configLayer, dbLayer));
  return Layer.mergeAll(dbLayer, configLayer, adapterLayer);
}

interface CliOptions {
  readonly dryRun?: boolean;
  readonly includeWsol?: boolean;
  readonly dustBurn?: boolean;
  readonly batch?: string;
  readonly json?: boolean;
}

function parseBatch(raw: string | undefined): number | undefined {
  if (raw === undefined || raw.trim() === "") return undefined;
  const parsed = Number(raw);
  return Number.isFinite(parsed) ? normalizeAtaReclaimBatchSize(parsed) : undefined;
}

export const reclaimRentCommand = new Command("reclaim-rent")
  .description("Reclaim rent from empty SPL/Token-2022 ATAs (live; safe exclusions)")
  .option("--dry-run", "List reclaimable ATAs without sending transactions")
  .option("--include-wsol", "Explicitly close/unwrap wSOL ATAs (SOL_MINT)")
  .option(
    "--dust-burn",
    "Enable the guarded sub-dust burn+close pass for this run (also ATA_RENT_RECLAIM_DUST_BURN_ENABLED)",
  )
  .option("--batch <n>", "Accounts per transaction (clamped to 8-12)")
  .option("--json", "Print machine-readable JSON")
  .addHelpText(
    "after",
    `\nExamples:
  $ prism reclaim-rent --dry-run --json   # preview reclaimable empty ATAs
  $ prism reclaim-rent                    # send batched close-account txs (live)
`,
  );

reclaimRentCommand.action(async (rawOptions: CliOptions) => {
  const batchSize = parseBatch(rawOptions.batch);
  const program = buildProgram();
  await Effect.runPromise(
    // oxlint-disable-next-line complexity -- printer branch list (dry-run/live/dust/skips).
    Effect.gen(function* () {
      const config = yield* ConfigService;
      const adapter = yield* AdapterService;
      const reclaim = adapter.reclaimAtaRent;
      if (reclaim === undefined) {
        return yield* Effect.fail(new Error("Adapter does not support ATA rent reclaim"));
      }
      const result = yield* reclaim({
        dryRun: rawOptions.dryRun === true,
        includeWsol: rawOptions.includeWsol === true,
        ...(rawOptions.dustBurn === true ? { dustBurn: true } : undefined),
        ...(batchSize !== undefined ? { batchSize } : undefined),
      });
      if (rawOptions.json === true) {
        console.log(JSON.stringify({ ...result, paperTrading: config.paperTrading }, null, 2));
        return;
      }
      if (result.skipped) {
        console.log(`Reclaim skipped: ${result.reason ?? "unknown"}`);
        return;
      }
      if (result.dryRun) {
        console.log(
          `Dry-run: ${result.candidateCount} reclaimable ATA(s), ${result.batchCount} batch(es), ${result.reclaimedLamports} lamports (${(result.reclaimedLamports / 1e9).toFixed(6)} SOL)`,
        );
        if (result.dustBurnEnabled) {
          console.log(
            `Dust burn pass: ${result.dustBurnCandidates} eligible candidate(s) verified (dry-run: no burn sent)`,
          );
        }
      } else {
        console.log(
          `Reclaimed ${result.reclaimedAccounts.length} ATA(s) in ${result.batchCount} tx(s): ${(result.reclaimedLamports / 1e9).toFixed(6)} SOL`,
        );
        if (result.dustBurnEnabled) {
          console.log(
            `Dust burn pass: ${result.dustBurnCandidates} eligible candidate(s), ${result.burnedAccounts.length} burned/closed, ${(result.burnedLamports / 1e9).toFixed(6)} SOL rent`,
          );
          if (result.unresolvedBurns.length > 0) {
            console.log(
              `Dust burn unresolved: ${result.unresolvedBurns.length} submitted tx(s) not confirmed — reconcile signatures: ${result.unresolvedBurns.map((entry) => entry.signature).join(", ")}`,
            );
          }
        }
        if (result.txSignatures.length > 0) {
          console.log(`Signatures: ${result.txSignatures.join(", ")}`);
        }
      }
      if (result.skippedAccounts.length > 0) {
        console.log(`Skipped ${result.skippedAccounts.length} account(s):`);
        for (const skipped of result.skippedAccounts) {
          console.log(`  ${skipped.address} (${skipped.mint}) — ${skipped.reason}`);
        }
      }
    }).pipe(
      Effect.provide(program),
      Effect.catch((err: Error) => {
        const message = err instanceof Error ? err.message : String(err);
        logger.error(`Reclaim failed: ${message}`);
        console.error(`✗ Reclaim failed: ${message}`);
        process.exitCode = 1;
        return Effect.void;
      }),
    ),
  );
});
