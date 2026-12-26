// oxlint-disable anti-slop/no-chained-type-assertions, anti-slop/require-safety-comment-for-type-assertion, anti-slop/no-unsafe-dictionary-type, anti-slop/no-runtime-typeof, anti-slop/no-unknown-returns -- this module reflects over an arbitrary service object to wrap its methods; a service API's members are only discoverable at runtime, so the member table and the wrapper cast are the mechanism, not a shortcut past a type.
/**
 * The replay boundary: one wrapper that both RECORDS a cycle's external inputs
 * and REPLAYS them.
 *
 * Every external dependency of the scan loop (chain adapter, Data API,
 * GeckoTerminal, DexScreener, the venue market clients, entry prep, revenue
 * config) is a plain object of methods returning Effects. Wrapping that object
 * is therefore the narrowest seam that captures "everything the cycle asked the
 * outside world and everything the outside world answered" without modelling
 * each provider's payload shape — and it is the same seam in both directions,
 * so a replayed cycle runs the identical production code path with substituted
 * leaves rather than a copied decision chain.
 *
 * Capture and replay are keyed by (service, method, canonical arguments), so
 * call order only matters between identically-shaped calls.
 */
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import { createLogger } from "../logger.js";
import { captureErrorFields, rebuildDomainError } from "./errors.js";
import {
  argsKey,
  decodeCaptured,
  encodeCaptured,
  type BoundaryRecording,
  type DecodedValue,
  type RecordedCall,
  type RecordedOutcome,
} from "./cycle-fixture.js";

const log = createLogger("replay-boundary");

/** Mutable shape the recorder writes into. */
type MutableRecording = Record<string, Record<string, RecordedCall[]>>;

export interface BoundarySink {
  readonly recording: MutableRecording;
  /**
   * Method names that must never execute while recording. A paper capture has
   * no business touching the chain, so an execution call reaching the live
   * adapter (the `paperModeExitLive` hybrid) is a hard error, not a recording.
   */
  readonly forbidden?: ReadonlyArray<string>;
}

/** A call the replay could not answer from the recording. */
export interface BoundaryMiss {
  readonly service: string;
  readonly method: string;
  readonly argsKey: string;
  readonly args: string;
}

function pushCall(sink: BoundarySink, service: string, method: string, call: RecordedCall): void {
  const byMethod = (sink.recording[service] ??= {});
  (byMethod[method] ??= []).push(call);
}

/** The failure's message, without the cause-formatting Cause.pretty adds. */
function failureMessage(cause: Cause.Cause<unknown>): string {
  const failure = cause.reasons.find((reason) => reason._tag === "Fail");
  if (failure !== undefined) {
    const error = (failure as { error?: unknown }).error;
    if (error instanceof Error) return error.message;
    if (typeof error === "string") return error;
  }
  return Cause.pretty(cause);
}

/** The recorded failure text (always a string the recorder wrote). */
function errorText(value: DecodedValue): string {
  return typeof value === "string" ? value : JSON.stringify(value);
}

function causeIsDefect(cause: Cause.Cause<unknown>): boolean {
  return cause.reasons.some((reason) => reason._tag === "Die");
}

/** The failure's own identity, so a replay can rebuild a recognised error. */
interface ErrorIdentity {
  readonly errorName?: string;
  readonly errorTag?: string;
}

interface MutableIdentity {
  errorName?: string;
  errorTag?: string;
}

/** The failing value itself, so its fields can be recorded. */
function failureValue(cause: Cause.Cause<unknown>): unknown {
  const failure = cause.reasons.find((reason) => reason._tag === "Fail");
  return failure === undefined ? undefined : (failure as { error?: unknown }).error;
}

function errorIdentity(cause: Cause.Cause<unknown>): ErrorIdentity {
  const failure = cause.reasons.find((reason) => reason._tag === "Fail");
  const value = failure === undefined ? undefined : (failure as { error?: unknown }).error;
  if (value === null || typeof value !== "object") return {};
  const name = (value as { name?: unknown }).name;
  const tag = (value as { _tag?: unknown })._tag;
  const identity: MutableIdentity = {};
  if (typeof name === "string") identity.errorName = name;
  if (typeof tag === "string") identity.errorTag = tag;
  return identity;
}

/**
 * Wrap `target` so every call is recorded into `sink` and passed through
 * unchanged (same success value, same failure reason, same defect).
 */
export function recordingBoundary<T extends object>(
  service: string,
  target: T,
  sink: BoundarySink,
): T {
  const source = target as unknown as Record<string, unknown>;
  const wrapped: Record<string, unknown> = {};
  for (const method of Object.keys(source)) {
    const member = source[method];
    if (typeof member !== "function") continue;
    // SAFETY: the typeof guard above established a callable member.
    const fn = member as (...args: ReadonlyArray<unknown>) => unknown;
    wrapped[method] = (...args: ReadonlyArray<unknown>) => {
      if (sink.forbidden?.includes(method) === true) {
        const message = `capture refused: ${service}.${method} would reach the live path during a paper capture`;
        log.error(message);
        return Effect.die(new Error(message));
      }
      const argsKeyValue = argsKey([...args]);
      const argsCanonical = JSON.stringify(encodeCaptured([...args]));
      const result: unknown = fn.apply(target, [...args]);
      if (!Effect.isEffect(result)) {
        pushCall(sink, service, method, {
          argsKey: argsKeyValue,
          args: argsCanonical,
          outcome: { kind: "ok", sync: true, value: encodeCaptured(result) },
        });
        return result;
      }
      // The service runs inside the layer that resolved it, so the wrapped
      // effect carries no residual requirement channel; the observer below
      // forwards its exit unchanged in both directions.
      // oxlint-disable-next-line effecttsgo/unsafe-effect-type-assertion, effecttsgo/any-unknown-in-error-context -- observation seam: the channels belong to the wrapped service contract and are forwarded unchanged.
      const effect = result as Effect.Effect<unknown, unknown, never>;
      // oxlint-disable-next-line effecttsgo/any-unknown-in-error-context -- same seam: the error channel is the service's, returned as received.
      return effect.pipe(
        Effect.tap((value) =>
          Effect.sync(() => {
            pushCall(sink, service, method, {
              argsKey: argsKeyValue,
              args: argsCanonical,
              outcome: { kind: "ok", value: encodeCaptured(value) },
            });
          }),
        ),
        Effect.tapCause((cause) =>
          Effect.sync(() => {
            const identity = errorIdentity(cause);
            const outcome: RecordedOutcome = {
              kind: "fail",
              value: failureMessage(cause),
              ...identity,
            };
            const fields = captureErrorFields(failureValue(cause));
            const recorded: RecordedOutcome =
              fields === undefined ? outcome : { ...outcome, fields };
            pushCall(sink, service, method, {
              argsKey: argsKeyValue,
              args: argsCanonical,
              outcome: causeIsDefect(cause) ? { ...recorded, defect: true } : recorded,
            });
          }),
        ),
      );
    };
  }
  return wrapped as T;
}

/**
 * Rebuild a recorded failure as the class its handlers branch on: an
 * `instanceof BlacklistError` check (fail closed) or a `partialPreparation`
 * read must see the same value in replay as in capture.
 */
function rebuildError(outcome: RecordedOutcome, message: string): Error {
  return rebuildDomainError(outcome, message, decodeCaptured);
}

/**
 * Build the substitute for `service` out of a recording. A call with no
 * matching recorded entry is a hard replay miss: it is reported through
 * `misses` (so the caller can fail the run) and dies loudly instead of
 * silently degrading into a fail-open default the way an unrecorded provider
 * would.
 */
export function replayingBoundary<T extends object>(
  service: string,
  recording: BoundaryRecording,
  misses: BoundaryMiss[],
): T {
  const byMethod = recording[service] ?? {};
  const api: Record<string, unknown> = {};
  for (const [method, calls] of Object.entries(byMethod)) {
    const used = calls.map(() => false);
    api[method] = (...args: ReadonlyArray<unknown>) => {
      const key = argsKey([...args]);
      const index = calls.findIndex((call, i) => used[i] !== true && call.argsKey === key);
      if (index < 0) {
        misses.push({
          service,
          method,
          argsKey: key,
          args: JSON.stringify(encodeCaptured([...args])),
        });
        const message = `replay miss: ${service}.${method} was not captured for these arguments`;
        log.error(message, { args: encodeCaptured([...args]) });
        return Effect.die(new Error(message));
      }
      used[index] = true;
      const outcome: RecordedOutcome = calls[index]!.outcome;
      const value = decodeCaptured(outcome.value);
      if (outcome.sync === true) return value;
      if (outcome.kind === "fail") {
        const failure = rebuildError(outcome, errorText(value));
        return outcome.defect === true ? Effect.die(failure) : Effect.fail(failure);
      }
      return Effect.succeed(value);
    };
  }
  return api as T;
}
