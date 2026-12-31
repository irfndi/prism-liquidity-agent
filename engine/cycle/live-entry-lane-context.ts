/**
 * ENTER-slot dispatch across fallen-angel, launch/runner, hot-window,
 * copy-trading, support-range and normal lanes extracted from program.ts.
 */

import { resolveEntrySizeActiveBinDepthFraction } from "../entry-sizing.js";
import { activeDepthCapUsdKernel } from "../blood-policy-gates.js";
import { resolveLpEntrySizingCaps } from "../lp-position-sizing.js";
import { isStableOrSol } from "../market-gate.js";
import { resolveActiveBandDepthUsd } from "./active-band-depth.js";
import { belowEnterMinTicketEffect } from "./entry-min-ticket.js";
import { failOpenPromise } from "../promise-seam.js";
import {
  consultTokenRisks,
  type TokenRiskConfigLike,
  type TokenRiskSignal,
} from "../token-risk-service.js";
import { logger } from "./cycle-support.js";
import * as Effect from "effect/Effect";
import type { LivePoolFrame } from "./live-pool-types.js";
import type { LiveProgramRuntime } from "./live-program-types.js";
import { capitalPolicyFor } from "./runtime-capital.js";

/**
 * Token-risk consult for the ENTER gates that fails OPEN on transport failure.
 *
 * The overlay is advisory: "unknown/disabled/failed signals never block" is the
 * documented contract, so a failed consult must yield an empty signal map
 * rather than a rejection. `Effect.promise` types its error as `never` and
 * turns a rejection into a defect that no `Effect.catch` can see, so the seam
 * goes through `Effect.tryPromise` and the failure is handled here.
 */
export function consultTokenRisksFailOpen(
  pool: { readonly address: string; readonly tokenX: string; readonly tokenY: string },
  config: TokenRiskConfigLike & { readonly stablecoinMints?: ReadonlySet<string> | undefined },
): Effect.Effect<ReadonlyMap<string, TokenRiskSignal>, never> {
  const stablecoins = config.stablecoinMints ?? new Set<string>();
  const queryMints = [pool.tokenX, pool.tokenY].filter((mint) => !isStableOrSol(mint, stablecoins));
  if (queryMints.length === 0) {
    return Effect.succeed(new Map<string, TokenRiskSignal>());
  }
  return Effect.tryPromise(() => consultTokenRisks(queryMints, config)).pipe(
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
export function capitalTicketCeilingUsd(rt: LiveProgramRuntime, equityUsd: number): number {
  return capitalPolicyFor(rt, equityUsd).ticketUsd ?? Number.POSITIVE_INFINITY;
}

export interface NormalRotationPlan {
  readonly worst: {
    readonly positionId: string;
    readonly poolAddress: string;
    readonly feeAprPct: number;
    readonly tvlUsd: number;
  };
  readonly candidateSizeUsd: number;
  readonly candidateNetApr: number;
  readonly candidateTimeInRangePct: number;
  readonly candidateShareEstimate: number;
  readonly rotationAprMult: number;
  readonly rotationCosts: {
    readonly harvestCostUsd: number;
    readonly conversionCostPct: number;
    readonly minAgeMs: number;
  };
  readonly requiredNetAprPct: number;
}

interface ActiveDepthCappedSize {
  readonly sizeUsd: number;
  readonly tag: string;
}

/** Apply the measured active-band depth share cap to a launch/runner ticket. */
export function capLaunchSizeToActiveDepth(args: {
  readonly rawSizeUsd: number;
  readonly depthCapUsd: number | null;
}): ActiveDepthCappedSize {
  const capUsd = args.depthCapUsd;
  if (capUsd === null || !(capUsd < args.rawSizeUsd)) {
    return { sizeUsd: args.rawSizeUsd, tag: "" };
  }
  return { sizeUsd: capUsd, tag: " [active-depth]" };
}

/** Runner rotation requires a positive, depth-capped challenger clearing the min ticket. */
export function runnerRotationSizeAllowed(
  rt: LiveProgramRuntime,
  frame: LivePoolFrame,
  runnerSizeUsd: number,
): Effect.Effect<boolean> {
  if (!(runnerSizeUsd > 0)) return Effect.succeed(false);
  return Effect.gen(function* () {
    if (!(yield* belowEnterMinTicketEffect(rt, frame, runnerSizeUsd))) return true;
    logger.info(
      "[rotation] runner rotation withheld — depth-capped challenger below effective min ticket",
      { pool: frame.poolAddress, challengerSizeUsd: runnerSizeUsd },
    );
    return false;
  });
}

/** Per-pool ENTER-lane measurement context: sizing caps and the active-band depth ceiling. */
export interface EnterLaneContext {
  readonly entrySizeActiveBinDepthFraction: number;
  readonly lpSizingCaps: ReturnType<typeof resolveLpEntrySizingCaps>;
  readonly activeBandDepthUsd: number | null;
  readonly depthCapUsd: number | null;
}

export function resolveEnterLaneContext(
  rt: LiveProgramRuntime,
  frame: LivePoolFrame,
): Effect.Effect<EnterLaneContext, never> {
  return Effect.gen(function* () {
    const entrySizeActiveBinDepthFraction = resolveEntrySizeActiveBinDepthFraction(
      rt.config.entrySizeActiveBinDepthFraction,
    );
    // LP Upgrade 3 opt-in ceilings: both are null at the shipped defaults
    // (risk 0 / Kelly off), so sizing stays byte-identical unless enabled.
    const lpSizingCaps = resolveLpEntrySizingCaps({
      config: rt.config,
      equityUsd: frame.portfolioValueUsd,
      kellyInputs: frame.cycle.kellySizeInputs ?? null,
    });
    // Measured once per pool-cycle (null when bins/prices/decimals unknown).
    const activeBandDepthUsd =
      entrySizeActiveBinDepthFraction > 0
        ? yield* resolveActiveBandDepthUsd(rt, frame, frame.rangeHalfWidth)
        : null;
    const depthCapUsd =
      activeBandDepthUsd !== null && entrySizeActiveBinDepthFraction > 0
        ? yield* failOpenPromise(
            "cycle.active-depth-cap-blood",
            () => activeDepthCapUsdKernel(activeBandDepthUsd, entrySizeActiveBinDepthFraction),
            () => null,
          )
        : null;
    return {
      entrySizeActiveBinDepthFraction,
      lpSizingCaps,
      activeBandDepthUsd,
      depthCapUsd,
    };
  });
}
