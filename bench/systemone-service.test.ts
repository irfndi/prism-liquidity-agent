// oxlint-disable anti-slop/no-shape-in-symbol-names -- contract fixes deposit_shape_clear.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  consultSystemOneJudgments,
  SYSTEMONE_DISABLED,
  resolveSystemOneCredentials,
  resolveSystemOneTarget,
  type SystemOneConfigLike,
  type SystemOnePoolState,
} from "../engine/systemone-service.js";
import type { FetchLike } from "../engine/token-risk-service.js";
import {
  checkSystemOneCallBudget,
  resetSystemOneGateForTest,
  resetSystemOneVerdictCacheForTest,
} from "../engine/systemone-gate.js";
import { isolateSystemOneEnv } from "./helpers.js";

let restoreSystemOneEnv: (() => void) | undefined;

beforeEach(() => {
  restoreSystemOneEnv = isolateSystemOneEnv();
  resetSystemOneGateForTest();
  resetSystemOneVerdictCacheForTest();
});

afterEach(() => {
  restoreSystemOneEnv?.();
  restoreSystemOneEnv = undefined;
  resetSystemOneGateForTest();
  resetSystemOneVerdictCacheForTest();
});

interface SystemOneAnswers {
  readonly deposit_pick: {
    readonly type: string;
    readonly choice: string;
    readonly confidence: number;
  };
  readonly deposit_shape_clear: { readonly type: string; readonly noul: number };
  readonly toxic_flow: { readonly type: string; readonly noul: number };
  readonly recovery_hold: { readonly type: string; readonly noul: number };
  readonly oor_mean_revert: { readonly type: string; readonly noul: number };
  readonly drain_risk: { readonly type: string; readonly noul: number };
  readonly wash_manipulation: { readonly type: string; readonly noul: number };
  readonly spike_exhaustion: { readonly type: string; readonly noul: number };
  readonly rotation_worth_churn: { readonly type: string; readonly noul: number };
  readonly token_legit_ambiguous: { readonly type: string; readonly noul: number };
  readonly proposal_sanity: { readonly type: string; readonly noul: number };
  readonly alert_severity: { readonly type: string; readonly choice: string };
}

function fullAnswers(overrides: Partial<SystemOneAnswers> = {}): SystemOneAnswers {
  return {
    deposit_pick: { type: "choice", choice: "curve", confidence: 0.9 },
    deposit_shape_clear: { type: "noul", noul: 0.8 },
    toxic_flow: { type: "noul", noul: 0.1 },
    recovery_hold: { type: "noul", noul: 0.8 },
    oor_mean_revert: { type: "noul", noul: 0.6 },
    drain_risk: { type: "noul", noul: 0.05 },
    wash_manipulation: { type: "noul", noul: 0.02 },
    spike_exhaustion: { type: "noul", noul: 0.01 },
    rotation_worth_churn: { type: "noul", noul: 0.3 },
    token_legit_ambiguous: { type: "noul", noul: 0.7 },
    proposal_sanity: { type: "noul", noul: 0.85 },
    alert_severity: { type: "choice", choice: "info" },
    ...overrides,
  };
}

type SystemOneEnvelope =
  | {
      readonly model: string;
      readonly answers: SystemOneAnswers;
      readonly usage?: { readonly input_tokens: number; readonly output_tokens: number };
    }
  | {
      readonly success: boolean;
      readonly result: {
        readonly model: string;
        readonly answers: SystemOneAnswers;
        readonly usage?: { readonly input_tokens: number; readonly output_tokens: number };
      };
    };

function jsonResponse(
  status: number,
  envelope: SystemOneEnvelope | Record<string, never>,
): Response {
  return new Response(JSON.stringify(envelope), { status });
}

interface CapturedBody {
  readonly model: string;
  readonly questions: {
    readonly deposit_pick: unknown;
    readonly deposit_shape_clear: unknown;
    readonly toxic_flow: unknown;
    readonly recovery_hold: unknown;
    readonly oor_mean_revert: unknown;
    readonly drain_risk: unknown;
    readonly wash_manipulation: unknown;
    readonly spike_exhaustion: unknown;
    readonly rotation_worth_churn: unknown;
    readonly token_legit_ambiguous: unknown;
    readonly proposal_sanity: unknown;
    readonly alert_severity: unknown;
  };
}

function throwingFetch(): FetchLike {
  return async () => {
    throw new Error("must not fetch");
  };
}

interface FixedFetch {
  readonly fetchImpl: FetchLike;
  readonly calls: () => number;
}

function fixedFetch(response: Response): FixedFetch {
  let count = 0;
  const calls = () => count;
  const fetchImpl: FetchLike = async () => {
    count += 1;
    return response;
  };
  return { fetchImpl, calls };
}

describe("resolveSystemOneCredentials", () => {
  it("reads CLOUDFLARE_ACCOUNT_ID + CLOUDFLARE_API_TOKEN, trimmed", () => {
    expect(
      resolveSystemOneCredentials({
        CLOUDFLARE_ACCOUNT_ID: " acct ",
        CLOUDFLARE_API_TOKEN: " tok ",
      }),
    ).toEqual({ accountId: "acct", apiToken: "tok" });
  });
  it("returns empty credentials when neither is set", () => {
    expect(resolveSystemOneCredentials({})).toEqual({ accountId: "", apiToken: "" });
  });
});

describe("consultSystemOneJudgments", () => {
  const pool: SystemOnePoolState = {
    poolAddress: "pool",
    tokenXSymbol: "SOL",
    tokenYSymbol: "USDC",
    tvlUsd: 100000,
    volume24hUsd: 50000,
    fees24hUsd: 100,
    statsSource: "datapi",
    volumeAuthenticityKnown: true,
    feeIlRatioKnown: true,
    binUtilizationKnown: true,
    feeIlRatio: 2,
    volumeAuthenticity: 0.9,
    binUtilization: 0.5,
    volatilityStddev: 1.5,
    netDriftBins: 2,
    activeBinId: 100,
    binStep: 20,
  };
  const config: SystemOneConfigLike = {
    systemOneEnabled: true,
    cloudflareAccountId: "acct",
    cloudflareApiToken: "k",
  };

  it("returns disabled when explicit empty credentials are configured", async () => {
    const out = await consultSystemOneJudgments(
      pool,
      { systemOneEnabled: true, cloudflareAccountId: "", cloudflareApiToken: "" },
      {
        fetchImpl: throwingFetch(),
      },
    );
    expect(out).toEqual(SYSTEMONE_DISABLED);
  });

  it("records the durable budget reservation before transport and drops it on a local refusal", async () => {
    const events: string[] = [];
    const out = await consultSystemOneJudgments(pool, config, {
      reserveBudget: (notice) => {
        events.push(`reserve:${notice.requestId}`);
      },
      releaseBudgetReservation: (requestId) => {
        events.push(`release:${requestId}`);
      },
      fetchImpl: async () => {
        events.push("fetch");
        return jsonResponse(200, {
          success: true,
          result: { model: "clef-2", answers: fullAnswers() },
        });
      },
    });
    expect(out.ok).toBe(true);
    expect(events[0]?.startsWith("reserve:")).toBe(true);
    expect(events[1]).toBe("fetch");

    const refusedEvents: string[] = [];
    const refused = await consultSystemOneJudgments(
      pool,
      {
        systemOneEnabled: true,
        systemOneProvider: "openrouter",
        systemOneModel: "gpt-6-luna",
        systemOneBaseUrl: "http://remote.example/v1/chat/completions",
        systemOneApiKey: "secret",
      },
      {
        reserveBudget: (notice) => {
          refusedEvents.push(`reserve:${notice.requestId}`);
        },
        releaseBudgetReservation: (requestId) => {
          refusedEvents.push(`release:${requestId}`);
        },
        fetchImpl: async () => {
          refusedEvents.push("fetch");
          return new Response("{}", { status: 200 });
        },
      },
    );
    expect(refused.providerAttempted).toBe(false);
    expect(refused.failure).toBe("insecure_url");
    // Transport validation runs BEFORE booking: no durable row to clean up.
    expect(refusedEvents).toEqual([]);
  });

  it("defers a paid call when the durable reservation write fails", async () => {
    let calls = 0;
    const out = await consultSystemOneJudgments(pool, config, {
      reserveBudget: () => {
        throw new Error("budget ledger unavailable");
      },
      fetchImpl: async () => {
        calls += 1;
        return jsonResponse(200, {
          success: true,
          result: { model: "clef-2", answers: fullAnswers() },
        });
      },
    });
    expect(out.ok).toBe(false);
    expect(out.failure).toBe("budget");
    expect(out.providerAttempted).toBe(false);
    expect(calls).toBe(0);
    // The in-memory reservation is released: the next call is not charged.
    expect(checkSystemOneCallBudget({ dailyBudgetUsd: 5 }).callsThisHour).toBe(0);
  });

  it("passes redirect:'error' so credentials never follow a redirect", async () => {
    let redirectMode: RequestRedirect | undefined;
    const out = await consultSystemOneJudgments(pool, config, {
      fetchImpl: async (_input, init) => {
        redirectMode = init?.redirect;
        throw new TypeError("redirect blocked");
      },
    });
    expect(redirectMode).toBe("error");
    expect(out.ok).toBe(false);
    expect(out.failure).toBe("error");
    expect(out.providerAttempted).toBe(true);
  });

  it("does not price a local built-in model as free on a hosted endpoint", async () => {
    const hostedConfig: SystemOneConfigLike = {
      systemOneEnabled: true,
      systemOneProvider: "systemone-compat",
      systemOneModel: "nemotron-3.5-decision",
      systemOneBaseUrl: "https://hosted.example/v1/chat/completions",
      systemOneApiKey: "hosted-key",
    };
    let calls = 0;
    const chatResponse = (): Response =>
      new Response(
        JSON.stringify({
          choices: [{ message: { content: JSON.stringify({ answers: fullAnswers() }) } }],
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    const blocked = await consultSystemOneJudgments(pool, hostedConfig, {
      fetchImpl: async () => {
        calls += 1;
        return chatResponse();
      },
    });
    expect(blocked.failure).toBe("budget");
    expect(blocked.providerAttempted).toBe(false);
    expect(calls).toBe(0);

    resetSystemOneGateForTest();
    const optedOut = await consultSystemOneJudgments(
      pool,
      { ...hostedConfig, systemOneDailyBudgetUsd: 0 },
      {
        fetchImpl: async () => {
          calls += 1;
          return chatResponse();
        },
      },
    );
    expect(optedOut.ok).toBe(true);
    expect(calls).toBe(1);
  });

  it("requires a key for a hosted endpoint even when the model profile is local", () => {
    const target = resolveSystemOneTarget({
      systemOneEnabled: true,
      systemOneProvider: "systemone-compat",
      systemOneModel: "nemotron-3.5-decision",
      systemOneBaseUrl: "https://hosted.example/v1/chat/completions",
    });
    expect(target.ready).toBe(false);
    expect(target.missingCredentials).toContain("SYSTEMONE_API_KEY");
  });

  it("posts Clef-2 REST shape to the account-scoped URL and unwraps result", async () => {
    let seenUrl = "";
    let seenBody = "";
    const fetchImpl: FetchLike = async (input, init) => {
      seenUrl = input instanceof URL ? input.href : input instanceof Request ? input.url : input;
      // SAFETY: the service under test always sends a JSON string body (postSystemOneRequest in engine/systemone-service.ts).
      seenBody = init?.body as string;
      return jsonResponse(200, {
        success: true,
        result: {
          model: "clef-2",
          answers: fullAnswers({
            deposit_pick: { type: "choice", choice: "curve", confidence: 0.9 },
            toxic_flow: { type: "noul", noul: 0.1 },
            recovery_hold: { type: "noul", noul: 0.8 },
            drain_risk: { type: "noul", noul: 0.05 },
          }),
          usage: { input_tokens: 10, output_tokens: 0 },
        },
      });
    };
    const out = await consultSystemOneJudgments(pool, config, { fetchImpl });
    expect(seenUrl).toBe(
      "https://api.cloudflare.com/client/v4/accounts/acct/ai/run/@cf/cloudflare/clef-2",
    );
    // SAFETY: seenBody is the exact JSON text this service serialized in the same test (captured from the fetch init above).
    const body = JSON.parse(seenBody) as CapturedBody;
    expect(body.model).toBe("clef-2");
    // In-range verified pool: only the 6 core regime/stress/deposit questions are requested.
    expect(Object.keys(body.questions).sort()).toEqual([
      "deposit_pick",
      "deposit_shape_clear",
      "drain_risk",
      "spike_exhaustion",
      "toxic_flow",
      "wash_manipulation",
    ]);
    expect(body.questions).not.toHaveProperty("alert_severity");
    expect(body.questions).not.toHaveProperty("proposal_sanity");
    expect(out.ok).toBe(true);
    expect(out.depositPick).toBe("curve");
    // Unrequested questions stay null even when the provider returns extras.
    expect(out.recoveryHoldNoul).toBeNull();
    expect(out.alertSeverity).toBeNull();
    expect(out.regimeStressNoul).toBe(0.05);
  });

  it("parses all atomic judgments from one batched call", async () => {
    const { fetchImpl, calls } = fixedFetch(
      jsonResponse(200, {
        model: "clef-2",
        answers: fullAnswers({
          deposit_pick: { type: "choice", choice: "bidask", confidence: 0.8 },
          toxic_flow: { type: "noul", noul: 0.72 },
          recovery_hold: { type: "noul", noul: 0.3 },
          drain_risk: { type: "noul", noul: 0.1 },
          wash_manipulation: { type: "noul", noul: 0.2 },
          spike_exhaustion: { type: "noul", noul: 0.4 },
          alert_severity: { type: "choice", choice: "action_needed" },
        }),
        usage: { input_tokens: 1, output_tokens: 1 },
      }),
    );
    const out = await consultSystemOneJudgments({ ...pool, oorState: "out_of_range" }, config, {
      fetchImpl,
      questionOptions: { includeAlert: true },
    });
    expect(out.ok).toBe(true);
    expect(out.depositPick).toBe("bidask");
    expect(out.depositConfidence).toBe(0.8);
    expect(out.toxicFlowNoul).toBe(0.72);
    expect(out.recoveryHoldNoul).toBe(0.3);
    expect(out.drainRiskNoul).toBe(0.1);
    expect(out.washManipulationNoul).toBe(0.2);
    expect(out.spikeExhaustionNoul).toBe(0.4);
    expect(out.regimeStressNoul).toBe(0.4);
    expect(out.alertSeverity).toBe("action_needed");
    expect(calls()).toBe(1);
  });

  it("fails open on 429 without retry", async () => {
    const { fetchImpl, calls } = fixedFetch(jsonResponse(429, {}));
    const out = await consultSystemOneJudgments(pool, config, { fetchImpl });
    expect(out.ok).toBe(false);
    expect(out.failure).toBe("rate_limited");
    expect(calls()).toBe(1);
  });

  it("fails open on transport error", async () => {
    const out = await consultSystemOneJudgments(pool, config, { fetchImpl: throwingFetch() });
    expect(out.ok).toBe(false);
    expect(out.failure).toBe("error");
  });

  it("times out when the response body stalls after headers (M1)", async () => {
    // Headers arrive immediately; the body never emits a chunk. The abort
    // timer must cover response.json(), not just the fetch promise.
    const stallingFetch: FetchLike = async (_input, init) => {
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          init?.signal?.addEventListener("abort", () => controller.error(new Error("aborted")), {
            once: true,
          });
        },
      });
      return new Response(stream, {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    };
    const startedAt = Date.now();
    const out = await consultSystemOneJudgments(
      pool,
      { ...config, systemOneTimeoutMs: 100 },
      { fetchImpl: stallingFetch },
    );
    expect(out.ok).toBe(false);
    expect(out.failure).toBe("timeout");
    expect(Date.now() - startedAt).toBeLessThan(5_000);
  });
});

describe("systemOneStressHalvesSize (paper-only soft gate)", () => {
  it("halves on stress at/above threshold with ok:true", async () => {
    const { systemOneStressHalvesSize } = await import("../engine/program.js");
    expect(systemOneStressHalvesSize({ ok: true, regimeStressNoul: 0.35 }, 0.35)).toBe(true);
    expect(systemOneStressHalvesSize({ ok: true, regimeStressNoul: 0.61 }, 0.35)).toBe(true);
  });

  it("fails open below threshold, on !ok, null, or NaN stress", async () => {
    const { systemOneStressHalvesSize } = await import("../engine/program.js");
    expect(systemOneStressHalvesSize({ ok: true, regimeStressNoul: 0.34 }, 0.35)).toBe(false);
    expect(systemOneStressHalvesSize({ ok: false, regimeStressNoul: 0.9 }, 0.35)).toBe(false);
    expect(systemOneStressHalvesSize({ ok: true, regimeStressNoul: null }, 0.35)).toBe(false);
    expect(systemOneStressHalvesSize({ ok: true, regimeStressNoul: Number.NaN }, 0.35)).toBe(false);
    expect(systemOneStressHalvesSize(null, 0.35)).toBe(false);
  });
});
