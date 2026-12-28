/**
 * Opt-in normal-lane below-spot one-sided BidAsk entry planner (pure helpers).
 *
 * The integer plan math is Blood primary (`normal-bidask` kernel family,
 * dispatched from `engine/blood-normal-bidask-kernels.ts`); this module keeps
 * the opt-in switch, the SOL quote guard and the audit/reasoning suffix. The
 * float dip-offset projection stays TypeScript inside the kernel wrapper.
 */
import { SOL_MINT } from "./constants.js";
import type { BelowSpotBidAskPlan } from "./types.js";

const NORMAL_BELOW_SPOT_BIDASK_ENV = "NORMAL_ENTRY_BELOW_SPOT_BIDASK_ENABLED";

/** Read the opt-in switch from an explicit env map (never cached). */
export function normalBelowSpotBidAskEnabled(
  env: Readonly<Record<string, string | undefined>> = process.env,
): boolean {
  return env[NORMAL_BELOW_SPOT_BIDASK_ENV] === "true";
}

/** True only for the SOL quote leg: the lane never deploys a USDC/etc bid. */
export function isNormalBidAskSolQuote(tokenY: string | null | undefined): boolean {
  return tokenY === SOL_MINT;
}

/** Audit/reasoning suffix naming the deliberate below-spot BidAsk band. */
export function normalBelowSpotBidAskReasonSuffix(plan: BelowSpotBidAskPlan): string {
  return ` [below-spot-bidask:y lower=${plan.lowerBinId} upper=${plan.upperBinId} band=${plan.bandBins}bins dip=${plan.dipOffsetBins}bins]`;
}
