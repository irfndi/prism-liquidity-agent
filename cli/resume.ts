import { Command } from "commander";
import { Effect, Layer } from "effect";
import { ConfigLive, ConfigService, type AppConfig } from "../engine/config-service.js";
import { DbLive } from "../engine/db-service.js";
import { DbService, type DbApi } from "../engine/services.js";
import { getPrismDbPath } from "../engine/paths.js";
import {
  REALIZED_PNL_HALT_OVERRIDE_METADATA_KEY,
  trailingRealizedPnlSumUsd,
} from "../engine/pnl-halt.js";
import { resolveEffectivePubkey } from "./wallet.js";

class ResumeCommandError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ResumeCommandError";
  }
}

function buildProgram(): Layer.Layer<DbService | ConfigService, Error, never> {
  const dbLayer = DbLive(process.env.SQLITE_DB_PATH ?? getPrismDbPath());
  return Layer.merge(dbLayer, ConfigLive);
}

function effectiveWalletPubkey(): string | null {
  const effectiveWallet = resolveEffectivePubkey();
  return effectiveWallet !== null &&
    effectiveWallet.error === undefined &&
    effectiveWallet.pubkey !== ""
    ? effectiveWallet.pubkey
    : null;
}

/**
 * Record the realized-PnL halt override baseline (now) and print the trailing
 * window sum it supersedes, for operator context. Closes at/before the
 * baseline stop counting toward the halt from the next engine cycle.
 */
function recordPnlHaltOverride(db: DbApi, config: AppConfig): Effect.Effect<void, Error> {
  return Effect.gen(function* () {
    const now = Date.now();
    const window = config.realizedPnLHaltWindow ?? 100;
    const thresholdUsd = config.realizedPnLHaltThresholdUsd ?? -20;
    const closed = yield* db.getClosedPositions();
    const trailing = trailingRealizedPnlSumUsd(
      closed.map((p) => ({
        realizedPnlUsd: p.realizedPnlUsd,
        closedAt: p.closedAt ?? p.paperExitedAt,
      })),
      window,
    );
    yield* db.setMetadata(REALIZED_PNL_HALT_OVERRIDE_METADATA_KEY, String(now));
    const trailingText =
      trailing === null
        ? `no known realized closes in the last ${window}`
        : `trailing realized PnL over the last ${window} closes is $${trailing.toFixed(2)} (threshold $${thresholdUsd.toFixed(2)})`;
    console.log(
      `Realized-PnL halt override recorded at ${new Date(now).toISOString()}: ${trailingText}. ` +
        `Only closes after the override will count toward the halt.`,
    );
  });
}

/** Clear the wallet's active autonomous safety pause, if any (legacy behavior). */
function resolveSafetyPause(
  db: DbApi,
  config: AppConfig,
  walletPubkey: string,
): Effect.Effect<void, Error> {
  return Effect.gen(function* () {
    const pause = yield* db.getSafetyPause(walletPubkey, config.agentInstanceId);
    if (pause === null) {
      console.log("No autonomous safety pause is recorded for the current wallet.");
      return;
    }
    if (pause.resolvedAt !== null) {
      console.log("The current wallet's autonomous safety pause is already resolved.");
      return;
    }
    yield* db.saveSafetyPause({ ...pause, resolvedAt: Date.now() });
    console.log("Autonomous safety pause resolved for the current wallet.");
  });
}

export const resumeCommand = new Command("resume")
  .description("Clear the current wallet's active autonomous safety pause")
  .option(
    "--pnl-halt",
    "Also record a realized-PnL halt override: only closes after now count toward the rolling halt (breaks the 0-open-positions deadlock)",
  )
  .addHelpText(
    "after",
    `
This command only resolves the local safety-pause record for the effective
wallet and configured agent instance. It does not submit or sign any transaction.

With --pnl-halt it additionally records a realized-PnL halt override baseline
(now) in the local metadata: closes at/before the baseline are excluded from
the rolling realized-PnL halt window, so the halt lifts immediately and only
fresh post-override losses can re-arm it. Without --pnl-halt, behavior is
unchanged (safety pause only).`,
  )
  .action(async (options: { pnlHalt?: boolean }) => {
    try {
      await Effect.runPromise(
        Effect.gen(function* () {
          const db = yield* DbService;
          const config = yield* ConfigService;
          const pnlHalt = options.pnlHalt === true;
          const walletPubkey = effectiveWalletPubkey();

          if (pnlHalt) yield* recordPnlHaltOverride(db, config);
          if (walletPubkey === null) {
            if (pnlHalt) {
              // The override is wallet-independent metadata; the safety pause
              // is per-wallet and stays untouched without a valid wallet.
              console.log(
                "No valid effective wallet is configured; autonomous safety pause untouched (run prism wallet show).",
              );
              return;
            }
            return yield* Effect.fail(
              new ResumeCommandError(
                "No valid effective wallet is configured; run prism wallet show",
              ),
            );
          }

          yield* resolveSafetyPause(db, config, walletPubkey);
        }).pipe(Effect.provide(buildProgram())),
      );
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      console.error(`✗ Failed to resume autonomous operation: ${message}`);
      process.exit(1);
    }
  });
