import { describe, it, expect, vi, afterEach } from "vitest";
import * as Effect from "effect/Effect";
import {
  isAmbiguousSendFailure,
  isEndpointCapabilityError,
  isRateLimitError,
  isRetriableError,
  isRpcBudgetExhaustedError,
  isRpcNetworkError,
  RpcBudgetExhaustedError,
  rateLimitCooldownMs,
  RateLimitCooldown,
  retryAfterMs,
  retryEffectWithBackoff,
  safeErrorMessage,
  CircuitBreaker,
  CircuitBreakerOpenError,
  SendSubmissionEvidence,
} from "../engine/adapter-retry.js";
import { TxSendAmbiguityError } from "../engine/errors.js";

const fromPromise = <T>(fn: () => Promise<T>): Effect.Effect<T, Error> =>
  // SAFETY: This branch normalizes the caught cause to the Error contract before propagation.
  Effect.tryPromise({ try: fn, catch: (cause) => cause as Error });

afterEach(() => {
  vi.useRealTimers();
});

// ── isRetriableError ──────────────────────────────────────────────

describe("isRetriableError", () => {
  it("returns true for error with code 429", () => {
    expect(isRetriableError({ code: 429 })).toBe(true);
  });

  it("returns true for Helius JSON-RPC rate-limit code -32005", () => {
    expect(isRetriableError({ code: -32005 })).toBe(true);
  });

  it("returns true for a too-many-requests message", () => {
    expect(isRetriableError({ message: "Too many requests" })).toBe(true);
  });

  it("returns true for error whose message contains 429", () => {
    expect(isRetriableError({ message: "status 429 too many requests" })).toBe(true);
  });

  it("returns false for unrelated errors", () => {
    expect(isRetriableError(new Error("connection refused"))).toBe(false);
    expect(isRetriableError({ code: 500 })).toBe(false);
    expect(isRetriableError(null)).toBe(false);
    expect(isRetriableError(undefined)).toBe(false);
    expect(isRetriableError("string error")).toBe(false);
  });
});

describe("isRpcNetworkError", () => {
  it("classifies adapter RPC timeouts as network failures", () => {
    expect(isRpcNetworkError(new Error("RPC request timeout after 15s"))).toBe(true);
  });
});

// ── retryAfterMs ──────────────────────────────────────────────────

describe("local budget refusal classifier", () => {
  it("wins over the rate-limit text match even when its counters contain 429", () => {
    // The refusal message carries `spent/allowance`, so a leg at 4,290 requests
    // produces "429" in its text and `isRateLimitError` matches on text. The
    // adapter's rotation handler therefore tests this classifier FIRST: a local
    // refusal must never count a provider 429, trip a cooldown or halve a duty.
    const refusal = new RpcBudgetExhaustedError({
      message: "RPC endpoint budget exhausted (4000/4290 requests this window)",
    });
    expect(isRpcBudgetExhaustedError(refusal)).toBe(true);
    expect(isRateLimitError(refusal)).toBe(true);
    // Still rotation-eligible, still never a breaker strike or ambiguous send.
    expect(isRpcNetworkError(refusal)).toBe(true);
    expect(isAmbiguousSendFailure(refusal)).toBe(false);
  });

  it("recognises a rethrown copy by tag or name", () => {
    expect(isRpcBudgetExhaustedError({ tag: "RpcBudgetExhaustedError" })).toBe(true);
    expect(isRpcBudgetExhaustedError({ name: "RpcBudgetExhaustedError" })).toBe(true);
    expect(isRpcBudgetExhaustedError(new Error("unrelated"))).toBe(false);
  });
});

describe("retryAfterMs", () => {
  it("parses Retry-After seconds from Headers-like object", () => {
    expect(retryAfterMs({ headers: { get: () => "2" } })).toBe(2000);
  });

  it("parses Retry-After seconds from plain object header", () => {
    expect(retryAfterMs({ headers: { "retry-after": "3" } })).toBe(3000);
    expect(retryAfterMs({ headers: { "Retry-After": "4" } })).toBe(4000);
  });

  it("parses Retry-After seconds from nested response.headers", () => {
    expect(retryAfterMs({ response: { headers: { get: () => "5" } } })).toBe(5000);
    expect(retryAfterMs({ response: { headers: { "retry-after": "6" } } })).toBe(6000);
  });

  it("parses Retry-After from a native Headers object without throwing", () => {
    // Regression: the detached `getter("retry-after")` call used to crash on
    // native Headers ("Can only call Headers.get on instances of Headers").
    expect(retryAfterMs({ headers: new Headers({ "retry-after": "2" }) })).toBe(2000);
    expect(retryAfterMs({ response: { headers: new Headers({ "retry-after": "5" }) } })).toBe(5000);
    expect(retryAfterMs({ headers: new Headers({}) })).toBeUndefined();
  });

  it("parses HTTP-date Retry-After header", () => {
    const retryAt = Date.now() + 5000;
    const date = new Date(retryAt).toUTCString();
    const result = retryAfterMs({ headers: { get: () => date } });
    expect(result).toBeGreaterThanOrEqual(4000);
    expect(result).toBeLessThanOrEqual(5500);
  });

  it("caps Retry-After at 5 minutes", () => {
    expect(retryAfterMs({ headers: { get: () => "600" } })).toBe(300_000);
  });

  it("caps HTTP-date Retry-After at 5 minutes", () => {
    const farFuture = new Date(Date.now() + 600_000).toUTCString();
    expect(retryAfterMs({ headers: { get: () => farFuture } })).toBe(300_000);
  });

  it("returns undefined when no Retry-After header is present", () => {
    expect(retryAfterMs({ headers: { get: () => null } })).toBeUndefined();
    expect(retryAfterMs({})).toBeUndefined();
    expect(retryAfterMs("not an object")).toBeUndefined();
  });

  it("ignores invalid Retry-After values", () => {
    expect(retryAfterMs({ headers: { get: () => "not-a-number" } })).toBeUndefined();
  });
});

// ── CircuitBreaker ────────────────────────────────────────────────

describe("CircuitBreaker", () => {
  it("executes normally when closed", async () => {
    const cb = new CircuitBreaker({ failureThreshold: 3 });
    const result = await Effect.runPromise(cb.execute(fromPromise(async () => 42)));
    expect(result).toBe(42);
    expect(cb.getState()).toBe("CLOSED");
  });

  it("opens after threshold failures", async () => {
    const cb = new CircuitBreaker({ failureThreshold: 3, resetTimeoutMs: 60_000 });
    const fail = async () => {
      throw new Error("fail");
    };

    for (let i = 0; i < 3; i++) {
      await Effect.runPromise(cb.execute(fromPromise(fail)).pipe(Effect.catch(() => Effect.void)));
    }

    expect(cb.getState()).toBe("OPEN");

    // Next call should throw CircuitBreakerOpenError without invoking fn
    const fn = vi.fn(async () => "never");
    await expect(Effect.runPromise(cb.execute(fromPromise(fn)))).rejects.toThrow(
      "Circuit breaker is OPEN",
    );
    expect(fn).not.toHaveBeenCalled();
  });

  it("transitions to HALF_OPEN after reset timeout", async () => {
    vi.useFakeTimers();
    const cb = new CircuitBreaker({ failureThreshold: 2, resetTimeoutMs: 1000 });
    const fail = async () => {
      throw new Error("fail");
    };

    // Open the breaker
    await Effect.runPromise(cb.execute(fromPromise(fail)).pipe(Effect.catch(() => Effect.void)));
    await Effect.runPromise(cb.execute(fromPromise(fail)).pipe(Effect.catch(() => Effect.void)));
    expect(cb.getState()).toBe("OPEN");

    // Advance time past resetTimeout
    vi.advanceTimersByTime(1100);
    expect(cb.getState()).toBe("HALF_OPEN");
  });

  it("rejects concurrent callers in HALF_OPEN state", async () => {
    vi.useFakeTimers();
    const cb = new CircuitBreaker({ failureThreshold: 2, resetTimeoutMs: 1000 });
    const fail = async () => {
      throw new Error("fail");
    };

    await Effect.runPromise(cb.execute(fromPromise(fail)).pipe(Effect.catch(() => Effect.void)));
    await Effect.runPromise(cb.execute(fromPromise(fail)).pipe(Effect.catch(() => Effect.void)));
    vi.advanceTimersByTime(1100);
    expect(cb.getState()).toBe("HALF_OPEN");

    let resolveTrial: ((value: string) => void) | undefined;
    const trial = new Promise<string>((resolve) => {
      resolveTrial = resolve;
    });

    const first = Effect.runPromise(cb.execute(fromPromise(() => trial)));
    await Promise.resolve();
    expect(cb.getState()).toBe("HALF_OPEN");

    const second = cb.execute(fromPromise(async () => "never"));
    await expect(Effect.runPromise(second)).rejects.toThrow("Circuit breaker is HALF_OPEN");

    resolveTrial!("recovered");
    const result = await first;
    expect(result).toBe("recovered");
    expect(cb.getState()).toBe("CLOSED");
  });

  it("reopens on half-open failure", async () => {
    vi.useFakeTimers();
    const cb = new CircuitBreaker({ failureThreshold: 2, resetTimeoutMs: 1000 });
    const fail = async () => {
      throw new Error("fail");
    };

    await Effect.runPromise(cb.execute(fromPromise(fail)).pipe(Effect.catch(() => Effect.void)));
    await Effect.runPromise(cb.execute(fromPromise(fail)).pipe(Effect.catch(() => Effect.void)));
    vi.advanceTimersByTime(1100);
    expect(cb.getState()).toBe("HALF_OPEN");

    await Effect.runPromise(cb.execute(fromPromise(fail)).pipe(Effect.catch(() => Effect.void)));
    expect(cb.getState()).toBe("OPEN");
  });

  it("does NOT trip on non-retriable business-logic errors when classifier provided", async () => {
    const cb = new CircuitBreaker({ failureThreshold: 3, resetTimeoutMs: 60_000 });
    const businessError = new Error("insufficient token balance");

    for (let i = 0; i < 5; i++) {
      await Effect.runPromise(
        cb
          .execute(
            fromPromise(async () => {
              throw businessError;
            }),
            () => false,
          )
          .pipe(Effect.catch(() => Effect.void)),
      );
    }

    expect(cb.getState()).toBe("CLOSED");
    expect(cb["consecutiveFailures"]).toBe(0);
  });

  it("DOES trip on retriable network errors when classifier provided", async () => {
    const cb = new CircuitBreaker({ failureThreshold: 3, resetTimeoutMs: 60_000 });
    const networkError = Object.assign(new Error("connect ECONNREFUSED"), {
      code: "ECONNREFUSED",
    });

    for (let i = 0; i < 3; i++) {
      await Effect.runPromise(
        cb
          .execute(
            fromPromise(async () => {
              throw networkError;
            }),
            () => true,
          )
          .pipe(Effect.catch(() => Effect.void)),
      );
    }

    expect(cb.getState()).toBe("OPEN");
  });

  it("classifier defaults to counting all errors when omitted", async () => {
    const cb = new CircuitBreaker({ failureThreshold: 2, resetTimeoutMs: 60_000 });

    for (let i = 0; i < 2; i++) {
      await Effect.runPromise(
        cb
          .execute(
            fromPromise(async () => {
              throw new Error("any error");
            }),
          )
          .pipe(Effect.catch(() => Effect.void)),
      );
    }

    expect(cb.getState()).toBe("OPEN");
  });

  it("resets failure count on success even after retriable failures", async () => {
    const cb = new CircuitBreaker({ failureThreshold: 3, resetTimeoutMs: 60_000 });
    const networkError = Object.assign(new Error("ETIMEDOUT"), { code: "ETIMEDOUT" });

    await Effect.runPromise(
      cb
        .execute(
          fromPromise(async () => {
            throw networkError;
          }),
          () => true,
        )
        .pipe(Effect.catch(() => Effect.void)),
    );
    await Effect.runPromise(
      cb
        .execute(
          fromPromise(async () => {
            throw networkError;
          }),
          () => true,
        )
        .pipe(Effect.catch(() => Effect.void)),
    );

    expect(cb["consecutiveFailures"]).toBe(2);

    await Effect.runPromise(
      cb.execute(
        fromPromise(async () => "recovered"),
        () => true,
      ),
    );
    expect(cb["consecutiveFailures"]).toBe(0);
    expect(cb.getState()).toBe("CLOSED");
  });
});

// ── isRpcNetworkError ─────────────────────────────────────────────

describe("isRpcNetworkError", () => {
  it("returns true for ECONNREFUSED", () => {
    const err = Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" });
    expect(isRpcNetworkError(err)).toBe(true);
  });

  it("returns true for ETIMEDOUT", () => {
    const err = Object.assign(new Error("connect ETIMEDOUT"), { code: "ETIMEDOUT" });
    expect(isRpcNetworkError(err)).toBe(true);
  });

  it("returns true for ENOTFOUND", () => {
    const err = Object.assign(new Error("getaddrinfo ENOTFOUND"), { code: "ENOTFOUND" });
    expect(isRpcNetworkError(err)).toBe(true);
  });

  it("returns true for ECONNRESET", () => {
    const err = Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" });
    expect(isRpcNetworkError(err)).toBe(true);
  });

  it("returns true for HTTP 429", () => {
    expect(isRpcNetworkError({ code: 429 })).toBe(true);
  });

  it("returns true for Helius JSON-RPC rate-limit code -32005", () => {
    expect(isRpcNetworkError({ code: -32005 })).toBe(true);
  });

  it("returns true for error message containing 429", () => {
    expect(isRpcNetworkError(new Error("rate limited: HTTP 429"))).toBe(true);
  });

  it("returns true for error message containing HTTP 5xx", () => {
    expect(isRpcNetworkError(new Error("HTTP 502 Bad Gateway"))).toBe(true);
  });

  it("returns true for fetch failed TypeError", () => {
    expect(isRpcNetworkError(new TypeError("fetch failed"))).toBe(true);
  });

  it("returns true for network TypeError", () => {
    expect(isRpcNetworkError(new TypeError("Network request failed"))).toBe(true);
  });

  it("returns false for business-logic errors", () => {
    expect(isRpcNetworkError(new Error("insufficient token balance"))).toBe(false);
  });

  it("returns false for AdapterError-like objects", () => {
    expect(isRpcNetworkError({ _tag: "AdapterError", message: "No wallet configured" })).toBe(
      false,
    );
  });

  it("returns true for HTTP 400 (endpoint rejects the request — rotate)", () => {
    expect(isRpcNetworkError({ code: 400 })).toBe(true);
  });

  it("returns true for HTTP 404", () => {
    expect(isRpcNetworkError({ code: 404 })).toBe(true);
  });

  it("returns true for a DRPC free-plan 'chain is not available' 400 message", () => {
    expect(
      isRpcNetworkError(
        new Error(
          '400 Bad Request: {"jsonrpc":"2.0","error":{"message":"chain is not available on free plan, please upgrade to paid plan","code":35}}',
        ),
      ),
    ).toBe(true);
  });

  it("classifies an endpoint that excludes token-account secondary indexes as a capability failure to rotate past", () => {
    const err = new Error(
      "failed to get token accounts owned by account 72JLRhFo3u1qxA6qnH6tduqtw1oj88PChf67WNFhHxds: TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb excluded from account secondary indexes; this RPC method unavailable for key",
    );
    expect(isEndpointCapabilityError(err)).toBe(true);
    expect(isRpcNetworkError(err)).toBe(true);
  });

  it("returns false for null", () => {
    expect(isRpcNetworkError(null)).toBe(false);
  });

  it("returns false for undefined", () => {
    expect(isRpcNetworkError(undefined)).toBe(false);
  });
});

describe("safeErrorMessage redaction", () => {
  it("redacts the full Authorization header value including multi-word credentials", () => {
    expect(safeErrorMessage(new Error("Authorization: Custom credential"))).toBe(
      "Authorization: ***",
    );
  });

  it("redacts Bearer, Basic, and token schemes", () => {
    expect(safeErrorMessage(new Error("Authorization: Bearer abc123"))).toBe("Authorization: ***");
    expect(safeErrorMessage(new Error("Authorization: Basic dXNlcjpwYXNz"))).toBe(
      "Authorization: ***",
    );
  });

  it("redacts query-string and structured credential keys", () => {
    expect(safeErrorMessage(new Error("https://rpc.example.com?api-key=secret"))).toBe(
      "https://rpc.example.com?api-key=***",
    );
    expect(safeErrorMessage(new Error('{"token":"secret"}'))).toBe('{"token":"***"}');
  });

  it("does not let a redacted Authorization leak the next line", () => {
    expect(safeErrorMessage(new Error("Authorization: Custom credential\nnext line"))).toBe(
      "Authorization: ***\nnext line",
    );
  });
});

// ── retry total sleep budget (AX-X) ───────────────────────────────

describe("retryEffectWithBackoff total sleep budget", () => {
  const rateLimited = (retryAfterSeconds?: string) => {
    const err = Object.assign(new Error("HTTP 429 Too Many Requests"), { code: 429 });
    if (retryAfterSeconds !== undefined) {
      Object.assign(err, { headers: { get: () => retryAfterSeconds } });
    }
    return err;
  };

  it("fails fast instead of sleeping past the budget on a huge Retry-After", async () => {
    let attempts = 0;
    const effect = fromPromise(async () => {
      attempts++;
      throw rateLimited("120");
    });
    const startedAt = Date.now();
    await expect(
      Effect.runPromise(
        retryEffectWithBackoff(effect, {
          maxRetries: 5,
          baseDelayMs: 1,
          rateLimitBaseDelayMs: 1,
          maxTotalRetryDelayMs: 1_000,
        }),
      ),
    ).rejects.toThrow("429");
    // One attempt only: the 120s Retry-After exceeds the 1s budget, so no
    // sleep happened (the run would otherwise take minutes).
    expect(attempts).toBe(1);
    expect(Date.now() - startedAt).toBeLessThan(5_000);
  });

  it("still retries within budget and honours a small Retry-After", async () => {
    let attempts = 0;
    const effect = fromPromise(async () => {
      attempts++;
      if (attempts === 1) throw rateLimited("0");
      return "recovered";
    });
    const result = await Effect.runPromise(
      retryEffectWithBackoff(effect, {
        maxRetries: 2,
        baseDelayMs: 1,
        rateLimitBaseDelayMs: 1,
        maxTotalRetryDelayMs: 30_000,
      }),
    );
    expect(result).toBe("recovered");
    expect(attempts).toBe(2);
  });
});

// ── RateLimitCooldown (AX-X 429 dampening) ────────────────────────

describe("RateLimitCooldown", () => {
  it("isRateLimitError covers 429 code, -32005, and message phrasing only", () => {
    expect(isRateLimitError({ code: 429 })).toBe(true);
    expect(isRateLimitError({ code: -32005 })).toBe(true);
    expect(isRateLimitError(new Error("HTTP 429"))).toBe(true);
    expect(isRateLimitError(new Error("RPC request timeout after 15s"))).toBe(false);
    expect(isRateLimitError({ code: 500 })).toBe(false);
  });

  it("trips for the Retry-After window, then expires", () => {
    const cooldown = new RateLimitCooldown();
    const err = Object.assign(new Error("429"), { headers: { get: () => "2" } });
    expect(cooldown.trip(err, 1_000)).toBe(2_000);
    expect(cooldown.isCooling(1_000)).toBe(true);
    expect(cooldown.isCooling(2_999)).toBe(true);
    expect(cooldown.isCooling(3_000)).toBe(false);
    expect(cooldown.remainingMs(1_500)).toBe(1_500);
  });

  it("falls back to 30s without Retry-After and never shortens an active window", () => {
    const cooldown = new RateLimitCooldown();
    expect(rateLimitCooldownMs(new Error("429"))).toBe(30_000);
    cooldown.trip(new Error("429"), 1_000);
    // A shorter later trip must not pull the window earlier.
    cooldown.trip(Object.assign(new Error("429"), { headers: { get: () => "1" } }), 2_000);
    expect(cooldown.isCooling(30_999)).toBe(true);
    expect(cooldown.isCooling(31_000)).toBe(false);
  });

  it("clear() on success reopens the endpoint immediately", () => {
    const cooldown = new RateLimitCooldown();
    cooldown.trip(new Error("429"), 1_000);
    expect(cooldown.isCooling(1_500)).toBe(true);
    cooldown.clear();
    expect(cooldown.isCooling(1_500)).toBe(false);
    expect(cooldown.remainingMs(1_500)).toBe(0);
  });

  it("a success clears a window that predates it, but never one a concurrent 429 set", () => {
    // Read A starts at t=1000; read B starts at t=1001 and is rate-limited at
    // t=1002. A then succeeds. A's success must not erase B's cooldown, or the
    // next call goes straight back to the endpoint that just refused us.
    const raced = new RateLimitCooldown();
    raced.trip(new Error("429"), 1_002);
    raced.clearIfTrippedBefore(1_000);
    expect(raced.isCooling(1_500)).toBe(true);

    // A window already in place when the attempt started is stale: this
    // attempt just proved the endpoint serves again.
    const stale = new RateLimitCooldown();
    stale.trip(new Error("429"), 900);
    stale.clearIfTrippedBefore(1_000);
    expect(stale.isCooling(1_500)).toBe(false);

    // Untripped endpoints stay untripped.
    const fresh = new RateLimitCooldown();
    fresh.clearIfTrippedBefore(1_000);
    expect(fresh.isCooling(1_500)).toBe(false);
  });
});

// ── isAmbiguousSendFailure ────────────────────────────────────────

describe("isAmbiguousSendFailure", () => {
  it("treats transport/endpoint failures as ambiguous (a copy may have landed)", () => {
    expect(isAmbiguousSendFailure(new Error("RPC request timeout after 15s"))).toBe(true);
    expect(isAmbiguousSendFailure(Object.assign(new Error("reset"), { code: "ECONNRESET" }))).toBe(
      true,
    );
    expect(isAmbiguousSendFailure({ code: 503, message: "service unavailable" })).toBe(true);
    expect(isAmbiguousSendFailure(Object.assign(new Error("429"), { code: 429 }))).toBe(true);
  });

  it("treats proven non-sends as definite", () => {
    // Circuit breaker open: the request was never issued.
    expect(
      isAmbiguousSendFailure(new CircuitBreakerOpenError({ message: "All RPC circuits are OPEN" })),
    ).toBe(false);
    // Provider answered with an auth/quota rejection before forwarding.
    expect(isAmbiguousSendFailure({ code: 401, message: "unauthorized" })).toBe(false);
    // Unsupported method: nothing was submitted.
    expect(isAmbiguousSendFailure({ code: -32601, message: "method not found" })).toBe(false);
    // Simulation/preflight rejection is a definite refusal.
    expect(isAmbiguousSendFailure(new Error("Transaction simulation failed: custom error"))).toBe(
      false,
    );
  });

  it("recognizes a multi-leg operation that preserved an earlier ambiguity", () => {
    expect(
      isAmbiguousSendFailure(
        new TxSendAmbiguityError({
          message: "an earlier send attempt may have forwarded the bytes",
        }),
      ),
    ).toBe(true);
  });
});

// ── SendSubmissionEvidence ────────────────────────────────────────

describe("SendSubmissionEvidence", () => {
  it("keeps a definite refusal definite when no earlier attempt could have submitted", () => {
    const evidence = new SendSubmissionEvidence();
    const refusal = new Error("Transaction simulation failed: custom program error 0x1");
    expect(evidence.record(refusal)).toBe(false);
    expect(evidence.terminal(refusal)).toBe(refusal);
  });

  it("preserves an earlier ambiguity when a later provider refuses", () => {
    // Regression (discussion r4990058665): the refusal only proves the LATER
    // provider never submitted; the timed-out copy may still land.
    const evidence = new SendSubmissionEvidence();
    const ambiguous = Object.assign(new Error("socket hang up"), { code: "ECONNRESET" });
    const refusal = new Error("Transaction simulation failed: custom program error 0x1");
    expect(evidence.record(ambiguous)).toBe(true);
    const terminal = evidence.terminal(refusal);
    expect(terminal).toBeInstanceOf(TxSendAmbiguityError);
    expect(terminal.message).toContain("socket hang up");
    // The refusal stays attached as the cause (evidence chain).
    expect(terminal.cause).toBe(refusal);
    // Routing is carried SEPARATELY from the ambiguity: the read pool must not
    // receive the bytes a provider refused (discussion r4990206886).
    const ambiguity = terminal instanceof TxSendAmbiguityError ? terminal : null;
    expect(ambiguity?.readPoolWithheld).toBe(true);
  });

  it("preserves an earlier ambiguity through a circuit-breaker error", () => {
    const evidence = new SendSubmissionEvidence();
    evidence.record(new Error("RPC request timeout after 15s"));
    const breaker = new CircuitBreakerOpenError({ message: "All RPC circuits are OPEN" });
    const terminal = evidence.terminal(breaker);
    expect(terminal).toBeInstanceOf(TxSendAmbiguityError);
    // A breaker means the endpoint is unavailable, not that the payload was
    // refused: the read-pool fallback stays open.
    const ambiguity = terminal instanceof TxSendAmbiguityError ? terminal : null;
    expect(ambiguity?.readPoolWithheld).toBeFalsy();
  });

  it("leaves an ambiguous terminal error unchanged", () => {
    const evidence = new SendSubmissionEvidence();
    evidence.record(Object.assign(new Error("reset"), { code: "ECONNRESET" }));
    const second = Object.assign(new Error("service unavailable"), { code: 503 });
    expect(evidence.terminal(second)).toBe(second);
  });
});
