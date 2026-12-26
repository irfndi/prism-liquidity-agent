/**
 * Bounded RPC request deadline for standalone `Connection`s built outside the
 * adapter's paced RPC pool (currently the opt-in DLMM Pro live cycle hook).
 *
 * The adapter pool bounds every attempt with `withRpcTimeout` and hands the
 * attempt's abort signal to its per-attempt Connection fetch
 * (`engine/adapter/live/context.ts`). A raw `new Connection(url, commitment)`
 * has no such bound: the web3.js RPC client calls `fetch` without a deadline,
 * so a stalled response would leave `runScanCycle` awaiting the hook while
 * settlement and ordinary position decisions wait behind it.
 *
 * This wrapper supplies the same application-level deadline through
 * `ConnectionConfig.fetch`: every request gets `AbortSignal.timeout(timeoutMs)`
 * and any caller-provided signal is preserved (`combineAbortSignals`, the
 * codebase's `AbortSignal.any` equivalent).
 */
import { combineAbortSignals } from "./wire-meter.js";

/** The request shape web3.js `ConnectionConfig.fetch` accepts. */
export type RpcFetch = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

/**
 * Wrap a fetch implementation so every request carries a finite deadline.
 * The caller's own signal (when present) still aborts the request; the
 * deadline is an ADDITIONAL bound, never a replacement.
 */
export function rpcFetchWithDeadline(
  timeoutMs: number,
  innerFetch: RpcFetch = fetch,
): typeof fetch {
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    throw new Error(
      `[rpc-request-deadline] timeoutMs must be a positive number (got ${String(timeoutMs)})`,
    );
  }
  const bounded: RpcFetch = (input, init) => {
    const deadline = AbortSignal.timeout(timeoutMs);
    // A `Request` input carries its own signal, and passing ANY signal through
    // `init` replaces it at the fetch boundary. Resolve the effective caller
    // signal from BOTH the request and the init options before combining it
    // with the deadline (same contract as `meteredFetchWithSignal`), so
    // `controller.abort()` still cancels a Request-shaped call.
    const requestSignal = input instanceof Request ? input.signal : undefined;
    const signal = combineAbortSignals([requestSignal, init?.signal, deadline]);
    return innerFetch(input, { ...init, signal });
  };
  // SAFETY: web3.js types `ConnectionConfig.fetch` as `typeof fetch`, which in
  // Bun also carries the `fetch.preconnect` connection hint. The RPC client
  // only ever invokes the callable; the hint is inert here, so delegate the
  // global's (never called during RPC) and never change request semantics.
  return Object.assign(bounded, { preconnect: fetch.preconnect }) as typeof fetch;
}
