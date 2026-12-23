/**
 * ENTER-slot dispatch across fallen-angel, launch/runner, hot-window,
 * copy-trading, support-range and normal lanes extracted from program.ts.
 */

import { SOL_MINT } from "../constants.js";
import { PositionRecord } from "../db-service.js";
import { computeEntrySizeUsd, computeSlotAwareEntrySizeUsd } from "../entry-sizing.js";
import { resolveCycleSolPriceUsd } from "../entry-sol-budget.js";
import { taggedExitReason } from "../exit-reason.js";
import {
  expectedEnterProfitUsd,
  resolveEnterDailyFeesUsd,
  runnerNetAprPct,
} from "../fee-capture.js";
import { applyMintAuthorityRunnerCap, launchEntrySizeUsd } from "../launch-position.js";
import {
  DEFAULT_ROTATION_APR_MULT,
  DEFAULT_RUNNER_MIN_DRIFT_BINS,
  DEFAULT_RUNNER_MIN_FEE_APR,
  isMarketRunnerAprQualified,
  lowestAprHeldPosition,
  resolveRotationRunnerSizeUsd,
  shouldRotate,
} from "../market-runner.js";
import { resolveRunnerSlotClaim, runnerSlotClaimFor } from "./runner-slot-claim.js";
import {
  applyNormalEntryRangeFields,
  expectedProfitRangeHalfWidth,
  normalEntryRangeReasonSuffix,
} from "../paper-ledger.js";
import { rangeWidthGateCheck } from "../range-stats.js";
import { evaluatePerPoolAllocation } from "../risk-service.js";
import { isKnownFallingKnife } from "../scan-set.js";
import { SOL_BID_RESEARCH_DEFAULT_DEPTH_PCT } from "../sol-bid-research.js";
import { entryConfidenceForMetrics, laneCapAllows } from "../strategy-service.js";
import {
  consultTokenRisks,
  type TokenRiskConfigLike,
  type TokenRiskSignal,
} from "../token-risk-service.js";
import { planTpRearm } from "../tp-rearm.js";
import { AgentDecision, hasMeasuredFees } from "../types.js";
import { DAY_MS, logger, numberOrDefault } from "./cycle-support.js";
import { resolveRunnerBandGeometry } from "./entry-geometry.js";
import { resolveExpectedProfitHoldingDays } from "./paper-economics.js";
import {
  applyEntryPercentageCeiling,
  computePositionNetDailyPct,
  incumbentNetAprByPositionId,
  resolveLegRiskReason,
  resolveNormalEnterTpLadder,
  resolveNormalEntryConfidence,
  resolveRotationAprMult,
  resolveRotationCosts,
  resolveTpLadderSpread,
  tokenRiskScreeningEnabled,
} from "./program-policy.js";
import { resolveNormalEnterSize } from "./proposal-dispatch.js";
import {
  persistSystemOneVerdict,
  stampSystemOneVerdictConsumption,
  systemOneBreakerStateKeyForConfig,
  systemOneGateNeedsHydration,
} from "./systemone-runtime.js";
import { Effect } from "effect";
import type { SupportRangePlan } from "../support-range.js";
import type { LivePoolFrame } from "./live-pool-types.js";
import type { LiveProgramRuntime } from "./live-program-types.js";

/**
 * Token-risk consult for the ENTER gates that fails OPEN on transport failure.
 *
 * The overlay is advisory: "unknown/disabled/failed signals never block" is the
 * documented contract, so a failed consult must yield an empty signal map
 * rather than a rejection. `Effect.promise` types its error as `never` and
 * turns a rejection into a defect that no `Effect.catch` can see, so the seam
 * goes through `Effect.tryPromise` and the failure is handled here.
 */
function consultTokenRisksFailOpen(
  pool: { readonly address: string; readonly tokenX: string; readonly tokenY: string },
  config: TokenRiskConfigLike,
): Effect.Effect<ReadonlyMap<string, TokenRiskSignal>, never> {
  return Effect.tryPromise(() => consultTokenRisks([pool.tokenX, pool.tokenY], config)).pipe(
    Effect.catch((err) => {
      logger.warn("Token-risk consult failed — ENTER gate fails open", {
        pool: pool.address,
        err: String(err),
      });
      return Effect.succeed(new Map<string, TokenRiskSignal>());
    }),
  );
}

/** AX-CAP: the derived per-position ticket as an ENTER ceiling (infinity when off). */
function capitalTicketCeilingUsd(rt: LiveProgramRuntime, equityUsd: number): number {
  return rt.capitalPolicyFor(equityUsd).ticketUsd ?? Number.POSITIVE_INFINITY;
}

export function runEnterSlotPhase(
  rt: LiveProgramRuntime,
  frame: LivePoolFrame,
): Effect.Effect<void, Error> {
  return Effect.gen(function* () {
    // oxlint-disable-next-line complexity -- extracted live ENTER dispatch keeps the ordered lane chain.
    if (frame.enterCandidate.qualified) {
      // ── Launch ENTER (Launch Mode v2) ─────────────────────────────
      // Moved intact from the ENTER slot; motivates in code comments below.
      // Rotation (market-runner lane only): the portfolio is full and a much
      // hotter runner is available — exit the LOWEST-APR held position so the
      // freed slot admits the runner next cycle. Fire-and-forget: the ENTER
      // is still consumed this cycle.
      function maybeRotateForRunnerLaunch(portfolioFull: boolean): Effect.Effect<void, never> {
        if (!portfolioFull) return Effect.void;
        return Effect.gen(function* () {
          if (
            portfolioFull &&
            rt.config.marketScanRotationEnabled === true &&
            frame.isMarketRunner(frame.poolAddress)
          ) {
            const rotationCosts = resolveRotationCosts(
              rt.config.feeCaptureHarvestCostUsd,
              rt.config.feeCaptureConversionCostPct,
              rt.config.minYieldExitAgeMs,
            );
            const runnerPoolExposureUsd = Array.from(rt.trackedPositions.values())
              .filter((p) => p.poolAddress === frame.poolAddress)
              .reduce((sum, p) => sum + p.currentValueUsd, 0);
            const runnerSizeUsd = resolveRotationRunnerSizeUsd({
              walletBalanceUsd: frame.walletBalanceUsd,
              poolTvlUsd: frame.pool.tvlUsd,
              maxSizeUsd: rt.launchPositionMaxSizeUsdFor(frame.portfolioValueUsd),
              portfolioValueUsd: frame.portfolioValueUsd,
              poolExposureUsd: runnerPoolExposureUsd,
              maxPerPoolAllocationPct: rt.config.maxPerPoolAllocationPct,
              walletFraction: rt.config.entrySizeWalletFraction,
              tvlFraction: rt.config.entrySizeTvlFraction,
            });
            if (!(runnerSizeUsd > 0)) return;
            const harvestCostUsd = rotationCosts.harvestCostUsd;
            const conversionCostPct = rotationCosts.conversionCostPct;
            const shareFor = (sizeUsd: number, tvlUsd: number): number =>
              tvlUsd > 0 && sizeUsd > 0 ? Math.min(sizeUsd / tvlUsd, 1) : 0;

            // Select the incumbent by the same NET fee APR used in the
            // superiority comparison. Gross pool APR can pick the wrong
            // position when fixed harvest costs make a small position's
            // net return worse than a larger position with a higher headline
            // APR. Only Data-API-measured incumbent APRs are eligible.
            const incumbentNetAprs = incumbentNetAprByPositionId(
              rt.trackedPositions.values(),
              frame.poolAddress,
              rt.poolFeeAprByAddress,
              harvestCostUsd,
              conversionCostPct,
              (incumbent) => {
                const realized = rt.resolvePositionRealizedTimeInRangePct(incumbent.positionId);
                if (realized !== null) return realized;
                const series = rt.binHistory.get(incumbent.poolAddress) ?? [];
                const halfWidth = Math.max(
                  1,
                  Math.floor((incumbent.upperBinId - incumbent.lowerBinId) / 2),
                );
                return rt.resolveEmpiricalTimeInRangePct(series, halfWidth);
              },
            );
            const worst = lowestAprHeldPosition(
              Array.from(rt.trackedPositions.values(), (p) => ({
                positionId: p.positionId,
                poolAddress: p.poolAddress,
                openedAt: p.timestamp,
              })),
              rt.poolFeeAprByAddress,
              frame.poolAddress, // never rotate out of the candidate runner
              // Economic-exit maturity gate: a minutes-old entry is
              // never a rotation target (same MIN_YIELD_EXIT_AGE_MS
              // class as the yield-regression exit).
              {
                minAgeMs: rotationCosts.minAgeMs,
                nowMs: Date.now(),
                selectionScoreByPositionId: incumbentNetAprs,
              },
            );
            if (worst) {
              // G3 net-fee comparison: candidate and incumbent both use
              // pool TVL, one proportional capture share, conversion cost
              // and harvest cost. The selection above and this comparison
              // now share exactly the same units.
              const rotationBand = resolveRunnerBandGeometry(rt.config, frame.pool.binStep);
              // Infeasible approved band (paper SOL deep-bid research): the
              // challenger entry will be rejected as un-fundable as approved,
              // so never rotate a real incumbent out for it — and never
              // estimate its time-in-range from the normal half-width.
              if (!rotationBand.ok) return;
              const runnerTimeInRangePct = rt.resolveEmpiricalTimeInRangePct(
                frame.recentBins,
                rotationBand.halfWidthBins,
              );
              const runnerNetApr = runnerNetAprPct({
                grossAprPct: frame.poolFeeAprPct,
                poolTvlUsd: frame.pool.tvlUsd,
                shareEstimate: shareFor(runnerSizeUsd, frame.pool.tvlUsd),
                harvestCostUsd,
                conversionCostPct,
                positionSizeUsd: runnerSizeUsd,
                timeInRangePct: runnerTimeInRangePct,
              });
              const incumbentNetApr = worst.feeAprPct;
              const rotationAprMult = resolveRotationAprMult(
                frame.runnerAprOutlier,
                rt.config.marketScanRotationAprMult,
              );
              if (
                shouldRotate(
                  runnerNetApr,
                  {
                    positionId: worst.positionId,
                    poolAddress: worst.poolAddress,
                    feeAprPct: incumbentNetApr,
                    tvlUsd: worst.tvlUsd,
                  },
                  rotationAprMult,
                )
              ) {
                frame.rawDecisions.push({
                  action: "EXIT",
                  poolAddress: worst.poolAddress,
                  positionId: worst.positionId,
                  confidence: 1,
                  reasoning: taggedExitReason(
                    "rotation",
                    `runner net ${runnerNetApr.toFixed(0)}% APR >= ${(rotationAprMult ?? DEFAULT_ROTATION_APR_MULT).toFixed(0)}x held net ${incumbentNetApr.toFixed(0)}%`,
                  ),
                });
                // G2 rotation arm (TTL): the EXIT executes only while
                // the arm is fresh and the runner still qualifies —
                // cancel-and-preserve when the challenger evaporates.
                yield* rt.db
                  .setMetadata(
                    `rotarm:${worst.poolAddress}`,
                    JSON.stringify({
                      runner: frame.poolAddress,
                      at: Date.now(),
                      apr: frame.poolFeeAprPct,
                      timeInRangePct: runnerTimeInRangePct,
                    }),
                  )
                  .pipe(Effect.catch(() => Effect.void));
              }
            }
          }
        });
      }

      // Launch gates: drift floor + cap (with rotation) for the drift-exempt lane.
      function checkLaunchGates(
        isLaunchPool: boolean,
        openLaunchPositions: number,
        launchMaxOpenPositions: number,
      ): Effect.Effect<boolean, never> {
        if (!isLaunchPool) return Effect.succeed(false);
        return Effect.gen(function* () {
          const totalOpenPositions = rt.trackedPositions.size;
          const portfolioFull = totalOpenPositions >= rt.effectiveMaxOpenPositions();
          // [launch-drift-gate] a launch/runner candidate that is itself
          // a sustained decliner is rejected with an explicit audit row —
          // the same drift floor the normal lane enforces, applied to the
          // drift-exempt launch lane. A young pool can absolutely already
          // be bleeding for hours (the 2026-08 5A15QU field incident: a
          // 24h-old pool at −20 bins tripped the daily drawdown pause),
          // and the launch timebox is not a momentum filter. Unknown
          // drift (cold start, <2 bin snapshots) fails OPEN — a young
          // pool with no history cannot prove a decline — EXCEPT the AX-X
          // falling-knife case: unknown drift but a known ~24h snapshot
          // drop beyond the floor on a non-major pool still rejects.
          function checkLaunchDriftGate(): Effect.Effect<boolean, never> {
            return Effect.gen(function* () {
              // AX-X falling knife (same narrow rule as the runner gate):
              // unknown bin drift + known ~24h drop beyond the floor on a
              // non-major pool rejects even though drift alone fails open.
              const knownKnife = isKnownFallingKnife({
                driftKnown: frame.recentBins.length >= 2,
                changePct: frame.known24hPriceChangePct,
                hasNonMajorLeg: frame.poolHasNonMajorLeg,
              });
              const driftBreached =
                frame.netDriftBins <
                (rt.config.marketScanRunnerMinDriftBins ?? DEFAULT_RUNNER_MIN_DRIFT_BINS);
              if (!(rt.config.launchScanEnabled === true && (driftBreached || knownKnife))) {
                return false;
              }
              const knifeReason =
                frame.known24hPriceChangePct !== null
                  ? `known 24h change ${(frame.known24hPriceChangePct * 100).toFixed(1)}%`
                  : "unknown";
              logger.info(
                `[launch-drift-gate] Rejecting launch ENTER ${frame.poolAddress} — net drift ${frame.netDriftBins} bins (floor ${rt.config.marketScanRunnerMinDriftBins ?? DEFAULT_RUNNER_MIN_DRIFT_BINS}), ${knifeReason}`,
              );
              yield* rt.audit
                .recordDecision({
                  timestamp: Date.now(),
                  cycleId: frame.cycleId,
                  poolAddress: frame.poolAddress,
                  action: "ENTER",
                  confidence: 0,
                  reasoning: `[launch-drift-gate] launch net drift ${frame.netDriftBins} bins below ${rt.config.marketScanRunnerMinDriftBins ?? DEFAULT_RUNNER_MIN_DRIFT_BINS} — sustained decliner, not a dip${knownKnife ? `; drift unknown but ${knifeReason} on a non-major pool (falling knife)` : ""}`,
                  metrics: frame.metrics,
                  riskResult: {
                    approved: false,
                    reason: `[launch-drift-gate] drift ${frame.netDriftBins} < ${rt.config.marketScanRunnerMinDriftBins ?? DEFAULT_RUNNER_MIN_DRIFT_BINS}`,
                  },
                  executed: false,
                  paperTrading: rt.config.paperTrading,
                })
                .pipe(Effect.catch(() => Effect.void));
              return true;
            });
          }

          if (yield* checkLaunchDriftGate()) return true;
          if (openLaunchPositions >= launchMaxOpenPositions || portfolioFull) {
            // Two triggers share this branch: the launch cap being full,
            // or the portfolio-wide cap being full. The audit row below
            // names WHICH one fired — a bare "0 launch positions >= 2"
            // line when the real trigger was portfolio-full sent the
            // 2026-08-21 forensics down the wrong path.
            const launchCapFull = openLaunchPositions >= launchMaxOpenPositions;
            // Rotation (market-runner lane only): the portfolio is full
            // and a much hotter runner is available — exit the LOWEST-
            // APR held position so the freed slot admits the runner next
            // cycle. This is the "hold high-yield INSTEAD of flat
            // majors" mechanism: rotating existing exposure, never
            // adding. The exit is deterministic (confidence 1) and the
            // ENTER is still consumed this cycle (no exit-and-reenter in
            // one pass).
            yield* maybeRotateForRunnerLaunch(portfolioFull);
            // Launch cap full: reject the ENTER for this pool — it must
            // NOT fall through to the normal lane, which would size it
            // with the uncapped normal entry sizing.
            const launchBlockReason = launchCapFull
              ? `${openLaunchPositions} launch positions >= cap ${launchMaxOpenPositions}`
              : `portfolio full ${totalOpenPositions}/${rt.effectiveMaxOpenPositions()}`;
            yield* rt.audit
              .recordDecision({
                timestamp: Date.now(),
                cycleId: frame.cycleId,
                poolAddress: frame.poolAddress,
                action: "ENTER",
                confidence: 0,
                reasoning: `[launch-cap] ${launchBlockReason} — no launch slot`,
                metrics: frame.metrics,
                riskResult: {
                  approved: false,
                  reason: `[launch-cap] ${launchBlockReason}`,
                },
                executed: false,
                paperTrading: rt.config.paperTrading,
              })
              .pipe(Effect.catch(() => Effect.void));
            return true;
          }
          return false;
        });
      }

      // Launch dispatch: sizing + allocation + net-gate + token-risk + ENTER push.
      function recordSolBidResearchEntryReject(
        reason: string,
      ): Effect.Effect<{ readonly rejected: true; readonly tag: string }, never> {
        return Effect.gen(function* () {
          logger.info(reason, { pool: frame.poolAddress });
          yield* rt.audit
            .recordDecision({
              timestamp: Date.now(),
              cycleId: frame.cycleId,
              poolAddress: frame.poolAddress,
              action: "ENTER",
              confidence: 0,
              reasoning: reason,
              metrics: frame.metrics,
              riskResult: { approved: false, reason },
              executed: false,
              paperTrading: rt.config.paperTrading,
            })
            .pipe(Effect.catch(() => Effect.void));
          return { rejected: true, tag: "" } as const;
        });
      }

      function resolveSolBidResearchEntryGate(): Effect.Effect<
        { readonly rejected: boolean; readonly tag: string },
        never
      > {
        if (!frame.solBidResearch) return Effect.succeed({ rejected: false, tag: "" });
        if (frame.pool.tokenY !== SOL_MINT) {
          return recordSolBidResearchEntryReject(
            `[sol-bid-research] ENTER skipped — quote leg ${frame.pool.tokenYSymbol} (${frame.pool.tokenY}) is not SOL; the deep-bid lane is SOL-quoted only`,
          );
        }
        const band = resolveRunnerBandGeometry(rt.config, frame.pool.binStep);
        if (!band.ok) {
          return recordSolBidResearchEntryReject(
            `[sol-bid-research] ENTER skipped — ${band.reason}`,
          );
        }
        const researchBand = band.researchBand;
        if (researchBand === null) return Effect.succeed({ rejected: false, tag: "" });
        const depthPct = (
          (rt.config.solBidResearchDepthPct ?? SOL_BID_RESEARCH_DEFAULT_DEPTH_PCT) * 100
        ).toFixed(0);
        const feasibility = researchBand.onchainFeasible ? "" : " live-infeasible>70";
        return Effect.succeed({
          rejected: false,
          tag: ` [sol-bid-research depth=${depthPct}% width=${researchBand.binCount} bins${feasibility}]`,
        });
      }

      function dispatchLaunchEnter(): Effect.Effect<boolean, never> {
        return Effect.gen(function* () {
          const solBidGate = yield* resolveSolBidResearchEntryGate();
          if (solBidGate.rejected) return true;
          const solBidReasonTag = solBidGate.tag;
          const rawLaunchSizeUsd = launchEntrySizeUsd({
            walletUsd: frame.walletBalanceUsd,
            poolTvlUsd: frame.pool.tvlUsd,
            maxSizeUsd: rt.launchPositionMaxSizeUsdFor(frame.portfolioValueUsd),
            walletFraction: rt.config.entrySizeWalletFraction,
            tvlFraction: rt.config.entrySizeTvlFraction,
          });
          // [mint-authority-cap] AX-R: a runner entry exempted past the
          // renounce gate (live mint authority on a non-trusted leg) is
          // size-capped; a zero cap rejects rather than clamping to a
          // zero-size entry. Non-exempt pools are untouched. Null = the
          // rejection was audited and the slot is consumed.
          function checkMintAuthorityCap(
            rawSizeUsd: number,
          ): Effect.Effect<{ sizeUsd: number; tag: string } | null, never> {
            return Effect.gen(function* () {
              const capUsd = rt.runnerMaxSizeUsdFor(frame.portfolioValueUsd);
              const mintCap = applyMintAuthorityRunnerCap(
                rawSizeUsd,
                frame.mintAuthorityRunnerExempt,
                capUsd,
              );
              if (mintCap.rejected) {
                logger.info(
                  `[mint-authority-cap] Rejecting mint-authority-exempt runner ENTER ${frame.poolAddress} — cap is ${capUsd} (0 disables the exemption)`,
                );
                yield* rt.audit
                  .recordDecision({
                    timestamp: Date.now(),
                    cycleId: frame.cycleId,
                    poolAddress: frame.poolAddress,
                    action: "ENTER",
                    confidence: 0,
                    reasoning:
                      "[mint-authority-cap] Mint-authority-exempt runner entry rejected — MARKET_SCAN_MINT_AUTHORITY_RUNNER_MAX_SIZE_USD is 0",
                    metrics: frame.metrics,
                    riskResult: {
                      approved: false,
                      reason:
                        "[mint-authority-cap] cap 0 disables the mint-authority runner exemption",
                    },
                    executed: false,
                    paperTrading: rt.config.paperTrading,
                  })
                  .pipe(Effect.catch(() => Effect.void));
                return null;
              }
              if (mintCap.clamped) {
                logger.info(
                  `[mint-authority-cap] Clamping mint-authority-exempt runner entry ${frame.poolAddress} $${rawSizeUsd.toFixed(0)} -> $${mintCap.sizeUsd.toFixed(0)}`,
                );
              }
              return {
                sizeUsd: mintCap.sizeUsd,
                tag: mintCap.clamped ? " [mint-authority-cap]" : "",
              };
            });
          }

          const mintCapResult = yield* checkMintAuthorityCap(rawLaunchSizeUsd);
          if (mintCapResult === null) return true;
          const launchSizeUsd = mintCapResult.sizeUsd;
          if (launchSizeUsd <= 0) {
            // Degenerate sizing (zero TVL or wallet) — no entry.
            // Consume the slot so the normal lane cannot substitute
            // its own sizing for a launch-gated pool.
            yield* rt.audit
              .recordDecision({
                timestamp: Date.now(),
                cycleId: frame.cycleId,
                poolAddress: frame.poolAddress,
                action: "ENTER",
                confidence: 0,
                reasoning: "[launch-size] Launch entry size rounds to zero",
                metrics: frame.metrics,
                riskResult: {
                  approved: false,
                  reason: "[launch-size] Launch entry size rounds to zero",
                },
                executed: false,
                paperTrading: rt.config.paperTrading,
              })
              .pipe(Effect.catch(() => Effect.void));
            return true;
          } else {
            const launchAllocation = evaluatePerPoolAllocation({
              proposedDepositUsd: launchSizeUsd,
              portfolioValueUsd: frame.portfolioValueUsd,
              openPositions: frame.openPositions,
              maxPerPoolAllocationPct: rt.config.maxPerPoolAllocationPct,
              maxOpenPositions: rt.effectiveMaxOpenPositions(),
              poolAddress: frame.poolAddress,
              maxPositionsPerPool: rt.config.maxPositionsPerPool,
            });
            if (!launchAllocation.approved) {
              logger.info(
                `[launch-alloc-gate] Skipping launch ENTER ${frame.poolAddress} — ${launchAllocation.reason}`,
              );
              yield* rt.audit
                .recordDecision({
                  timestamp: Date.now(),
                  cycleId: frame.cycleId,
                  poolAddress: frame.poolAddress,
                  action: "ENTER",
                  confidence: 0,
                  reasoning: `[launch-alloc-gate] ${launchAllocation.reason}`,
                  metrics: frame.metrics,
                  riskResult: {
                    approved: false,
                    reason: `[launch-alloc-gate] ${launchAllocation.reason}`,
                  },
                  executed: false,
                  paperTrading: rt.config.paperTrading,
                })
                .pipe(Effect.catch(() => Effect.void));
              return true;
            } else {
              // [entry-net-gate] ENTER-side feasibility for the
              // runner/hot lane: a candidate must clear its net-daily
              // yield floor AFTER churn/IL/swap cost BEFORE entering —
              // otherwise we spend an entry+exit round-trip to discover
              // the pool doesn't pay for its own churn (the deep-but-slow
              // pool thrash). This is the mirror of the [net-bleed] EXIT
              // guard: measured fees only (runner pools are datapi-only
              // via `statsSource === "datapi"`); fails open does not
              // block when the fees are unmeasured or the runner lane is
              // off, so legacy/non-runner entries are unaffected.
              function checkLaunchEntryNetGate(
                launchSizeUsd: number,
              ): Effect.Effect<boolean, never> {
                return Effect.gen(function* () {
                  if (!(
                    rt.config.marketScanRunnerEnabled === true &&
                    hasMeasuredFees(frame.metrics) &&
                    launchSizeUsd > 0
                  )) {
                    return false;
                  }
                  const entryStableDailyFees =
                    resolveEnterDailyFeesUsd(
                      frame.datapiStats,
                      frame.pool.tvlUsd,
                      frame.pool.statsSource,
                      frame.pool.fees24hUsd,
                    ) ?? frame.pool.fees24hUsd;
                  const entryTimeInRangePct = rt.resolveEmpiricalTimeInRangePct(
                    frame.recentBins,
                    frame.rangeHalfWidth,
                  );
                  const entryNetPct = computePositionNetDailyPct(
                    entryStableDailyFees,
                    frame.pool.tvlUsd,
                    launchSizeUsd,
                    frame.rangeHalfWidth,
                    frame.pool.binStep,
                    frame.volatilityStddev,
                    rt.config.runnerSwapCostPct,
                    rt.config.feeCaptureHarvestCostUsd,
                    rt.config.feeCaptureConversionCostPct,
                    rt.config.scanIntervalMs,
                    entryTimeInRangePct,
                  );
                  if (entryNetPct >= (rt.config.runnerNetFloorPct ?? 1)) return false;
                  yield* rt.audit
                    .recordDecision({
                      timestamp: Date.now(),
                      cycleId: frame.cycleId,
                      poolAddress: frame.poolAddress,
                      action: "ENTER",
                      confidence: 0,
                      reasoning: `[entry-net-gate] runner net ${entryNetPct.toFixed(2)}%/day < floor ${rt.config.runnerNetFloorPct ?? 1}%/day after churn/IL/swap/conversion cost — entering would not be economical`,
                      metrics: frame.metrics,
                      riskResult: {
                        approved: false,
                        reason: `[entry-net-gate] net ${entryNetPct.toFixed(2)}%/day < ${rt.config.runnerNetFloorPct ?? 1}%/day`,
                      },
                      executed: false,
                      paperTrading: rt.config.paperTrading,
                    })
                    .pipe(Effect.catch(() => Effect.void));
                  return true;
                });
              }

              // Evaluate the net-yield floor against the FINAL launch size:
              // allocation headroom plus the global MAX_ENTRY_SIZE_PCT cap
              // applied in the shared execution tail. Fixed harvest costs
              // make a percentage-scaled-down entry less economical than
              // the pre-cap proposal, so gating on the uncapped size could
              // admit a negative-net-yield entry.
              // AX-CAP: the derived ticket belongs in that FINAL size too. It
              // is applied HERE, before the net gate, because the shared tail
              // clamp runs after this point — gating on a size the clamp would
              // then shrink would approve an entry at a ticket that never gets
              // funded, and net yield per dollar falls with size (the harvest
              // cost is fixed). Clamping first keeps the floor evaluated
              // against the size that is actually deployed.
              const finalLaunchSizeUsd = Math.min(
                applyEntryPercentageCeiling(
                  launchAllocation.adjustedDepositUsd,
                  frame.portfolioValueUsd,
                  rt.percentageEntryCeilingPctFor(frame.portfolioValueUsd),
                ),
                capitalTicketCeilingUsd(rt, frame.portfolioValueUsd),
              );
              if (yield* checkLaunchEntryNetGate(finalLaunchSizeUsd)) return true;

              // [token-risk] launch ENTER gate — the same advisory overlay
              // as the normal lane: blocks when either leg carries a hard
              // risk signal; unknown/disabled/failed signals never block.
              function checkLaunchTokenRisk(): Effect.Effect<boolean, never> {
                return Effect.gen(function* () {
                  if (!tokenRiskScreeningEnabled(rt.config)) return false;
                  const launchRisk = yield* consultTokenRisksFailOpen(frame.pool, rt.config);
                  const launchRiskReasons = [
                    resolveLegRiskReason(launchRisk, frame.pool.tokenX, frame.pool.tokenXSymbol),
                    resolveLegRiskReason(launchRisk, frame.pool.tokenY, frame.pool.tokenYSymbol),
                  ].filter((reason): reason is string => reason !== null);
                  if (launchRiskReasons.length === 0) return false;
                  yield* rt.audit
                    .recordDecision({
                      timestamp: Date.now(),
                      cycleId: frame.cycleId,
                      poolAddress: frame.poolAddress,
                      action: "ENTER",
                      confidence: 0,
                      reasoning: `[token-risk] ${launchRiskReasons.join("; ")} — launch ENTER blocked`,
                      metrics: frame.metrics,
                      riskResult: {
                        approved: false,
                        reason: `[token-risk] ${launchRiskReasons.join("; ")}`,
                      },
                      executed: false,
                      paperTrading: rt.config.paperTrading,
                    })
                    .pipe(Effect.catch(() => Effect.void));
                  return true;
                });
              }

              if (yield* checkLaunchTokenRisk()) return true;
              frame.rawDecisions.push({
                action: "ENTER",
                poolAddress: frame.poolAddress,
                // Static formula (confBoost 0 — launch keeps no momentum
                // vote), but provenance-aware: launch pools are datapi in
                // practice, yet a modeled ratio must never vote here.
                confidence: entryConfidenceForMetrics(frame.metrics, { confBoost: 0 }),
                reasoning: `Launch: launch-gated hot pool — time-boxed entry, $${finalLaunchSizeUsd.toFixed(0)}${mintCapResult.tag}${solBidReasonTag}`,
                positionSizeUsd: finalLaunchSizeUsd,
                positionMode: "launch",
                // Lane-local deposit shape (LAUNCH_ENTRY_STRATEGY_TYPE,
                // defaulting to the global ENTRY_STRATEGY_TYPE): the
                // execution tail honors per-decision specs, so launch
                // runners can run a different curve than the normal lane
                // in the same process. Research lane forces flat spot.
                entryStrategySpec: frame.solBidResearch
                  ? "spot"
                  : rt.resolveEntryStrategySpec(
                      rt.config.launchEntryStrategyType ?? rt.config.entryStrategyType,
                      frame.volatilityStddev,
                      rt.config.volatilityExitStddev,
                      frame.netDriftBins,
                    ),
              });
              // Consume the ENTER slot: the launch branch pushed the
              // decision, so the normal ENTER below must not duplicate.
              return true;
            }
          }
        });
      }

      // ── Normal ENTER ─────────────────────────────────────────
      // Standard fee-harvesting entry: allocation, idle-redeploy capture,
      // token-risk overlay, take-profit ladder, ENTER push.
      // Idle-redeploy capture: a fully-vetted pool stays deployable for the
      // redeploy pass (second position or risk-tail rejection). Launch pools
      // are EXCLUDED — the redeploy pass emits STANDARD decisions.
      function redeployLegsTokenRiskClean(): Effect.Effect<boolean, never> {
        return Effect.gen(function* () {
          if (!tokenRiskScreeningEnabled(rt.config)) return true;
          const redeployLegRisks = yield* consultTokenRisksFailOpen(frame.pool, rt.config);
          for (const legMint of [frame.pool.tokenX, frame.pool.tokenY]) {
            const legSignal = redeployLegRisks.get(legMint);
            if (
              legSignal !== undefined &&
              (legSignal.isSus ||
                legSignal.goPlusHardRisk != null ||
                legSignal.organicScoreLabel === "low")
            ) {
              return false;
            }
          }
          return true;
        });
      }

      function captureIdleRedeployCandidate(
        normalEntrySizeUsd: number,
      ): Effect.Effect<void, never> {
        if (!rt.config.idleRedeployEnabled) return Effect.void;
        return Effect.gen(function* () {
          const redeployTokenRiskClean = yield* redeployLegsTokenRiskClean();
          if (redeployTokenRiskClean && !isLaunchPool) {
            // Launch pools are EXCLUDED from the idle-redeploy queue:
            // the redeploy pass emits a STANDARD decision (no
            // positionMode: "launch"), so a redeploy entry would carry
            // neither the launch timebox/decay/drawdown protection
            // nor the runner dip shape. The launch lane's own ENTER
            // branch owns launch entries.
            frame.idleRedeployCandidates.push({
              poolAddress: frame.poolAddress,
              pool: frame.pool,
              metrics: frame.metrics,
              entryScore: frame.enterCandidate.entryScore ?? 0,
              feeIlRatio: frame.feeIlRatio,
              normalEntrySizeUsd,
              volatilityStddev: frame.volatilityStddev,
              netDriftBins: frame.netDriftBins,
              runner: frame.isMarketRunner(frame.poolAddress),
              taAthProximity: frame.poolTaSignal?.athProximity ?? null,
              taAtSupport: frame.poolTaSignal?.atSupport ?? false,
              taDip: frame.poolTaDip,
              ...frame.redeployQualityGateInputs(),
            });
          }
        });
      }

      function parseTpRearmStamp(raw: string | null): number | null {
        if (raw === null || raw === "") return null;
        const parsed = Number(raw);
        return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
      }

      function loadTpRearmPlan(): Effect.Effect<ReturnType<typeof planTpRearm>, never> {
        if (rt.config.tpRearmEnabled !== true) return Effect.succeed(null);
        return Effect.gen(function* () {
          const raw = yield* rt.db
            .getMetadata(`tp_rearm:${frame.poolAddress}`)
            .pipe(Effect.catch(() => Effect.succeed(null)));
          return planTpRearm({
            rearmAtMs: parseTpRearmStamp(raw),
            nowMs: Date.now(),
            windowMs: numberOrDefault(rt.config.tpRearmWindowMs, 3_600_000),
            binStep: frame.pool.binStep,
            dipPct: numberOrDefault(rt.config.tpRearmDipPct, 0.03),
            halfWidthBins: frame.rangeHalfWidth,
          });
        });
      }

      function evaluateNormalEnter(enterGateRejected: boolean): Effect.Effect<boolean, never> {
        if (enterGateRejected) return Effect.succeed(true);
        // Paper-only SOL deep-bid research profile: only the research
        // launch/runner lane may open positions; the normal lane stays
        // silent so the isolated research book never mixes strategies.
        if (frame.solBidResearch) return Effect.succeed(true);
        let tpRearmPlan: ReturnType<typeof planTpRearm> = null;
        // Final normal ENTER push (sized + vetted): builds the decision in
        // statements so TA shape/dip fields attach only when present.
        function pushNormalEnterDecision(args: {
          readonly positionSizeUsd: number;
          readonly halved: boolean;
          readonly stress: number;
          readonly tpLadder: ReturnType<typeof resolveNormalEnterTpLadder>;
          readonly supportRangePlan: SupportRangePlan | null;
        }): void {
          const supportRangePlan = args.supportRangePlan;
          const baseReasoning = args.halved
            ? `Strong pool: Fee/IL ${frame.feeIlRatio.toFixed(2)}, auth ${frame.volumeAuth.toFixed(2)}, TVL ${frame.pool.tvlUsd.toFixed(0)} [systemOne-stress-halve stress=${args.stress.toFixed(2)}]`
            : `Strong pool: Fee/IL ${frame.feeIlRatio.toFixed(2)}, auth ${frame.volumeAuth.toFixed(2)}, TVL ${frame.pool.tvlUsd.toFixed(0)}`;
          const reasoning =
            baseReasoning +
            normalEntryRangeReasonSuffix(supportRangePlan, frame.poolTaDip, tpRearmPlan);
          const decision: AgentDecision = {
            action: "ENTER",
            poolAddress: frame.poolAddress,
            // Momentum boost: positive drift earns up to
            // ENTRY_MOMENTUM_CONF_BOOST on the static base confidence
            // (negative → 0), still capped at 0.85. Runner/launch lanes
            // keep the static formula — this is the normal lane only.
            // momentumMetrics (netDriftBins stamped): computeMetrics never
            // stamps drift, so raw metrics would silently zero the boost.
            confidence: resolveNormalEntryConfidence(
              frame.momentumMetrics,
              rt.config.entryMomentumReferenceBins,
              rt.config.entryMomentumConfBoost,
            ),
            reasoning,
            positionSizeUsd: args.positionSizeUsd,
            ...resolveTpLadderSpread(args.tpLadder),
          };
          if (frame.poolTaSignal !== null && rt.config.entryStrategyType === "auto") {
            decision.entryStrategySpec = rt.resolveEntryStrategySpec(
              rt.config.entryStrategyType,
              frame.volatilityStddev,
              rt.config.volatilityExitStddev,
              frame.netDriftBins,
              frame.poolTaSignal,
              rt.config.taAthBidaskThreshold,
            );
          }
          applyNormalEntryRangeFields(decision, supportRangePlan, frame.poolTaDip, tpRearmPlan);
          frame.rawDecisions.push(decision);
        }

        function normalEntrySizeUsdForSlots(remainingSlots: number): number {
          if (rt.config.entrySizingMode !== "slot-aware") {
            return computeEntrySizeUsd({
              walletBalanceUsd: frame.walletBalanceUsd,
              tvlUsd: frame.pool.tvlUsd,
              maxSizeUsd: rt.maxEntrySizeUsdFor(frame.portfolioValueUsd),
              floorUsd: rt.entryFloorUsd(),
              walletFraction: rt.config.entrySizeWalletFraction,
              tvlFraction: rt.config.entrySizeTvlFraction,
            });
          }
          const currentPoolExposureUsd = frame.openPositions
            .filter((p) => p.poolAddress === frame.poolAddress)
            .reduce((sum, p) => sum + p.currentValueUsd, 0);
          const dynamicSolPriceUsd = resolveCycleSolPriceUsd({
            paperTrading: rt.config.paperTrading,
            entrySolPriceUsd: rt.entrySolPriceUsd,
            liveCycleSolPriceUsd: rt.liveCycleSolPriceUsd,
            paperFallbackSolPriceUsd: rt.config.solPriceUsd,
          });
          // Live sizing fail-closed: without a dynamic SOL price the gas
          // reserve cannot be valued, so reserve the whole wallet (spendable
          // 0 → size 0 → entry skipped) instead of sizing at a static price.
          const gasReserveUsd = rt.config.paperTrading
            ? 0
            : dynamicSolPriceUsd > 0
              ? (Number(rt.solGasReserveLamports) / 1e9) * dynamicSolPriceUsd
              : frame.walletBalanceUsd;
          return computeSlotAwareEntrySizeUsd({
            walletBalanceUsd: frame.walletBalanceUsd,
            gasReserveUsd,
            remainingSlots,
            minTicketUsd: rt.minEntrySizeUsdFor(frame.portfolioValueUsd),
            maxEntryUsd: rt.maxEntrySizeUsdFor(frame.portfolioValueUsd),
            maxPoolAllocationUsd: Math.max(
              0,
              frame.portfolioValueUsd * rt.config.maxPerPoolAllocationPct - currentPoolExposureUsd,
            ),
            poolTvlUsd: frame.pool.tvlUsd,
            tvlFraction: rt.config.entrySizeTvlFraction,
          });
        }

        function proposedNormalEntrySizeUsd(): number {
          return normalEntrySizeUsdForSlots(
            Math.max(0, rt.effectiveMaxOpenPositions() - rt.trackedPositions.size),
          );
        }

        function proposedNormalRotationSizeUsd(): number {
          // The incumbent EXIT frees exactly one slot, so a globally-full book
          // sizes the replacement against that freed slot (slot-aware mode
          // returns 0 when remainingSlots = 0 and would otherwise block rotation).
          return normalEntrySizeUsdForSlots(
            Math.max(1, rt.effectiveMaxOpenPositions() - rt.trackedPositions.size + 1),
          );
        }

        function timeInRangePctForPosition(position: PositionRecord): number {
          const realized = rt.resolvePositionRealizedTimeInRangePct(position.positionId);
          if (realized !== null) return realized;
          const series = rt.binHistory.get(position.poolAddress) ?? [];
          const halfWidth = Math.max(
            1,
            Math.floor((position.upperBinId - position.lowerBinId) / 2),
          );
          return rt.resolveEmpiricalTimeInRangePct(series, halfWidth);
        }

        interface NormalRotationVetting {
          readonly vetted: boolean;
          readonly candidateTimeInRangePct: number;
        }

        // Normal-lane challenger vetting (expected-profit + token-risk gates).
        function normalCandidateRotationVetted(
          sizeUsd: number,
        ): Effect.Effect<NormalRotationVetting, never> {
          return Effect.gen(function* () {
            const dailyFeesUsd = resolveEnterDailyFeesUsd(
              frame.datapiStats,
              frame.pool.tvlUsd,
              frame.pool.statsSource,
              frame.pool.fees24hUsd,
            );
            if (dailyFeesUsd == null) return { vetted: false, candidateTimeInRangePct: 0 };
            const supportRangePlan = yield* frame.resolveSupportRangePlanForPool();
            const expectedProfitHalfWidthBins = expectedProfitRangeHalfWidth(
              supportRangePlan,
              frame.rangeHalfWidth,
            );
            const candidateTimeInRangePct = rt.resolveEmpiricalTimeInRangePct(
              frame.recentBins,
              expectedProfitHalfWidthBins,
            );
            const expected = expectedEnterProfitUsd({
              dailyFeesUsd,
              positionSizeUsd: sizeUsd,
              poolTvlUsd: frame.pool.tvlUsd,
              rangeHalfWidthBins: expectedProfitHalfWidthBins,
              binStep: frame.pool.binStep,
              volatilityStddev: frame.volatilityStddev,
              holdingDays: resolveExpectedProfitHoldingDays(rt.config),
              swapCostPct: rt.config.runnerSwapCostPct,
              harvestCostUsd: rt.config.feeCaptureHarvestCostUsd,
              conversionCostPct: rt.config.feeCaptureConversionCostPct,
              txCostUsd: rt.config.harvestTxCostUsdEst,
              timeInRangePct: candidateTimeInRangePct,
            });
            // AX-DERIVE: the minimum expected net is ONE modeled round trip on
            // this candidate's ticket (the point estimate's own error margin),
            // floored by EXPECTED_PROFIT_MIN_NET_USD.
            const minNetUsd = rt.expectedProfitMinNetUsdFor({
              sizeUsd,
              holdingDays: resolveExpectedProfitHoldingDays(rt.config),
            }).value;
            if (expected == null || expected <= minNetUsd) {
              return { vetted: false, candidateTimeInRangePct };
            }
            if (!tokenRiskScreeningEnabled(rt.config)) {
              return { vetted: true, candidateTimeInRangePct };
            }
            const enterRisk = yield* consultTokenRisksFailOpen(frame.pool, rt.config);
            const riskReasons = [
              resolveLegRiskReason(enterRisk, frame.pool.tokenX, frame.pool.tokenXSymbol),
              resolveLegRiskReason(enterRisk, frame.pool.tokenY, frame.pool.tokenYSymbol),
            ].filter((reason): reason is string => reason !== null);
            return { vetted: riskReasons.length === 0, candidateTimeInRangePct };
          });
        }

        // Which normal holder to evict and whether the candidate clears the
        // configured NET-APR multiple; null when no rotation should fire.
        function resolveNormalRotationPlan(
          proposedSizeUsd: number,
          candidateTimeInRangePct: number,
        ) {
          const normalIncumbents = Array.from(rt.trackedPositions.values()).filter(
            (position) => !position.positionMode,
          );
          if (normalIncumbents.length === 0) return null;
          const candidatePoolExposureUsd = Array.from(rt.trackedPositions.values())
            .filter((position) => position.poolAddress === frame.poolAddress)
            .reduce((sum, position) => sum + Math.max(position.currentValueUsd, 0), 0);
          const perPoolHeadroomUsd = Math.max(
            frame.portfolioValueUsd * rt.config.maxPerPoolAllocationPct - candidatePoolExposureUsd,
            0,
          );
          const candidateSizeUsd = Math.min(proposedSizeUsd, perPoolHeadroomUsd);
          if (!(candidateSizeUsd > 0)) return null;
          const rotationCosts = resolveRotationCosts(
            rt.config.feeCaptureHarvestCostUsd,
            rt.config.feeCaptureConversionCostPct,
            rt.config.minYieldExitAgeMs,
          );
          const incumbentNetAprs = incumbentNetAprByPositionId(
            rt.trackedPositions.values(),
            frame.poolAddress,
            rt.poolFeeAprByAddress,
            rotationCosts.harvestCostUsd,
            rotationCosts.conversionCostPct,
            timeInRangePctForPosition,
          );
          const worst = lowestAprHeldPosition(
            normalIncumbents.map((position) => ({
              positionId: position.positionId,
              poolAddress: position.poolAddress,
              openedAt: position.timestamp,
            })),
            rt.poolFeeAprByAddress,
            frame.poolAddress,
            {
              minAgeMs: rotationCosts.minAgeMs,
              nowMs: Date.now(),
              selectionScoreByPositionId: incumbentNetAprs,
            },
          );
          if (!worst) return null;
          const shareEstimate =
            frame.pool.tvlUsd > 0 ? Math.min(candidateSizeUsd / frame.pool.tvlUsd, 1) : 0;
          const candidateNetApr = runnerNetAprPct({
            grossAprPct: frame.poolFeeAprPct,
            poolTvlUsd: frame.pool.tvlUsd,
            shareEstimate,
            harvestCostUsd: rotationCosts.harvestCostUsd,
            conversionCostPct: rotationCosts.conversionCostPct,
            positionSizeUsd: candidateSizeUsd,
            timeInRangePct: candidateTimeInRangePct,
          });
          const rotationAprMult = rt.config.normalLaneRotationAprMult ?? 3;
          const worstTarget = {
            positionId: worst.positionId,
            poolAddress: worst.poolAddress,
            feeAprPct: worst.feeAprPct,
            tvlUsd: worst.tvlUsd,
          };
          if (!shouldRotate(candidateNetApr, worstTarget, rotationAprMult)) return null;
          return {
            worst,
            candidateSizeUsd,
            candidateNetApr,
            candidateTimeInRangePct,
            rotationAprMult,
            rotationCosts,
            requiredNetAprPct: worst.feeAprPct * rotationAprMult,
          };
        }

        function maybeRotateForNormalCandidate(
          portfolioFull: boolean,
          proposedSizeUsd: number,
        ): Effect.Effect<void, never> {
          if (
            !portfolioFull ||
            rt.config.normalLaneRotationEnabled !== true ||
            frame.pool.statsSource !== "datapi" ||
            !(frame.poolFeeAprPct > 0)
          ) {
            return Effect.void;
          }
          return Effect.gen(function* () {
            // Rotation is a full replacement decision: vet the candidate with
            // the same final normal-lane gates (expected profit + token risk)
            // before evicting a real position.
            const vetting = yield* normalCandidateRotationVetted(proposedSizeUsd);
            if (!vetting.vetted) return;
            const plan = resolveNormalRotationPlan(
              proposedSizeUsd,
              vetting.candidateTimeInRangePct,
            );
            if (plan === null) return;
            frame.rawDecisions.push({
              action: "EXIT",
              poolAddress: plan.worst.poolAddress,
              positionId: plan.worst.positionId,
              confidence: 1,
              reasoning: taggedExitReason(
                "rotation",
                `normal candidate net ${plan.candidateNetApr.toFixed(0)}% APR >= ${plan.rotationAprMult.toFixed(0)}x held net ${plan.worst.feeAprPct.toFixed(0)}%`,
              ),
            });
            yield* rt.db
              .setMetadata(
                `rotarm:${plan.worst.poolAddress}`,
                JSON.stringify({
                  runner: frame.poolAddress,
                  at: Date.now(),
                  apr: frame.poolFeeAprPct,
                  kind: "normal",
                  requiredNetAprPct: plan.requiredNetAprPct,
                  challengerSizeUsd: plan.candidateSizeUsd,
                  harvestCostUsd: plan.rotationCosts.harvestCostUsd,
                  conversionCostPct: plan.rotationCosts.conversionCostPct,
                  timeInRangePct: plan.candidateTimeInRangePct,
                }),
              )
              .pipe(Effect.catch(() => Effect.void));
          });
        }

        function maybeRotateNormalAtLaneCap(): Effect.Effect<void, never> {
          if (rt.config.normalLaneRotationEnabled !== true) return Effect.void;
          if (rt.trackedPositions.size < rt.effectiveMaxOpenPositions()) return Effect.void;
          const rotationProposedSizeUsd = proposedNormalRotationSizeUsd();
          return maybeRotateForNormalCandidate(true, rotationProposedSizeUsd);
        }

        function maybeRotateNormalOnAllocationRejection(
          allocationReason: string,
          proposedSizeUsd: number,
        ): Effect.Effect<void, never> {
          if (rt.config.normalLaneRotationEnabled !== true) return Effect.void;
          if (!allocationReason.startsWith("Max open positions reached")) return Effect.void;
          const rotationSizeUsd =
            proposedSizeUsd > 0 ? proposedSizeUsd : proposedNormalRotationSizeUsd();
          return maybeRotateForNormalCandidate(true, rotationSizeUsd);
        }

        function checkNormalRangeWidthGate(halfWidthBins: number): Effect.Effect<boolean, never> {
          return Effect.gen(function* () {
            const gate = rangeWidthGateCheck({
              binStep: frame.pool.binStep,
              halfWidthBins,
              minRangeHalfWidthPct: rt.config.minRangeHalfWidthPct,
            });
            if (gate.ok) return false;
            const reason =
              gate.reason ??
              `[range-width] resolved half-width ${halfWidthBins} bins below MIN_RANGE_HALF_WIDTH_PCT ${rt.config.minRangeHalfWidthPct}% — ENTER skipped`;
            logger.info(reason, { pool: frame.poolAddress });
            yield* rt.audit
              .recordDecision({
                timestamp: Date.now(),
                cycleId: frame.cycleId,
                poolAddress: frame.poolAddress,
                action: "ENTER",
                confidence: 0,
                reasoning: reason,
                metrics: frame.metrics,
                riskResult: { approved: false, reason },
                executed: false,
                paperTrading: rt.config.paperTrading,
              })
              .pipe(Effect.catch(() => Effect.void));
            return true;
          });
        }

        function checkNormalLaneCap(): Effect.Effect<boolean, never> {
          return Effect.gen(function* () {
            // Normal-lane sub-cap (AX-I, Lean lane_cap_allows): reserves
            // global slots for launch/fallen-angel/hot lanes. 0 = unlimited.
            const normalLaneCap = rt.config.normalLaneMaxOpenPositions ?? 0;
            if (normalLaneCap <= 0) return false;
            const openNormal = Array.from(rt.trackedPositions.values()).filter(
              (p) => !p.positionMode,
            ).length;
            if (laneCapAllows(openNormal, normalLaneCap)) return false;
            yield* rt.audit
              .recordDecision({
                timestamp: Date.now(),
                cycleId: frame.cycleId,
                poolAddress: frame.poolAddress,
                action: "ENTER",
                confidence: 0,
                reasoning: `[lane-cap] normal lane at cap ${normalLaneCap} (${openNormal} open) — NORMAL_LANE_MAX_OPEN_POSITIONS reached; launch/fallen-angel/hot lanes unaffected`,
                metrics: frame.metrics,
                riskResult: {
                  approved: false,
                  reason: `[lane-cap] normal lane ${openNormal}/${normalLaneCap}`,
                },
                executed: false,
                paperTrading: rt.config.paperTrading,
              })
              .pipe(Effect.catch(() => Effect.void));
            yield* maybeRotateNormalAtLaneCap();
            return true;
          });
        }

        // ── Contended-slot allocation across lanes ─────────────────────
        // A measured high-yield pool is admitted by the launch/runner lane
        // only after its APR print confirms, so there is always a window in
        // which it is a known runner candidate the launch lane cannot size
        // yet. Two rules keep that window from handing the slot to a
        // lower-expectancy candidate (measured defect: a 746.7 % APR pool
        // refused 14/14 as [alloc-gate] 3/3 while the book held three
        // lower-yield normal positions):
        //   defer — the normal lane never admits the runner candidate itself
        //           (it belongs to the launch lane, which sizes it with the
        //           launch posture once confirmed);
        //   hold  — the normal lane never consumes the LAST free slot while a
        //           runner claim is open elsewhere in this cycle's scan set.
        // Both release with the evidence: the claim is seeded from a measured
        // APR at/above the runner floor, cleared when that pool is evaluated,
        // and the whole path is inert unless MARKET_SCAN_RUNNER_ENABLED.
        function resolveClaimInputs() {
          const runnerFloorAprPct =
            rt.config.marketScanRunnerMinFeeApr ?? DEFAULT_RUNNER_MIN_FEE_APR;
          const requiredCycles = rt.config.marketScanRunnerConfirmCycles ?? 2;
          const aprQualified =
            !frame.runnerAprOutlier &&
            isMarketRunnerAprQualified({
              enabled: true,
              admittedPools: rt.runnerAdmittedPoolSet(),
              poolAddress: frame.poolAddress,
              statsSource: frame.pool.statsSource,
              feeAprPct: frame.poolFeeAprPct,
              runnerMinFeeApr: rt.config.marketScanRunnerMinFeeApr,
            });
          const baseClaim = aprQualified
            ? runnerSlotClaimFor({
                poolAddress: frame.poolAddress,
                feeAprPct: frame.poolFeeAprPct,
                measured: true,
                runnerFloorAprPct,
                requiredCycles,
              })
            : null;
          const maxOpenPositions = rt.effectiveMaxOpenPositions();
          const openLaunchPositions = Array.from(rt.trackedPositions.values()).filter(
            (position) => position.positionMode === "launch",
          ).length;
          return {
            runnerFloorAprPct,
            // MARKET_SCAN_RUNNER_CONFIRM_CYCLES satisfied → the launch lane owns
            // this pool this cycle, so the normal lane is never reached for it.
            candidate:
              baseClaim === null
                ? null
                : {
                    ...baseClaim,
                    confirmed: frame.isMarketRunnerCandidate(frame.poolAddress),
                  },
            freeSlots: maxOpenPositions - rt.trackedPositions.size,
            maxOpenPositions,
            launchLaneHasCapacity: openLaunchPositions < (rt.config.launchMaxOpenPositions ?? 3),
          };
        }

        function claimReasoning(
          verdict: Exclude<ReturnType<typeof resolveRunnerSlotClaim>, { kind: "none" }>,
          runnerFloorAprPct: number,
        ): string {
          if (verdict.kind === "defer") {
            return `[runner-defer] normal lane declined — measured fee APR ${verdict.claim.feeAprPct.toFixed(1)}% >= runner floor ${runnerFloorAprPct}%; the launch/runner lane sizes this pool once ${verdict.claim.requiredCycles} consecutive measured prints confirm it`;
          }
          return `[slot-hold] normal lane declined the last free slot (${verdict.freeSlots} free of ${verdict.maxOpenPositions}) — runner lane claim on ${verdict.claim.poolAddress} measured ${verdict.claim.feeAprPct.toFixed(1)}% APR >= floor ${runnerFloorAprPct}%`;
        }

        function checkRunnerSlotClaim(): Effect.Effect<boolean, never> {
          if (rt.config.marketScanRunnerEnabled !== true) return Effect.succeed(false);
          return Effect.gen(function* () {
            const inputs = resolveClaimInputs();
            const verdict = resolveRunnerSlotClaim({
              runnerLaneArmed: true,
              launchLaneHasCapacity: inputs.launchLaneHasCapacity,
              freeSlots: inputs.freeSlots,
              maxOpenPositions: inputs.maxOpenPositions,
              evaluatedPoolAddress: frame.poolAddress,
              candidate: inputs.candidate,
              openClaims: Array.from(rt.runnerSlotClaims.values()),
            });
            if (verdict.kind === "none") return false;
            if (verdict.kind === "defer" && inputs.candidate !== null) {
              // Keep the claim open for the rest of this cycle so later normal
              // candidates do not consume the slot this pool needs.
              rt.runnerSlotClaims.set(frame.poolAddress, inputs.candidate);
            }
            const reasoning = claimReasoning(verdict, inputs.runnerFloorAprPct);
            logger.info(reasoning, { pool: frame.poolAddress });
            yield* rt.audit
              .recordDecision({
                timestamp: Date.now(),
                cycleId: frame.cycleId,
                poolAddress: frame.poolAddress,
                action: "ENTER",
                confidence: 0,
                reasoning,
                metrics: frame.metrics,
                riskResult: { approved: false, reason: reasoning },
                executed: false,
                paperTrading: rt.config.paperTrading,
              })
              .pipe(Effect.catch(() => Effect.void));
            return true;
          });
        }

        // oxlint-disable-next-line complexity -- normal-lane ENTER gate chain + System One consumption persistence.
        return Effect.gen(function* () {
          tpRearmPlan = yield* loadTpRearmPlan();
          if (yield* checkRunnerSlotClaim()) return true;
          if (yield* checkNormalLaneCap()) return true;
          const proposedSizeUsd = proposedNormalEntrySizeUsd();
          // Dust-floor early skip: sizing returned below the entry floor
          // (wallet/TVL shares too small) — name THIS reason instead of
          // letting allocation mislabel it "proposed $0 rounds to zero",
          // and skip its warning-memory upsert (transient wallet state,
          // not a pattern). Audit row only.
          if (proposedSizeUsd < rt.entryFloorUsd()) {
            // Slot-aware sizing returns 0 when the global open-position cap
            // is full; give normal-lane rotation its chance before treating
            // the zero size as a dust-floor skip.
            yield* maybeRotateNormalAtLaneCap();
            yield* rt.audit
              .recordDecision({
                timestamp: Date.now(),
                cycleId: frame.cycleId,
                poolAddress: frame.poolAddress,
                action: "ENTER",
                confidence: 0,
                reasoning: `[entry-size] proposed size $${proposedSizeUsd.toFixed(2)} below $${rt.entryFloorUsd()} floor — wallet/TVL shares cannot fund a dust entry`,
                metrics: frame.metrics,
                riskResult: {
                  approved: false,
                  reason: `[entry-size] proposed $${proposedSizeUsd.toFixed(2)} < floor $${rt.entryFloorUsd()}`,
                },
                executed: false,
                paperTrading: rt.config.paperTrading,
              })
              .pipe(Effect.catch(() => Effect.void));
            return true;
          }

          // F5: per-pool allocation cap — aggregate across the pool's
          // positions so stacked exposure can't dominate the portfolio.
          const allocation = evaluatePerPoolAllocation({
            proposedDepositUsd: proposedSizeUsd,
            portfolioValueUsd: frame.portfolioValueUsd,
            openPositions: frame.openPositions,
            maxPerPoolAllocationPct: rt.config.maxPerPoolAllocationPct,
            maxOpenPositions: rt.effectiveMaxOpenPositions(),
            poolAddress: frame.poolAddress,
            maxPositionsPerPool: rt.config.maxPositionsPerPool,
          });
          if (!allocation.approved) {
            logger.info(`[alloc-gate] Skipping ENTER ${frame.poolAddress} — ${allocation.reason}`);
            yield* rt.memory
              .upsert({
                category: "pattern",
                content: `Allocation gate skipped ENTER on ${frame.poolAddress}: ${allocation.reason}`,
                poolAddress: frame.poolAddress,
              })
              .pipe(Effect.catch(() => Effect.void));
            yield* rt.audit
              .recordDecision({
                timestamp: Date.now(),
                cycleId: frame.cycleId,
                poolAddress: frame.poolAddress,
                action: "ENTER",
                confidence: 0,
                reasoning: `[alloc-gate] ${allocation.reason}`,
                metrics: frame.metrics,
                riskResult: { approved: false, reason: `[alloc-gate] ${allocation.reason}` },
                executed: false,
                paperTrading: rt.config.paperTrading,
              })
              .pipe(Effect.catch(() => Effect.void));
            // Normal-lane slot rotation: only when the block is the global
            // open-position cap (not a same-pool cap/headroom rejection), so
            // a better normal candidate can replace the worst normal
            // incumbent instead of being skipped. The candidate is vetted
            // inside the helper before any EXIT is emitted.
            yield* maybeRotateNormalOnAllocationRejection(allocation.reason, proposedSizeUsd);
            // Idle-redeploy capture: candidate conditions + score passed
            // but allocation has no headroom (typically MAX_OPEN_POSITIONS
            // reached — a slot can free mid-cycle when a LATER pool exits).
            // The redeploy pass does NOT re-run token-risk (pool screening
            // stands as decided in-pool), so the capture-time consult inside
            // captureIdleRedeployCandidate is the sole risk gate for redeploy
            // candidates — it stays. Capture early-returns when
            // IDLE_REDEPLOY_ENABLED is false (default), so alloc-gate skips
            // consult nothing unless redeploy is explicitly enabled.
            yield* captureIdleRedeployCandidate(proposedSizeUsd);
            return true;
          } else {
            // [token-risk] ENTER gate (Wave 18): Jupiter advisory overlay —
            // the FINAL ENTER gate. Runs only AFTER every local predicate and
            // the allocation cap have passed, so an allocation-dead pool (no
            // headroom, or MAX_OPEN_POSITIONS reached) never pays the Jupiter
            // round-trip — when Jupiter is down that was up to a 10s serial
            // timeout per allocation-dead pool per cycle. Blocks entry when
            // either leg carries a hard-risk signal — Jupiter isSus
            // (aggregated RugCheck+Blockaid) or a "low" organic score.
            // Advisory and fail-open: unknown, disabled or failed signals
            // never block entry. Audit-reason precedence: allocation
            // rejections log alloc-gate and consult nothing; token-risk
            // rejections only fire for candidates that survived every local
            // gate. Reuses the per-cycle token-risk cache, so a second
            // consult costs no network call when the screening seam already
            // fetched these mints.
            function checkNormalEnterTokenRisk(): Effect.Effect<boolean, never> {
              return Effect.gen(function* () {
                if (!tokenRiskScreeningEnabled(rt.config)) return false;
                const enterRisk = yield* consultTokenRisksFailOpen(frame.pool, rt.config);
                const riskReasons = [
                  resolveLegRiskReason(enterRisk, frame.pool.tokenX, frame.pool.tokenXSymbol),
                  resolveLegRiskReason(enterRisk, frame.pool.tokenY, frame.pool.tokenYSymbol),
                ].filter((reason): reason is string => reason !== null);
                if (riskReasons.length === 0) return false;
                yield* rt.audit
                  .recordDecision({
                    timestamp: Date.now(),
                    cycleId: frame.cycleId,
                    poolAddress: frame.poolAddress,
                    action: "ENTER",
                    confidence: 0,
                    reasoning: `[token-risk] ${riskReasons.join("; ")} — ENTER blocked`,
                    metrics: frame.metrics,
                    riskResult: {
                      approved: false,
                      reason: `[token-risk] ${riskReasons.join("; ")}`,
                    },
                    executed: false,
                    paperTrading: rt.config.paperTrading,
                  })
                  .pipe(Effect.catch(() => Effect.void));
                return true;
              });
            }
            if (yield* checkNormalEnterTokenRisk()) return true;
            // Resolve the support-range geometry BEFORE expected-profit so
            // that gate prices the range that will actually be submitted
            // (wider/anchored bands dilute fee share and change churn math);
            // null plan keeps the symmetric rangeHalfWidth fallback.
            const supportRangePlan = yield* frame.resolveSupportRangePlanForPool();
            const expectedProfitHalfWidthBins = expectedProfitRangeHalfWidth(
              supportRangePlan,
              frame.rangeHalfWidth,
            );
            if (supportRangePlan !== null) {
              logger.info("[support-range] resolved asymmetric entry range", {
                pool: frame.poolAddress,
                lowerBinId: supportRangePlan.lowerBinId,
                upperBinId: supportRangePlan.upperBinId,
                reason: supportRangePlan.reason,
                targetLowerPct: supportRangePlan.targetLowerPct,
                actualLowerDropPct: supportRangePlan.actualLowerDropPct,
                actualUpperRisePct: supportRangePlan.actualUpperRisePct,
                supportLevel: supportRangePlan.supportLevel,
                supportSource: supportRangePlan.supportSource,
                extendedPeak: supportRangePlan.extendedPeak,
                widthClamped: supportRangePlan.widthClamped,
                allocation: supportRangePlan.allocation,
              });
            }
            // Geometric total-width gate (MIN_RANGE_HALF_WIDTH_PCT): the
            // Meteora 70-bin single-position cap can truncate a requested
            // coverage floor on fine-binStep pools — skip audited instead
            // of silently entering an ultra-tight range.
            if (yield* checkNormalRangeWidthGate(expectedProfitHalfWidthBins)) return true;
            // [expected-profit] normal-lane ENTER must cover a full round
            // trip (entry + exit swaps and txs) over the intended holding
            // period out of STABLE fees — the minimum across Data API
            // fee/TVL windows, so a lone 24h spike never qualifies — after
            // the same churn/IL/harvest costs the runner lane charges.
            // Measured fees only; fail open when unmeasurable so heuristic
            // pools keep their existing gates.
            // A measured zero is rejectable (zero income never covers
            // costs); only unmeasurable fees fail open.
            function checkExpectedProfit(positionSizeUsd: number): Effect.Effect<boolean, never> {
              return Effect.gen(function* () {
                if (!(positionSizeUsd > 0)) return false;
                const dailyFeesUsd = resolveEnterDailyFeesUsd(
                  frame.datapiStats,
                  frame.pool.tvlUsd,
                  frame.pool.statsSource,
                  frame.pool.fees24hUsd,
                );
                if (dailyFeesUsd == null) return false;
                // Intended holding period: no earlier than the first
                // planned reshape (rebalance interval) or economic-exit
                // maturity — whichever is later. Positions are built to
                // hold days; a 4h-minimum hold can never amortize a trip.
                // EXPECTED_PROFIT_HOLDING_MS overrides the proxy with a
                // measured hold for paper A/B calibration: age-free exits
                // (TA/trailing) close positions far earlier than the proxy
                // assumes, and pricing 12h of fees for a 0.9h hold admits
                // pools that mathematically cannot break even.
                const holdingDays =
                  (rt.config.expectedProfitHoldingMs != null &&
                  rt.config.expectedProfitHoldingMs > 0
                    ? rt.config.expectedProfitHoldingMs
                    : Math.max(
                        rt.config.minYieldExitAgeMs ?? 43_200_000,
                        rt.config.minRebalanceIntervalMs ?? 86_400_000,
                      )) / DAY_MS;
                const expectedTimeInRangePct = rt.resolveEmpiricalTimeInRangePct(
                  frame.recentBins,
                  expectedProfitHalfWidthBins,
                );
                const expected = expectedEnterProfitUsd({
                  dailyFeesUsd,
                  positionSizeUsd,
                  poolTvlUsd: frame.pool.tvlUsd,
                  rangeHalfWidthBins: expectedProfitHalfWidthBins,
                  binStep: frame.pool.binStep,
                  volatilityStddev: frame.volatilityStddev,
                  holdingDays,
                  swapCostPct: rt.config.runnerSwapCostPct,
                  harvestCostUsd: rt.config.feeCaptureHarvestCostUsd,
                  conversionCostPct: rt.config.feeCaptureConversionCostPct,
                  txCostUsd: rt.config.harvestTxCostUsdEst,
                  timeInRangePct: expectedTimeInRangePct,
                });
                const derivedMinNetUsd = rt.expectedProfitMinNetUsdFor({
                  sizeUsd: positionSizeUsd,
                  holdingDays,
                });
                const minNetUsd = derivedMinNetUsd.value;
                if (expected == null || expected > minNetUsd) {
                  return false;
                }
                yield* rt.audit
                  .recordDecision({
                    timestamp: Date.now(),
                    cycleId: frame.cycleId,
                    poolAddress: frame.poolAddress,
                    action: "ENTER",
                    confidence: 0,
                    reasoning: `[expected-profit] expected net $${expected.toFixed(2)} <= min $${minNetUsd.toFixed(2)} over ${(holdingDays * 24).toFixed(1)}h holding period (stable fees $${dailyFeesUsd.toFixed(2)}/day, size $${positionSizeUsd.toFixed(0)}) — fees do not cover entry/exit costs`,
                    metrics: frame.metrics,
                    riskResult: {
                      approved: false,
                      reason: `[expected-profit] net $${expected.toFixed(2)} <= min $${minNetUsd.toFixed(2)} over holding period`,
                    },
                    executed: false,
                    paperTrading: rt.config.paperTrading,
                  })
                  .pipe(Effect.catch(() => Effect.void));
                return true;
              });
            }

            // Paper-only SystemOne stress soft gate: halve (never veto) the normal
            // ENTER when stress >= threshold. Expected-profit runs on the
            // FULL size first (profit math must not see a halved size that
            // passes costs the full size would fail); the halve applies
            // after, floored at ENTRY_SIZE_FLOOR_USD. Flag-gated, paper
            // only, normal lane only; fail-open on !ok/null stress. A-tune→
            // B-validate: stress>=0.35 kept PF 3.53 vs base 1.74 (split B).
            // Fresh re-consult when the shadow verdict came from cache: the
            // halve is the ONLY behavioral consumer, so it alone gets
            // today's inputs (a stress crossing inside the TTL window flips
            // the halve exactly as a fresh shadow consult would). Fail-open:
            // a failed re-consult keeps the cached verdict, never blocks.
            const enterSize = yield* resolveNormalEnterSize({
              poolAddress: frame.poolAddress,
              pool: frame.pool,
              metrics: frame.metrics,
              volatilityStddev: frame.volatilityStddev,
              netDriftBins: frame.netDriftBins,
              recentBinCount: frame.recentBins.length,
              fullSizeUsd: allocation.adjustedDepositUsd,
              systemOneConsult: frame.systemOneConsult,
              systemOneJudgments: frame.systemOneJudgments,
              paidConsultAllowed: !systemOneGateNeedsHydration(
                rt.systemOneGateHydration,
                systemOneBreakerStateKeyForConfig(rt.config),
              ),
              paperTrading: rt.config.paperTrading,
              halveEnabled: rt.config.systemOneStressHalveEnabled,
              threshold: rt.config.systemOneStressHalveThreshold ?? 0.35,
              systemOneConfig: rt.config,
              datapiStats: frame.datapiStats,
              oorState: frame.systemOneOorState,
              rangeHalfWidthBins: frame.rangeHalfWidth,
              cooldownActive: frame.systemOneCooldownActive,
              recentPoolLossStreak: frame.systemOneLossStreak ?? undefined,
              exitImpactPct: null,
              onChainFreezeEnabled: frame.systemOneOnChainFreezeEnabled,
              reserveBudget: rt.reserveSystemOneBudget,
              releaseBudgetReservation: rt.discardSystemOneBudgetReservation,
              minSizeUsd: rt.entryFloorUsd(),
              checkExpectedProfit,
            });
            // Only a path that actually attempted a consultation may write
            // breaker metadata; a cache-only sizing pass did no provider I/O.
            if (
              enterSize !== null &&
              (enterSize.consultedFresh || enterSize.failedRefreshJudgments !== null)
            ) {
              yield* rt.persistSystemOneGateStateIfReady();
            }
            if (enterSize === null) return true;
            const systemOneThreshold = rt.config.systemOneStressHalveThreshold ?? 0.35;
            const systemOneCacheKey = frame.systemOneCacheKey;
            if (enterSize.failedRefreshJudgments !== null) {
              yield* persistSystemOneVerdict(
                {
                  db: rt.db,
                  cycleId: frame.cycleId,
                  poolAddress: frame.poolAddress,
                  statsSource: frame.pool.statsSource ?? null,
                  feesMeasured: hasMeasuredFees(frame.metrics),
                  fromCache: false,
                  cacheAgeMs: null,
                  judgments: enterSize.failedRefreshJudgments,
                  halveApplied: false,
                  threshold: systemOneThreshold,
                  cacheKey: systemOneCacheKey,
                },
                rt.config,
              );
            }
            let sizingVerdictId: number | null = null;
            if (enterSize.judgments !== null) {
              if (enterSize.consultedFresh) {
                sizingVerdictId = yield* persistSystemOneVerdict(
                  {
                    db: rt.db,
                    cycleId: frame.cycleId,
                    poolAddress: frame.poolAddress,
                    statsSource: frame.pool.statsSource ?? null,
                    feesMeasured: hasMeasuredFees(frame.metrics),
                    fromCache: false,
                    cacheAgeMs: null,
                    judgments: enterSize.judgments,
                    halveApplied: enterSize.halved,
                    threshold: systemOneThreshold,
                    cacheKey: systemOneCacheKey,
                  },
                  rt.config,
                );
              } else if (frame.systemOneConsult.fromCache) {
                sizingVerdictId = yield* persistSystemOneVerdict(
                  {
                    db: rt.db,
                    cycleId: frame.cycleId,
                    poolAddress: frame.poolAddress,
                    statsSource: frame.pool.statsSource ?? null,
                    feesMeasured: hasMeasuredFees(frame.metrics),
                    fromCache: true,
                    cacheAgeMs: frame.systemOneConsult.cacheAgeMs,
                    judgments: enterSize.judgments,
                    halveApplied: enterSize.halved,
                    threshold: systemOneThreshold,
                  },
                  rt.config,
                );
              } else if (frame.systemOneConsult.verdictId !== null) {
                const consumed = yield* stampSystemOneVerdictConsumption({
                  db: rt.db,
                  verdictId: frame.systemOneConsult.verdictId,
                  halveApplied: enterSize.halved,
                  stressScore: enterSize.judgments?.regimeStressNoul ?? null,
                  threshold: systemOneThreshold,
                });
                // Link only a row whose consumption fields actually landed;
                // an unconfirmed update must not produce a linked row that
                // reports halve_applied=false. ENTER itself stays fail-open.
                sizingVerdictId = consumed ? frame.systemOneConsult.verdictId : null;
              }
            }
            frame.systemOneSizingVerdictIdForEnter = sizingVerdictId;
            const positionSizeUsd = enterSize.positionSizeUsd;
            // Halved sizes carry the [systemone-stress-halve] reasoning tag below —
            // no separate log branch (keeps the generator under the
            // complexity gate; the audit record is the observability).
            // Normal-lane take-profit (winrate fix): when enabled, every
            // normal ENTER carries a single-rung TP ladder at
            // TAKE_PROFIT_PCT above entry; the invalidation leg uses the
            // existing trailing-stop pct (the normal lane's downside rule).
            const tpLadder = resolveNormalEnterTpLadder(
              frame.pool.currentPrice,
              rt.config.takeProfitEnabled,
              rt.config.takeProfitPct,
              rt.config.trailingStopPct,
            );
            pushNormalEnterDecision({
              positionSizeUsd,
              halved: enterSize.halved,
              stress: enterSize.stress,
              tpLadder,
              supportRangePlan,
            });
            // Idle-redeploy capture: the pool passed every in-slot gate
            // (conditions, score, allocation, token-risk), so it is a
            // fully-vetted candidate whether or not this ENTER executes
            // — a second position on the same pool (Wave 10) or a
            // risk-tail rejection both leave idle capital deployable.
            yield* captureIdleRedeployCandidate(positionSizeUsd);
          }
          return true;
        });
      }

      function evaluateLaunchEnter(
        enterGateRejected: boolean,
        isLaunchPool: boolean,
        openLaunchPositions: number,
        launchMaxOpenPositions: number,
      ): Effect.Effect<boolean, never> {
        if (enterGateRejected) return Effect.succeed(true);
        return Effect.gen(function* () {
          const gatesRejected = yield* checkLaunchGates(
            isLaunchPool,
            openLaunchPositions,
            launchMaxOpenPositions,
          );
          if (gatesRejected) return true;
          if (!isLaunchPool) return false;
          return yield* dispatchLaunchEnter();
        });
      }

      const openLaunchPositions = Array.from(rt.trackedPositions.values()).filter(
        (p) => p.positionMode === "launch",
      ).length;
      const launchMaxOpenPositions = rt.config.launchMaxOpenPositions ?? 3;
      const isLaunchPool =
        (rt.config.launchScanEnabled === true &&
          rt.config.launchExecutionEnabled === true &&
          rt.launchScanPools.has(frame.poolAddress)) ||
        frame.isMarketRunner(frame.poolAddress);
      frame.enterGateRejected = yield* evaluateLaunchEnter(
        frame.enterGateRejected,
        isLaunchPool,
        openLaunchPositions,
        launchMaxOpenPositions,
      );

      frame.enterGateRejected = yield* evaluateNormalEnter(frame.enterGateRejected);
    }
  });
}
