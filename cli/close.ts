import { randomUUID } from "node:crypto";
import { Command } from "commander";
import * as Effect from "effect/Effect";
import type { PositionRecord } from "../engine/db-service.js";
import type { PoolState } from "../engine/types.js";
import { DbService, AdapterService, type AdapterApi, type DbApi } from "../engine/services.js";
import { ConfigService, type AppConfig } from "../engine/config-service.js";
import {
  computeRealizedPnlSol,
  computeRealizedPnlUsd,
  hasMeasuredEntryOverhead,
  solPriceOrNull,
} from "../engine/pnl.js";
import { accumulateSolFlow, solFlowValue } from "../engine/sol-flows.js";
import { creditSweptRewards, unpricedPricing } from "../engine/cycle/settlement-ledger.js";
import { liveCloseCostsUsd, type LiveCloseCostsParams } from "../engine/fee-capture.js";
import { SOL_MINT } from "../engine/constants.js";
import {
  DEV_BLOCKLIST_DEFAULT_TTL_MS,
  devBlocklistPolicyFromConfig,
  learnDevBlocklistDeployersForMints,
} from "../engine/dev-blocklist.js";
import { createLogger } from "../engine/logger.js";
import { activeDaemonLock } from "./lockfile.js";
import { buildCliPortfolioLayer } from "./runtime-adapter.js";
import { loadAdvisoryHost } from "../engine/cycle/advisory-host.js";
import { resolveCliDbPath } from "./runtime.js";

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
  modeledCostsUsd: number,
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
    ) - modeledCostsUsd
  );
}

/** The three close-cost knobs a manual close debits — required, so a manual
 *  close prices the same swaps/gas/claims the autonomous EXIT does. */
type ManualCloseCostConfig = Pick<
  AppConfig,
  "runnerSwapCostPct" | "feeCaptureHarvestCostUsd" | "harvestTxCostUsdEst"
>;

function liveCloseCostsFor(
  pos: PositionRecord,
  config: ManualCloseCostConfig,
): LiveCloseCostsParams {
  return {
    positionSizeUsd: pos.depositedUsd,
    ageDays: Math.max(Date.now() - pos.timestamp, 0) / DAY_MS,
    swapCostPct: config.runnerSwapCostPct,
    harvestCostUsd: config.feeCaptureHarvestCostUsd,
    txCostUsd: config.harvestTxCostUsdEst,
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
  /** Close costs debited from realized PnL (0 on an empty reap). */
  readonly modeledCostsUsd: number;
  /** True when withdrawn value / overhead / rewards cannot price realized. */
  readonly pricingUnresolved: boolean;
  /** True when the stored entry overhead was never measured. */
  readonly overheadUnknown: boolean;
}

interface ManualExitResult {
  readonly isEmptyReap?: boolean | undefined;
  readonly withdrawnUsd?: number | null | undefined;
  readonly grossWithdrawnUsd?: number | null | undefined;
  readonly entryOverheadUsd?: number | null | undefined;
  readonly directLegProceedsUsd?: number | null | undefined;
  readonly txSignature?: string | undefined;
  readonly txSignatures?: ReadonlyArray<string> | undefined;
  readonly withdrawnXAtomic?: string | undefined;
  readonly withdrawnYAtomic?: string | undefined;
  readonly pendingFeeXAtomic?: string | undefined;
  readonly pendingFeeYAtomic?: string | undefined;
  readonly pendingFeeUsd?: number | null | undefined;
  readonly sweptRewards?:
    | ReadonlyArray<{
        readonly mint: string;
        readonly amountAtomic: number;
        readonly amountUsd: number | null;
      }>
    | undefined;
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
  modeledCostsUsd: number,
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
      modeledCostsUsd,
    basisUsd: pos.depositedUsd,
    entrySolPriceUsd: pos.entrySolPriceUsd,
    exitSolPriceUsd: solPriceUsd ?? null,
    priorFeesUsd: pos.cumulativeFeesClaimedUsd,
    priorRewardsUsd: pos.cumulativeRewardsClaimedUsd,
    priorFeesSol: pos.cumulativeFeesClaimedSol,
    priorRewardsSol: pos.cumulativeRewardsClaimedSol,
  });
}

function withdrawnBelowOverhead(result: ManualExitResult): boolean {
  const gross = result.grossWithdrawnUsd;
  const overhead = result.entryOverheadUsd;
  if (gross == null || overhead == null) return false;
  if (!Number.isFinite(gross) || !Number.isFinite(overhead)) return false;
  return gross < overhead;
}

export function manualCloseAccounting(
  pos: PositionRecord,
  result: ManualExitResult,
  config: ManualCloseCostConfig & {
    readonly solPriceUsd?: number | null | undefined;
  },
): ManualCloseAccounting {
  const withdrawnUsd = result.withdrawnUsd ?? null;
  const isEmptyReap = result.isEmptyReap === true;
  const overheadUnknown =
    !isEmptyReap && pos.positionPubKey !== null && !hasMeasuredEntryOverhead(pos.entryOverheadUsd);
  const modeledCostsUsd = isEmptyReap ? 0 : liveCloseCostsUsd(liveCloseCostsFor(pos, config));
  const pricingUnresolved =
    withdrawnUsd === null || manualCloseBasisUnknown(pos, result) || withdrawnBelowOverhead(result);
  if (pricingUnresolved) {
    return {
      withdrawnUsd,
      realizedPnlUsd: null,
      realizedPnlSol: null,
      modeledCostsUsd,
      pricingUnresolved: true,
      overheadUnknown,
    };
  }
  const sweptRewardUsd = pricedSweptRewardUsd(result);
  const realizedPnlUsd = computeClosePnl(
    withdrawnUsd,
    result.isEmptyReap,
    pos,
    modeledCostsUsd,
    sweptRewardUsd,
  );
  const realizedPnlSol = manualClosePnlSol(
    pos,
    result,
    withdrawnUsd,
    modeledCostsUsd,
    sweptRewardUsd,
    config.solPriceUsd,
  );
  return {
    withdrawnUsd,
    realizedPnlUsd,
    realizedPnlSol,
    modeledCostsUsd,
    pricingUnresolved: false,
    overheadUnknown,
  };
}

function manualExitTxEvidence(result: ManualExitResult) {
  const candidates = [
    ...(result.txSignatures ?? []),
    ...(result.txSignature ? [result.txSignature] : []),
  ];
  const txSignatures = [
    ...new Set(
      candidates.filter(
        (signature) =>
          signature.length > 0 && signature !== "batch-confirmed" && signature !== "empty-reap",
      ),
    ),
  ];
  return { txSignature: txSignatures[0] ?? null, txSignatures };
}

function buildManualExitMetadata(
  pos: PositionRecord,
  result: ManualExitResult,
  accounting: ManualCloseAccounting,
  exitSolPriceUsd: number | null,
) {
  const isEmptyReap = result.isEmptyReap === true;
  const unpriced = accounting.pricingUnresolved || isEmptyReap;
  const basis = {
    grossWithdrawnUsd: result.grossWithdrawnUsd ?? null,
    entryOverheadUsd: result.entryOverheadUsd ?? null,
    exitSolPriceUsd,
    withdrawnSol: solFlowValue(accounting.withdrawnUsd, exitSolPriceUsd).sol,
    directLegProceedsUsd: result.directLegProceedsUsd ?? null,
  };
  const tx = manualExitTxEvidence(result);
  const base = {
    realizedPnlUsd: accounting.realizedPnlUsd,
    modeledCostsUsd: accounting.modeledCostsUsd,
    ...basis,
    ...tx,
    exitReason: "manual-close",
  };
  if (!unpriced) return base;
  return {
    ...base,
    ...unpricedPricing(accounting.overheadUnknown, isEmptyReap),
    lastMarkUsd: pos.currentValueUsd,
    raw: {
      withdrawnXAtomic: result.withdrawnXAtomic ?? null,
      withdrawnYAtomic: result.withdrawnYAtomic ?? null,
      pendingFeeXAtomic: result.pendingFeeXAtomic ?? null,
      pendingFeeYAtomic: result.pendingFeeYAtomic ?? null,
    },
  };
}

/**
 * Append the EXIT event for a manual close so `audit-pnl`, forensics and
 * report analytics see the same withdrawal/modeled-cost provenance the
 * autonomous exit path records. Without it the closed row is classified
 * `unpriced` (no trusted withdrawal) even though realized was booked.
 */
export function recordManualExitEvent(
  db: DbApi,
  pos: PositionRecord,
  result: ManualExitResult,
  accounting: ManualCloseAccounting,
  exitSolPriceUsd: number | null,
  poolPrice: number | null,
): Effect.Effect<void, Error> {
  const withdrawnSol = solFlowValue(accounting.withdrawnUsd, exitSolPriceUsd).sol;
  return db
    .savePositionEvent({
      id: randomUUID(),
      poolAddress: pos.poolAddress,
      positionPubKey: pos.positionPubKey,
      positionId: pos.positionId,
      event: "EXIT",
      valueUsd: accounting.withdrawnUsd,
      feesUsd: pos.cumulativeFeesClaimedUsd,
      valueSol: withdrawnSol,
      feesSol: pos.cumulativeFeesClaimedSol ?? null,
      solPriceUsd: exitSolPriceUsd,
      price: poolPrice,
      metadata: buildManualExitMetadata(pos, result, accounting, exitSolPriceUsd),
      createdAt: Date.now(),
    })
    .pipe(
      Effect.catch((err: Error) =>
        Effect.sync(() => {
          logger.error("Failed to record manual EXIT event", {
            positionId: pos.positionId,
            error: err.message,
          });
        }),
      ),
    );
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

function applyManualFeeCumulatives(
  pos: PositionRecord,
  feeUsd: number,
  solPriceUsd: number | null,
): boolean {
  const nextFees = pos.cumulativeFeesClaimedUsd + feeUsd;
  const changed = Number.isFinite(nextFees);
  if (changed) pos.cumulativeFeesClaimedUsd = nextFees;
  const sweepSol = solFlowValue(feeUsd, solPriceUsd);
  pos.cumulativeFeesClaimedSol = accumulateSolFlow(pos.cumulativeFeesClaimedSol, sweepSol.sol);
  return changed;
}

function recordManualExitSweepFee(
  db: DbApi,
  pos: PositionRecord,
  feeUsd: number,
  feeX: number,
  feeY: number,
  solPriceUsd: number | null,
  poolPrice: number | null,
): Effect.Effect<void, Error> {
  const now = Date.now();
  const sweepSol = solFlowValue(feeUsd, solPriceUsd);
  return Effect.gen(function* () {
    if ((feeX > 0 || feeY > 0) && pos.positionPubKey != null) {
      yield* db
        .saveFeeClaim({
          id: randomUUID(),
          poolAddress: pos.poolAddress,
          positionPubkey: pos.positionPubKey,
          feeX,
          feeY,
          platformFeeX: 0,
          platformFeeY: 0,
          netFeeX: feeX,
          netFeeY: feeY,
          operatorFeeX: 0,
          operatorFeeY: 0,
          netFeesUsd: feeUsd,
          solPriceUsd: sweepSol.solPriceUsd,
          netFeesSol: sweepSol.sol,
          txSignature: `exit-sweep:${pos.positionId}`,
          feeTransferTxSignature: null,
          reportedToApi: false,
          createdAt: now,
        })
        .pipe(Effect.catch(() => Effect.void));
    }
    yield* db
      .savePositionEvent({
        id: randomUUID(),
        poolAddress: pos.poolAddress,
        positionPubKey: pos.positionPubKey,
        positionId: pos.positionId,
        event: "CLAIM",
        valueUsd: null,
        feesUsd: feeUsd,
        valueSol: null,
        feesSol: sweepSol.sol,
        solPriceUsd: sweepSol.solPriceUsd,
        price: poolPrice,
        metadata: {
          kind: "exit_sweep",
          txSignature: `exit-sweep:${pos.positionId}`,
          solPriceUsd: sweepSol.solPriceUsd,
          feesSol: sweepSol.sol,
        },
        createdAt: now,
      })
      .pipe(Effect.catch(() => Effect.void));
  });
}

function recordManualExitSweepReward(
  db: DbApi,
  pos: PositionRecord,
  sweptRewards: NonNullable<ManualExitResult["sweptRewards"]>,
  solPriceUsd: number | null,
  poolPrice: number | null,
): Effect.Effect<boolean, Error> {
  const rewardCredit = creditSweptRewards(pos, sweptRewards, solPriceUsd);
  if (sweptRewards.length === 0) return Effect.succeed(false);
  return db
    .savePositionEvent({
      id: randomUUID(),
      poolAddress: pos.poolAddress,
      positionPubKey: pos.positionPubKey,
      positionId: pos.positionId,
      event: "CLAIM",
      valueUsd: rewardCredit.sweptRewardUsd > 0 ? rewardCredit.sweptRewardUsd : null,
      feesUsd: null,
      valueSol: rewardCredit.sweptRewardSol,
      feesSol: null,
      solPriceUsd,
      price: poolPrice,
      metadata: {
        kind: "exit_sweep_reward",
        solPriceUsd,
        totalSol: rewardCredit.sweptRewardSol,
        rewards: sweptRewards.map((reward) => ({
          mint: reward.mint,
          amountAtomic: reward.amountAtomic,
          amountUsd: reward.amountUsd,
          amountSol: solFlowValue(reward.amountUsd, solPriceUsd).sol,
        })),
      },
      createdAt: Date.now(),
    })
    .pipe(
      Effect.catch(() => Effect.void),
      Effect.as(true),
    );
}

export function creditManualExitSweep(
  db: DbApi,
  pos: PositionRecord,
  result: ManualExitResult,
  solPriceUsd: number | null,
  poolPrice: number | null,
): Effect.Effect<boolean, Error> {
  return Effect.gen(function* () {
    let changed = false;
    const feeUsd = result.pendingFeeUsd;
    if (feeUsd != null && Number.isFinite(feeUsd)) {
      changed = applyManualFeeCumulatives(pos, feeUsd, solPriceUsd);
      yield* recordManualExitSweepFee(
        db,
        pos,
        feeUsd,
        Number(result.pendingFeeXAtomic ?? "0"),
        Number(result.pendingFeeYAtomic ?? "0"),
        solPriceUsd,
        poolPrice,
      );
    }
    const rewardChanged = yield* recordManualExitSweepReward(
      db,
      pos,
      result.sweptRewards ?? [],
      solPriceUsd,
      poolPrice,
    );
    return changed || rewardChanged;
  });
}

interface ManualRugBlockConfig {
  readonly rugExitLossPct?: number | undefined;
  readonly rugTokenBlockMs?: number | undefined;
  readonly stablecoinMints?: ReadonlySet<string> | undefined;
  readonly devBlocklistAutoLearnEnabled?: boolean | undefined;
  readonly devBlocklistTtlMs?: number | undefined;
  readonly devBlocklistAllowlist?: ReadonlySet<string> | undefined;
}

function armManualRugBlocks(
  db: DbApi,
  config: ManualRugBlockConfig,
  pos: PositionRecord,
  realizedPnlUsd: number | null,
  poolState: PoolState | null,
): Effect.Effect<ReadonlyArray<string>, Error> {
  if (!poolState) return Effect.succeed([]);
  const rugBlockedMints = rugBlockMints({
    realizedPnlUsd,
    depositedUsd: pos.depositedUsd,
    rugExitLossPct: config.rugExitLossPct ?? 0.5,
    stablecoinMints: config.stablecoinMints,
    tokenX: poolState.tokenX,
    tokenY: poolState.tokenY,
  });
  if (rugBlockedMints.length === 0) return Effect.succeed(rugBlockedMints);
  return blockRugMints(
    db,
    rugBlockedMints,
    Date.now() + (config.rugTokenBlockMs ?? 604_800_000),
  ).pipe(Effect.as(rugBlockedMints));
}

/** Auto-learning dev-blocklist write for a manual close (opt-in, post-close,
 *  fail-open). Extracted from `finalizeManualClose` so the close path keeps a
 *  readable branch budget. */
function learnManualRugDeployers(
  adapter: AdapterApi,
  db: DbApi,
  config: ManualRugBlockConfig,
  rugBlockedMints: ReadonlyArray<string>,
): Effect.Effect<void, never> {
  if (config.devBlocklistAutoLearnEnabled !== true || rugBlockedMints.length === 0) {
    return Effect.void;
  }
  return learnDevBlocklistDeployersForMints(
    adapter,
    db,
    devBlocklistPolicyFromConfig({
      devBlocklistAutoLearnEnabled: true,
      devBlocklistTtlMs: config.devBlocklistTtlMs ?? DEV_BLOCKLIST_DEFAULT_TTL_MS,
      devBlocklistAllowlist: config.devBlocklistAllowlist ?? new Set<string>(),
      stablecoinMints: config.stablecoinMints ?? new Set<string>(),
    }),
    { mints: rugBlockedMints },
  ).pipe(Effect.asVoid);
}

function finalizeManualClose(
  db: DbApi,
  adapter: AdapterApi,
  config: ManualRugBlockConfig,
  pos: PositionRecord,
  result: Parameters<typeof recordManualExitEvent>[2],
  accounting: ManualCloseAccounting,
  exitSolPriceUsd: number | null,
): Effect.Effect<ReadonlyArray<string>, Error> {
  return Effect.gen(function* () {
    // Rug-block the non-stable legs when the close realized a catastrophic
    // loss (mirrors the live executor). Pool mints come from the adapter;
    // a failed pool-state read fails open (no block) like the engine's path.
    const poolState = yield* adapter
      .getPoolState(pos.poolAddress)
      .pipe(Effect.catch(() => Effect.succeed(null)));
    const poolPrice = poolState?.currentPrice ?? null;
    // Credit swept fees/rewards AFTER realized is computed (same as engine):
    // display/fee-APR/event continuity only, never a second realized input.
    const sweepCredited = yield* creditManualExitSweep(db, pos, result, exitSolPriceUsd, poolPrice);
    if (sweepCredited && !result.isEmptyReap) {
      yield* db.savePosition(pos);
    }
    yield* db.closePosition(pos.positionId, accounting.realizedPnlUsd, accounting.realizedPnlSol);
    if (result.isEmptyReap && pos.positionPubKey != null) {
      yield* recordEmptyReap(db, pos.positionPubKey);
    }
    yield* recordManualExitEvent(db, pos, result, accounting, exitSolPriceUsd, poolPrice);
    const rugBlockedMints = yield* armManualRugBlocks(
      db,
      config,
      pos,
      accounting.realizedPnlUsd,
      poolState,
    );
    // Auto-learning dev-blocklist (opt-in): the same confirmed-rug close also
    // quarantines the rugged leg's mint authority. Post-close and fail-open —
    // the token rug block above is the primary control.
    yield* learnManualRugDeployers(adapter, db, config, rugBlockedMints);
    return rugBlockedMints;
  });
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
      // Advisory plugin host (default-off): when enabled, loads the plugin so
      // its DB close-annotation hook stamps calibration labels on the close.
      yield* loadAdvisoryHost(config);

      const activeLock = activeDaemonLock();
      if (activeLock !== null) {
        console.error(
          `✗ Refusing to close manually while prism dev is running (PID ${activeLock.pid}). Stop the daemon first.`,
        );
        process.exitCode = 1;
        return;
      }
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
      // Durable pre-close marker: a crash after the on-chain exit but before
      // closePosition leaves the row pending verification for reconcile.
      yield* db
        .markClosePendingVerification(pos.positionId, Date.now())
        .pipe(Effect.catch(() => Effect.void));
      const result = yield* adapter
        .exitPosition(pos.poolAddress, pos.positionPubKey, {
          entryOverheadUsd: pos.entryOverheadUsd ?? undefined,
        })
        .pipe(
          Effect.catch((err) =>
            Effect.gen(function* () {
              yield* db
                .clearClosePendingVerification(pos.positionId)
                .pipe(Effect.catch(() => Effect.void));
              return yield* Effect.fail(err);
            }),
          ),
        );

      const exitSolPriceUsd = yield* readLiveExitSolPriceUsd(adapter);
      const accounting = manualCloseAccounting(pos, result, {
        ...config,
        solPriceUsd: exitSolPriceUsd,
      });
      const { withdrawnUsd, realizedPnlUsd, realizedPnlSol } = accounting;

      const rugBlockedMints = yield* finalizeManualClose(
        db,
        adapter,
        config,
        pos,
        result,
        accounting,
        exitSolPriceUsd,
      );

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
