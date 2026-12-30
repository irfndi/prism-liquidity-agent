/**
 * Blood-primary capital-exit decisions for the live risk and exit paths.
 *
 * The `capital` family (position stop-loss F2 + equity trailing drawdown F3)
 * dispatches through the shared primary entry batch regardless of the opt-in
 * worker/shadow flags. Failure policy per gate:
 *  - stop-loss risk gate: fail CLOSED (a worker-absent gate treats the
 *    position as breached so the protective HOLD/REBALANCE rejection still
 *    fires);
 *  - trailing-drawdown EXIT: fail SAFE (never liquidate a position without a
 *    kernel verdict; the breach counter is left untouched).
 */
import * as Effect from "effect/Effect";
import {
  capitalExitRequest,
  runBloodEntryBatch,
  type BloodEntryBatchDeps,
} from "../blood-entry-kernels.js";
import { failOpenPromise } from "../promise-seam.js";
import { createLogger } from "../logger.js";
import { stopLossGateTarget } from "../risk-service.js";
import type { AgentDecision } from "../types.js";
import type { RiskContext } from "../services.js";
import type { RiskCapitalExitOverrides } from "../contracts/strategy-and-risk.js";
import {
  evaluateTrailingStopExit,
  trailingDrawdownGuardInput,
  type TrailingExitGateVerdict,
} from "./decide-pool.js";
import type { QuantizedPoolContext } from "./quantized-pool-context.js";
import {
  nextTrailingBreachCountKernel,
  trailingConfirmFiresKernel,
} from "./decide-guards-kernels.js";

const logger = createLogger("CapitalExitKernels");

/** Dispatch the Blood `capital` stop-loss verdict for a HOLD/REBALANCE risk
 *  gate. Worker unavailable / out-of-domain legs fail closed (breached). */
export function resolveStopLossOverride(
  stopLossPct: number,
  decision: AgentDecision,
  ctx: RiskContext,
  deps: BloodEntryBatchDeps = {},
): Effect.Effect<Pick<RiskCapitalExitOverrides, "stopLossBreached">> {
  const pos = stopLossGateTarget(decision, ctx);
  if (pos === null) return Effect.succeed({ stopLossBreached: false });
  const request = capitalExitRequest(
    "stop-loss",
    [
      {
        name: "stop-loss",
        currentValueUsd: pos.currentValueUsd,
        depositedUsd: pos.depositedUsd,
        highestValueUsd: null,
        stopLossPct,
        trailingStopPct: 0,
      },
    ],
    { unavailableStopFires: true, unavailableTrailingFires: false },
  );
  return failOpenPromise(
    "cycle.stop-loss-blood",
    () => runBloodEntryBatch([request], { ...deps, pool: decision.poolAddress }),
    () => null,
  ).pipe(
    Effect.map((batch) => {
      const decisionRow = batch === null ? undefined : request.read(batch)["stop-loss"];
      const breached = decisionRow?.stopFires ?? true;
      if (batch === null) {
        logger.warn("Blood capital stop-loss kernel unavailable — failing closed");
      }
      return { stopLossBreached: breached };
    }),
  );
}

/** Trailing-drawdown EXIT verdict with the Blood `capital` kernel as the
 *  primary breach decision. Worker unavailable fails SAFE (no EXIT). */
export function evaluateLiveTrailingStopExit(
  context: QuantizedPoolContext,
  poolAddress: string,
  deps: BloodEntryBatchDeps = {},
): Effect.Effect<TrailingExitGateVerdict> {
  const input = trailingDrawdownGuardInput(context);
  const position = context.position;
  const previous = position?.trailingBreachCount ?? 0;
  const noTrailing = {
    breached: false,
    breachCount: 0,
    confirmFires: false,
  } as const;
  if (input === null) {
    return Effect.succeed(evaluateTrailingStopExit(context, noTrailing));
  }
  const request = capitalExitRequest(
    "trailing-drawdown",
    [
      {
        name: "trailing-drawdown",
        currentValueUsd: input.currentValueUsd,
        depositedUsd: input.depositedUsd,
        highestValueUsd: input.highestValueUsd,
        stopLossPct: 0,
        trailingStopPct: input.trailingStopPct,
      },
    ],
    { unavailableStopFires: true, unavailableTrailingFires: false },
  );
  return failOpenPromise(
    "cycle.trailing-drawdown-blood",
    () => runBloodEntryBatch([request], { ...deps, pool: poolAddress }),
    () => null,
  ).pipe(
    Effect.flatMap((batch) => {
      if (batch === null) {
        logger.warn("Blood capital trailing-drawdown kernel unavailable — failing safe");
        return Effect.succeed(evaluateTrailingStopExit(context, noTrailing));
      }
      const decisionRow = request.read(batch)["trailing-drawdown"];
      const breached = decisionRow?.trailingFires ?? false;
      const isLaunch = position?.positionMode === "launch";
      return failOpenPromise(
        "cycle.trailing-breach-count-blood",
        () =>
          nextTrailingBreachCountKernel(
            {
              isLaunch,
              breached,
              previous,
            },
            { worker: deps.worker, env: deps.env, pool: poolAddress },
          ),
        () => null,
      ).pipe(
        Effect.flatMap((breachCount) => {
          if (breachCount === null) {
            return Effect.succeed(
              evaluateTrailingStopExit(context, {
                breached: false,
                breachCount: breached ? previous : 0,
                confirmFires: false,
              }),
            );
          }
          return failOpenPromise(
            "cycle.trailing-confirm-blood",
            () =>
              trailingConfirmFiresKernel(
                {
                  isLaunch,
                  breached,
                  breachCount,
                  requiredCycles: context.policy.trailingStopConfirmCycles,
                },
                { worker: deps.worker, env: deps.env, pool: poolAddress },
              ),
            () => null,
          ).pipe(
            Effect.map((confirmFires) =>
              evaluateTrailingStopExit(context, {
                breached,
                breachCount,
                confirmFires: confirmFires === true,
              }),
            ),
          );
        }),
      );
    }),
  );
}
