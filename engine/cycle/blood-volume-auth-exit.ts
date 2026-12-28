import * as Effect from "effect/Effect";
import { runBloodEntryBatch, volumeAuthRequest } from "../blood-entry-kernels.js";
import { failOpenPromise } from "../promise-seam.js";
import { evaluateVolumeAuthExit, type ExitGateVerdict } from "./decide-pool.js";
import type { QuantizedPoolContext } from "./quantized-pool-context.js";

/**
 * Blood-primary [volume-authenticity] EXIT verdict. The `volume-auth` kernel
 * fails closed for ENTER gates but fails SAFE here: with the worker/binary
 * unavailable or the row unmeasured, `fires` is false so a missing kernel can
 * never liquidate a position.
 */
export function evaluateLiveVolumeAuthExit(
  context: QuantizedPoolContext,
  poolAddress: string,
): Effect.Effect<ExitGateVerdict> {
  const { pool, policy } = context;
  if (
    context.position === null ||
    !pool.known.volumeMeasured ||
    pool.volumeAuthMilli === null ||
    policy.volumeAuthThresholdMilli === null
  ) {
    return Effect.succeed(evaluateVolumeAuthExit(context, { fires: false }));
  }
  const request = volumeAuthRequest(
    "volume-auth-exit",
    [
      {
        name: "exit",
        measured: true,
        authMilli: pool.volumeAuthMilli,
        floorMilli: policy.volumeAuthThresholdMilli,
      },
    ],
    { unavailableFires: false },
  );
  return failOpenPromise(
    "cycle.volume-auth-exit-blood",
    () => runBloodEntryBatch([request], { pool: poolAddress }),
    () => null,
  ).pipe(
    Effect.map((batch) => {
      const decision = batch === null ? { fires: false } : request.read(batch)["exit"];
      return evaluateVolumeAuthExit(context, decision ?? { fires: false });
    }),
  );
}
