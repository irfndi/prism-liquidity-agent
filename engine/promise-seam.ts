import * as Effect from "effect/Effect";
import { PromiseSeamError } from "./errors.js";
import { createLogger } from "./logger.js";

const logger = createLogger("promise-seam");

/**
 * Run a promise-returning seam inside an Effect with the rejection on the
 * TYPED error channel, failing open instead of dying.
 *
 * `Effect.promise` types its error `never`, so a rejection becomes a fiber
 * DEFECT: no `Effect.catch` can observe it. A defect escaping a per-cycle seam
 * reaches `run-engine.ts`'s top-level cause handler (`flushAndExit(1)`), and a
 * defect inside a detached fiber reaches the `unhandledRejection` handler,
 * which exits the same way — so one seam ends the daemon instead of failing the
 * pool it was evaluating.
 *
 * The HTTP client modules behind these seams document "never throws", but a
 * declared `never` cannot enforce it: one removed inner `.catch` silently turns
 * the seam into a process exit. `Effect.tryPromise` puts the rejection in the
 * error channel as a `PromiseSeamError`, so this handler always runs and the
 * documented fail-open policy is what actually executes.
 *
 * `seam` is the log label (module + operation), `failOpen` builds the value the
 * caller's contract already promises on failure.
 */
export function failOpenPromise<A>(
  seam: string,
  attempt: () => Promise<A>,
  failOpen: () => A,
): Effect.Effect<A> {
  return Effect.tryPromise({
    try: attempt,
    catch: (cause: unknown) =>
      new PromiseSeamError({
        message: cause instanceof Error ? cause.message : String(cause),
        seam,
        cause,
      }),
  }).pipe(
    Effect.catch((failure) =>
      Effect.sync(() => {
        logger.warn(`${seam} rejected — failing open`, { error: failure.message });
        return failOpen();
      }),
    ),
  );
}
