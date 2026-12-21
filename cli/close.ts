import { Command } from "commander";
import { Effect } from "effect";
import type { PositionRecord } from "../engine/db-service.js";
import { DbService, AdapterService, type AdapterApi, type DbApi } from "../engine/services.js";
import { ConfigService } from "../engine/config-service.js";
import {
  computeRealizedPnlSol,
  computeRealizedPnlUsd,
  hasMeasuredEntryOverhead,
  solPriceOrNull,
} from "../engine/pnl.js";
import { liveCloseCostsUsd, type LiveCloseCostsParams } from "../engine/fee-capture.js";
import { SOL_MINT } from "../engine/constants.js";
import { createLogger } from "../engine/logger.js";
import { buildCliPortfolioLayer, resolveCliDbPath } from "./runtime.js";

const logger = createLogger("close-cli");
const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * Mirror of `rugBlockMints` in engine/program.ts (kept local so the CLI does
 * not import the whole scan program). Returns the non-stable legs that must be
 * rug-blocked when a close realizes a catastrophic loss (≥ rugExitLossPct of
 * the cost basis). SOL and operator-declared stablecoin mints are never blocked.
 */
function rugBlockMints(input: {
  readonly realizedPnlUsd: number | null;
  readonly depositedUsd: number;
  readonly rugExitLossPct: number;
  readonly stablecoinMints: ReadonlySet<string> | undefined;
  readonly tokenX: string | undefined;
  readonly tokenY: string | undefined;
}): ReadonlyArray<string> {
  const { realizedPnlUsd, depositedUsd, rugExitLossPct } = input;
  if (realizedPnlUsd === null || depositedUsd <= 0) return [];
  if (-realizedPnlUsd / depositedUsd < rugExitLossPct) return [];
  const isStable = (mint: string) =>
    mint === SOL_MINT || (input.stablecoinMints?.has(mint) ?? false);
  return [input.tokenX, input.tokenY].filter(
    (mint): mint is string => mint !== undefined && mint !== "" && !isStable(mint),
  );
}

function computeClosePnl(
  withdrawnUsd: number | null,
  isEmptyReap: boolean | undefined,
  pos: PositionRecord,
  costs: LiveCloseCostsParams,
  sweptRewardUsd = 0,
): number | null {
  // An empty-reap (zero-liquidity on-chain account) realizes 0: there is
  // nothing to withdraw and the heuristic mark was phantom, so no loss
  // against the (suspect) deposited basis and no rug-block is booked.
  if (isEmptyReap) return 0;
  if (withdrawnUsd === null || !Number.isFinite(withdrawnUsd)) return null;
  // Same close costs the engine's live path debits (exit swap, entry/exit gas,
  // claim txs) so a manual close settles to the same net figure. Priced swept
  // rewards credit here exactly as the ledger path credits them (the adapter
  // excludes same-mint rewards from the withdrawal delta and books them
  // separately); unpriced ones null the whole figure in the caller.
  return (
    computeRealizedPnlUsd(
      withdrawnUsd,
      pos.cumulativeFeesClaimedUsd,
      pos.depositedUsd,
      pos.cumulativeRewardsClaimedUsd + sweptRewardUsd,
    ) - liveCloseCostsUsd(costs)
  );
}

function liveCloseCostsFor(
  pos: PositionRecord,
  config: {
    readonly runnerSwapCostPct?: number;
    readonly feeCaptureHarvestCostUsd?: number;
    readonly harvestTxCostUsdEst?: number;
  },
): LiveCloseCostsParams {
  return {
    positionSizeUsd: pos.depositedUsd,
    ageDays: Math.max(Date.now() - pos.timestamp, 0) / DAY_MS,
    swapCostPct: config.runnerSwapCostPct ?? 0,
    harvestCostUsd: config.feeCaptureHarvestCostUsd ?? 0,
    txCostUsd: config.harvestTxCostUsdEst ?? 0,
  };
}

function recordEmptyReap(db: DbApi, positionPubKey: string) {
  // Mirror the engine's reaped-empty tombstone (same key + 24h TTL as
  // engine/program.ts): stop reconcile from re-discovering the lingering
  // ghost account when rent reclaim failed, avoiding EXIT->reap churn.
  return db
    .setMetadata(`reaped_empty:${positionPubKey}`, String(Date.now() + 24 * 60 * 60 * 1000))
    .pipe(Effect.catch(() => Effect.void));
}

function blockRugMints(db: DbApi, mints: ReadonlyArray<string>, expiresAt: number) {
  return Effect.gen(function* () {
    for (const mint of mints) {
      yield* db
        .setMetadata(`token_rug_block:${mint}`, String(expiresAt))
        .pipe(Effect.catch(() => Effect.void));
    }
  });
}

function resolvePosition(
  db: DbApi,
  idOrPubkey: string,
): Effect.Effect<PositionRecord | null, Error, never> {
  return Effect.gen(function* () {
    const byId = yield* db.getPosition(idOrPubkey);
    if (byId) return byId;
    const active = yield* db.getAllPositions();
    return (
      active.find((p) => p.positionId === idOrPubkey || p.positionPubKey === idOrPubkey) ?? null
    );
  });
}

/**
 * Realized PnL for a manual close. A live row with no measured entry overhead
 * has a withdrawal that still contains the rent refund, so its realized value
 * is UNKNOWN (n/a) — the same rule the autonomous EXIT applies. Booking the
 * gross figure is exactly the defect this release fixes.
 */
interface ManualCloseAccounting {
  readonly withdrawnUsd: number | null;
  readonly realizedPnlUsd: number | null;
  readonly realizedPnlSol: number | null;
}

interface ManualExitResult {
  readonly isEmptyReap?: boolean | undefined;
  readonly withdrawnUsd?: number | null | undefined;
  readonly sweptRewards?: ReadonlyArray<{ readonly amountUsd: number | null }> | undefined;
}

/**
 * Both-legs-or-NULL gate for a manual close (field-verified 2026-12-12): a
 * stored 0 overhead is legacy-unmeasured (see hasMeasuredEntryOverhead), and
 * a swept reward with no USD price is unpriced value inside the withdrawal —
 * the ledger path nulls realized for both, and a manual close must not book
 * the gross/partial figure the engine path refuses.
 */
function manualCloseBasisUnknown(pos: PositionRecord, result: ManualExitResult): boolean {
  if (result.isEmptyReap ?? false) return false;
  if (pos.positionPubKey === null) return false;
  if (!hasMeasuredEntryOverhead(pos.entryOverheadUsd)) return true;
  return (result.sweptRewards ?? []).some((reward) => reward.amountUsd == null);
}

function pricedSweptRewardUsd(result: ManualExitResult): number {
  return (result.sweptRewards ?? []).reduce((sum, reward) => sum + (reward.amountUsd ?? 0), 0);
}

/** SOL twin of computeClosePnl's identity; null for empty reaps / unpriced withdrawals. */
function manualClosePnlSol(
  pos: PositionRecord,
  result: ManualExitResult,
  withdrawnUsd: number | null,
  costs: LiveCloseCostsParams,
  sweptRewardUsd: number,
  solPriceUsd: number | null | undefined,
): number | null {
  if (result.isEmptyReap || withdrawnUsd === null) return null;
  return computeRealizedPnlSol({
    proceedsUsd:
      withdrawnUsd +
      pos.cumulativeFeesClaimedUsd +
      pos.cumulativeRewardsClaimedUsd +
      sweptRewardUsd -
      liveCloseCostsUsd(costs),
    basisUsd: pos.depositedUsd,
    entrySolPriceUsd: pos.entrySolPriceUsd,
    exitSolPriceUsd: solPriceUsd ?? null,
    priorFeesUsd: pos.cumulativeFeesClaimedUsd,
    priorRewardsUsd: pos.cumulativeRewardsClaimedUsd,
    priorFeesSol: pos.cumulativeFeesClaimedSol,
    priorRewardsSol: pos.cumulativeRewardsClaimedSol,
  });
}

export function manualCloseAccounting(
  pos: PositionRecord,
  result: ManualExitResult,
  config: Parameters<typeof liveCloseCostsFor>[1] & {
    readonly solPriceUsd?: number | null | undefined;
  },
): ManualCloseAccounting {
  const withdrawnUsd = result.withdrawnUsd ?? null;
  if (manualCloseBasisUnknown(pos, result))
    return { withdrawnUsd, realizedPnlUsd: null, realizedPnlSol: null };
  const costs = liveCloseCostsFor(pos, config);
  const sweptRewardUsd = pricedSweptRewardUsd(result);
  const realizedPnlUsd = computeClosePnl(
    withdrawnUsd,
    result.isEmptyReap,
    pos,
    costs,
    sweptRewardUsd,
  );
  const realizedPnlSol = manualClosePnlSol(
    pos,
    result,
    withdrawnUsd,
    costs,
    sweptRewardUsd,
    config.solPriceUsd,
  );
  return { withdrawnUsd, realizedPnlUsd, realizedPnlSol };
}

/**
 * Full validated LIVE SOL price at close for the SOL twin (issue #620):
 * a failed or non-positive read yields null — never the config fallback —
 * so the SOL figure stays NULL while the USD figure still books.
 */
function readLiveExitSolPriceUsd(adapter: AdapterApi): Effect.Effect<number | null, never> {
  return adapter.getTokenPrices([SOL_MINT], { useFallback: false }).pipe(
    Effect.map((prices) => solPriceOrNull(prices[SOL_MINT])),
    Effect.catch(() => Effect.succeed(null)),
  );
}

export const closeCommand = new Command("close")
  .description("Close an open position: withdraw on-chain and settle the ledger")
  .argument("<positionId>", "position id or on-chain position public key")
  .addHelpText(
    "after",
    `\nExamples:
  $ prism close <positionId>   # live on-chain exit + ledger close\n`,
  );

closeCommand.action(async function (this: Command, positionId: string) {
  const program = buildCliPortfolioLayer(resolveCliDbPath());
  await Effect.runPromise(
    Effect.gen(function* () {
      const db = yield* DbService;
      const adapter = yield* AdapterService;
      const config = yield* ConfigService;

      const pos = yield* resolvePosition(db, positionId);
      if (!pos) {
        console.error(`✗ Position not found: ${positionId}`);
        process.exitCode = 1;
        return;
      }
      if (!pos.positionPubKey) {
        console.error(
          `✗ Position ${pos.positionId} has no on-chain public key (paper row) — nothing to close on-chain.`,
        );
        process.exitCode = 1;
        return;
      }

      // Progress to stderr: stdout carries only the final JSON object.
      console.error(
        `Closing ${pos.tokenXSymbol}/${pos.tokenYSymbol} (${pos.poolAddress}) position ${pos.positionId} (${pos.positionPubKey})…`,
      );
      // Same accounting as the autonomous EXIT: the stored entry overhead must
      // be passed, or the rent refund inside the measured withdrawal is booked
      // as profit on a manual close too.
      const result = yield* adapter.exitPosition(pos.poolAddress, pos.positionPubKey, {
        entryOverheadUsd: pos.entryOverheadUsd ?? undefined,
      });

      const exitSolPriceUsd = yield* readLiveExitSolPriceUsd(adapter);
      const { withdrawnUsd, realizedPnlUsd, realizedPnlSol } = manualCloseAccounting(pos, result, {
        ...config,
        solPriceUsd: exitSolPriceUsd,
      });

      yield* db.closePosition(pos.positionId, realizedPnlUsd, realizedPnlSol);

      if (result.isEmptyReap && pos.positionPubKey != null) {
        yield* recordEmptyReap(db, pos.positionPubKey);
      }

      // Rug-block the non-stable legs when the close realized a catastrophic
      // loss (mirrors the live executor). Pool mints come from the adapter;
      // a failed pool-state read fails open (no block) like the engine's path.
      let rugBlockedMints: ReadonlyArray<string> = [];
      const poolState = yield* adapter
        .getPoolState(pos.poolAddress)
        .pipe(Effect.catch(() => Effect.succeed(null)));
      if (poolState) {
        rugBlockedMints = rugBlockMints({
          realizedPnlUsd,
          depositedUsd: pos.depositedUsd,
          rugExitLossPct: config.rugExitLossPct ?? 0.5,
          stablecoinMints: config.stablecoinMints,
          tokenX: poolState.tokenX,
          tokenY: poolState.tokenY,
        });
        if (rugBlockedMints.length > 0) {
          yield* blockRugMints(
            db,
            rugBlockedMints,
            Date.now() + (config.rugTokenBlockMs ?? 604_800_000),
          );
        }
      }

      console.log(
        JSON.stringify(
          {
            positionId: pos.positionId,
            pool: pos.poolAddress,
            txSignature: result.txSignature,
            withdrawnUsd,
            realizedPnlUsd,
            realizedPnlSol,
            rugBlockedMints,
          },
          null,
          2,
        ),
      );
    }).pipe(
      Effect.provide(program),
      Effect.catch((err: Error) => {
        const message = err instanceof Error ? err.message : String(err);
        logger.error(`Close failed: ${message}`);
        console.error(`✗ Close failed: ${message}`);
        process.exitCode = 1;
        return Effect.void;
      }),
    ),
  );
});
