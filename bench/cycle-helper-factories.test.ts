// oxlint-disable anti-slop/no-chained-type-assertions, anti-slop/require-safety-comment-for-type-assertion -- test-side synthetic runtime/frame stubs: the factories read only the config fields each case supplies.
/**
 * Typed value-out factories for the per-pool cycle helper bundles
 * (issue #889 slice 4). Each former install*Helpers(rt, frame) mutator now
 * returns a `Pick<LivePoolFrame, …>` that live-evaluate-pool.ts Object.assigns
 * onto the frame; the factory itself must not mutate the frame and must
 * expose exactly the helper set the frame contract expects.
 */
import { describe, it, expect } from "vitest";
import * as Effect from "effect/Effect";
import { createDecisionRiskHelpers } from "../engine/cycle/live-decision-risk.js";
import { createExitEvaluationHelpers } from "../engine/cycle/live-exit-evaluation.js";
import { createRebalanceEvaluationHelpers } from "../engine/cycle/live-rebalance-evaluation.js";
import type { LivePoolFrame } from "../engine/cycle/live-pool-types.js";
import type { LiveProgramRuntime } from "../engine/cycle/live-program-types.js";
import type { PositionRecord } from "../engine/db-service.js";

const RISK_KEYS = [
  "resolveQueuedProposal",
  "applyDecisionProposal",
  "checkSupervisedHold",
  "applyCopySignalBoostStep",
  "evaluateDecisionRisk",
  "prepareEnterExecution",
] as const;

const EXIT_KEYS = [
  "computePositionHodlUsd",
  "computeIlDominance",
  "evaluateFallenAngelExit",
  "evaluateTpTargetExit",
  "measureLaunchFees1h",
  "describeLaunchExitReason",
  "evaluateLaunchTpExit",
  "launchExitEvaluation",
  "evaluateLaunchExit",
  "sizeScaleInTopUp",
  "emitScaleInDecision",
  "maybeScaleInRunner",
  "conf1PositionExit",
  "maybePositionLossCapExit",
  "checkDeterministicExits",
  "checkVolumeAuthExit",
  "economicExitMature",
  "checkFeeDecayExit",
  "checkFeeDeathExit",
  "checkFeeIlExit",
  "checkYieldRegressionExit",
  "checkTrailingTpExit",
  "checkTrailingStopExit",
  "maybeScaleInRunnerForDecision",
  "firstEconomicExit",
  "decidePositionExit",
  "alertW15Signals",
  "evaluateLaunchLifecycleForPosition",
  "resolvePoolStateExitContext",
  "runPhase1ExitEvaluation",
  "pushHotBidSovereignExits",
] as const;

const REBALANCE_KEYS = [
  "evaluateRunnerNetBleed",
  "volatilitySignalVerified",
  "volatilityExitEligible",
  "volatilityExitDecision",
  "decidePhase2Exit",
  "runPhase2Rebalance",
  "decidePhase2Hold",
  "paperNeverInRangeSinceEntry",
  "paperInRangeObservedFromSnapshots",
  "paperSolBidFilled",
  "proveLiveUnfilledForChase",
  "chaseRunnerEligible",
  "researchChaseBlockedByFill",
  "maybeChaseUpRunner",
  "runnerRelistEligible",
  "maybeRelistRunner",
  "maybeRedistributePosition",
  "phase2RebalanceDue",
  "maybeRunnerReposition",
  "maybeRunnerRepositionUnlessStale",
  "bidaskFlipHalfWidth",
  "buildBidaskFlipFacts",
  "bidaskFlipDecision",
  "maybeBidaskFlip",
  "maybeRunnerRepositionOrFlip",
  "bonusStageForPosition",
  "bonusStageHoldDecision",
  "maybePhase2GenericRebalance",
  "decidePhase2Position",
  "runPhase2Evaluation",
  "pushDefaultHold",
] as const;

function minimalRuntime(config: Partial<LiveProgramRuntime["config"]>): LiveProgramRuntime {
  return { config } as unknown as LiveProgramRuntime;
}

describe("cycle helper factories (#889 slice 4)", () => {
  it("createDecisionRiskHelpers exposes the exact helper set without mutating the frame", () => {
    const frame = {} as LivePoolFrame;
    const helpers = createDecisionRiskHelpers(
      minimalRuntime({ agentProposalMode: "autonomous" }),
      frame,
    );
    expect(Object.keys(helpers).sort()).toEqual([...RISK_KEYS].sort());
    for (const value of Object.values(helpers)) expect(value).toBeTypeOf("function");
    expect(Object.keys(frame)).toEqual([]);
  });

  it("createExitEvaluationHelpers exposes the exact helper set without mutating the frame", () => {
    const frame = {} as LivePoolFrame;
    const helpers = createExitEvaluationHelpers(minimalRuntime({}), frame);
    expect(Object.keys(helpers).sort()).toEqual([...EXIT_KEYS].sort());
    for (const value of Object.values(helpers)) expect(value).toBeTypeOf("function");
    expect(Object.keys(frame)).toEqual([]);
  });

  it("createRebalanceEvaluationHelpers exposes the exact helper set without mutating the frame", () => {
    const frame = {} as LivePoolFrame;
    const helpers = createRebalanceEvaluationHelpers(minimalRuntime({}), frame);
    expect(Object.keys(helpers).sort()).toEqual([...REBALANCE_KEYS].sort());
    for (const value of Object.values(helpers)) expect(value).toBeTypeOf("function");
    expect(Object.keys(frame)).toEqual([]);
  });

  it("Object.assign attaches the risk helpers and resolveQueuedProposal returns null outside supervised mode", async () => {
    const frame = {} as LivePoolFrame;
    Object.assign(
      frame,
      createDecisionRiskHelpers(minimalRuntime({ agentProposalMode: "autonomous" }), frame),
    );
    const proposal = await Effect.runPromise(frame.resolveQueuedProposal(Date.now()));
    expect(proposal).toBeNull();
    expect(frame.resolveQueuedProposal).toBeTypeOf("function");
  });

  it("Object.assign attaches the exit helpers and computeIlDominance skips a blind mark", () => {
    const frame = { isStaleRead: () => false } as unknown as LivePoolFrame;
    Object.assign(frame, createExitEvaluationHelpers(minimalRuntime({}), frame));
    const pos = { valueMarkKnown: false, positionId: "pos-1" } as unknown as PositionRecord;
    expect(frame.computeIlDominance(pos)).toBeNull();
  });

  it("Object.assign attaches the rebalance helpers and bidaskFlipHalfWidth resolves its width", () => {
    const frame = { rangeHalfWidth: 12 } as unknown as LivePoolFrame;
    Object.assign(
      frame,
      createRebalanceEvaluationHelpers(
        minimalRuntime({ maxRebalanceRangeBins: 200, bidaskFlipHalfWidthBins: 0 }),
        frame,
      ),
    );
    expect(frame.bidaskFlipHalfWidth()).toBe(12);

    const configuredFrame = { rangeHalfWidth: 12 } as unknown as LivePoolFrame;
    Object.assign(
      configuredFrame,
      createRebalanceEvaluationHelpers(
        minimalRuntime({ maxRebalanceRangeBins: 200, bidaskFlipHalfWidthBins: 4 }),
        configuredFrame,
      ),
    );
    expect(configuredFrame.bidaskFlipHalfWidth()).toBe(4);
  });
});
