import {
  ComputeBudgetProgram,
  Connection,
  Keypair,
  PACKET_DATA_SIZE,
  PublicKey,
  Transaction,
  type TransactionInstruction,
} from "@solana/web3.js";
import { createAdapterConnection } from "./chunked-connection.js";
import * as Effect from "effect/Effect";
import bs58 from "bs58";
import { parseRpcPoolUrls, type AppConfig } from "../../config-service.js";
import type { DbApi } from "../../services.js";
import { createLogger } from "../../logger.js";
import { MAX_SUPPORTED_TRANSACTION_VERSION } from "../../solana-tx-version.js";
import { BoundedTtlMap } from "../../bounded-ttl-map.js";
import { meteredFetchWithSignal } from "../../wire-meter.js";
import {
  assertTransactionProgramsAllowed,
  type TransactionSigningContext,
} from "../../tx-program-allowlist.js";
import {
  recordRpc429Hit,
  recordRpcBudgetExhausted,
  recordRpcFailover,
} from "../../cycle-health.js";
import {
  chargeEndpointDispatch,
  createEndpointBudget,
  effectiveIntervalMs,
  endpointHasBudget,
  pickHealthiestEndpoint,
  poolRemainingBudgetFraction,
  recordEndpointRateLimit,
  recordEndpointSuccess,
  refreshEndpointBudgetPolicy as applyEndpointBudgetPolicy,
  resolveEndpointAllowances,
  type EndpointAllowances,
  type EndpointBudgetState,
} from "../../rpc-endpoint-budget.js";
import {
  createAttemptQueueClock,
  createTransportPacer,
  withQueueAwareTimeout,
  type AttemptQueueClock,
  type DispatchReservation,
  type TransportPacer,
} from "../../rpc-budget.js";
import {
  appendJitoDontFrontAccount,
  defaultPriorityFeeRpcFetcher,
  JITO_DONTFRONT_PUBKEY,
  MAX_TRANSACTION_COMPUTE_UNITS,
  nextDynamicPriorityFeeRaw,
  resolveComputeUnitLimit,
  resolveDynamicPriorityFeeEstimate,
  resolveTxGuardConfig,
  selectedPriorityFeeInstruction,
  type DynamicPriorityFeeEstimate,
  type PriorityFeeRpcFetcher,
  type PriorityFeeSelection,
} from "../../tx-priority.js";
import {
  AUTH_QUOTA_QUARANTINE_MS,
  CircuitBreaker,
  RpcBudgetExhaustedError,
  isRpcBudgetExhaustedError,
  CircuitBreakerOpenError,
  isAmbiguousSendFailure,
  isAuthOrQuotaError,
  isCircuitBreakerFailure,
  isCircuitBreakerOpenError,
  isJsonRpcBatchUnsupportedError,
  isRateLimitError,
  isRpcNetworkError,
  isSendRpcFailoverError,
  RateLimitCooldown,
  retryEffectWithBackoff,
  SendSubmissionEvidence,
} from "../../adapter-retry.js";
import {
  blockhashExpiryIsConclusive,
  httpConfirmationVerdict,
  sendAndConfirmWithRebroadcast,
  TxSendRefusedError,
} from "../../tx-landing.js";
import {
  buildLandingPorts,
  landingOutcomeToConfirmation,
  landingReadBudgetMs,
  unresolvedOnConfirmFailure,
  type TxLandingRpc,
} from "../../tx-landing-ports.js";
import {
  AdapterError,
  PositionEnterError,
  TxConfirmError,
  TxUnresolvedError,
  underlyingErrorMessage,
} from "../../errors.js";
import { redactRpcText, redactRpcUrl } from "../../rpc-url.js";
import { ReadCoalescer, type RpcEndpointMetrics } from "../../rpc-scale-resilience.js";
import {
  CONFIRMATION_BLOCK_HEIGHT_CHECK_EVERY_POLLS,
  CONFIRMATION_POLL_BACKOFF_MS,
  CONFIRMATION_TIMEOUT_MS,
  resolveDlmmBaseFeeRate,
  RPC_MIN_INTERVAL_MS,
  RPC_REQUEST_TIMEOUT_MS,
  RPC_RETRY_OPTIONS,
  type DlmmCreate,
  type DlmmCreateMultiple,
  type MeteoraDlmmClient,
  type PoolImmutableMeta,
} from "../types-and-constants.js";

/**
 * Shared runtime context for every live adapter capability.
 *
 * Phase 4 of the god-file modularization splits `makeAdapterLive` into
 * cohesive capability factories under `engine/adapter/live/*`. Everything a
 * capability needs that cannot be created locally — the RPC endpoint pool and
 * its pacing/rotation policy, the DLMM client LRU, the wallet keypair, the
 * transaction landing/priority-fee primitives, the cache-invalidation registry
 * — lives here and is passed in explicitly. No capability reaches into another
 * capability's closure.
 *
 * Move-only extraction: this module carries the exact primitives that used to
 * be local to `makeAdapterLive`, unchanged.
 */

const logger = createLogger("adapter-service");

/** Registered cache invalidation effects, run after every mutating tx. */
type CacheInvalidator = Effect.Effect<void, never>;

export interface AdapterRuntimeContext {
  readonly config: AppConfig;
  readonly db: DbApi;
  readonly wallet: Keypair | null;
  readonly rpcCall: <T>(
    fn: (conn: Connection) => Promise<T>,
    opts?: {
      readonly allowRateLimitedEndpoints?: boolean;
      readonly skipBackoffRetry?: boolean;
      /** Route only through endpoints known to accept JSON-RPC batch arrays. */
      readonly requiresBatch?: boolean;
      /** Per-attempt timeout override (ms); defaults to RPC_REQUEST_TIMEOUT_MS. */
      readonly timeoutMs?: number;
      /**
       * The caller caches the Connection (DLMM client clients keep it for
       * later reads outside rpcCall), so keep web3.js's in-place 429 retry.
       */
      readonly retainedConnection?: boolean;
    },
  ) => Effect.Effect<T, Error>;
  readonly paceAnyRpc: () => Effect.Effect<void>;
  readonly withRpcTimeout: <T>(
    effect: Effect.Effect<T, Error>,
    timeoutMs?: number,
  ) => Effect.Effect<T, Error>;
  readonly sendRawTransaction: (
    serialized: Uint8Array | Buffer,
    options: {
      readonly skipPreflight: boolean;
      readonly preflightCommitment: "confirmed";
      /** RPC-side send retries forwarded to web3.js; landing sends pin 0. */
      readonly maxRetries?: number;
    },
    policy?: { readonly allowReadPoolFallback?: boolean | undefined },
  ) => Effect.Effect<string, Error>;
  readonly sendInstructions: (
    instructions: ReadonlyArray<TransactionInstruction>,
    context: TransactionSigningContext,
  ) => Effect.Effect<string, Error>;
  readonly confirmSignatureHttp: (
    signature: string,
    lastValidBlockHeight?: number,
  ) => Effect.Effect<{ readonly value: { readonly err: unknown } }, Error>;
  readonly confirmSignatureOrFail: (
    signature: string,
    lastValidBlockHeight?: number,
  ) => Effect.Effect<{ readonly value: { readonly err: unknown } }, Error>;
  readonly confirmEntryOrFail: (
    signature: string,
    lastValidBlockHeight: number | undefined,
    poolAddress: string,
    positionPubKey: string,
  ) => Effect.Effect<void, Error>;
  readonly priorityFeeSelection: (isExit: boolean) => PriorityFeeSelection;
  readonly applyLegacyTransactionGuards: (
    tx: Transaction,
    isExit: boolean,
    includeJitoDontFront: boolean,
  ) => Promise<void>;
  readonly legacyTransactionWireSizeOrNull: (tx: Transaction) => number | null;
  readonly getDlmm: (poolAddress: string) => Effect.Effect<MeteoraDlmmClient, Error>;
  readonly getPoolImmutableMeta: (poolAddress: string) => Effect.Effect<PoolImmutableMeta, Error>;
  readonly prefetchDlmms: (poolAddresses: readonly string[]) => Effect.Effect<void, never>;
  readonly canonicalPoolAddresses: (poolAddresses: readonly string[]) => string[];
  readonly invalidateBalanceCaches: Effect.Effect<void>;
  readonly registerCacheInvalidator: (invalidator: CacheInvalidator) => void;
  readonly paceHeliusRequest: () => Effect.Effect<void>;
  /** Share of the read pool's daily RPC allowance still unspent (`null` = unbounded). */
  readonly rpcBudgetRemainingFraction: () => number | null;
  /** Per-endpoint read-path circuit-breaker and rotation counters. */
  readonly rpcPoolMetrics: () => ReadonlyArray<RpcEndpointMetrics>;
}

/**
 * Startup statement of the per-endpoint split, plus the one warning that
 * matters: a per-endpoint list summing past the profile total is scaled, so the
 * pool can never outspend the profile it belongs to.
 */
function logEndpointBudgets(
  budgetPerDay: number,
  resolved: ReturnType<typeof resolveEndpointAllowances>,
  endpoints: ReadonlyArray<{
    readonly url: string;
    readonly tier: string;
    readonly budget: EndpointBudgetState;
  }>,
): void {
  if (resolved.scaled) {
    logger.warn("RPC per-endpoint allowances exceed the profile budget — scaled down", {
      requestedTotal: resolved.requestedTotal,
      budgetPerDay,
      allowances: resolved.allowances,
    });
  }
  const funded = endpoints.some((endpoint) => endpoint.budget.allowancePerDay !== null);
  if (!funded) return;
  // A zero share is a DISABLED leg, not an unlimited one: say so, because the
  // allocator can produce a zero by splitting or by scaling and the operator
  // has to be able to see which host stopped serving.
  const starved = endpoints
    .filter((endpoint) => endpoint.budget.allowancePerDay === 0)
    .map((endpoint) => redactRpcUrl(endpoint.url));
  if (starved.length > 0) {
    logger.warn("RPC endpoints with a zero daily share are not selectable", {
      budgetPerDay,
      endpoints: starved,
    });
  }
  logger.info("RPC per-endpoint budgets", {
    budgetPerDay,
    endpoints: endpoints.map((endpoint) => ({
      url: redactRpcUrl(endpoint.url),
      tier: endpoint.tier,
      allowancePerDay: endpoint.budget.allowancePerDay ?? "unlimited",
      intervalMs: Math.round(effectiveIntervalMs(endpoint.budget)),
    })),
  });
}

export function createAdapterRuntimeContext(
  config: AppConfig,
  db: DbApi,
  createDlmm: DlmmCreate,
  createDlmmMultiple: DlmmCreateMultiple,
): Effect.Effect<AdapterRuntimeContext, never> {
  return Effect.gen(function* () {
    const invalidators: CacheInvalidator[] = [];
    const registerCacheInvalidator = (invalidator: CacheInvalidator): void => {
      invalidators.push(invalidator);
    };
    const invalidateBalanceCaches: Effect.Effect<void> = Effect.suspend(() =>
      Effect.all([...invalidators], { concurrency: "unbounded" }).pipe(Effect.asVoid),
    );
    const rpcPrimaryUrls = parseRpcPoolUrls(config.solanaRpcUrl, "");
    const rpcPoolUrls = parseRpcPoolUrls(config.solanaRpcUrl, config.solanaRpcFallbackUrl);
    const rpcPrimaryUrlSet = new Set(rpcPrimaryUrls);
    const sendTxRpcUrls = parseRpcPoolUrls(config.solanaSendTxRpcUrl ?? "", "");
    const {
      priorityFeeMicroLamports,
      exitPriorityFeeMicroLamports,
      maxPriorityFeeLamports,
      jitoDontFrontEnabled,
      outboundGuardsEnabled,
    } = resolveTxGuardConfig(config);
    const dynamicPriorityFeeEnabled = config.dynamicPriorityFeeEnabled === true;
    const txLandingRebroadcastEnabled = config.txLandingRebroadcastEnabled === true;
    /** Last RPC-derived per-CU price (raw, unclamped); clamped per tx below. */
    let dynamicPriorityFeeRaw: number | null = null;
    let dynamicPriorityFeeFetchedAtMs = 0;
    const DYNAMIC_PRIORITY_FEE_REFRESH_MS = 10_000;
    /** Signed bytes retained after a successful send for sign-once rebroadcast. */
    const signedTxBytesBySignature = new Map<string, Uint8Array>();
    const MAX_RETAINED_SIGNED_TXS = 64;
    interface RpcEndpoint {
      readonly url: string;
      readonly breaker: CircuitBreaker;
      readonly rateLimitCooldown: RateLimitCooldown;
      readonly tier: "primary" | "fallback" | "send";
      /** Learned per endpoint: false after a JSON-RPC batch rejection. */
      supportsBatch: boolean;
      /** Advisory gate the transport pacer writes (courtesy pre-wait). */
      nextRpcStartAt: number;
      /**
       * This endpoint's OWN budget: allowance, spacing floor, health duty cycle
       * and 24h window. Per endpoint, not per profile — one spacing charged to
       * every leg makes the pool's aggregate rate `legs × budget`, which is how
       * one keyless host absorbed the profile and the others sat idle.
       */
      readonly budget: EndpointBudgetState;
      /** Strict read-path counters for per-endpoint breaker observability. */
      readonly counters: EndpointCounters;
    }
    interface EndpointCounters {
      reads: number;
      successes: number;
      rateLimit429s: number;
      authQuotaErrors: number;
      networkFailures: number;
      rotations: number;
      batchRejections: number;
    }
    /**
     * One pacer per endpoint: its reservation queue and spacing baseline must be
     * shared by everything dispatching to that endpoint (attempts, the send
     * path, the priority-fee estimate), which is why it is not built per attempt.
     * The interval itself is read live, so a config reload applies immediately.
     */
    const pacersByEndpoint = new WeakMap<RpcEndpoint, TransportPacer>();
    function pacerFor(endpoint: RpcEndpoint): TransportPacer {
      const existing = pacersByEndpoint.get(endpoint);
      if (existing !== undefined) return existing;
      const pacer = createTransportPacer({
        // This endpoint's own spacing, widened by its health duty cycle: one
        // global interval charged to every leg multiplies the pool's rate by
        // the number of legs. The policy is re-read here so a hot reload applies
        // from the next reservation.
        readIntervalMs: () => {
          refreshEndpointBudgetPolicy();
          return effectiveIntervalMs(endpoint.budget);
        },
        slot: endpoint,
      });
      pacersByEndpoint.set(endpoint, pacer);
      return pacer;
    }

    /**
     * Charge one dispatch against the endpoint's allowance, or refuse it. Both
     * dispatch paths (the `Connection` fetch and the priority-fee POST) cross
     * this gate, so a spent leg cannot be reached through the path that happens
     * to be cheaper to forget. The caller releases its pacer slot on refusal:
     * nothing is sent, so the slot must not stay claimed.
     */
    function chargeOrRefuseDispatch(endpoint: RpcEndpoint): void {
      refreshEndpointBudgetPolicy();
      if (chargeEndpointDispatch(endpoint.budget, Date.now())) return;
      recordRpcBudgetExhausted();
      throw new RpcBudgetExhaustedError({
        message: `RPC endpoint budget exhausted (${endpoint.budget.spent}/${endpoint.budget.allowancePerDay ?? "unlimited"} requests this window)`,
      });
    }

    /**
     * Every HTTP dispatch of this endpoint, paced and metered underneath. This is
     * the one chokepoint all adapter traffic crosses: `rpcCall`, the send path,
     * the dynamic priority-fee estimate, and the DLMM SDK's own `Connection`
     * reads (which bypassed the Effect-level pacer entirely — measured 20-30 ms
     * apart at a 6 s interval).
     *
     * The reservation observes the attempt's abort signal: an aborted dispatch
     * never advances the endpoint's spacing baseline, and one aborted while
     * queued leaves the queue without claiming, so a timed-out operation cannot
     * borrow rate budget from later calls. The wait is charged to the attempt's `queue` clock, which the
     * attempt deadline discounts (see `withQueueAwareTimeout`).
     */
    function pacedFetch(
      endpoint: RpcEndpoint,
      signal: AbortSignal,
      queue: AttemptQueueClock,
    ): typeof fetch {
      const inner = meteredFetchWithSignal(signal);
      const pacer = pacerFor(endpoint);
      const gated = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
        const queuedFromMs = Date.now();
        const reservation: DispatchReservation = await pacer.reserve(signal);
        queue.queuedMs += Date.now() - queuedFromMs;
        if (signal.aborted) {
          reservation.release();
          throw signal.reason instanceof Error ? signal.reason : new Error("RPC dispatch aborted");
        }
        // Fail closed on a spent allowance: the dispatch must not reach the
        // wire, and the pacer's slot goes back so nothing is charged for a
        // request nobody sent.
        try {
          chargeOrRefuseDispatch(endpoint);
        } catch (err) {
          reservation.release();
          throw err;
        }
        // The charge stands for anything the pacer released: a dispatch that
        // went out may have reached the provider, so only an aborted or
        // refused-before-send reservation hands its allowance back (above).
        return inner(input, init);
      };
      return Object.assign(gated, {
        preconnect: (url: string | URL, options?: Parameters<typeof fetch.preconnect>[1]) => {
          inner.preconnect(url, options);
        },
      });
    }

    /**
     * The dynamic priority-fee estimate is a plain JSON-RPC POST to the primary
     * endpoint, not a `Connection` dispatch, so it reserves its own slot. With
     * the estimate refreshing every 10 s it would otherwise reach the same host
     * unpaced beside paced sends, and the "every dispatch is paced" contract
     * would be false for it.
     */
    function pacedPriorityFeeFetcher(
      endpoint: RpcEndpoint,
      signal: AbortSignal,
    ): PriorityFeeRpcFetcher {
      const pacer = pacerFor(endpoint);
      return async (request) => {
        const reservation = await pacer.reserve(signal);
        if (signal.aborted) {
          reservation.release();
          throw signal.reason instanceof Error
            ? signal.reason
            : new Error("priority-fee estimate aborted");
        }
        // The estimate is a real dispatch to this host: it spends the same
        // allowance and is refused under the same rule.
        try {
          chargeOrRefuseDispatch(endpoint);
        } catch (err) {
          reservation.release();
          throw err;
        }
        return defaultPriorityFeeRpcFetcher(request);
      };
    }

    /**
     * Per-attempt Connection whose fetch is bound to the attempt's abort
     * signal (#623): when `withRpcTimeout` interrupts the attempt, Effect
     * aborts the `tryPromise` signal and every in-flight (and subsequent,
     * in a sequential SDK chain) fetch on this connection aborts with it,
     * instead of leaving the socket running behind the interrupted fiber.
     * Metering is unchanged — the attempt fetch delegates to the metered
     * fetch. A fresh Connection per attempt is cheap (no socket until the
     * first fetch) and keeps concurrent attempts on one endpoint isolated.
     * `queue` is this attempt's own pacing clock: every dispatch the SDK makes
     * inside one `rpcCall` charges its wait there, and the attempt deadline
     * discounts exactly that much (a compound read's queue is not network
     * time, so it must not expire the attempt).
     */
    function attemptConnection(
      endpoint: RpcEndpoint,
      signal: AbortSignal,
      queue: AttemptQueueClock,
      retainConnection = false,
    ): Connection {
      return createAdapterConnection(
        endpoint.url,
        {
          commitment: "confirmed",
          // With another leg available the pool's own 429 handler trips the
          // throttled endpoint's cooldown and rotates on the first refusal.
          // web3.js would otherwise re-send to that same leg five times over
          // ~7.5s before the pool ever sees the 429. A lone leg, or a connection
          // the caller retains (its later reads bypass rpcCall rotation), keeps
          // web3's short in-place retry.
          disableRetryOnRateLimit: !retainConnection && rpcEndpoints.length > 1,
          fetch: pacedFetch(endpoint, signal, queue),
        },
        rpcReadCoalescer,
      );
    }
    const rpcIntervalMs = config.rpcMinIntervalMs;
    const createRpcEndpoint = (
      url: string,
      tier: RpcEndpoint["tier"],
      allowancePerDay: number | null,
    ): RpcEndpoint => ({
      url,
      breaker: new CircuitBreaker({ failureThreshold: 3, resetTimeoutMs: 30_000 }),
      rateLimitCooldown: new RateLimitCooldown(),
      tier,
      supportsBatch: true,
      nextRpcStartAt: 0,
      budget: createEndpointBudget({ allowancePerDay, nominalIntervalMs: rpcIntervalMs }),
      counters: {
        reads: 0,
        successes: 0,
        rateLimit429s: 0,
        authQuotaErrors: 0,
        networkFailures: 0,
        rotations: 0,
        batchRejections: 0,
      },
    });
    const rpcEndpoints: RpcEndpoint[] = rpcPoolUrls.map((url) =>
      createRpcEndpoint(url, rpcPrimaryUrlSet.has(url) ? "primary" : "fallback", null),
    );
    /**
     * Read-pool allowance observation for the cycle's held-position reserve
     * (RPC_HELD_RESERVE_PCT). Reads the live budget state rather than a
     * captured value, so a hot-reloaded allowance is reflected on the next
     * cycle without a restart.
     */
    const rpcBudgetRemainingFraction = (): number | null =>
      poolRemainingBudgetFraction(
        rpcEndpoints.map((endpoint) => endpoint.budget),
        Date.now(),
      );
    function recordEndpointRotation(endpoint: RpcEndpoint): void {
      if (rpcEndpoints.length > 1) endpoint.counters.rotations += 1;
    }
    const rpcPoolMetrics = (): ReadonlyArray<RpcEndpointMetrics> => {
      const now = Date.now();
      return rpcEndpoints.map((endpoint) => {
        const breaker = endpoint.breaker.getMetrics();
        return {
          url: redactRpcUrl(endpoint.url),
          tier: endpoint.tier,
          supportsBatch: endpoint.supportsBatch,
          reads: endpoint.counters.reads,
          successes: endpoint.counters.successes,
          rateLimit429s: endpoint.counters.rateLimit429s,
          authQuotaErrors: endpoint.counters.authQuotaErrors,
          networkFailures: endpoint.counters.networkFailures,
          rotations: endpoint.counters.rotations,
          batchRejections: endpoint.counters.batchRejections,
          rateLimitCooling: endpoint.rateLimitCooldown.isCooling(now),
          rateLimitCooldownMs: endpoint.rateLimitCooldown.remainingMs(now),
          breaker: {
            state: breaker.state,
            consecutiveFailures: breaker.consecutiveFailures,
            failures: breaker.failures,
            successes: breaker.successes,
            opens: breaker.opens,
            rejected: breaker.rejected,
            lastOpenedAtMs: breaker.lastOpenedAtMs,
          },
        };
      });
    };
    /**
     * The profile's daily allowance is a total, not a per-leg one: it is split
     * across the read pool, so the sum of per-endpoint allowances can never
     * exceed what the profile declared (and a per-provider limit can be stated
     * explicitly, index-aligned, in RPC_ENDPOINT_BUDGETS). A leg the split left
     * with ZERO share is not selectable — zero is a cap, not "unlimited" — while
     * a profile that declares no allowance at all installs `null` (unlimited) on
     * every read leg.
     *
     * Both `RPC_REQUESTS_PER_DAY` and `RPC_MIN_INTERVAL_MS` are hot-reloadable,
     * so this policy is re-derived from the LIVE config object (which hot reload
     * mutates in place) rather than captured: a reload changes the next
     * dispatch's policy while preserving every leg's spent total, window and
     * duty cycle.
     */
    const readAllowancePolicy = (): EndpointAllowances =>
      resolveEndpointAllowances({
        totalPerDay: config.rpcRequestsPerDay ?? 0,
        endpointCount: rpcEndpoints.length,
        overrides: config.rpcEndpointBudgets ?? [],
      });
    /**
     * A profile with no declared allowance installs `null` (unlimited) on every
     * read leg; a profile WITH one installs that leg's numeric share, where 0 is
     * a real cap of zero. The two cases must not be conflated: "no budget
     * configured" is unlimited, "the split gave this leg nothing" is unselectable.
     */
    const policyFor = (index: number, resolved: EndpointAllowances): number | null => {
      if (profileAllowancePerDay() <= 0) return null;
      return resolved.allowances[index] ?? 0;
    };
    function profileAllowancePerDay(): number {
      const raw = config.rpcRequestsPerDay ?? 0;
      return Number.isFinite(raw) && raw > 0 ? raw : 0;
    }
    let appliedPolicyFingerprint = "";
    function refreshEndpointBudgetPolicy(): void {
      const resolved = readAllowancePolicy();
      const fingerprint = `${profileAllowancePerDay()}|${config.rpcMinIntervalMs}|${resolved.allowances.join(",")}`;
      if (fingerprint === appliedPolicyFingerprint) return;
      appliedPolicyFingerprint = fingerprint;
      const applyPolicy = (endpoint: RpcEndpoint, allowancePerDay: number | null): void => {
        const changed = applyEndpointBudgetPolicy(endpoint.budget, {
          allowancePerDay,
          nominalIntervalMs: config.rpcMinIntervalMs,
        });
        if (!changed) return;
        logger.info("RPC endpoint budget policy applied", {
          url: redactRpcUrl(endpoint.url),
          allowancePerDay: endpoint.budget.allowancePerDay,
          intervalMs: Math.round(effectiveIntervalMs(endpoint.budget)),
          spent: endpoint.budget.spent,
        });
      };
      for (let index = 0; index < rpcEndpoints.length; index += 1) {
        applyPolicy(rpcEndpoints[index]!, policyFor(index, resolved));
      }
      // Send legs keep their unlimited allowance, but their pacing floor is the
      // same `RPC_MIN_INTERVAL_MS` — a reload has to reach them too.
      for (const endpoint of sendRpcEndpoints) applyPolicy(endpoint, null);
      logEndpointBudgets(config.rpcRequestsPerDay ?? 0, resolved, rpcEndpoints);
    }
    // Dedicated private submission pool (env-only): sendRawTransaction tries
    // these first and falls back to the read RPC pool only when every send
    // leg is unavailable, reusing the exact signed transaction bytes.
    const sendRpcEndpoints: RpcEndpoint[] = sendTxRpcUrls.map((url) =>
      createRpcEndpoint(url, "send", null),
    );
    // Both pools exist now, so the first policy pass can reach every leg.
    refreshEndpointBudgetPolicy();
    const wallet = config.walletPrivateKey
      ? yield* Effect.try({
          try: () => Keypair.fromSecretKey(bs58.decode(config.walletPrivateKey)),
          // SAFETY: This branch normalizes the caught cause to the Error contract before propagation.
          catch: (cause) => cause as Error,
        }).pipe(
          Effect.catch((err) => {
            logger.error("Failed to load wallet", err);
            return Effect.succeed(null);
          }),
        )
      : null;

    const DLMM_CACHE_TTL_MS = 30 * 60 * 1000;
    // Opt-in free-tier pooling: sticky keeps paid primary traffic on the
    // primary tier; spread lets all healthy configured providers share load.
    const rpcPoolStrategy = config.rpcPoolStrategy ?? "sticky";
    const dlmmCacheTtlMs = config.dlmmCacheTtlMs ?? DLMM_CACHE_TTL_MS;
    // In-flight single-flight for identical account reads: concurrent callers
    // in one tick share one JSON-RPC dispatch instead of each paying pacing
    // and quota. Failures are not cached by the coalescer.
    const rpcReadCoalescer = new ReadCoalescer();
    let rpcRoundRobinCursor = 0;
    let nextHeliusRequestAt = 0;
    // Pacing reserves its slot at the TRANSPORT boundary (`pacedFetch` above),
    // which every dispatch passes exactly once — including DLMM SDK-internal
    // reads that used to bypass this Effect-level hook entirely (measured 20-30 ms
    // apart while RPC_MIN_INTERVAL_MS was 6000). This wait is therefore a
    // courtesy pre-wait: it never reserves, so a request consumes one interval
    // whether or not its caller paced first. The transport pacer reads
    // `config.rpcMinIntervalMs` per reservation, so a hot reload of
    // RPC_REQUESTS_PER_DAY/RPC_MIN_INTERVAL_MS takes effect on the next dispatch.
    function paceRpc(endpoint: RpcEndpoint): Effect.Effect<void> {
      return Effect.sync(() =>
        Math.max(0, pacerFor(endpoint).nextDispatchAtMs() - Date.now()),
      ).pipe(Effect.flatMap(Effect.sleep));
    }

    function paceAnyRpc(): Effect.Effect<void> {
      const endpoint = rpcEndpoints[rpcRoundRobinCursor % rpcEndpoints.length]!;
      rpcRoundRobinCursor = (rpcRoundRobinCursor + 1) % rpcEndpoints.length;
      return paceRpc(endpoint);
    }

    function endpointSkipped(
      endpoint: RpcEndpoint,
      excluded: ReadonlySet<RpcEndpoint>,
      allowCooling: boolean,
      requiresBatch: boolean,
      now: number,
    ): boolean {
      return (
        excluded.has(endpoint) ||
        endpoint.breaker.getState() === "OPEN" ||
        (requiresBatch && !endpoint.supportsBatch) ||
        (!allowCooling && endpoint.rateLimitCooldown.isCooling(now)) ||
        // A spent allowance is NOT overridable by `allowCooling`: that flag lets
        // a caller still try a provider that asked us to slow down, never spend
        // traffic a leg has no budget for.
        !endpointHasBudget(endpoint.budget, now)
      );
    }

    /**
     * Healthiest leg in the tier: the earliest feasible gate, then the higher
     * health duty, then the rotation cursor. A throttled leg loses on the duty
     * key (and its spacing is already widened), so the profile shifts to the
     * legs that are still healthy instead of re-hammering the first configured
     * one.
     */
    function pickRpcEndpointInTier(
      tier: RpcEndpoint["tier"] | null,
      excluded: ReadonlySet<RpcEndpoint>,
      allowCooling: boolean,
      requiresBatch: boolean,
    ): RpcEndpoint | null {
      // A hot reload can change every leg's allowance and floor; apply it
      // before anyone is judged eligible.
      refreshEndpointBudgetPolicy();
      const now = Date.now();
      const candidates: Array<{
        readonly key: string;
        readonly feasible: boolean;
        readonly waitMs: number;
        readonly duty: number;
        readonly order: number;
        readonly endpoint: RpcEndpoint;
        readonly index: number;
      }> = [];
      for (let offset = 0; offset < rpcEndpoints.length; offset += 1) {
        const index = (rpcRoundRobinCursor + offset) % rpcEndpoints.length;
        const endpoint = rpcEndpoints[index]!;
        if (tier !== null && endpoint.tier !== tier) continue;
        candidates.push({
          key: String(index),
          feasible: !endpointSkipped(endpoint, excluded, allowCooling, requiresBatch, now),
          // The gate the pacer will ACTUALLY apply (last dispatch + the live
          // interval, so a duty change counts), not the advisory slot it wrote
          // at the previous dispatch.
          waitMs: Math.max(0, pacerFor(endpoint).nextDispatchAtMs() - now),
          duty: endpoint.budget.duty,
          order: offset,
          endpoint,
          index,
        });
      }
      const best = pickHealthiestEndpoint(candidates);
      if (best === null) return null;
      rpcRoundRobinCursor = (best.index + 1) % rpcEndpoints.length;
      return best.endpoint;
    }

    /**
     * Sticky-primary endpoint selection: 100% of healthy traffic stays on
     * the primary leg(s); fallback legs are consulted only while every
     * primary leg is cooling/open. As soon as a primary leg recovers
     * (cooldown expires / breaker goes HALF_OPEN) traffic returns to it.
     * Spread mode (opt-in, free multi-provider pools) treats every healthy
     * configured provider as capacity and picks the least-waiting leg.
     */
    function pickRpcEndpoint(
      excluded: ReadonlySet<RpcEndpoint>,
      allowCooling: boolean,
      requiresBatch: boolean,
    ): RpcEndpoint | null {
      if (rpcPoolStrategy === "spread") {
        return pickRpcEndpointInTier(null, excluded, allowCooling, requiresBatch);
      }
      const primary = pickRpcEndpointInTier("primary", excluded, allowCooling, requiresBatch);
      if (primary !== null) return primary;
      return pickRpcEndpointInTier("fallback", excluded, allowCooling, requiresBatch);
    }

    function selectRpcEndpoint(
      excluded: ReadonlySet<RpcEndpoint>,
      allowRateLimitedEndpoints = false,
      requiresBatch = false,
    ): RpcEndpoint | null {
      const fresh = pickRpcEndpoint(excluded, false, requiresBatch);
      if (fresh !== null || !allowRateLimitedEndpoints) return fresh;
      return pickRpcEndpoint(excluded, true, requiresBatch);
    }

    function paceHeliusRequest(): Effect.Effect<void> {
      return Effect.sync(() => {
        const now = Date.now();
        const waitMs = Math.max(0, nextHeliusRequestAt - now);
        nextHeliusRequestAt = Math.max(now, nextHeliusRequestAt) + RPC_MIN_INTERVAL_MS;
        return waitMs;
      }).pipe(Effect.flatMap(Effect.sleep));
    }

    /**
     * Bound one RPC attempt. Interrupting the fiber (timeout) aborts the
     * signal handed to `Effect.tryPromise` thunks inside the effect, so an
     * attempt whose thunk declares `(signal) => ...` and wires that signal
     * to its fetch (the per-attempt Connection below) actually cancels the
     * underlying request instead of only abandoning the wrapper (#623).
     * The synthetic timeout error is preserved verbatim so the existing
     * retriable/network classifiers (and the Resilience model) are
     * unchanged.
     */
    function withRpcTimeout<T>(
      effect: Effect.Effect<T, Error>,
      timeoutMs: number = RPC_REQUEST_TIMEOUT_MS,
    ): Effect.Effect<T, Error> {
      return effect.pipe(
        Effect.timeoutOrElse({
          duration: timeoutMs,
          orElse: () => Effect.fail(new Error(`RPC request timeout after ${timeoutMs / 1_000}s`)),
        }),
      );
    }

    function rpcCall<T>(
      fn: (conn: Connection) => Promise<T>,
      opts?: {
        readonly allowRateLimitedEndpoints?: boolean;
        readonly skipBackoffRetry?: boolean;
        readonly requiresBatch?: boolean;
        readonly timeoutMs?: number;
        readonly retainedConnection?: boolean;
      },
    ): Effect.Effect<T, Error> {
      const allowRateLimited = opts?.allowRateLimitedEndpoints === true;
      const requiresBatch = opts?.requiresBatch === true;
      const retainConnection = opts?.retainedConnection === true;
      const attemptTimeoutMs = opts?.timeoutMs ?? RPC_REQUEST_TIMEOUT_MS;
      const run = (endpoint: RpcEndpoint): Effect.Effect<T, Error> =>
        endpoint.breaker.execute(
          paceRpc(endpoint).pipe(
            Effect.andThen(
              Effect.suspend(() => {
                // One clock per attempt: the deadline below charges the attempt
                // only for time it was not queued behind the transport pacer.
                const queue = createAttemptQueueClock();
                endpoint.counters.reads += 1;
                return withQueueAwareTimeout(
                  Effect.tryPromise({
                    // Ordinary (non-rest, non-default) parameter: Effect passes
                    // the attempt AbortSignal only to thunks that declare it.
                    try: (signal) =>
                      fn(attemptConnection(endpoint, signal, queue, retainConnection)),
                    // SAFETY: This branch normalizes the caught cause to the Error contract before propagation.
                    catch: (cause) => cause as Error,
                  }),
                  { timeoutMs: attemptTimeoutMs, queue },
                );
              }),
            ),
          ),
          isCircuitBreakerFailure,
        );

      const tried = new Set<RpcEndpoint>();
      /** One budget refusal per CALL, whichever path observed it first. */
      let budgetRefusalRecorded = false;
      const recordBudgetRefusalOnce = (): void => {
        if (budgetRefusalRecorded) return;
        budgetRefusalRecorded = true;
        recordRpcBudgetExhausted();
      };
      const tryBestEndpoint = (): Effect.Effect<T, Error> =>
        Effect.suspend(() => {
          const endpoint = selectRpcEndpoint(tried, allowRateLimited, requiresBatch);
          if (endpoint === null) {
            // One refusal per call, not per candidate inspected: when the pool
            // cannot serve because allowances are spent, the audit has to say so
            // (otherwise a budget-starved cycle looks clean).
            if (
              rpcEndpoints.some((candidate) => !endpointHasBudget(candidate.budget, Date.now()))
            ) {
              recordBudgetRefusalOnce();
            }
            return Effect.fail(
              new CircuitBreakerOpenError({
                message: "All RPC provider circuits are OPEN",
              }),
            );
          }
          tried.add(endpoint);
          const attemptStartedAtMs = Date.now();
          return run(endpoint).pipe(
            Effect.tap(() =>
              Effect.sync(() => {
                endpoint.rateLimitCooldown.clearIfTrippedBefore(attemptStartedAtMs);
                // A clean dispatch walks this leg's health duty back up, so a
                // throttled endpoint recovers its share of the profile only
                // after it has actually served traffic again — and only when it
                // STARTED after the leg's latest 429, or a sibling read that was
                // already in flight would forgive the park it never honoured.
                recordEndpointSuccess(endpoint.budget, attemptStartedAtMs);
                endpoint.counters.successes += 1;
              }),
            ),
            Effect.catch((err) => {
              // A local budget refusal is decided BEFORE any provider-error
              // classifier runs: it never touched the wire, so it must not
              // count a 429, trip a cooldown or halve a duty. Its message can
              // contain "429" (spent/allowance counters), which `isRateLimitError`
              // matches on text.
              if (isRpcBudgetExhaustedError(err)) {
                // Two concurrent dispatches can race a leg's last unit: select
                // again over the untried legs, and end with the pool's own
                // fail-closed error rather than a raw per-leg refusal.
                budgetRefusalRecorded = true;
                if (tried.size < rpcEndpoints.length) return tryBestEndpoint();
                return Effect.fail(
                  new CircuitBreakerOpenError({
                    message: "All RPC provider budgets are exhausted",
                  }),
                );
              }
              // AX-X 429 dampening + long 401/402/403 quarantine +
              // capability rotation: park a bad leg for its Retry-After
              // window (fallback 30s) so later pools skip it instead of
              // re-hammering it serially. A success above clears the window;
              // all-legs-cooling fails fast with the CircuitBreakerOpenError
              // below, preserving every caller's existing fail-open handling.
              if (isRateLimitError(err)) {
                recordRpc429Hit();
                endpoint.counters.rateLimit429s += 1;
                recordEndpointRotation(endpoint);
                endpoint.rateLimitCooldown.trip(err);
                // This leg — and only this leg — halves its duty, which widens
                // the spacing its pacer applies from the next reservation. The
                // Retry-After park stays with the cooldown: it gates SELECTION,
                // so a caller that deliberately retries a cooling leg still
                // waits one (widened) interval inside its attempt.
                recordEndpointRateLimit(endpoint.budget, Date.now());
              } else if (isAuthOrQuotaError(err)) {
                endpoint.counters.authQuotaErrors += 1;
                recordEndpointRotation(endpoint);
                endpoint.rateLimitCooldown.trip(err, Date.now(), AUTH_QUOTA_QUARANTINE_MS);
              } else if (requiresBatch && isJsonRpcBatchUnsupportedError(err)) {
                // A provider that rejects a JSON-RPC batch array returns 400.
                // Disable batch on that endpoint permanently (no breaker
                // strike, no 30s rate-limit park) and rotate to a batch-capable
                // leg; the caller falls back to individual reads if none exist.
                endpoint.supportsBatch = false;
                endpoint.counters.batchRejections += 1;
                logger.warn("RPC endpoint rejected JSON-RPC batch — disabling batch for endpoint", {
                  url: redactRpcUrl(endpoint.url),
                  error: redactRpcText(err.message),
                });
                if (tried.size < rpcEndpoints.length) return tryBestEndpoint();
                return Effect.fail(err);
              }
              if (tried.size < rpcEndpoints.length && isRpcNetworkError(err)) {
                return Effect.sync(() => {
                  endpoint.counters.networkFailures += 1;
                  recordEndpointRotation(endpoint);
                  recordRpcFailover();
                  logger.warn("RPC endpoint failed, rotating to next", {
                    url: redactRpcUrl(endpoint.url),
                    error: redactRpcText(err instanceof Error ? err.message : String(err)),
                  });
                }).pipe(Effect.andThen(tryBestEndpoint()));
              }
              return Effect.fail(err);
            }),
          );
        });

      // Rotate immediately on 429/5xx/timeout. Only back off after every
      // provider leg failed, so a dead primary never adds its retry delay to
      // a healthy fallback's response.
      const runPool = Effect.suspend(() => {
        tried.clear();
        return tryBestEndpoint();
      });
      return opts?.skipBackoffRetry === true
        ? runPool
        : retryEffectWithBackoff(runPool, RPC_RETRY_OPTIONS);
    }

    /**
     * BR27: bounded HTTP confirmation via getSignatureStatuses polling.
     * Replaces web3's legacy signatureSubscribe WebSocket handshake so every
     * confirmation byte is metered through the HTTP wire meter and no
     * unmetered wss:// socket is opened. Respects an optional
     * lastValidBlockHeight (block-height expiry) and a hard wall-clock timeout.
     */
    /**
     * Opt-in landing monitor (R29): when TX_LANDING_REBROADCAST_ENABLED, the
     * confirmation path re-sends the SAME signed bytes on the ~2 s cadence
     * and runs an authoritative status/`getTransaction` check before it ever
     * reports a failure — the documented "timed out at 60 s but landed at
     * 61 s" incident shape. `expired` requires proven blockhash expiry AND
     * proven non-execution; otherwise the outcome is `unknown`, which callers
     * must not replace.
     */
    function confirmViaLandingMonitor(
      signature: string,
      lastValidBlockHeight?: number,
    ): Effect.Effect<{ readonly value: { readonly err: unknown } }, Error> {
      if (rpcEndpoints.length === 0 && sendRpcEndpoints.length === 0) {
        return Effect.fail(
          new Error(`No RPC connection available to confirm transaction ${signature}`),
        );
      }
      const retained = signedTxBytesBySignature.get(signature);
      // Reads MUST NOT use the submission connection: a send-only endpoint
      // (e.g. the Jito Block Engine URL) cannot serve status/height/tx reads,
      // so a landed transaction would read as absent after the wait. Every
      // read goes through rpcCall — the read RPC pool with provider rotation
      // and the 15s per-attempt timeout wrapper — while sends stay on the
      // send port with the read pool as their documented fallback.
      // The landing wrapper's outer bound covers the WHOLE rotation budget
      // (per-attempt × read legs + pacing): a shorter timer would interrupt
      // the call before rotation to a healthy leg could run.
      //
      // Both send seams honour the FULL TxLandingSendOptions (#621): the
      // pinned `maxRetries: 0` reaches web3.js (no RPC-side retries past
      // blockhash expiry — the monitor owns rebroadcast cadence) and also
      // disables rpcCall's backoff retry for the send, and a deterministic
      // refusal is wrapped as TxSendRefusedError on BOTH seams so the
      // monitor never hands refused bytes to the read pool — including
      // when there is no dedicated send pool and the raw read-pool call
      // would otherwise have lost the refusal classification.
      const landingRefusalGate = (
        effect: Effect.Effect<string, Error>,
      ): Effect.Effect<string, Error> =>
        effect.pipe(
          // Preserve the adapter's failover rule: only a failover-eligible
          // (or AMBIGUOUS) failure may reach the read pool. A REFUSAL stops
          // here, and the landing monitor must not hand the same signed
          // bytes to a provider the submitter withheld them from (the
          // monitor's own read-pool fallback would). A combined
          // ambiguity+refusal keeps BOTH facts: the error carries
          // `readPoolWithheld` so the monitor withholds the read pool
          // without erasing the unresolved outcome.
          Effect.catch((err) =>
            isSendRpcFailoverError(err) || isAmbiguousSendFailure(err)
              ? Effect.fail(err)
              : Effect.fail(new TxSendRefusedError(underlyingErrorMessage(err))),
          ),
        );
      const landingRpc: TxLandingRpc = {
        sendOnSendPool: (serialized, options) =>
          retained === undefined
            ? Effect.fail(new Error("signed transaction bytes unavailable for rebroadcast"))
            : landingRefusalGate(
                sendRawTransaction(
                  serialized,
                  {
                    skipPreflight: options.skipPreflight,
                    preflightCommitment: "confirmed",
                    maxRetries: 0,
                  },
                  { allowReadPoolFallback: options.allowReadPoolFallback },
                ),
              ),
        sendOnReadPool: (serialized, options) =>
          landingRefusalGate(
            rpcCall(
              (conn) =>
                conn.sendRawTransaction(serialized, {
                  skipPreflight: options.skipPreflight,
                  preflightCommitment: "confirmed",
                  maxRetries: 0,
                }),
              // maxRetries:0 — the monitor owns rebroadcast cadence, so the
              // pool-level backoff retry must not re-send behind its back.
              { skipBackoffRetry: true },
            ),
          ),
        signatureStatus: (sig) =>
          rpcCall(async (conn) => {
            const response = await conn.getSignatureStatuses([sig], {
              searchTransactionHistory: true,
            });
            const status = response.value[0];
            if (status === null || status === undefined) return null;
            return {
              slot: status.slot,
              confirmations: status.confirmations,
              err: status.err ?? null,
              ...(status.confirmationStatus !== undefined
                ? { confirmationStatus: status.confirmationStatus }
                : undefined),
            };
          }),
        blockHeight: () => rpcCall((conn) => conn.getBlockHeight("confirmed")),
        transaction: (sig) =>
          rpcCall(async (conn) => {
            const tx = await conn.getTransaction(sig, {
              maxSupportedTransactionVersion: MAX_SUPPORTED_TRANSACTION_VERSION,
              commitment: "confirmed",
            });
            if (tx === null) return null;
            return { meta: tx.meta === null ? null : { err: tx.meta.err ?? null } };
          }),
      };
      const ports = buildLandingPorts(landingRpc, {
        readTimeoutMs: landingReadBudgetMs(rpcEndpoints.length),
      });
      const readBudgetMs = landingReadBudgetMs(rpcEndpoints.length);
      return Effect.tryPromise({
        try: () =>
          sendAndConfirmWithRebroadcast({
            serialized: retained ?? new Uint8Array(),
            signature,
            // The caller's original send already returned this signature; the
            // monitor reads status FIRST and only re-sends when the rebroadcast
            // interval is due. A stalled resend can never delay a confirmation
            // the read endpoint could already serve.
            alreadySubmitted: true,
            sendPort: ports.sendPort,
            readPort: ports.readPort,
            ...(lastValidBlockHeight !== undefined ? { lastValidBlockHeight } : undefined),
            rebroadcastIntervalMs: 2_000,
            pollIntervalMs: 1_500,
            maxWaitMs: CONFIRMATION_TIMEOUT_MS,
            // One SHARED budget for the post-ceiling authoritative probes:
            // three sequential reads at the per-read timeout (35s) would keep
            // confirmation pending ~105s past the ceiling during an outage.
            finalCheckBudgetMs: readBudgetMs,
            skipPreflight: true,
          }),
        // SAFETY: the helper resolves every terminal outcome; a rejection is
        // a transport-level failure normalized to Error here.
        catch: (cause) => cause as Error,
      }).pipe(
        Effect.flatMap((outcome) => landingOutcomeToConfirmation(signature, outcome)),
        Effect.ensuring(Effect.sync(() => signedTxBytesBySignature.delete(signature))),
      );
    }

    function confirmSignatureHttp(
      signature: string,
      lastValidBlockHeight?: number,
    ): Effect.Effect<{ readonly value: { readonly err: unknown } }, Error> {
      if (txLandingRebroadcastEnabled) {
        return confirmViaLandingMonitor(signature, lastValidBlockHeight);
      }
      // oxlint-disable-next-line complexity -- polling loop with status/expiry/timeout branches.
      return Effect.gen(function* () {
        const deadline = Date.now() + CONFIRMATION_TIMEOUT_MS;
        let polls = 0;
        // Fork-possible evidence (a `processed` status with or without an
        // execution error). `processed` means the tx executed in a bank a fork
        // can still skip: an error there may re-execute successfully, and an
        // error-free execution may become rooted. Neither can be booked
        // terminal, and neither lets blockhash expiry prove non-landing.
        let provisionalObserved = false;
        while (true) {
          const response = yield* rpcCall((conn) =>
            conn.getSignatureStatuses([signature], { searchTransactionHistory: true }),
          );
          const status = response.value[0];
          if (status !== null && status !== undefined) {
            const verdict = httpConfirmationVerdict(status);
            // A processed-level error/landing is provisional (fork-possible):
            // only a rooted status settles the outcome.
            if (verdict.kind === "failed") return { value: { err: verdict.error } };
            if (verdict.kind === "landed") return { value: { err: null } };
            if (verdict.kind === "provisional") provisionalObserved = true;
          }
          if (
            lastValidBlockHeight !== undefined &&
            polls > 0 &&
            polls % CONFIRMATION_BLOCK_HEIGHT_CHECK_EVERY_POLLS === 0
          ) {
            const height = yield* rpcCall((conn) => conn.getBlockHeight("confirmed"));
            if (height > lastValidBlockHeight) {
              // Expiry is proven, but a copy observed at a fork-possible level
              // may already be rooted on a bank this read cannot see: a retry
              // on `expired` would duplicate the entry/exit. Stay unresolved.
              if (!blockhashExpiryIsConclusive(provisionalObserved)) {
                return yield* Effect.fail(
                  new TxConfirmError({
                    message: `Transaction ${signature} observed at processed level but not confirmed before blockhash expiry (block height ${height} > lastValidBlockHeight ${lastValidBlockHeight})`,
                    signature,
                    reason: "timeout",
                  }),
                );
              }
              return yield* Effect.fail(
                new TxConfirmError({
                  message: `Transaction ${signature} confirmation expired: block height ${height} exceeded lastValidBlockHeight ${lastValidBlockHeight}`,
                  signature,
                  reason: "expired",
                }),
              );
            }
          }
          if (Date.now() >= deadline) {
            // Ambiguous: the transaction may still land.
            return yield* Effect.fail(
              new TxConfirmError({
                message: `Transaction ${signature} confirmation timed out`,
                signature,
                reason: "timeout",
              }),
            );
          }
          const pollDelayMs =
            CONFIRMATION_POLL_BACKOFF_MS[
              Math.min(polls, CONFIRMATION_POLL_BACKOFF_MS.length - 1)
            ] ?? 1_500;
          yield* Effect.sleep(pollDelayMs);
          polls += 1;
        }
      });
    }

    function confirmSignatureOrFail(
      signature: string,
      lastValidBlockHeight?: number,
    ): Effect.Effect<{ readonly value: { readonly err: unknown } }, Error> {
      return confirmSignatureHttp(signature, lastValidBlockHeight).pipe(
        Effect.catch((err) => Effect.fail(unresolvedOnConfirmFailure(signature, err))),
        Effect.flatMap((confirmation) => {
          const err = confirmation.value.err;
          if (err === null || err === undefined) return Effect.succeed(confirmation);
          return Effect.fail(
            new TxConfirmError({
              message: underlyingErrorMessage(err),
              signature,
              reason: "execution_failed",
            }),
          );
        }),
      );
    }

    /**
     * ENTER confirmation that distinguishes an UNRESOLVED landing from a
     * definite failure. An unknown transaction may still have created the
     * position, so it surfaces as `PositionEnterError{outcome:"unknown"}` with
     * the signature + position identity: the caller persists pending
     * verification instead of rolling back funded prep swaps and retrying —
     * a retry would duplicate an on-chain entry.
     */
    function confirmEntryOrFail(
      signature: string,
      lastValidBlockHeight: number | undefined,
      poolAddress: string,
      positionPubKey: string,
    ): Effect.Effect<void, Error> {
      return confirmSignatureOrFail(signature, lastValidBlockHeight).pipe(
        Effect.map(() => undefined),
        Effect.catch((err) =>
          err instanceof TxUnresolvedError
            ? Effect.fail(
                new PositionEnterError({
                  message: err.message,
                  poolAddress,
                  positionPubKey,
                  outcome: "unknown",
                  stage: "confirm",
                  submittedTxSignature: signature,
                  cause: err,
                }),
              )
            : Effect.fail(err),
        ),
      );
    }

    function assertSerializedTxSize(
      serialized: Uint8Array | Buffer,
      context: string,
    ): Effect.Effect<void, AdapterError> {
      const size = serialized.length;
      if (size <= PACKET_DATA_SIZE) return Effect.void;
      const message = `[tx-size] ${context} serialized transaction is ${size} bytes > ${PACKET_DATA_SIZE}-byte Solana limit — refusing to broadcast`;
      logger.error(message, { context, size, limit: PACKET_DATA_SIZE });
      return Effect.fail(new AdapterError({ message }));
    }

    function runSendOnEndpoint(
      endpoint: RpcEndpoint,
      serialized: Uint8Array | Buffer,
      options: {
        readonly skipPreflight: boolean;
        readonly preflightCommitment: "confirmed";
        readonly maxRetries?: number;
      },
    ): Effect.Effect<string, Error> {
      return endpoint.breaker.execute(
        paceRpc(endpoint).pipe(
          Effect.andThen(
            Effect.suspend(() => {
              const queue = createAttemptQueueClock();
              return withQueueAwareTimeout(
                Effect.tryPromise({
                  // Ordinary parameter: Effect passes the attempt AbortSignal
                  // (aborted when the timeout interrupts) to this thunk.
                  try: (signal) =>
                    attemptConnection(endpoint, signal, queue, false).sendRawTransaction(
                      serialized,
                      options,
                    ),
                  // SAFETY: This branch normalizes the caught cause to the Error contract before propagation.
                  catch: (cause) => cause as Error,
                }),
                { timeoutMs: RPC_REQUEST_TIMEOUT_MS, queue },
              );
            }),
          ),
        ),
        isCircuitBreakerFailure,
      );
    }

    function sendRawTransaction(
      serialized: Uint8Array | Buffer,
      options: {
        readonly skipPreflight: boolean;
        readonly preflightCommitment: "confirmed";
        readonly maxRetries?: number;
      },
      // A payload a provider already REFUSED must never be handed to the read
      // pool: the landing monitor tracks refusal per payload and withholds its
      // own read-port send, and this flag withholds the adapter's internal
      // fallback for the same bytes.
      policy: { readonly allowReadPoolFallback?: boolean | undefined } = {},
    ): Effect.Effect<string, Error> {
      // One tracker for the WHOLE operation: ambiguity from an earlier leg must
      // survive a later definite refusal/breaker error (see terminal()).
      const evidence = new SendSubmissionEvidence();
      return Effect.gen(function* () {
        yield* assertSerializedTxSize(serialized, "sendRawTransaction");
        // Opt-in dynamic fee estimator: a non-blocking background refresh
        // primes the cache for the NEXT tx (this tx was priced before
        // signing, so waiting could only delay submission). Static/cached
        // price until an estimate lands.
        yield* scheduleDynamicPriorityFeeRefresh();
        // Landing sends pin maxRetries: 0 (#621): the same pin disables the
        // pool-level backoff retry on every rpcCall-backed leg below, so no
        // layer re-sends behind the landing monitor's rebroadcast cadence.
        // Normal sends omit maxRetries and keep the existing retry policy.
        const readPoolOpts = { skipBackoffRetry: options.maxRetries === 0 } as const;
        if (sendRpcEndpoints.length === 0) {
          return yield* rpcCall(
            (conn) => conn.sendRawTransaction(serialized, options),
            readPoolOpts,
          );
        }
        const fallbackToReadPool = (): Effect.Effect<string, Error> =>
          policy.allowReadPoolFallback === false
            ? Effect.fail(
                new Error("send legs exhausted; read-pool fallback withheld for a refused payload"),
              )
            : rpcCall((conn) => conn.sendRawTransaction(serialized, options), readPoolOpts);
        const tried = new Set<RpcEndpoint>();
        const trySendEndpoint = (): Effect.Effect<string, Error> =>
          Effect.suspend(() => {
            const now = Date.now();
            const endpoint = sendRpcEndpoints.find(
              (candidate) =>
                !tried.has(candidate) &&
                candidate.breaker.getState() !== "OPEN" &&
                !candidate.rateLimitCooldown.isCooling(now),
            );
            if (endpoint === undefined) return fallbackToReadPool();
            tried.add(endpoint);
            const attemptStartedAtMs = Date.now();
            return runSendOnEndpoint(endpoint, serialized, options).pipe(
              Effect.tap(() =>
                Effect.sync(() =>
                  endpoint.rateLimitCooldown.clearIfTrippedBefore(attemptStartedAtMs),
                ),
              ),
              Effect.catch((err) => {
                evidence.record(err);
                if (isRateLimitError(err)) {
                  endpoint.rateLimitCooldown.trip(err);
                } else if (isAuthOrQuotaError(err)) {
                  endpoint.rateLimitCooldown.trip(err, Date.now(), AUTH_QUOTA_QUARANTINE_MS);
                }
                // A refusal is DEFINITE only when no earlier attempt could have
                // forwarded these bytes; terminal() preserves that evidence.
                if (!isSendRpcFailoverError(err)) return Effect.fail(evidence.terminal(err));
                logger.warn("Send-tx RPC endpoint failed — trying next send leg / read pool", {
                  url: redactRpcUrl(endpoint.url),
                  error: redactRpcText(err instanceof Error ? err.message : String(err)),
                });
                if (tried.size < sendRpcEndpoints.length) return trySendEndpoint();
                return fallbackToReadPool();
              }),
            );
          });
        return yield* trySendEndpoint();
      }).pipe(
        // Every terminal path runs through the tracker: a read-pool refusal (or
        // a breaker error) after an ambiguous leg must not read as "not sent".
        Effect.catch((err) => Effect.fail(evidence.terminal(err))),
        Effect.tap((signature) =>
          Effect.sync(() => {
            if (!txLandingRebroadcastEnabled) return;
            // Retain the SIGNED bytes exactly as sent: a rebroadcast re-sends
            // these verbatim, so it can never produce a second distinct
            // transaction. Bounded LRU (Map insertion order).
            signedTxBytesBySignature.delete(signature);
            signedTxBytesBySignature.set(signature, new Uint8Array(serialized));
            while (signedTxBytesBySignature.size > MAX_RETAINED_SIGNED_TXS) {
              const oldest = signedTxBytesBySignature.keys().next().value;
              if (oldest === undefined) break;
              signedTxBytesBySignature.delete(oldest);
            }
          }),
        ),
      );
    }

    /** Apply one estimator result to the cache slot (retire or replace). */
    function retireDynamicPriorityFee(source: string): void {
      if (dynamicPriorityFeeRaw !== null) {
        logger.warn("[priority-fee] dynamic estimate retired — using static policy", { source });
      }
      dynamicPriorityFeeRaw = null;
    }

    function applyDynamicPriorityFeeEstimate(estimate: DynamicPriorityFeeEstimate | null): void {
      const raw = nextDynamicPriorityFeeRaw(estimate);
      if (raw === null) {
        retireDynamicPriorityFee(estimate?.source ?? "unavailable");
        return;
      }
      dynamicPriorityFeeRaw = raw;
      logger.info("[priority-fee] dynamic estimate cached", {
        source: estimate?.source ?? "unknown",
        rawMicroLamports: raw,
        clamped: estimate?.clamped ?? false,
        sampleCount: estimate?.sampleCount ?? 0,
      });
    }

    /**
     * Warm the dynamic priority-fee cache (opt-in). The estimator runs as a
     * bounded BACKGROUND refresh: the transaction being sent is already
     * priced and signed, so awaiting a (up to 5s) estimate here could only
     * delay submission and confirmation — including EXITs and rebroadcasts.
     * The next transaction picks up whatever the cache holds.
     *
     * Cache transitions are explicit (`nextDynamicPriorityFeeRaw`): a
     * provider failure or a static-fallback estimate RETIRES the cached
     * value so the configured static policy (including the exit-specific
     * price) takes over again, and a valid zero estimate is kept as a real
     * "pay nothing" print.
     */
    function primeDynamicPriorityFee(): Effect.Effect<void, never> {
      if (!dynamicPriorityFeeEnabled) return Effect.void;
      if (Date.now() - dynamicPriorityFeeFetchedAtMs < DYNAMIC_PRIORITY_FEE_REFRESH_MS) {
        return Effect.void;
      }
      const endpoint = rpcEndpoints[0];
      if (endpoint === undefined) return Effect.void;
      const rpcUrl = endpoint.url;
      dynamicPriorityFeeFetchedAtMs = Date.now();
      return Effect.gen(function* () {
        const estimate = yield* Effect.tryPromise({
          try: (signal) =>
            resolveDynamicPriorityFeeEstimate({
              rpcUrl,
              computeUnitLimit: MAX_TRANSACTION_COMPUTE_UNITS,
              maxFeeLamports: maxPriorityFeeLamports,
              fallbackMicroLamports: priorityFeeMicroLamports,
              percentile: 75,
              fetchImpl: pacedPriorityFeeFetcher(endpoint, signal),
            }),
          // SAFETY: the estimator itself never rejects (it degrades to the
          // static fallback), but tryPromise keeps a defensive boundary.
          catch: (cause) => cause as Error,
        }).pipe(Effect.catch(() => Effect.succeed(null)));
        applyDynamicPriorityFeeEstimate(estimate);
      });
    }

    /**
     * Kick the (possibly due) fee refresh without blocking the send. The
     * daemon fiber outlives the caller's scope; every failure inside is
     * already swallowed.
     */
    function scheduleDynamicPriorityFeeRefresh(): Effect.Effect<void, never> {
      return primeDynamicPriorityFee().pipe(Effect.forkDetach, Effect.as(undefined));
    }

    function isSetComputeUnitPriceInstruction(instruction: TransactionInstruction): boolean {
      return (
        instruction.programId.equals(ComputeBudgetProgram.programId) &&
        instruction.data.length === 9 &&
        instruction.data[0] === 3
      );
    }

    async function priorityFeeInstructionsFor(
      instructions: ReadonlyArray<TransactionInstruction>,
      isExit: boolean,
    ): Promise<TransactionInstruction[]> {
      // Legacy + compiled paths share ONE selection so a cached dynamic
      // estimate applies identically to both transaction formats.
      const selected = await selectedPriorityFeeInstruction(
        resolveComputeUnitLimit(instructions),
        priorityFeeSelection(isExit),
      );
      return selected === undefined ? [] : [selected];
    }

    function withJitoDontFrontAccount(
      instructions: ReadonlyArray<TransactionInstruction>,
    ): TransactionInstruction[] {
      if (!jitoDontFrontEnabled) return [...instructions];
      const markerPresent = instructions.some((instruction) =>
        instruction.keys.some((key) => key.pubkey.equals(JITO_DONTFRONT_PUBKEY)),
      );
      if (markerPresent) return [...instructions];
      const guardIndex = instructions.findIndex(
        (instruction) => !instruction.programId.equals(ComputeBudgetProgram.programId),
      );
      if (guardIndex === -1) return [...instructions];
      const next = [...instructions];
      const target = next[guardIndex];
      if (target !== undefined) next[guardIndex] = appendJitoDontFrontAccount(target, true);
      return next;
    }

    async function withGuardedInstructions(
      instructions: ReadonlyArray<TransactionInstruction>,
      isExit: boolean,
      includeJitoDontFront: boolean,
    ): Promise<TransactionInstruction[]> {
      const next = [...instructions];
      const feeInstructions = await priorityFeeInstructionsFor(instructions, isExit);
      if (feeInstructions.length > 0) {
        const feeInstruction = feeInstructions[0]!;
        const existingIndex = next.findIndex(isSetComputeUnitPriceInstruction);
        if (existingIndex === -1) next.unshift(feeInstruction);
        else next[existingIndex] = feeInstruction;
      }
      return includeJitoDontFront ? withJitoDontFrontAccount(next) : next;
    }

    function legacyTransactionWireSize(tx: Transaction): number {
      const message = tx.serializeMessage();
      const requiredSignatures = message[0] ?? 0;
      return 1 + requiredSignatures * 64 + message.length;
    }

    function legacyTransactionWireSizeOrNull(tx: Transaction): number | null {
      try {
        return legacyTransactionWireSize(tx);
      } catch {
        return null;
      }
    }

    async function applyLegacyTransactionGuards(
      tx: Transaction,
      isExit: boolean,
      includeJitoDontFront: boolean,
    ): Promise<void> {
      if (!outboundGuardsEnabled) return;
      const original = tx.instructions;
      const guarded = await withGuardedInstructions(original, isExit, includeJitoDontFront);
      const unchanged =
        guarded.length === original.length &&
        guarded.every((instruction, index) => instruction === original[index]);
      if (unchanged) return;
      tx.instructions = guarded;
      let fits = false;
      try {
        fits = legacyTransactionWireSize(tx) <= PACKET_DATA_SIZE;
      } catch {
        fits = false;
      }
      if (!fits) tx.instructions = original;
    }

    /** Priority-fee policy passed to the shared legacy + compiled fee selectors. */
    function priorityFeeSelection(isExit: boolean): PriorityFeeSelection {
      return {
        dynamicMicroLamports: dynamicPriorityFeeRaw,
        microLamports: priorityFeeMicroLamports,
        exitMicroLamports: exitPriorityFeeMicroLamports,
        maxFeeLamports: maxPriorityFeeLamports,
        isExit,
      };
    }
    /**
     * Full DLMM clients are expensive (~0.6 MB each: an Anchor Program plus
     * decoded state) and were previously retained for the whole TTL across
     * every scanned pool. Bound them to the recently-used active set: an LRU
     * touch moves a pool to the newest slot, and eviction DELETES the map
     * entry so the client (and its Program) becomes collectable. The bound
     * must exceed the live active scan set (MARKET_SCAN_TOP_K default 30,
     * frequently configured 80-120) — a 32-entry LRU thrashed on every
     * sequential scan, rebuilding two getMultipleAccounts per evicted pool
     * every cycle. 128 covers the configured 80-pool box plus candidates
     * while keeping worst-case client memory bounded.
     */
    const DLMM_CLIENT_CACHE_MAX = 128;
    const POOL_META_CACHE_MAX = 2000;
    const POOL_META_CACHE_TTL_MS = 6 * 60 * 60 * 1000;

    const dlmmClientCache = new BoundedTtlMap<string, MeteoraDlmmClient>({
      maxEntries: DLMM_CLIENT_CACHE_MAX,
      ttlMs: dlmmCacheTtlMs,
    });
    const poolMetaCache = new BoundedTtlMap<string, PoolImmutableMeta>({
      maxEntries: POOL_META_CACHE_MAX,
      ttlMs: POOL_META_CACHE_TTL_MS,
    });

    function numberOrNull(value: number | undefined): number | null {
      return value !== undefined && Number.isFinite(value) ? value : null;
    }

    function poolImmutableMetaFromClient(client: MeteoraDlmmClient): PoolImmutableMeta {
      const lbPair = client.lbPair;
      const params = lbPair.parameters;
      return {
        tokenXMint: lbPair.tokenXMint.toBase58(),
        tokenYMint: lbPair.tokenYMint.toBase58(),
        tokenXDecimals: Number(client.tokenX.mint.decimals),
        tokenYDecimals: Number(client.tokenY.mint.decimals),
        tokenXProgramId: client.tokenX.owner?.toBase58() ?? "",
        tokenYProgramId: client.tokenY.owner?.toBase58() ?? "",
        reserveX: lbPair.reserveX.toBase58(),
        reserveY: lbPair.reserveY.toBase58(),
        binStep: Number(lbPair.binStep),
        baseFactor: numberOrNull(params?.baseFactor),
        baseFeePowerFactor: numberOrNull(params?.baseFeePowerFactor),
        protocolShare: numberOrNull(params?.protocolShare),
        baseFeeRate: resolveDlmmBaseFeeRate(client),
      };
    }

    /** Insert/touch an immutable-metadata entry; eviction actually deletes. */
    function rememberPoolMeta(poolAddress: string, client: MeteoraDlmmClient): PoolImmutableMeta {
      const meta = poolImmutableMetaFromClient(client);
      poolMetaCache.set(poolAddress, meta);
      return meta;
    }

    /** Insert/touch a full client in the LRU; oldest entries are deleted. */
    function rememberDlmmClient(poolAddress: string, client: MeteoraDlmmClient): void {
      dlmmClientCache.set(poolAddress, client);
      rememberPoolMeta(poolAddress, client);
    }

    function getDlmm(poolAddress: string): Effect.Effect<MeteoraDlmmClient, Error> {
      const cached = dlmmClientCache.get(poolAddress);
      if (cached !== null) return Effect.succeed(cached);
      return Effect.gen(function* () {
        const pubkey = yield* Effect.try({
          try: () => new PublicKey(poolAddress),
          // SAFETY: This branch normalizes the caught cause to the Error contract before propagation.
          catch: (cause) => cause as Error,
        });
        const client = yield* rpcCall((conn) => createDlmm(conn, pubkey), {
          retainedConnection: true,
        });
        rememberDlmmClient(poolAddress, client);
        return client;
      }).pipe(
        Effect.tapError(() =>
          Effect.sync(() => {
            dlmmClientCache.delete(poolAddress);
          }),
        ),
      );
    }

    /**
     * Immutable pool metadata without retaining a full DLMM client when the
     * active-set LRU has already evicted it. A cache miss creates one client,
     * extracts the metadata, and lets the LRU own the instance (it may be
     * evicted immediately when the active set is full).
     */
    function getPoolImmutableMeta(poolAddress: string): Effect.Effect<PoolImmutableMeta, Error> {
      const cached = poolMetaCache.get(poolAddress);
      if (cached !== null) return Effect.succeed(cached);
      return getDlmm(poolAddress).pipe(
        Effect.map((client) => rememberPoolMeta(poolAddress, client)),
      );
    }

    // Chunk size == client-cache bound: prefetching more clients than the LRU
    // retains evicts the earliest ones before the scan consumes them, and the
    // scan then rebuilds each on demand (an eviction cascade that discards the
    // batch work). A pool beyond the bound is created on demand.
    const DLMM_BATCH_CHUNK_SIZE = DLMM_CLIENT_CACHE_MAX;
    // Batch prefetch failures fall back to per-pool DLMM.create. A 128-pool
    // chunk serialized that into 128 sequential multi-account reads; bounded
    // fan-out overlaps the network waits while the RPC pacer still owns the
    // dispatch rate.
    const PREFETCH_FALLBACK_CONCURRENCY = 16;

    function seedDlmmCache(poolAddress: string, client: MeteoraDlmmClient): void {
      rememberDlmmClient(poolAddress, client);
    }

    function prefetchSingleDlmm(
      poolAddress: string,
      pubkey: PublicKey,
    ): Effect.Effect<void, never> {
      return rpcCall((conn) => createDlmm(conn, pubkey), { retainedConnection: true }).pipe(
        Effect.tap((client) => Effect.sync(() => seedDlmmCache(poolAddress, client))),
        Effect.catch((err) =>
          Effect.sync(() => {
            logger.warn("DLMM single fallback create failed after batch prefetch", {
              pool: poolAddress,
              error: err instanceof Error ? err.message : String(err),
            });
          }),
        ),
        Effect.asVoid,
      );
    }

    function distributePrefetchedDlmmClients(
      chunk: ReadonlyArray<string>,
      pubkeys: ReadonlyArray<PublicKey>,
      clients: ReadonlyArray<MeteoraDlmmClient>,
    ): Effect.Effect<void, never> {
      return Effect.gen(function* () {
        const byAddress = new Map<string, MeteoraDlmmClient>();
        for (let i = 0; i < chunk.length; i += 1) {
          const client = clients[i];
          if (client !== undefined) {
            byAddress.set(client.pubkey?.toBase58() ?? chunk[i]!, client);
          }
        }
        const missing: Array<{ readonly address: string; readonly pubkey: PublicKey }> = [];
        for (let i = 0; i < chunk.length; i += 1) {
          const address = chunk[i]!;
          const client = byAddress.get(address);
          if (client !== undefined) seedDlmmCache(address, client);
          else missing.push({ address, pubkey: pubkeys[i]! });
        }
        yield* Effect.forEach(
          missing,
          ({ address, pubkey }) => prefetchSingleDlmm(address, pubkey),
          { concurrency: PREFETCH_FALLBACK_CONCURRENCY },
        );
      });
    }

    type PrefetchDlmmBatch =
      | { readonly ok: true; readonly clients: ReadonlyArray<MeteoraDlmmClient> }
      | { readonly ok: false; readonly skipped: boolean };

    function prefetchDlmmChunk(chunk: ReadonlyArray<string>): Effect.Effect<void, never> {
      return Effect.gen(function* () {
        const pubkeys = chunk.map((address) => new PublicKey(address));
        const batch = yield* rpcCall((conn) => createDlmmMultiple(conn, pubkeys), {
          retainedConnection: true,
        }).pipe(
          Effect.map((clients): PrefetchDlmmBatch => ({ ok: true, clients })),
          Effect.catch((err) => {
            if (isCircuitBreakerOpenError(err)) {
              logger.warn("DLMM batch prefetch skipped — RPC circuits open", {
                pools: chunk.length,
                error: err instanceof Error ? err.message : String(err),
              });
              return Effect.succeed<PrefetchDlmmBatch>({ ok: false, skipped: true });
            }
            logger.warn("DLMM batch prefetch failed — falling back to single creates", {
              pools: chunk.length,
              error: err instanceof Error ? err.message : String(err),
            });
            return Effect.succeed<PrefetchDlmmBatch>({ ok: false, skipped: false });
          }),
        );
        if (!batch.ok) {
          if (batch.skipped) return;
          yield* Effect.forEach(
            chunk,
            (address, index) => prefetchSingleDlmm(address, pubkeys[index]!),
            { concurrency: PREFETCH_FALLBACK_CONCURRENCY },
          );
          return;
        }
        yield* distributePrefetchedDlmmClients(chunk, pubkeys, batch.clients);
      });
    }

    /**
     * Batch-prefetch cold DLMM clients via `DLMM.createMultiple` (chunked)
     * into the same TTL cache `getDlmm` reads, so the first scan of N new
     * pools costs ~4 RPC rounds instead of N single `DLMM.create` reads.
     * Any batch failure falls back cleanly to per-pool `DLMM.create`.
     */
    function prefetchDlmms(poolAddresses: readonly string[]): Effect.Effect<void, never> {
      return Effect.gen(function* () {
        const unique = canonicalPoolAddresses(poolAddresses)
          .filter((address) => !dlmmClientCache.hasFresh(address))
          // Never insert more clients than the LRU can retain: prefetch is a
          // warming hint, and a larger batch would evict what it just warmed.
          .slice(0, DLMM_CLIENT_CACHE_MAX);
        for (let offset = 0; offset < unique.length; offset += DLMM_BATCH_CHUNK_SIZE) {
          const chunk = unique.slice(offset, offset + DLMM_BATCH_CHUNK_SIZE);
          yield* prefetchDlmmChunk(chunk);
        }
      }).pipe(Effect.catch(() => Effect.void));
    }
    function canonicalPoolAddresses(poolAddresses: readonly string[]): string[] {
      const unique: string[] = [];
      const seen = new Set<string>();
      for (const address of poolAddresses) {
        try {
          const canonical = new PublicKey(address).toBase58();
          if (seen.has(canonical)) continue;
          seen.add(canonical);
          unique.push(canonical);
        } catch {
          // Ignore malformed addresses — prefetch is advisory/fail-open.
        }
      }
      return unique;
    }
    function sendInstructions(
      instructions: ReadonlyArray<TransactionInstruction>,
      context: TransactionSigningContext,
    ): Effect.Effect<string, Error> {
      return Effect.gen(function* () {
        if (!wallet) {
          return yield* Effect.fail(new AdapterError({ message: "No wallet configured" }));
        }
        const tx = new Transaction();
        tx.add(...instructions);
        const { blockhash, lastValidBlockHeight } = yield* rpcCall((conn) =>
          conn.getLatestBlockhash(),
        );
        tx.feePayer = wallet.publicKey;
        tx.recentBlockhash = blockhash;
        yield* Effect.tryPromise({
          try: () => applyLegacyTransactionGuards(tx, false, false),
          catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
        });
        yield* Effect.try({
          try: () => assertTransactionProgramsAllowed(tx, { context }),
          catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
        });
        tx.sign(wallet);

        const signature = yield* sendRawTransaction(tx.serialize(), {
          skipPreflight: false,
          preflightCommitment: "confirmed",
        });
        yield* confirmSignatureOrFail(signature, lastValidBlockHeight);
        return signature;
      });
    }
    return {
      config,
      db,
      wallet,
      rpcCall,
      paceAnyRpc,
      withRpcTimeout,
      sendRawTransaction,
      sendInstructions,
      confirmSignatureHttp,
      confirmSignatureOrFail,
      confirmEntryOrFail,
      priorityFeeSelection,
      applyLegacyTransactionGuards,
      legacyTransactionWireSizeOrNull,
      getDlmm,
      getPoolImmutableMeta,
      prefetchDlmms,
      canonicalPoolAddresses,
      invalidateBalanceCaches,
      registerCacheInvalidator,
      paceHeliusRequest,
      rpcBudgetRemainingFraction,
      rpcPoolMetrics,
    };
  });
}
