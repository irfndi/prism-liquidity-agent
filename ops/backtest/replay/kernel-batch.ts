/**
 * Batched Blood kernel seam for the synchronous offline replay driver.
 *
 * The replay decision core is a pure synchronous state machine, while Blood
 * primary dispatch only talks to the persistent worker asynchronously. This
 * seam keeps the pure core synchronous: evaluation receives a resolver whose
 * `resolve()` answers from a resolved cache, records any miss, and returns the
 * family's documented fail-safe value for the current pass. Once the pass
 * finishes, every newly recorded request is sent through the persistent Blood
 * worker in ONE batched round trip (`runBloodKernelBatchWithFallback` with
 * `primary: true` tasks, so no opt-in flag is needed), the results are merged
 * into the cache, and the pure evaluation runs again. The loop stops on the
 * first pass that records no new requests, so the returned value was computed
 * entirely from resolved kernel verdicts (or their documented fail-safe value
 * when the worker is unavailable).
 *
 * A session is reusable across the whole replay run, so repeated identical
 * kernel inputs (same family + same fixture document) are answered from the
 * cache without another worker round trip.
 */
import {
  runBloodKernelBatchWithFallback,
  type BloodKernelBatchFallbackOptions,
  type BloodKernelBatchFallbackTask,
} from "../../../engine/blood-kernels-worker.js";
import type { JsonValue } from "../../../engine/types.js";

const DEFAULT_MAX_ROUNDS = 16;

/** One replay kernel request: a Blood-primary task plus its identity key. */
export interface ReplayKernelRequest<T> {
  readonly key: string;
  readonly task: BloodKernelBatchFallbackTask<T>;
}

/** Synchronous lookup used by the pure replay core during one evaluation pass. */
export interface ReplayKernelResolver {
  resolve<T>(request: ReplayKernelRequest<T>): T;
}

/** Stable request identity: family + fixture document (builders emit fixed keys). */
export function replayKernelKey(family: string, args: JsonValue): string {
  return `${family}|${JSON.stringify(args)}`;
}

export interface ReplayKernelSessionOptions {
  readonly worker?: BloodKernelBatchFallbackOptions["worker"];
  readonly env?: BloodKernelBatchFallbackOptions["env"];
  readonly maxRounds?: number | undefined;
}

/** Cache-plus-batch driver for the synchronous replay core. */
export class ReplayKernelSession {
  private readonly cache = new Map<string, unknown>();
  private readonly dispatchOptions: BloodKernelBatchFallbackOptions;
  private readonly maxRounds: number;
  private batches = 0;
  private requests = 0;

  constructor(options: ReplayKernelSessionOptions = {}) {
    this.dispatchOptions = { worker: options.worker, env: options.env };
    this.maxRounds = options.maxRounds ?? DEFAULT_MAX_ROUNDS;
  }

  /** Number of batched worker round trips this session has dispatched. */
  get batchCount(): number {
    return this.batches;
  }

  /** Total distinct kernel requests this session has resolved. */
  get requestCount(): number {
    return this.requests;
  }

  /**
   * Run one pure evaluation against the session: collect its kernel requests,
   * dispatch them in ONE batch, merge the results and re-run until a pass
   * records no new requests.
   */
  async run<T>(evaluate: (resolver: ReplayKernelResolver) => T): Promise<T> {
    for (let round = 0; round < this.maxRounds; round += 1) {
      const pending = new Map<string, BloodKernelBatchFallbackTask<unknown>>();
      const resolver: ReplayKernelResolver = {
        resolve: <V>(request: ReplayKernelRequest<V>): V => {
          if (this.cache.has(request.key)) {
            // SAFETY: the cache entry was parsed by this request's schema in a previous pass.
            return this.cache.get(request.key) as V;
          }
          if (!pending.has(request.key)) {
            // SAFETY: a previous pass resolved this key with `V`; batching only needs the erased task shape.
            pending.set(request.key, request.task as BloodKernelBatchFallbackTask<unknown>);
          }
          return request.task.fallback();
        },
      };
      const value = evaluate(resolver);
      if (pending.size === 0) return value;
      const keys = [...pending.keys()];
      const values = await runBloodKernelBatchWithFallback(
        keys.map((key) => pending.get(key)!),
        this.dispatchOptions,
      );
      this.batches += 1;
      keys.forEach((key, index) => {
        const task = pending.get(key)!;
        this.cache.set(key, values[index] ?? task.fallback());
        this.requests += 1;
      });
    }
    return evaluate({
      resolve: <V>(request: ReplayKernelRequest<V>): V => {
        if (!this.cache.has(request.key)) return request.task.fallback();
        // SAFETY: the cache entry was parsed by this request's schema in a previous pass.
        return this.cache.get(request.key) as V;
      },
    });
  }
}
