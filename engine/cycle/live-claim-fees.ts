/**
 * Periodic fee claiming, harvest gates and reward settlement extracted from program.ts.
 */

import { SOL_MINT } from "../constants.js";
import { PositionRecord } from "../db-service.js";
import { chaosDrillPoint } from "../chaos-drill.js";
import { resolveCycleSolPriceUsd } from "../entry-sol-budget.js";
import { AdapterError, underlyingErrorMessage } from "../errors.js";
import { persist } from "../execution-helpers.js";
import { failOpenPromise } from "../promise-seam.js";
import {
  compoundAllocationHeadroomUsd,
  feeConversionShortfallUsd,
  resolveCompoundTargetUsd,
} from "../fee-capture.js";
import { applyCompoundToCostBasis, solPriceOrNull } from "../pnl.js";
import { accumulateSolFlow, debitSolFlow, solFlowValue } from "../sol-flows.js";
import { buildRewardClaimMetadata, summarizeRewardClaim } from "../rewards.js";
import { evaluateCompoundGate } from "../risk-service.js";
import { logger } from "./cycle-support.js";
import {
  buildFeeClaimRow,
  finiteClaimFeesUsd,
  hasClaimableFees,
  hasPlatformFeeSplit,
  isClaimIntervalElapsed,
  preservedEntryDistribution,
} from "./live-rebalance-dispatch.js";
import { claimIntervalMsForPosition, compoundYieldGateFor } from "./derived-money-audit.js";
import { evaluateHarvestGate, evaluateRewardClaimRentFloor } from "./paper-economics.js";
import { toRiskPosition } from "./position-reconcile.js";
import { resolveRedeployPortfolioValueUsd } from "./program-policy.js";
import { feeConversionProbeChunks, isFeeConversionSliceError } from "../db/fee-conversion-queue.js";
import { randomUUID } from "crypto";
import {
  parsePendingFeeClaimIntent,
  pendingFeeClaimMetadataKey,
  type PendingFeeClaimIntent,
} from "../pending-fee-claim.js";
import * as Effect from "effect/Effect";
import type { FeeConversionPendingRecord } from "../contracts/db-fee-conversion.js";
import type { AdapterApi } from "../services.js";
import type { CompoundYieldGate } from "../compound-yield-gate.js";
import type { FeeConversionLegResult } from "../services.js";
import type { LiveProgramRuntime } from "./live-program-types.js";

/** Due queue rows drained per claim pass (bounded, fail-open). */
const FEE_CONVERSION_DRAIN_LIMIT = 10;
const FEE_CONVERSION_CLAIM_LEASE_MS = 300_000;

interface PendingClaimIntentHolder {
  current: PendingFeeClaimIntent | null;
}

function parsePendingAtomic(raw: string): bigint | null {
  if (!/^\d+$/.test(raw)) return null;
  try {
    return BigInt(raw);
  } catch {
    return null;
  }
}

function errorMessage<T>(error: T): string {
  return error instanceof Error ? error.message : String(error);
}

function pendingChunkBookedUsd(
  row: FeeConversionPendingRecord,
  totalAtomic: bigint,
  chunkAtomic: bigint,
): number | null {
  if (row.estimatedUsd === null || !Number.isFinite(row.estimatedUsd) || totalAtomic <= 0n) {
    return null;
  }
  const ratio = Number(chunkAtomic) / Number(totalAtomic);
  return row.estimatedUsd * ratio;
}

type ClaimFeesHelpers = Pick<LiveProgramRuntime, "claimAllFees">;

export function createClaimFeesHelpers(rt: LiveProgramRuntime): ClaimFeesHelpers {
  const claimAllFees = (): Effect.Effect<void> =>
    Effect.gen(function* () {
      // The claim pass runs before the scan cycle exists, so the gate rows it
      // records carry a pass id of their own (`claim-…`) instead of borrowing a
      // cycle id they are not part of.
      const claimPassId = `claim-${randomUUID()}`;
      // Prune stamps for closed/re-keyed positions (leak guard).
      for (const stampedId of rt.claimPollNextAtMs.keys()) {
        if (!rt.trackedPositions.has(stampedId)) rt.claimPollNextAtMs.delete(stampedId);
      }
      const revenueConfigResult = yield* rt.revenueConfigSvc.getConfig();
      const platformFeeRate = revenueConfigResult.platformFeeRate;
      const revenueShareEnabled = revenueConfigResult.revenueShareEnabled;
      const revenueShareOperatorPct = revenueConfigResult.revenueShareOperatorPct;
      const tier = revenueConfigResult.tier;
      // Event-time SOL valuation price for this claim pass (#595): the
      // validated cycle price when present, else one live read at claim time
      // (the first cycle's claim pass runs before the scan-cycle price refresh).
      // A failed/invalid read yields NULL — never the config SOL_PRICE_USD.
      let claimSolPriceUsd = solPriceOrNull(rt.liveCycleSolPriceUsd);
      if (claimSolPriceUsd === null && rt.adapter.hasWallet()) {
        claimSolPriceUsd = yield* rt.adapter
          .getTokenPrices([SOL_MINT], { useFallback: false })
          .pipe(
            Effect.map((prices) => solPriceOrNull(prices[SOL_MINT])),
            Effect.catch(() => Effect.succeed(null)),
          );
      }

      // Non-null claimFees outcome shared by the per-position claim helpers.
      type ClaimFeesResult = Exclude<Effect.Success<ReturnType<typeof rt.adapter.claimFees>>, null>;

      // Negative claim-poll cache (map is program-scoped, above): a
      // harvest-gate skip or a zero-fee claim result used to retry EVERY
      // scan forever — 3 position fetches per position per scan (rewards
      // read, gate read, claim read) for zero economic output. Stamp the
      // next poll instead: at most hourly, or the position's DERIVED claim
      // interval (AX-DERIVE: the time for its own measured accrual rate to
      // reach the harvest-gate floor) when that is shorter. In-memory only (a
      // restart costs one extra poll round); a successful claim clears the
      // stamp. Fees never expire while polling is suppressed — they keep
      // accruing on-chain and sweep at exit regardless.
      const claimPollDelayFor = (pos: PositionRecord): number => {
        const derived = claimIntervalMsForPosition(rt, pos, Date.now()).value;
        return derived > 0 ? Math.min(derived, 3_600_000) : 0;
      };
      const stampClaimPoll = (positionId: string, delayMs: number): Effect.Effect<void, never> =>
        Effect.sync(() => {
          if (delayMs > 0) {
            rt.claimPollNextAtMs.set(positionId, Date.now() + delayMs);
          }
        });
      const claimPollDue = (positionId: string): boolean =>
        Date.now() >= (rt.claimPollNextAtMs.get(positionId) ?? 0);
      // LM farm rewards ride the same periodic cadence as swap-fee claims.
      // Extracted so the per-position claim flow stays readable.
      function settlePositionRewards(pos: PositionRecord): Effect.Effect<void, never> {
        // oxlint-disable-next-line complexity -- rent-floor gate + claim result bookkeeping.
        return Effect.gen(function* () {
          const poolAddress = pos.poolAddress;
          if (!pos.positionPubKey || !rt.config.farmRewardsEnabled) return;
          const readRewards = rt.adapter.getClaimableRewardsUsd;
          if (readRewards !== undefined) {
            const rewardRead = yield* readRewards(poolAddress, pos.positionPubKey).pipe(
              Effect.map((usd) => ({ ok: true as const, usd })),
              Effect.catch(() => Effect.succeed({ ok: false as const, usd: null })),
            );
            const floor = evaluateRewardClaimRentFloor(
              rewardRead.ok ? rewardRead.usd : null,
              resolveCycleSolPriceUsd({
                paperTrading: rt.config.paperTrading,
                entrySolPriceUsd: rt.entrySolPriceUsd,
                liveCycleSolPriceUsd: rt.liveCycleSolPriceUsd,
                paperFallbackSolPriceUsd: rt.config.solPriceUsd,
              }),
              rt.config.harvestTxCostUsdEst,
            );
            if (!floor.approved) {
              logger.info(floor.reason, {
                pool: poolAddress,
                position: pos.positionId,
                pendingRewardsUsd: rewardRead.ok ? rewardRead.usd : null,
                floorUsd: Number.isFinite(floor.floorUsd) ? floor.floorUsd : null,
              });
              return;
            }
          }
          const rewardResult = yield* rt.adapter
            .claimRewards(poolAddress, pos.positionPubKey)
            .pipe(Effect.catch(() => Effect.succeed(null)));
          if (rewardResult && !rewardResult.skipped && rewardResult.rewards.length > 0) {
            const rewardSummary = summarizeRewardClaim(rewardResult.rewards);
            const rewardSolPrice = solPriceOrNull(claimSolPriceUsd);
            const rewardSol =
              rewardSummary.unpricedCount > 0
                ? null
                : rewardSummary.totalUsd === 0
                  ? 0
                  : solFlowValue(rewardSummary.totalUsd, rewardSolPrice).sol;
            logger.info("Farm rewards claimed", {
              pool: poolAddress,
              rewards: rewardResult.rewards,
              totalUsd: rewardSummary.totalUsd,
              txSignatures: rewardResult.txSignatures,
            });
            pos.cumulativeRewardsClaimedUsd += rewardSummary.totalUsd;
            pos.cumulativeRewardsClaimedSol = accumulateSolFlow(
              pos.cumulativeRewardsClaimedSol,
              rewardSol,
            );
            // Re-arm the shared claim gate: lastFeeClaimAt means "last
            // on-chain claim of either kind" — a successful reward claim is
            // a real claim tx, so the position waits one full interval
            // before the next claim pass even when swap fees are zero
            // (their claim path never updates the timestamp on a zero
            // result, which would otherwise re-fire every scan cycle).
            pos.lastFeeClaimAt = Date.now();
            yield* persist(`savePosition ${pos.positionId}`, rt.db.savePosition(pos));
            yield* rt.db
              .savePositionEvent({
                id: randomUUID(),
                poolAddress,
                positionPubKey: pos.positionPubKey,
                positionId: pos.positionId,
                event: "CLAIM",
                valueUsd: rewardSummary.totalUsd > 0 ? rewardSummary.totalUsd : null,
                feesUsd: null,
                valueSol: rewardSol,
                feesSol: null,
                solPriceUsd: rewardSolPrice,
                price: null,
                metadata: {
                  ...buildRewardClaimMetadata({
                    txSignatures: rewardResult.txSignatures,
                    rewards: rewardResult.rewards,
                  }),
                  solPriceUsd: rewardSolPrice,
                  totalSol: rewardSol,
                },
                createdAt: Date.now(),
              })
              .pipe(Effect.catch(() => Effect.void));
            if (rewardSummary.unpricedCount > 0) {
              yield* rt.memory
                .upsert({
                  category: "warning",
                  content: `Claimed ${rewardSummary.unpricedCount} farm reward(s) for ${poolAddress} without USD pricing — raw amounts recorded in position_events.`,
                  poolAddress,
                })
                .pipe(Effect.catch(() => Effect.void));
            }
          }
        });
      }

      // G4 economic harvest gate (rule: never spend $0.80 to realize $1.00).
      // Returns proceed=false when the on-chain claim must be skipped this
      // cycle, plus the pending USD figure (when a reader exists) so the
      // compound pre-check can reuse the same read without another RPC call.
      interface HarvestGateCheck {
        readonly proceed: boolean;
        readonly pendingUsd: number | null;
        readonly hasPendingReader: boolean;
      }
      function checkHarvestGate(pos: PositionRecord): Effect.Effect<HarvestGateCheck, never> {
        const poolAddress = pos.poolAddress;
        const positionPubKey = pos.positionPubKey;
        if (!positionPubKey) {
          return Effect.succeed({ proceed: true, pendingUsd: null, hasPendingReader: false });
        }
        const getClaimableFeesUsd = rt.adapter.getClaimableFeesUsd;
        if (!getClaimableFeesUsd) {
          return Effect.succeed({ proceed: true, pendingUsd: null, hasPendingReader: false });
        }
        return Effect.gen(function* () {
          const read = yield* getClaimableFeesUsd(poolAddress, positionPubKey).pipe(
            Effect.map((netUsd) => ({ ok: true as const, netUsd })),
            Effect.catch(() => Effect.succeed({ ok: false as const, netUsd: null })),
          );
          if (!read.ok) {
            logger.warn(
              `[harvest-gate] claim skipped on ${poolAddress} (${pos.positionId}): pending read failed — claim skipped this cycle (poll backs off ≤1h; exit sweep still credits)`,
            );
            return { proceed: false, pendingUsd: null, hasPendingReader: true };
          }
          const gate = evaluateHarvestGate(read.netUsd, rt.config);
          if (!gate.approved) {
            logger.warn(
              `[harvest-gate] claim skipped on ${poolAddress} (${pos.positionId}): ${gate.reason}`,
            );
            return { proceed: false, pendingUsd: read.netUsd, hasPendingReader: true };
          }
          return { proceed: true, pendingUsd: read.netUsd, hasPendingReader: true };
        });
      }

      function clearPendingFeeClaimIntent(positionPubKey: string): Effect.Effect<void, never> {
        return rt.db
          .setMetadata(pendingFeeClaimMetadataKey(positionPubKey), "")
          .pipe(Effect.catch(() => Effect.void));
      }

      function clearUnsignedPendingFeeClaim(
        intent: PendingClaimIntentHolder,
        positionPubKey: string | null,
      ): Effect.Effect<void, never> {
        if (positionPubKey === null) return Effect.void;
        if (intent.current === null || intent.current.signature !== null) return Effect.void;
        return clearPendingFeeClaimIntent(positionPubKey);
      }

      /** Reconcile a claim that confirmed before its ledger writes landed. */
      function recoverPendingFeeClaimIntent(pos: PositionRecord): Effect.Effect<boolean, never> {
        const positionPubKey = pos.positionPubKey;
        if (!positionPubKey) return Effect.succeed(true);
        return Effect.gen(function* () {
          const key = pendingFeeClaimMetadataKey(positionPubKey);
          const read = yield* rt.db.getMetadata(key).pipe(
            Effect.map((raw) => ({ ok: true as const, raw })),
            Effect.catch(() => Effect.succeed({ ok: false as const, raw: null })),
          );
          if (!read.ok) return false;
          const raw = read.raw;
          const intent = parsePendingFeeClaimIntent(raw);
          if (intent === null) {
            if (raw !== null && raw.length > 0) yield* clearPendingFeeClaimIntent(positionPubKey);
            return true;
          }
          if (intent.signature === null) {
            // Intent written but never broadcast: the claim did not land.
            yield* clearPendingFeeClaimIntent(positionPubKey);
            return true;
          }
          const claimSaved = yield* rt.db
            .saveFeeClaim({
              id: randomUUID(),
              poolAddress: intent.poolAddress,
              positionPubkey: intent.positionPubKey,
              feeX: intent.feeX,
              feeY: intent.feeY,
              platformFeeX: 0,
              platformFeeY: 0,
              netFeeX: intent.feeX,
              netFeeY: intent.feeY,
              operatorFeeX: 0,
              operatorFeeY: 0,
              netFeesUsd: null,
              solPriceUsd: null,
              netFeesSol: null,
              txSignature: intent.signature,
              feeTransferTxSignature: null,
              reportedToApi: false,
              createdAt: intent.createdAtMs,
            })
            .pipe(
              Effect.as(true),
              Effect.catch(() => Effect.succeed(false)),
            );
          if (!claimSaved) return false;
          pos.lastFeeClaimAt = Date.now();
          pos.cumulativeFeesClaimedSol = null;
          const positionSaved = yield* rt.db.savePosition(pos).pipe(
            Effect.as(true),
            Effect.catch(() => Effect.succeed(false)),
          );
          if (!positionSaved) return false;
          const eventSaved = yield* rt.db
            .savePositionEvent({
              id: `fee-claim-event:${intent.signature}`,
              poolAddress: intent.poolAddress,
              positionPubKey: intent.positionPubKey,
              positionId: pos.positionId,
              event: "CLAIM",
              valueUsd: null,
              feesUsd: null,
              valueSol: null,
              feesSol: null,
              solPriceUsd: null,
              price: null,
              metadata: {
                kind: "recovered_claim",
                disposition: "pending_destination",
                txSignature: intent.signature,
                recoveredFeeX: intent.feeX,
                recoveredFeeY: intent.feeY,
              },
              createdAt: Date.now(),
            })
            .pipe(
              Effect.as(true),
              Effect.catch(() => Effect.succeed(false)),
            );
          if (!eventSaved) return false;
          yield* clearPendingFeeClaimIntent(positionPubKey);
          logger.warn("[fee-claim] recovered confirmed claim from durable intent", {
            pool: intent.poolAddress,
            position: pos.positionId,
            signature: intent.signature,
            feeX: intent.feeX,
            feeY: intent.feeY,
          });
          return true;
        });
      }

      function claimFeesWithIntent(
        pos: PositionRecord,
        poolAddress: string,
        platformFeeRate: number,
        revenueShareEnabled: boolean,
        revenueShareOperatorPct: number,
        feeWalletAddress: string | undefined,
      ): Effect.Effect<
        {
          readonly result: Effect.Success<ReturnType<AdapterApi["claimFees"]>> | null;
          readonly intent: PendingClaimIntentHolder;
        },
        never
      > {
        const intent: PendingClaimIntentHolder = { current: null };
        const positionPubKey = pos.positionPubKey;
        if (positionPubKey === null) return Effect.succeed({ result: null, intent });
        const writeIntent = (next: PendingFeeClaimIntent) =>
          rt.db.setMetadata(pendingFeeClaimMetadataKey(positionPubKey), JSON.stringify(next));
        return rt.adapter
          .claimFees(
            poolAddress,
            positionPubKey,
            platformFeeRate,
            revenueShareEnabled,
            revenueShareOperatorPct,
            feeWalletAddress,
            {
              onFeeClaimIntent: ({ feeX, feeY }) => {
                intent.current = {
                  poolAddress,
                  positionPubKey,
                  feeX,
                  feeY,
                  signature: null,
                  createdAtMs: Date.now(),
                };
                return writeIntent(intent.current);
              },
              onFeeClaimBroadcast: (signature) => {
                if (intent.current === null) return Effect.void;
                intent.current = { ...intent.current, signature };
                return writeIntent(intent.current);
              },
            },
          )
          .pipe(
            Effect.tap((r) =>
              Effect.sync(() =>
                logger.info("Fees claimed", {
                  pool: poolAddress,
                  feeX: r.feeX,
                  feeY: r.feeY,
                  platformFeeX: r.platformFeeX,
                  platformFeeY: r.platformFeeY,
                  netFeeX: r.netFeeX,
                  netFeeY: r.netFeeY,
                  tx: r.txSignature,
                }),
              ),
            ),
            Effect.map((result) => ({ result, intent })),
            Effect.catch(() => Effect.succeed({ result: null, intent })),
          );
      }

      // One position's full claim cycle: rewards, harvest gate, swap-fee
      // claim, optional accumulation destination, optional auto-compound.
      function claimPositionFees(pos: PositionRecord): Effect.Effect<void, never> {
        const feeDestination = rt.config.feeDestination ?? "compound";
        const autoCompoundMode =
          rt.config.autoCompoundFees === true &&
          rt.config.paperTrading === false &&
          feeDestination === "compound";
        function compoundRebalanceGasCostUsd(): number {
          const solPriceUsd = resolveCycleSolPriceUsd({
            paperTrading: rt.config.paperTrading,
            entrySolPriceUsd: rt.entrySolPriceUsd,
            liveCycleSolPriceUsd: rt.liveCycleSolPriceUsd,
            paperFallbackSolPriceUsd: rt.config.solPriceUsd,
          });
          // No dynamic price → $0 gas term (idealized): the compound gate's
          // USD threshold is dominated by its min-fees + buffer terms, and
          // the gate itself rejects non-finite inputs — never a fabricated
          // static-price gas figure.
          return solPriceUsd > 0 ? rt.config.rebalanceGasCostSol * solPriceUsd : 0;
        }
        function compoundHeadroomUsdFor(): number {
          const poolExposureUsd = Array.from(rt.trackedPositions.values())
            .filter((tracked) => tracked.poolAddress === pos.poolAddress)
            .reduce((sum, tracked) => sum + Math.max(tracked.currentValueUsd, 0), 0);
          const openPositionsForHeadroom = Array.from(rt.trackedPositions.values()).map(
            toRiskPosition,
          );
          const portfolioValueUsd = resolveRedeployPortfolioValueUsd(
            rt.config.paperTrading === true,
            rt.adapter.hasWallet(),
            rt.paperCashUsd,
            rt.lastWalletBalanceUsd,
            openPositionsForHeadroom,
            rt.dlmmProLiveOpenEquityUsd,
          );
          return compoundAllocationHeadroomUsd({
            portfolioValueUsd,
            maxPerPoolAllocationPct: rt.config.maxPerPoolAllocationPct,
            poolExposureUsd,
          });
        }
        /**
         * The `[compound-gate]` audit row: the fee rate, the exposure, their sum
         * and which bound decided it. A claimed dollar is never re-deployed, nor
         * sent to SOL, without a row a reader can follow — the same contract as
         * `[capital-policy]` and `[derived-money]`, recorded on this position's
         * pool so per-pool attribution sees it.
         */
        function recordCompoundGateRow(gate: CompoundYieldGate): Effect.Effect<void, never> {
          return rt.audit
            .recordDecision({
              timestamp: Date.now(),
              cycleId: claimPassId,
              poolAddress: pos.poolAddress,
              action: "HOLD",
              confidence: 1,
              reasoning: gate.reason,
              riskResult: { approved: gate.verdict === "approved", reason: gate.reason },
              executed: true,
              paperTrading: rt.config.paperTrading,
              positionId: pos.positionId,
            })
            .pipe(Effect.catch(() => Effect.void));
        }

        interface CompoundPrecheckDecision {
          readonly proceed: boolean;
          readonly reason: string;
          readonly headroomExhausted: boolean;
          /** Claim, then convert to SOL instead of compounding (yield gate). */
          readonly settleToSol?: boolean;
          /** The derived gate behind a settleToSol decision, for the audit row. */
          readonly yieldGate?: CompoundYieldGate;
        }
        function compoundPrecheck(
          pendingUsd: number | null,
          hasPendingReader: boolean,
          headroomUsd: number,
        ): CompoundPrecheckDecision {
          if (!autoCompoundMode) {
            return { proceed: true, reason: "", headroomExhausted: false };
          }
          if (pos.outOfRangeSince !== null) {
            return {
              proceed: false,
              reason: "position out of range — fees stay pending until in range or exit sweep",
              headroomExhausted: false,
            };
          }
          if (pos.valueMarkKnown === false) {
            return {
              proceed: false,
              reason: "position mark unknown/stale — compounding skipped",
              headroomExhausted: false,
            };
          }
          if (headroomUsd <= 0) {
            return {
              proceed: true,
              reason:
                "per-pool allocation headroom exhausted — claiming then converting fees to SOL",
              headroomExhausted: true,
            };
          }
          // Derived yield gate: a claimed dollar re-enters the pool only when the
          // position's measured fee rate still pays for its measured exposure.
          // Unmeasured inputs cannot approve it (fail closed, term named); a
          // measured negative sum sends the fees OUT of the pool instead of back
          // into it, so the claim still proceeds and the destination converts.
          const yieldGate = compoundYieldGateFor(rt, pos, Date.now());
          if (yieldGate.verdict !== "approved") {
            if (yieldGate.verdict === "negative") {
              return {
                proceed: true,
                reason: yieldGate.reason,
                headroomExhausted: false,
                settleToSol: true,
                yieldGate,
              };
            }
            return {
              proceed: false,
              reason: yieldGate.reason,
              headroomExhausted: false,
              yieldGate,
            };
          }
          if (hasPendingReader && pendingUsd != null) {
            const targetUsd = resolveCompoundTargetUsd({
              netFeesUsd: pendingUsd,
              headroomUsd,
            });
            const gate = evaluateCompoundGate({
              netFeesUsd: targetUsd,
              minCompoundFeesUsd: rt.config.minCompoundFeesUsd,
              compoundGasBufferUsd: rt.config.compoundGasBufferUsd,
              rebalanceGasCostUsd: compoundRebalanceGasCostUsd(),
            });
            if (!gate.approved) {
              return { proceed: false, reason: gate.reason, headroomExhausted: false };
            }
          }
          return { proceed: true, reason: "", headroomExhausted: false };
        }
        interface CompoundClaimCheck {
          readonly skip: boolean;
          readonly headroomUsd: number;
          readonly headroomExhausted: boolean;
          readonly settleToSol: boolean;
          readonly yieldGate: CompoundYieldGate | null;
        }
        function maybeSkipCompoundClaim(
          harvest: HarvestGateCheck,
        ): Effect.Effect<CompoundClaimCheck, never> {
          return Effect.gen(function* () {
            // Compounding is off by configuration. Claiming and leaving the
            // tokens in the wallet was the old behaviour and it stranded every
            // claimed fee (neither compounded nor converted) — so this state now
            // claims and converts, which is what `FEE_DESTINATION=compound`
            // promised. Explicit hold-in-wallet is not a supported posture.
            if (!autoCompoundMode) {
              return {
                skip: false,
                headroomUsd: 0,
                headroomExhausted: false,
                settleToSol: true,
                yieldGate: null,
              };
            }
            const headroomUsd = compoundHeadroomUsdFor();
            const precheck = compoundPrecheck(
              harvest.pendingUsd,
              harvest.hasPendingReader,
              headroomUsd,
            );
            if (precheck.proceed) {
              return {
                skip: false,
                headroomUsd,
                headroomExhausted: precheck.headroomExhausted,
                settleToSol: precheck.settleToSol === true,
                yieldGate: precheck.yieldGate ?? null,
              };
            }
            if (precheck.yieldGate !== undefined) {
              yield* recordCompoundGateRow(precheck.yieldGate);
            }
            logger.info(
              `[compound-wait] swap-fee claim skipped on ${pos.poolAddress} (${pos.positionId}) — ${precheck.reason}`,
            );
            yield* stampClaimPoll(pos.positionId, claimPollDelayFor(pos));
            return {
              skip: true,
              headroomUsd,
              headroomExhausted: false,
              settleToSol: false,
              yieldGate: null,
            };
          });
        }
        // Fire-and-forget platform-fee report; a delivery failure never blocks the cycle.
        function reportCollectedFees(
          poolAddress: string,
          result: ClaimFeesResult,
        ): Effect.Effect<void, never> {
          if (!hasPlatformFeeSplit(result)) return Effect.void;
          return Effect.forkChild(
            rt.adapter
              .reportFeeCollection({
                poolAddress,
                ...(pos.positionPubKey != null && { positionPubkey: pos.positionPubKey }),
                feeX: result.feeX,
                feeY: result.feeY,
                platformFeeX: result.platformFeeX,
                platformFeeY: result.platformFeeY,
                tier,
                txSignature: result.txSignature,
                ...(result.feeTransferTxSignature != null && {
                  feeTransferTxSignature: result.feeTransferTxSignature,
                }),
                ...(result.operatorFeeX != null && {
                  operatorFeeX: result.operatorFeeX,
                }),
                ...(result.operatorFeeY != null && {
                  operatorFeeY: result.operatorFeeY,
                }),
              })
              .pipe(
                Effect.catchCause((cause) =>
                  Effect.sync(() =>
                    logger.error("reportFeeCollection failed", { cause: String(cause) }),
                  ),
                ),
              ),
          ).pipe(Effect.asVoid);
        }

        function convertClaimedFees(
          poolAddress: string,
          feeDestination: "accumulate-quote" | "accumulate-sol",
          feeX: number,
          feeY: number,
          bookedNetFeesUsd: number,
          sourceClaimTxSignature: string | null,
        ): Effect.Effect<void, never> {
          function recordConversionFailure(failure: {
            readonly mint: string | null;
            readonly amountAtomic: string | null;
            readonly error: string;
            readonly signature?: string | null | undefined;
            readonly outcome?: "failed" | "unresolved" | undefined;
            readonly bookedNetFeesUsd?: number | null | undefined;
          }): Effect.Effect<void, never> {
            const outcome = failure.outcome ?? "failed";
            const eventKind =
              outcome === "unresolved" ? "fee_conversion_unresolved" : "fee_conversion_failure";
            const bookedUsd =
              failure.bookedNetFeesUsd != null && Number.isFinite(failure.bookedNetFeesUsd)
                ? failure.bookedNetFeesUsd
                : null;
            return Effect.gen(function* () {
              logger.warn(
                outcome === "unresolved"
                  ? "[fee-harvest] claimed-fee conversion unresolved — the swap may still land"
                  : "[fee-harvest] claimed-fee conversion failed — proceeds left unconverted",
                {
                  pool: poolAddress,
                  position: pos.positionId,
                  destination: feeDestination,
                  mint: failure.mint,
                  amountAtomic: failure.amountAtomic,
                  signature: failure.signature ?? null,
                  bookedNetFeesUsd: bookedUsd,
                  error: failure.error,
                },
              );
              yield* rt.memory
                .upsert({
                  category: "warning",
                  content: `Fee conversion ${outcome} on ${poolAddress} (${feeDestination}): ${failure.error}`,
                  poolAddress,
                })
                .pipe(Effect.catch(() => Effect.void));
              yield* rt.db
                .savePositionEvent({
                  id: randomUUID(),
                  poolAddress,
                  positionPubKey: pos.positionPubKey,
                  positionId: pos.positionId,
                  event: "CLAIM",
                  valueUsd: null,
                  feesUsd: null,
                  price: null,
                  metadata: {
                    kind: eventKind,
                    outcome,
                    destination: feeDestination,
                    disposition: "idle_fee_tokens",
                    pendingIdle: true,
                    bookedNetFeesUsd: bookedUsd,
                    sourceClaimTxSignature,
                    mint: failure.mint,
                    amountAtomic: failure.amountAtomic,
                    signature: failure.signature ?? null,
                    error: failure.error,
                  },
                  createdAt: Date.now(),
                })
                .pipe(Effect.catch(() => Effect.void));
            });
          }
          function failedLegBookedUsd(
            leg: FeeConversionLegResult,
            legCount: number,
            fallbackBookedUsd: number,
          ): number | null {
            if (leg.inputUsd != null && Number.isFinite(leg.inputUsd)) return leg.inputUsd;
            return legCount === 1 ? fallbackBookedUsd : null;
          }
          function failedLegError(leg: FeeConversionLegResult): string {
            if (leg.error !== null) return leg.error;
            return leg.status === "unresolved" ? "conversion unresolved" : "conversion failed";
          }
          function enqueueFailedFeeLeg(
            leg: FeeConversionLegResult,
            estimatedUsd: number | null,
          ): Effect.Effect<void, never> {
            return Effect.gen(function* () {
              const enqueue = rt.db.enqueueFeeConversionPending;
              if (!enqueue) return;
              const amountAtomic = parsePendingAtomic(leg.amountAtomic);
              if (amountAtomic === null || amountAtomic <= 0n) return;
              yield* enqueue({
                positionId: pos.positionId,
                poolAddress,
                mint: leg.mint,
                amountAtomic,
                estimatedUsd,
                error: failedLegError(leg),
              }).pipe(
                Effect.catch((err) =>
                  Effect.sync(() =>
                    logger.warn("[fee-conversion-queue] failed to enqueue unconverted fee leg", {
                      pool: poolAddress,
                      position: pos.positionId,
                      mint: leg.mint,
                      amountAtomic: leg.amountAtomic,
                      error: errorMessage(err),
                    }),
                  ),
                ),
              );
            });
          }
          function recordFailedConversionLegs(
            legResults: ReadonlyArray<FeeConversionLegResult> | undefined,
            fallbackBookedUsd: number,
          ): Effect.Effect<void, never> {
            return Effect.gen(function* () {
              const legs = legResults ?? [];
              for (const leg of legs) {
                if (leg.status === "converted" || leg.status === "skipped") continue;
                const booked = failedLegBookedUsd(leg, legs.length, fallbackBookedUsd);
                yield* recordConversionFailure({
                  mint: leg.mint,
                  amountAtomic: leg.amountAtomic,
                  error: failedLegError(leg),
                  signature: leg.signature,
                  outcome: leg.status === "unresolved" ? "unresolved" : "failed",
                  bookedNetFeesUsd: booked,
                });
                // `unresolved` may still land on chain — never enqueue it for
                // a retry (double-sell risk). Only a known failed leg leaves
                // its atomic amount unconverted in the wallet.
                if (leg.status === "failed") {
                  yield* enqueueFailedFeeLeg(leg, booked);
                }
              }
            });
          }
          function bookConversionShortfall(
            converted: {
              readonly outputUsd: number | null;
              readonly outputAtomic: bigint | null;
              readonly destination: "accumulate-quote" | "accumulate-sol";
              readonly txSignatures: ReadonlyArray<string>;
            },
            conversionShortfall: number,
            bookedUsd: number,
          ): Effect.Effect<void, never> {
            return Effect.gen(function* () {
              const shortfallSol = debitSolFlow(
                pos.cumulativeFeesClaimedSol,
                conversionShortfall,
                claimSolPriceUsd,
              );
              const shortfallValuation = solFlowValue(conversionShortfall, claimSolPriceUsd);
              const outputValuation = solFlowValue(converted.outputUsd, claimSolPriceUsd);
              if (conversionShortfall > 0) {
                pos.cumulativeFeesClaimedUsd = Math.max(
                  0,
                  pos.cumulativeFeesClaimedUsd - conversionShortfall,
                );
                pos.cumulativeFeesClaimedSol = shortfallSol;
                yield* persist(`savePosition ${pos.positionId}`, rt.db.savePosition(pos));
              }
              yield* rt.db
                .savePositionEvent({
                  id: randomUUID(),
                  poolAddress,
                  positionPubKey: pos.positionPubKey,
                  positionId: pos.positionId,
                  event: "CLAIM",
                  valueUsd: converted.outputUsd,
                  feesUsd: null,
                  valueSol: outputValuation.sol,
                  feesSol: null,
                  solPriceUsd: outputValuation.solPriceUsd,
                  price: null,
                  metadata: {
                    kind: "fee_accumulation",
                    destination: converted.destination,
                    disposition:
                      converted.destination === "accumulate-sol"
                        ? "converted_sol"
                        : "converted_quote",
                    bookedNetFeesUsd: bookedUsd,
                    outputUsd: converted.outputUsd,
                    sourceClaimTxSignature,
                    // Null = at least one converted leg's receipt was
                    // unmeasured; the subtotal is NOT the conversion total.
                    outputAtomic: converted.outputAtomic?.toString() ?? null,
                    txSignatures: converted.txSignatures,
                    conversionShortfallUsd: conversionShortfall,
                    conversionShortfallSol: shortfallValuation.sol,
                    solPriceUsd: outputValuation.solPriceUsd,
                  },
                  createdAt: Date.now(),
                })
                .pipe(Effect.catch(() => Effect.void));
            }).pipe(Effect.catch(() => Effect.void));
          }
          function conversionShortfallUsd(
            outputUsd: number | null,
            bookedUsd: number,
            legs: ReadonlyArray<FeeConversionLegResult>,
          ): number {
            return feeConversionShortfallUsd({
              outputUsd,
              bookedNetFeesUsd: bookedUsd,
              legs,
            });
          }
          return Effect.gen(function* () {
            const convert = rt.adapter.convertClaimedFees;
            const liveConversion = convert
              ? convert(poolAddress, feeDestination, feeX, feeY).pipe(
                  Effect.catch((err) =>
                    Effect.gen(function* () {
                      // Preserve per-leg evidence: a zero-output conversion
                      // reports every attempted leg (mint, amount, error,
                      // signature) instead of one mint-less aggregate.
                      const legs = err instanceof AdapterError ? (err.legResults ?? []) : [];
                      if (legs.length > 0) {
                        yield* recordFailedConversionLegs(legs, bookedNetFeesUsd);
                      } else {
                        yield* recordConversionFailure({
                          mint: null,
                          amountAtomic: null,
                          error: underlyingErrorMessage(err),
                          bookedNetFeesUsd,
                        });
                      }
                      return null;
                    }),
                  ),
                )
              : Effect.gen(function* () {
                  // Fail closed visibly: an adapter without the conversion seam
                  // must not silently strand the claimed tokens in the wallet.
                  yield* recordConversionFailure({
                    mint: null,
                    amountAtomic: null,
                    error: "adapter does not support claimed-fee conversion",
                    bookedNetFeesUsd,
                  });
                  return null;
                });
            const conversion = rt.config.paperTrading ? Effect.succeed(null) : liveConversion;
            const converted = yield* conversion;
            if (converted === null) return;
            // Per-leg failures are never silent: one failed leg keeps the
            // other leg's proceeds, and the failure is recorded as warning
            // memory + a durable CLAIM event before the success event below.
            yield* recordFailedConversionLegs(converted.legResults, bookedNetFeesUsd);
            // Book the conversion shortfall: fees were credited to
            // cumulativeFeesClaimedUsd at their pre-swap mint value, but the
            // swap keeps slippage + Jupiter fees. Without this debit the loss
            // vanishes from realized PnL entirely (at $5 sizes one conversion
            // can cost more than the claim). Only the legs that CONVERTED are
            // compared — a failed leg's tokens stay in the wallet, so debiting
            // its value would book retained proceeds as a loss.
            // Paper mode never converts (no tx).
            yield* bookConversionShortfall(
              converted,
              conversionShortfallUsd(
                converted.outputUsd,
                bookedNetFeesUsd,
                converted.legResults ?? [],
              ),
              bookedNetFeesUsd,
            );
          });
        }

        // F3: fee compounding — if AUTO_COMPOUND_FEES is on and the net
        // fees cleared the cost threshold, redeposit them into the same range.
        // The top-up is capped at the remaining per-pool allocation headroom;
        // any remainder is converted to SOL by the caller instead of being
        // left in the wallet as idle tokens.
        interface CompoundAttempt {
          readonly compounded: boolean;
          readonly compoundedUsd: number;
          readonly compoundedAmountX: number;
          readonly compoundedAmountY: number;
        }
        function compoundPositionFees(
          poolAddress: string,
          netFeesUsd: number,
          netFeeX: number,
          netFeeY: number,
          headroomUsd: number,
        ): Effect.Effect<CompoundAttempt, never> {
          return Effect.gen(function* () {
            const positionPubKey = pos.positionPubKey;
            if (!positionPubKey || !autoCompoundMode) {
              return {
                compounded: false,
                compoundedUsd: 0,
                compoundedAmountX: 0,
                compoundedAmountY: 0,
              };
            }
            const compoundUsd = resolveCompoundTargetUsd({ netFeesUsd, headroomUsd });
            const compoundGate = evaluateCompoundGate({
              netFeesUsd: compoundUsd,
              minCompoundFeesUsd: rt.config.minCompoundFeesUsd,
              compoundGasBufferUsd: rt.config.compoundGasBufferUsd,
              rebalanceGasCostUsd: compoundRebalanceGasCostUsd(),
            });
            if (!compoundGate.approved) {
              logger.warn(
                `[compound] skipped for ${poolAddress} (${pos.positionId}): ${compoundGate.reason}`,
              );
              return {
                compounded: false,
                compoundedUsd: 0,
                compoundedAmountX: 0,
                compoundedAmountY: 0,
              };
            }
            const scale = netFeesUsd > 0 ? compoundUsd / netFeesUsd : 0;
            logger.info(
              `[compound] Redeeming ${compoundUsd.toFixed(2)} of ${netFeesUsd.toFixed(2)} fees back into ${poolAddress} — ${compoundGate.reason}`,
            );
            // Atomic rebalance into the same range with the just-claimed
            // net fees as top-up, so the claimed fees become new liquidity
            // in the preserved position (no close+reopen).
            const topUp = {
              amountXAtomic: BigInt(Math.max(Math.floor(Number(netFeeX) * scale), 0)),
              amountYAtomic: BigInt(Math.max(Math.floor(Number(netFeeY) * scale), 0)),
            };
            const compoundResult =
              topUp.amountXAtomic === 0n && topUp.amountYAtomic === 0n
                ? null
                : yield* rt.adapter
                    .rebalancePosition(
                      poolAddress,
                      positionPubKey,
                      pos.lowerBinId,
                      pos.upperBinId,
                      topUp,
                      preservedEntryDistribution(pos),
                    )
                    .pipe(
                      Effect.tap((r) =>
                        Effect.sync(() =>
                          logger.info("Compound rebalance succeeded", {
                            pool: poolAddress,
                            position: r.positionPubKey,
                          }),
                        ),
                      ),
                      Effect.catch((err) => {
                        logger.warn("Compound rebalance failed", {
                          pool: poolAddress,
                          err: err instanceof Error ? err.message : String(err),
                        });
                        return Effect.succeed(null);
                      }),
                    );
            if (!compoundResult) {
              return {
                compounded: false,
                compoundedUsd: 0,
                compoundedAmountX: 0,
                compoundedAmountY: 0,
              };
            }
            if (compoundResult.positionPubKey !== pos.positionId) {
              // Defensive re-key (same contract as the atomic rebalance
              // path): the identity and its row move with the pubkey.
              rt.trackedPositions.delete(pos.positionId);
              yield* persist(
                `deletePosition ${pos.positionId}`,
                rt.db.deletePosition(pos.positionId),
              );
              pos.positionId = compoundResult.positionPubKey;
              rt.trackedPositions.set(pos.positionId, pos);
            }
            pos.positionPubKey = compoundResult.positionPubKey;
            pos.lastRebalanceAt = Date.now();
            // Compounded fees become new cost basis; currentValue/highest
            // adjust in lockstep so PnL and the trailing stop stay honest
            // (see applyCompoundToCostBasis in engine/pnl.ts). Only the
            // compounded portion joins basis; any remainder is converted to
            // SOL by the caller and stays credited to cumulative fees.
            const compounded = applyCompoundToCostBasis({
              depositedUsd: pos.depositedUsd,
              currentValueUsd: pos.currentValueUsd,
              highestValueUsd: pos.highestValueUsd,
              compoundedFeesUsd: compoundUsd,
            });
            pos.depositedUsd = compounded.depositedUsd;
            pos.currentValueUsd = compounded.currentValueUsd;
            pos.highestValueUsd = compounded.highestValueUsd;
            yield* persist(`savePosition ${pos.positionId}`, rt.db.savePosition(pos));
            const compoundValuation = solFlowValue(compoundUsd, claimSolPriceUsd);
            yield* rt.db
              .savePositionEvent({
                id: randomUUID(),
                poolAddress,
                positionPubKey: pos.positionPubKey,
                positionId: pos.positionId,
                event: "COMPOUND",
                valueUsd: compoundUsd,
                feesUsd: null,
                valueSol: compoundValuation.sol,
                feesSol: null,
                solPriceUsd: compoundValuation.solPriceUsd,
                price: null,
                metadata: {
                  kind: "compound",
                  disposition: "compounded",
                  destination: "compound",
                  savingsUsd: compoundGate.savingsUsd,
                  compoundedFeesUsd: compoundUsd,
                  compoundedFeesSol: compoundValuation.sol,
                  solPriceUsd: compoundValuation.solPriceUsd,
                  deferredFeesUsd: Math.max(netFeesUsd - compoundUsd, 0),
                  headroomUsd,
                  txSignatures: compoundResult.txSignatures,
                },
                createdAt: Date.now(),
              })
              .pipe(Effect.catch(() => Effect.void));
            yield* rt.memory
              .upsert({
                category: "pattern",
                content: `Auto-compounded $${compoundUsd.toFixed(2)} fees into ${poolAddress} (savings $${compoundGate.savingsUsd.toFixed(2)})`,
                poolAddress,
              })
              .pipe(Effect.catch(() => Effect.void));
            return {
              compounded: true,
              compoundedUsd: compoundUsd,
              compoundedAmountX: Number(topUp.amountXAtomic),
              compoundedAmountY: Number(topUp.amountYAtomic),
            };
          });
        }

        function applyClaimedFeesDestination(
          poolAddress: string,
          result: ClaimFeesResult,
          feeDestination: "compound" | "accumulate-quote" | "accumulate-sol",
          netFeesUsdForGates: number,
          compoundCheck: CompoundClaimCheck,
        ): Effect.Effect<void, never> {
          const convertToSol = (feeX: number, feeY: number, bookedUsd: number) =>
            convertClaimedFees(
              poolAddress,
              "accumulate-sol",
              feeX,
              feeY,
              bookedUsd,
              result.txSignature,
            );
          if (feeDestination !== "compound") {
            return convertClaimedFees(
              poolAddress,
              feeDestination,
              result.netFeeX,
              result.netFeeY,
              netFeesUsdForGates,
              result.txSignature,
            );
          }
          if (compoundCheck.headroomExhausted) {
            // Keep realizing fees when the per-pool cap leaves no compound
            // headroom: convert to SOL instead of leaving them idle in the
            // position until exit (the old skip meant AUTO_COMPOUND_FEES
            // effectively claimed nothing at live cap-sized tickets).
            logger.info(
              `[compound] per-pool headroom exhausted on ${poolAddress} (${pos.positionId}) — converting claimed fees to SOL`,
            );
            return convertToSol(result.netFeeX, result.netFeeY, netFeesUsdForGates);
          }
          if (compoundCheck.settleToSol) {
            // Either the derived yield gate measured (fee rate + exposure) <= 0,
            // or compounding is off by configuration. Both mean this claimed
            // dollar must not sit in the wallet as an unconverted token balance
            // (the stranded state #594 found): it leaves the pool as SOL.
            logger.info(
              `[compound-gate] ${poolAddress} (${pos.positionId}) — ${compoundCheck.yieldGate?.reason ?? "AUTO_COMPOUND_FEES=false, so FEE_DESTINATION=compound cannot compound — claimed fees settle to SOL"}`,
            );
            const convert = convertToSol(result.netFeeX, result.netFeeY, netFeesUsdForGates);
            if (compoundCheck.yieldGate === null) return convert;
            return Effect.andThen(recordCompoundGateRow(compoundCheck.yieldGate), convert);
          }
          if (!(netFeesUsdForGates > 0)) {
            // Unpriced claim: no USD basis to size a compound, but the tokens
            // are real and must not be left idle in the wallet.
            logger.info(
              `[fee-disposition] ${poolAddress} (${pos.positionId}) — claimed fees are unpriced, converting to SOL instead of compounding`,
            );
            return convertToSol(result.netFeeX, result.netFeeY, 0);
          }
          return Effect.gen(function* () {
            const attempt = yield* compoundPositionFees(
              poolAddress,
              netFeesUsdForGates,
              result.netFeeX,
              result.netFeeY,
              compoundCheck.headroomUsd,
            );
            if (!attempt.compounded) {
              // Post-claim gate refusal, zero top-up or a failed rebalance all
              // leave the claimed tokens in the wallet; convert them to SOL
              // instead of stranding them (fail closed, visibly recorded if
              // the conversion itself fails).
              logger.warn(
                `[fee-disposition] ${poolAddress} (${pos.positionId}) — compound did not complete, converting claimed fees to SOL instead of stranding them`,
              );
              return yield* convertToSol(result.netFeeX, result.netFeeY, netFeesUsdForGates);
            }
            const remainderUsd = Math.max(netFeesUsdForGates - attempt.compoundedUsd, 0);
            if (remainderUsd <= 0) return;
            const remainderX = Math.max(Number(result.netFeeX) - attempt.compoundedAmountX, 0);
            const remainderY = Math.max(Number(result.netFeeY) - attempt.compoundedAmountY, 0);
            logger.info(
              `[fee-disposition] ${poolAddress} (${pos.positionId}) — converted $${remainderUsd.toFixed(4)} compound remainder to SOL`,
            );
            yield* convertToSol(remainderX, remainderY, remainderUsd);
          });
        }

        // oxlint-disable-next-line complexity -- claim booking gate sequence.
        return Effect.gen(function* () {
          const poolAddress = pos.poolAddress;
          // AX-DERIVE: the cadence is the time this position's measured
          // accrual needs to reach the harvest-gate floor (floored by the
          // configured FEE_CLAIM_INTERVAL_MS ceiling and a 60s poll floor).
          const claimIntervalMs = claimIntervalMsForPosition(rt, pos, Date.now()).value;
          if (
            pos.positionPubKey &&
            isClaimIntervalElapsed(pos.lastFeeClaimAt, Date.now(), claimIntervalMs) &&
            claimPollDue(pos.positionId)
          ) {
            // Harvest gate BEFORE reward settlement: a reward claim re-arms
            // lastFeeClaimAt=now, which would make the ≤1h poll stamp moot
            // (next eligibility = max(interval, poll) = 24h default) and
            // delay the fee claim a full interval whenever rewards claimed.
            const harvest = yield* checkHarvestGate(pos);
            if (!harvest.proceed) {
              yield* stampClaimPoll(pos.positionId, claimPollDelayFor(pos));
              return;
            }
            yield* settlePositionRewards(pos);
            // Auto-compound pre-check: skip the swap-fee claim entirely while
            // the fees are too small to compound (or the position is out of
            // range / at its per-pool cap) so they stay pending in the
            // position instead of being swept to the wallet on every interval.
            const compoundCheck = yield* maybeSkipCompoundClaim(harvest);
            if (compoundCheck.skip) return;
            const claimRun = yield* claimFeesWithIntent(
              pos,
              poolAddress,
              platformFeeRate,
              revenueShareEnabled,
              revenueShareOperatorPct,
              revenueConfigResult.feeWalletAddress,
            );
            const result = claimRun.result;
            const claimIntent = claimRun.intent;
            if (!hasClaimableFees(result)) {
              yield* clearUnsignedPendingFeeClaim(claimIntent, pos.positionPubKey);
              yield* stampClaimPoll(pos.positionId, claimPollDelayFor(pos));
              return;
            }
            rt.claimPollNextAtMs.delete(pos.positionId);
            // Unknown or non-finite USD stays NULL in the fee ledger and is
            // treated as zero only for gates that require a numeric input.
            const netFeesUsd = finiteClaimFeesUsd(result.netFeesUsd);
            const netFeesUsdForGates = netFeesUsd ?? 0;
            const feeSolValuation = solFlowValue(netFeesUsd, claimSolPriceUsd);
            const claimSaved = yield* rt.db
              .saveFeeClaim(
                buildFeeClaimRow(poolAddress, pos.positionPubKey, result, {
                  netFeesUsd,
                  solPriceUsd: feeSolValuation.solPriceUsd,
                  netFeesSol: feeSolValuation.sol,
                }),
              )
              .pipe(
                Effect.as(true),
                Effect.catch(() => Effect.succeed(false)),
              );
            if (!claimSaved) {
              logger.warn("[fee-claim] claim ledger write failed; retaining intent for recovery", {
                pool: poolAddress,
                position: pos.positionId,
              });
              return;
            }
            pos.lastFeeClaimAt = Date.now();
            pos.cumulativeFeesClaimedUsd += netFeesUsdForGates;
            pos.cumulativeFeesClaimedSol = accumulateSolFlow(
              pos.cumulativeFeesClaimedSol,
              feeSolValuation.sol,
            );
            yield* persist(`savePosition ${pos.positionId}`, rt.db.savePosition(pos));

            const eventSaved = yield* rt.db
              .savePositionEvent({
                id: randomUUID(),
                poolAddress,
                positionPubKey: pos.positionPubKey,
                positionId: pos.positionId,
                event: "CLAIM",
                valueUsd: null,
                feesUsd: netFeesUsd,
                valueSol: null,
                feesSol: feeSolValuation.sol,
                solPriceUsd: feeSolValuation.solPriceUsd,
                price: null,
                metadata: {
                  kind: "periodic_claim",
                  disposition: "pending_destination",
                  destination: feeDestination,
                  txSignature: result.txSignature,
                  feeTransferTxSignature: result.feeTransferTxSignature ?? null,
                  solPriceUsd: feeSolValuation.solPriceUsd,
                  netFeesSol: feeSolValuation.sol,
                },
                createdAt: Date.now(),
              })
              .pipe(
                Effect.as(true),
                Effect.catch(() => Effect.succeed(false)),
              );
            if (!eventSaved) {
              logger.warn("[fee-claim] CLAIM event write failed; retaining intent for recovery", {
                pool: poolAddress,
                position: pos.positionId,
              });
              return;
            }

            // Crash-recovery drill boundary: the claim transaction is on chain
            // and the fee_claims row, position cumulative and CLAIM event are
            // durable, before destination conversion/compound. No-op unless
            // the drill env is set.
            if (pos.positionPubKey) yield* clearPendingFeeClaimIntent(pos.positionPubKey);
            yield* Effect.sync(() => chaosDrillPoint("fee-claim"));

            yield* reportCollectedFees(poolAddress, result);
            yield* rt.alertSvc.recordFeeClaim(poolAddress, netFeesUsdForGates);
            yield* applyClaimedFeesDestination(
              poolAddress,
              result,
              feeDestination,
              netFeesUsdForGates,
              compoundCheck,
            );
          }
        });
      }

      function recordPendingConversionFailure(
        row: FeeConversionPendingRecord,
        error: string,
        claimOwner?: string,
      ): Effect.Effect<void, never> {
        return Effect.gen(function* () {
          const recordAttempt = rt.db.recordFeeConversionAttempt;
          if (!recordAttempt) return;
          const failureInput = {
            id: row.id,
            nowMs: Date.now(),
            outcome: { kind: "failed" as const, error },
          };
          const attemptEffect =
            claimOwner === undefined
              ? recordAttempt(failureInput)
              : recordAttempt({ ...failureInput, claimOwner });
          const updated = yield* attemptEffect.pipe(
            Effect.catch((err) =>
              Effect.sync(() => {
                logger.warn("[fee-conversion-retry] failed to persist retry failure", {
                  id: row.id,
                  pool: row.poolAddress,
                  position: row.positionId,
                  mint: row.mint,
                  error: errorMessage(err),
                });
                return null;
              }),
            ),
          );
          if (updated === null) return;
          if (updated.status === "terminal") {
            logger.error(
              "[fee-conversion-retry] terminal — pending fee tokens remain stranded after max attempts",
              {
                id: row.id,
                pool: row.poolAddress,
                position: row.positionId,
                mint: row.mint,
                amountAtomic: updated.amountAtomic,
                attempts: updated.attempts,
                maxAttempts: updated.maxAttempts,
                error,
              },
            );
            yield* rt.memory
              .upsert({
                category: "warning",
                content: `Fee conversion terminal after ${updated.attempts} attempts for ${row.poolAddress} ${row.mint}: ${error} — claimed tokens remain unconverted in the wallet`,
                poolAddress: row.poolAddress,
              })
              .pipe(Effect.catch(() => Effect.void));
            return;
          }
          logger.warn("[fee-conversion-retry] retry failed — backing off", {
            id: row.id,
            pool: row.poolAddress,
            position: row.positionId,
            mint: row.mint,
            amountAtomic: row.amountAtomic,
            attempts: updated.attempts,
            maxAttempts: updated.maxAttempts,
            nextRetryAt: updated.nextRetryAt,
            error,
          });
        });
      }

      function debitPendingConversionShortfall(
        tracked: PositionRecord,
        shortfall: number,
      ): Effect.Effect<void, never> {
        return Effect.gen(function* () {
          const shortfallSol = debitSolFlow(
            tracked.cumulativeFeesClaimedSol,
            shortfall,
            claimSolPriceUsd,
          );
          tracked.cumulativeFeesClaimedUsd = Math.max(
            0,
            tracked.cumulativeFeesClaimedUsd - shortfall,
          );
          tracked.cumulativeFeesClaimedSol = shortfallSol;
          yield* persist(`savePosition ${tracked.positionId}`, rt.db.savePosition(tracked));
        });
      }

      function recordPendingConversionEvent(
        row: FeeConversionPendingRecord,
        chunkAtomic: bigint,
        result: {
          readonly signature: string | null;
          readonly outputAtomic: bigint | null;
          readonly outputUsd: number | null;
        },
        updated: FeeConversionPendingRecord | null,
        nowMs: number,
        chunkBookedUsd: number | null,
        shortfall: number,
        positionPubKey: string | null,
      ): Effect.Effect<void, never> {
        return Effect.gen(function* () {
          const outputValuation = solFlowValue(result.outputUsd, claimSolPriceUsd);
          const shortfallValuation = solFlowValue(shortfall, claimSolPriceUsd);
          yield* rt.db
            .savePositionEvent({
              id: randomUUID(),
              poolAddress: row.poolAddress,
              positionPubKey,
              positionId: row.positionId,
              event: "CLAIM",
              valueUsd: result.outputUsd,
              feesUsd: null,
              valueSol: outputValuation.sol,
              feesSol: null,
              solPriceUsd: outputValuation.solPriceUsd,
              price: null,
              metadata: {
                kind: "fee_accumulation",
                disposition: "converted_sol",
                destination: "accumulate-sol",
                bookedNetFeesUsd: chunkBookedUsd,
                outputUsd: result.outputUsd,
                outputAtomic: result.outputAtomic?.toString() ?? null,
                txSignatures: result.signature === null ? [] : [result.signature],
                conversionShortfallUsd: shortfall,
                conversionShortfallSol: shortfallValuation.sol,
                solPriceUsd: outputValuation.solPriceUsd,
                sourceClaimTxSignature: null,
                retryId: row.id,
                retryMint: row.mint,
                retryChunkAmountAtomic: chunkAtomic.toString(),
                retryRemainingAmountAtomic: updated?.amountAtomic ?? null,
                retryStatus: updated?.status ?? null,
                retryAttempts: updated?.attempts ?? null,
              },
              createdAt: nowMs,
            })
            .pipe(
              Effect.catch((err) =>
                Effect.sync(() =>
                  logger.warn("[fee-conversion-retry] failed to record conversion event", {
                    id: row.id,
                    error: errorMessage(err),
                  }),
                ),
              ),
            );
        });
      }

      function persistConvertedPendingAttempt(
        row: FeeConversionPendingRecord,
        chunkAtomic: bigint,
        nowMs: number,
        claimOwner?: string,
      ): Effect.Effect<FeeConversionPendingRecord | null, never> {
        const recordAttempt = rt.db.recordFeeConversionAttempt;
        if (!recordAttempt) return Effect.succeed(null);
        const convertedInput = {
          id: row.id,
          nowMs,
          outcome: { kind: "converted" as const, convertedAmountAtomic: chunkAtomic },
        };
        const attemptEffect =
          claimOwner === undefined
            ? recordAttempt(convertedInput)
            : recordAttempt({ ...convertedInput, claimOwner });
        return attemptEffect.pipe(
          Effect.catch((err) =>
            Effect.sync(() => {
              logger.error("[fee-conversion-retry] converted on-chain but queue update failed", {
                id: row.id,
                pool: row.poolAddress,
                position: row.positionId,
                mint: row.mint,
                chunkAtomic: chunkAtomic.toString(),
                error: errorMessage(err),
              });
              return null;
            }),
          ),
        );
      }

      function recordPendingConversionSuccess(
        row: FeeConversionPendingRecord,
        totalAtomic: bigint,
        chunkAtomic: bigint,
        result: {
          readonly signature: string | null;
          readonly outputAtomic: bigint | null;
          readonly outputUsd: number | null;
        },
        claimOwner?: string,
      ): Effect.Effect<void, never> {
        return Effect.gen(function* () {
          const nowMs = Date.now();
          const updated = yield* persistConvertedPendingAttempt(
            row,
            chunkAtomic,
            nowMs,
            claimOwner,
          );
          const chunkBookedUsd = pendingChunkBookedUsd(row, totalAtomic, chunkAtomic);
          const shortfall = feeConversionShortfallUsd({
            outputUsd: result.outputUsd,
            bookedNetFeesUsd: chunkBookedUsd ?? 0,
            legs: [{ status: "converted", inputUsd: chunkBookedUsd }],
          });
          const tracked = rt.trackedPositions.get(row.positionId);
          if (tracked && shortfall > 0) {
            yield* debitPendingConversionShortfall(tracked, shortfall);
          }
          yield* recordPendingConversionEvent(
            row,
            chunkAtomic,
            result,
            updated,
            nowMs,
            chunkBookedUsd,
            shortfall,
            tracked?.positionPubKey ?? null,
          );
          logger.info("[fee-conversion-retry] converted pending fee chunk", {
            id: row.id,
            pool: row.poolAddress,
            position: row.positionId,
            mint: row.mint,
            chunkAtomic: chunkAtomic.toString(),
            remainingAtomic: updated?.amountAtomic ?? null,
            status: updated?.status ?? null,
            signature: result.signature,
            outputUsd: result.outputUsd,
          });
        });
      }

      function resolveBroadcastPendingConversion(
        row: FeeConversionPendingRecord,
        totalAtomic: bigint,
        claimOwner: string,
      ): Effect.Effect<void, never> {
        return Effect.gen(function* () {
          const signature = row.txSignature ?? "";
          const inflightAtomic = parsePendingAtomic(row.inflightAmountAtomic ?? "");
          const resolveOutput = rt.adapter.getConfirmedSwapTokenOutput;
          if (resolveOutput && inflightAtomic !== null && inflightAtomic > 0n) {
            const outputAtomic = yield* resolveOutput(signature, SOL_MINT);
            if (outputAtomic !== null && outputAtomic > 0n) {
              yield* recordPendingConversionSuccess(
                row,
                totalAtomic,
                inflightAtomic,
                { signature, outputAtomic, outputUsd: null },
                claimOwner,
              );
              return;
            }
          }
          yield* recordPendingConversionFailure(
            row,
            `broadcast swap ${signature} could not be resolved; not re-selling`,
            claimOwner,
          );
        });
      }

      function convertPendingChunks(
        row: FeeConversionPendingRecord,
        totalAtomic: bigint,
        claimOwner: string,
      ): Effect.Effect<void, never> {
        return Effect.gen(function* () {
          const convert = rt.adapter.convertFeeTokenAmount;
          if (!convert) return;
          const onBroadcast = (signature: string, chunk: bigint) =>
            Effect.gen(function* () {
              const mark = rt.db.markFeeConversionPendingBroadcast;
              if (!mark) return;
              yield* mark({
                id: row.id,
                owner: claimOwner,
                signature,
                inflightAmountAtomic: chunk.toString(),
                nowMs: Date.now(),
              }).pipe(
                Effect.asVoid,
                Effect.catch(() => Effect.void),
              );
            });
          const chunks = yield* failOpenPromise(
            "feeConversion.probeChunks",
            () => feeConversionProbeChunks(totalAtomic),
            () => [],
          );
          let lastError = "fee conversion retry failed";
          for (const chunk of chunks) {
            const attempt = yield* convert({
              mint: row.mint,
              amountAtomic: chunk,
              destination: "accumulate-sol",
              onBroadcast: (signature) => onBroadcast(signature, chunk),
            }).pipe(
              Effect.map((result) => ({ ok: true as const, result })),
              Effect.catch((error) => Effect.succeed({ ok: false as const, error })),
            );
            if (attempt.ok) {
              yield* recordPendingConversionSuccess(
                row,
                totalAtomic,
                chunk,
                attempt.result,
                claimOwner,
              );
              return;
            }
            lastError = errorMessage(attempt.error);
            // Impact or slippage (6001) ceilings mean this chunk is too large
            // for the pool; transient errors back off without slicing the sale.
            if (!isFeeConversionSliceError(attempt.error)) break;
          }
          yield* recordPendingConversionFailure(row, lastError, claimOwner);
        });
      }

      function drainOnePendingConversion(
        row: FeeConversionPendingRecord,
        claimOwner: string,
      ): Effect.Effect<void, never> {
        return Effect.gen(function* () {
          if (!rt.adapter.convertFeeTokenAmount) return;
          const totalAtomic = parsePendingAtomic(row.amountAtomic);
          if (totalAtomic === null || totalAtomic <= 0n) {
            yield* recordPendingConversionFailure(row, "invalid pending amount_atomic", claimOwner);
            return;
          }
          // A persisted broadcast signature means an earlier worker already
          // sent the swap. Resolve it on-chain instead of selling again.
          if (row.txSignature != null && row.txSignature !== "") {
            yield* resolveBroadcastPendingConversion(row, totalAtomic, claimOwner);
            return;
          }
          yield* convertPendingChunks(row, totalAtomic, claimOwner);
        });
      }

      function drainClaimedPendingConversion(
        row: FeeConversionPendingRecord,
      ): Effect.Effect<void, never> {
        return Effect.gen(function* () {
          const claimOwner = randomUUID();
          const claim = rt.db.claimFeeConversionPending;
          const release = rt.db.releaseFeeConversionPendingClaim;
          if (claim) {
            const nowMs = Date.now();
            const claimed = yield* claim({
              id: row.id,
              owner: claimOwner,
              nowMs,
              leaseExpiresAt: nowMs + FEE_CONVERSION_CLAIM_LEASE_MS,
            }).pipe(Effect.catch(() => Effect.succeed(false)));
            if (!claimed) return;
          }
          const releaseClaim =
            claim && release
              ? release({ id: row.id, owner: claimOwner }).pipe(Effect.catch(() => Effect.void))
              : Effect.void;
          yield* drainOnePendingConversion(row, claimOwner).pipe(
            Effect.ensuring(releaseClaim),
            Effect.catch((err) =>
              Effect.sync(() =>
                logger.warn("[fee-conversion-retry] row processing failed — continuing fail-open", {
                  id: row.id,
                  pool: row.poolAddress,
                  error: errorMessage(err),
                }),
              ),
            ),
          );
        });
      }

      function drainDueFeeConversions(): Effect.Effect<void, never> {
        return Effect.gen(function* () {
          if (rt.config.paperTrading) return;
          if (!rt.adapter.hasWallet()) return;
          const convert = rt.adapter.convertFeeTokenAmount;
          const listDue = rt.db.listDueFeeConversionPending;
          const recordAttempt = rt.db.recordFeeConversionAttempt;
          if (!convert || !listDue || !recordAttempt) return;
          const due = yield* listDue({
            nowMs: Date.now(),
            limit: FEE_CONVERSION_DRAIN_LIMIT,
          }).pipe(
            Effect.catch((err) =>
              Effect.sync((): ReadonlyArray<FeeConversionPendingRecord> => {
                logger.warn("[fee-conversion-retry] due-row read failed — skipping this pass", {
                  error: errorMessage(err),
                });
                return [];
              }),
            ),
          );
          for (const row of due) {
            yield* drainClaimedPendingConversion(row);
          }
        });
      }

      for (const pos of rt.trackedPositions.values()) {
        if (pos.closePendingVerificationAt != null) continue;
        if (yield* recoverPendingFeeClaimIntent(pos)) yield* claimPositionFees(pos);
      }

      // Retry previously-failed claimed-fee conversions after the per-position
      // claim pass. Strictly fail-open: a retry failure never blocks EXITs or
      // fails the cycle; unconverted legs stay queued with bounded backoff.
      yield* drainDueFeeConversions();
    });
  return { claimAllFees };
}
