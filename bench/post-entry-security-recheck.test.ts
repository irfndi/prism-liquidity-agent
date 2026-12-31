/**
 * Issue #554 Track 1 — continuous post-entry security re-check for held
 * positions.
 *
 * Failure modes enumerated BEFORE the code:
 *  1. Pure evaluator precedence:
 *     - Data API `isBlacklisted=true` MUST force exit (`datapi-blacklisted`)
 *       and is NEVER exempted by stablecoin/verified flags.
 *     - `blacklist.checkPool` hit MUST force exit (`blacklist-hit`) even for
 *       verified/stablecoin legs.
 *     - Jupiter `isSus` / GoPlus hard-risk MUST force exit BEFORE any verified
 *       exemption (`jupiter-sus` / `goplus-hard-risk`).
 *     - Untrusted freeze ONLY on a POSITIVE freeze signal (Data API false or
 *       on-chain authority set), NEVER on null/unknown; respects
 *       `STABLECOIN_MINTS`, `datapiVerified`, `jupiterVerified`, and
 *       `FREEZE_SMART_SCREENING=true`.
 *     - Missing/unknown inputs fail SAFE (`shouldExit: false`).
 *  2. Adapter (`evaluatePostEntrySecurityExit`):
 *     - Data API blacklist short-circuits with zero RPC/token-risk calls.
 *     - `blacklist.checkPool` BlacklistError → hit; generic Error → fail safe.
 *     - `getMintAuthorities` failure → fail safe (never force-exit).
 *     - `consultTokenRisks` failure → fail safe (never force-exit).
 *     - Stablecoin-only / disabled overlay → zero token-risk fetch.
 *  3. Cycle wiring (`runPhase1ExitEvaluation`):
 *     - Held pool + Data API blacklist / blacklist hit / Jupiter isSus emits a
 *       deterministic confidence-1 `[post-entry-security]` EXIT even for a
 *       `hot-window` position (before the hot-lane skip).
 *     - Transport failures never emit the post-entry EXIT.
 *     - Positionless pools never invoke the post-entry gate.
 */
import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import {
  POST_ENTRY_SECURITY_TAG,
  evaluatePostEntrySecurityRecheck,
  type PostEntrySecurityFreezeLeg,
  type PostEntrySecurityVerdict,
} from "../engine/post-entry-security-recheck.js";
import type { LivePoolFrame } from "../engine/cycle/live-pool-types.js";
import type { LiveProgramRuntime } from "../engine/cycle/live-program-types.js";
import type { PositionRecord } from "../engine/db-service.js";
import type { AgentDecision, PoolState } from "../engine/types.js";
import { evaluatePostEntrySecurityExit } from "../engine/cycle/post-entry-security-gate.js";
import { classifyExitCooldownTrigger } from "../engine/cycle/program-policy.js";
import { createExitEvaluationHelpers } from "../engine/cycle/live-exit-evaluation.js";
import { program } from "../engine/program.js";
import { BlacklistError } from "../engine/errors.js";
import { BlacklistLive } from "../engine/blacklist-service.js";
import { StrategyLive } from "../engine/strategy-service.js";
import { DbLive } from "../engine/db-service.js";
import { MemoryLive } from "../engine/memory-service.js";
import { RiskLive } from "../engine/risk-service.js";
import { AuditLive } from "../engine/audit-service.js";
import { AgentStateMutable } from "../engine/state-service.js";
import { ConfigService, type AppConfig } from "../engine/config-service.js";
import { clearTokenRiskCache } from "../engine/token-risk-service.js";
import { clearGoPlusCache } from "../engine/goplus-token-security.js";
import { resetGeckoOhlcvCache } from "../engine/gecko-ohlcv-service.js";
import { clearRugCheckReportCache } from "../engine/rugcheck-service.js";
import {
  AdapterService,
  BlacklistService,
  AuditService,
  ScreenerService,
  RevenueConfigService,
  HttpStatusServerService,
  EntryPrepService,
  MeteoraDatapiService,
  GeckoTerminalService,
  AlertService,
  DbService,
  type AdapterApi,
  type BlacklistApi,
  type DbApi,
  type MeteoraDatapiApi,
  type MeteoraPoolStats,
} from "../engine/services.js";
import { stringifySafe } from "../engine/bigint-json.js";
import {
  asOwner,
  defaultAppConfig,
  makeAdapter,
  makeDatapiStats,
  makePool,
  makePosition,
  makeTestLayer,
  mockFetch,
  runProgramCycle,
} from "./helpers.js";

const POOL = "PostEntrySecPool111111111111111111111111111111";
const SOL_MINT = "So11111111111111111111111111111111111111112";
const MEME_MINT = "MemeSecToken111111111111111111111111111111111";
const USDT_MINT = "Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB";
const USDC_MINT = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";

/** Pool fixture whose legs match the adapter-test `poolView` mints/symbols. */
function heldPool(): PoolState {
  return makePool({
    address: POOL,
    tokenX: SOL_MINT,
    tokenY: MEME_MINT,
    tokenXSymbol: "SOL",
    tokenYSymbol: "MEME",
  });
}

const tmpDir = path.resolve("bench/tmp-post-entry-security");
const deployerPath = path.join(tmpDir, "deployer-blacklist.json");
const tokenPath = path.join(tmpDir, "token-blacklist.json");

function writeBlacklistFiles(deployers: ReadonlyArray<string>, tokens: ReadonlyArray<string>) {
  fs.mkdirSync(tmpDir, { recursive: true });
  fs.writeFileSync(deployerPath, stringifySafe(deployers));
  fs.writeFileSync(tokenPath, stringifySafe(tokens));
}

beforeEach(() => {
  clearTokenRiskCache();
  clearGoPlusCache();
  resetGeckoOhlcvCache();
  clearRugCheckReportCache();
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  clearTokenRiskCache();
  clearGoPlusCache();
  resetGeckoOhlcvCache();
  clearRugCheckReportCache();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

function expectExit(
  verdict: PostEntrySecurityVerdict,
): Extract<PostEntrySecurityVerdict, { readonly shouldExit: true }> {
  if (!verdict.shouldExit) throw new Error("expected shouldExit=true");
  return verdict;
}

// ─── 1. Pure evaluator ───────────────────────────────────────────────────────

function freezeLeg(
  overrides: Partial<PostEntrySecurityFreezeLeg> = {},
): PostEntrySecurityFreezeLeg {
  return {
    label: "MEME (MemeMint)",
    stablecoin: false,
    freezeSignal: "enabled",
    datapiVerification: "unverified",
    jupiterVerification: "unverified",
    ...overrides,
  };
}

describe("post-entry security pure evaluator", () => {
  it("returns no exit for missing/unknown inputs (fail safe)", () => {
    expect(evaluatePostEntrySecurityRecheck({ freeze: null })).toEqual({
      shouldExit: false,
      signal: null,
      reason: null,
    });
    expect(
      evaluatePostEntrySecurityRecheck({
        datapiBlacklisted: null,
        blacklistHitReason: "",
        jupiterSusLegs: ["  "],
        freeze: { legs: [], freezeSmartScreening: false },
      }),
    ).toEqual({ shouldExit: false, signal: null, reason: null });
  });

  it("forces exit on Data API blacklist and never exempts it", () => {
    const verdict = expectExit(
      evaluatePostEntrySecurityRecheck({
        datapiBlacklisted: true,
        blacklistHitReason: "local hit",
        jupiterSusLegs: ["MEME (MemeMint)"],
        freeze: {
          legs: [
            freezeLeg({
              stablecoin: true,
              datapiVerification: "verified",
              jupiterVerification: "verified",
            }),
          ],
        },
      }),
    );
    expect(verdict.signal).toBe("datapi-blacklisted");
    expect(verdict.reason.startsWith(POST_ENTRY_SECURITY_TAG)).toBe(true);
    expect(verdict.reason).toContain("blacklisted");
  });

  it("forces exit on a local/deployer blacklist hit", () => {
    const verdict = expectExit(
      evaluatePostEntrySecurityRecheck({
        datapiBlacklisted: false,
        blacklistHitReason: "Token Y MemeMint is blacklisted",
        freeze: null,
      }),
    );
    expect(verdict.signal).toBe("blacklist-hit");
    expect(verdict.reason).toContain("Token Y MemeMint is blacklisted");
  });

  it("forces exit on Jupiter isSus and GoPlus hard-risk BEFORE any verified exemption", () => {
    const sus = expectExit(
      evaluatePostEntrySecurityRecheck({
        jupiterSusLegs: ["MEME (MemeMint)"],
        freeze: {
          legs: [freezeLeg({ datapiVerification: "verified", jupiterVerification: "verified" })],
        },
      }),
    );
    expect(sus.signal).toBe("jupiter-sus");
    expect(sus.reason).toContain("MEME (MemeMint)");

    const goPlusOnly = expectExit(
      evaluatePostEntrySecurityRecheck({
        goPlusHardRiskLegs: ["MEME (MemeMint)"],
        freeze: { legs: [freezeLeg({ datapiVerification: "verified" })] },
      }),
    );
    expect(goPlusOnly.signal).toBe("goplus-hard-risk");
    expect(goPlusOnly.reason).toContain("contract-level hard risk");
  });

  it("joins every flagged leg label (both legs) into the exit reason", () => {
    const sus = expectExit(
      evaluatePostEntrySecurityRecheck({
        jupiterSusLegs: ["MEME (MemeMint)", "RUG (RugMint)"],
        freeze: null,
      }),
    );
    expect(sus.signal).toBe("jupiter-sus");
    expect(sus.reason).toContain("MEME (MemeMint), RUG (RugMint)");

    const goPlus = expectExit(
      evaluatePostEntrySecurityRecheck({
        goPlusHardRiskLegs: ["MEME (MemeMint)", "RUG (RugMint)"],
        freeze: null,
      }),
    );
    expect(goPlus.signal).toBe("goplus-hard-risk");
    expect(goPlus.reason).toContain("MEME (MemeMint), RUG (RugMint)");
  });

  it("forces exit on a positive untrusted freeze ONLY when both verifications are unverified", () => {
    const verdict = expectExit(
      evaluatePostEntrySecurityRecheck({
        freeze: { legs: [freezeLeg()], freezeSmartScreening: false },
      }),
    );
    expect(verdict.signal).toBe("untrusted-freeze");
    expect(verdict.reason).toContain("MEME (MemeMint)");
  });

  it("defers freeze-only liquidation when either verification source is unknown (provider outage)", () => {
    for (const leg of [
      freezeLeg({ datapiVerification: "unknown" }),
      freezeLeg({ jupiterVerification: "unknown" }),
      freezeLeg({ datapiVerification: "unknown", jupiterVerification: "unknown" }),
    ]) {
      expect(
        evaluatePostEntrySecurityRecheck({
          freeze: { legs: [leg], freezeSmartScreening: false },
        }),
      ).toEqual({ shouldExit: false, signal: null, reason: null });
    }
  });

  it("blacklist and hard-risk signals still force exit during a verification outage", () => {
    const blacklisted = expectExit(
      evaluatePostEntrySecurityRecheck({
        datapiBlacklisted: true,
        freeze: {
          legs: [freezeLeg({ datapiVerification: "unknown", jupiterVerification: "unknown" })],
        },
      }),
    );
    expect(blacklisted.signal).toBe("datapi-blacklisted");

    const sus = expectExit(
      evaluatePostEntrySecurityRecheck({
        jupiterSusLegs: ["MEME (MemeMint)"],
        freeze: {
          legs: [freezeLeg({ datapiVerification: "unknown", jupiterVerification: "unknown" })],
        },
      }),
    );
    expect(sus.signal).toBe("jupiter-sus");

    const goPlus = expectExit(
      evaluatePostEntrySecurityRecheck({
        goPlusHardRiskLegs: ["MEME (MemeMint)"],
        freeze: {
          legs: [freezeLeg({ datapiVerification: "unknown", jupiterVerification: "unknown" })],
        },
      }),
    );
    expect(goPlus.signal).toBe("goplus-hard-risk");
  });

  it("respects stablecoin, Data API verified, and Jupiter verified freeze exemptions", () => {
    for (const leg of [
      freezeLeg({ stablecoin: true }),
      freezeLeg({ datapiVerification: "verified" }),
      freezeLeg({ jupiterVerification: "verified" }),
    ]) {
      expect(
        evaluatePostEntrySecurityRecheck({ freeze: { legs: [leg], freezeSmartScreening: false } }),
      ).toEqual({ shouldExit: false, signal: null, reason: null });
    }
  });

  it("respects FREEZE_SMART_SCREENING=true (pre-entry admitted the unknown freeze leg)", () => {
    expect(
      evaluatePostEntrySecurityRecheck({
        freeze: { legs: [freezeLeg()], freezeSmartScreening: true },
      }),
    ).toEqual({ shouldExit: false, signal: null, reason: null });
  });

  it("never exits on disabled/unknown freeze signals", () => {
    for (const freezeSignal of ["disabled", "unknown"] as const) {
      const leg = freezeLeg({ freezeSignal });
      expect(
        evaluatePostEntrySecurityRecheck({ freeze: { legs: [leg], freezeSmartScreening: false } }),
      ).toEqual({ shouldExit: false, signal: null, reason: null });
    }
  });

  it("names only the untrusted leg when a sibling leg is verified", () => {
    const verdict = expectExit(
      evaluatePostEntrySecurityRecheck({
        freeze: {
          legs: [
            freezeLeg({
              label: "USDC (USDC)",
              stablecoin: true,
              freezeSignal: "enabled",
            }),
            freezeLeg({
              label: "MEME (MemeMint)",
              freezeSignal: "enabled",
              datapiVerification: "unverified",
            }),
          ],
          freezeSmartScreening: false,
        },
      }),
    );
    expect(verdict.signal).toBe("untrusted-freeze");
    expect(verdict.reason).toContain("MEME (MemeMint)");
    expect(verdict.reason).not.toContain("USDC (USDC)");
  });
});

// ─── 2. Adapter ──────────────────────────────────────────────────────────────

const poolView = {
  address: POOL,
  tokenX: SOL_MINT,
  tokenY: MEME_MINT,
  tokenXSymbol: "SOL",
  tokenYSymbol: "MEME",
};

function baseRuntime(overrides: {
  checkPool?: BlacklistApi["checkPool"];
  getMintAuthorities?: AdapterApi["getMintAuthorities"];
  config?: Partial<AppConfig>;
}) {
  return {
    blacklist: {
      isDeployerBlacklisted: () => false,
      isTokenBlacklisted: () => false,
      checkPool: overrides.checkPool ?? (() => Effect.void),
    },
    adapter: {
      getMintAuthorities:
        overrides.getMintAuthorities ??
        (() => Effect.succeed({ mintAuthority: null, freezeAuthority: null })),
    },
    config: defaultAppConfig({
      jupiterTokenRiskEnabled: false,
      ...overrides.config,
    }),
  };
}

function stats(overrides: Partial<MeteoraPoolStats> = {}): MeteoraPoolStats {
  return makeDatapiStats({
    address: POOL,
    tokenXFreezeAuthorityDisabled: true,
    tokenYFreezeAuthorityDisabled: true,
    ...overrides,
  });
}

function requestUrl(input: string | URL | Request): string {
  return input instanceof Request ? input.url : String(input);
}

describe("post-entry security cycle adapter", () => {
  it("Data API isBlacklisted=true exits immediately without mint-authority or token-risk calls", async () => {
    let mintCalls = 0;
    let checkCalls = 0;
    const rt = baseRuntime({
      getMintAuthorities: () =>
        Effect.sync(() => {
          mintCalls += 1;
          return { mintAuthority: null, freezeAuthority: null };
        }),
      checkPool: () =>
        Effect.sync(() => {
          checkCalls += 1;
          return undefined;
        }),
      config: { jupiterTokenRiskEnabled: true },
    });
    const verdict = await Effect.runPromise(
      evaluatePostEntrySecurityExit(rt, poolView, stats({ isBlacklisted: true })),
    );
    expect(expectExit(verdict).signal).toBe("datapi-blacklisted");
    expect(mintCalls).toBe(0);
    expect(checkCalls).toBe(0);
  });

  it("blacklist.checkPool BlacklistError forces exit even for a verified/stablecoin pool", async () => {
    const rt = baseRuntime({
      checkPool: () =>
        Effect.fail(new BlacklistError({ message: "Token X is blacklisted", poolAddress: POOL })),
    });
    const verdict = await Effect.runPromise(
      evaluatePostEntrySecurityExit(
        rt,
        poolView,
        stats({
          tokenXFreezeAuthorityDisabled: false,
          tokenYFreezeAuthorityDisabled: false,
          tokenXVerified: true,
          tokenYVerified: true,
        }),
      ),
    );
    const exit = expectExit(verdict);
    expect(exit.signal).toBe("blacklist-hit");
    expect(exit.reason).toContain("Token X is blacklisted");
  });

  it("blacklist.checkPool transport error fails SAFE (no exit)", async () => {
    const rt = baseRuntime({
      checkPool: () => Effect.fail(new Error("disk read failed")),
    });
    const verdict = await Effect.runPromise(evaluatePostEntrySecurityExit(rt, poolView, stats()));
    expect(verdict.shouldExit).toBe(false);
  });

  it("getMintAuthorities failure fails SAFE (no exit) when the Data API has no positive freeze signal", async () => {
    let checkDeployers: Array<string | undefined> = [];
    const rt = baseRuntime({
      getMintAuthorities: () => Effect.fail(new Error("rpc down")),
      checkPool: (_pool, _x, _y, depX, depY) =>
        Effect.sync(() => {
          checkDeployers = [depX, depY];
          return undefined;
        }),
    });
    const verdict = await Effect.runPromise(evaluatePostEntrySecurityExit(rt, poolView, stats()));
    expect(verdict.shouldExit).toBe(false);
    expect(checkDeployers).toEqual([undefined, undefined]);
  });

  it("still exits on an untrusted freeze when Data API is unverified and the on-chain authority read fails", async () => {
    const rt = baseRuntime({
      getMintAuthorities: () => Effect.fail(new Error("rpc down")),
    });
    const verdict = await Effect.runPromise(
      evaluatePostEntrySecurityExit(
        rt,
        poolView,
        stats({ tokenYFreezeAuthorityDisabled: false, tokenYVerified: false }),
      ),
    );
    expect(expectExit(verdict).signal).toBe("untrusted-freeze");
  });

  it("defers freeze-only liquidation when Data API verification is unknown (provider failure) and Jupiter is disabled", async () => {
    const rt = baseRuntime({
      config: { jupiterTokenRiskEnabled: false },
    });
    const verdict = await Effect.runPromise(
      evaluatePostEntrySecurityExit(rt, poolView, stats({ tokenYFreezeAuthorityDisabled: false })),
    );
    expect(verdict.shouldExit).toBe(false);
  });

  it("fails SAFE when datapiStats is null even with on-chain freeze authority set", async () => {
    const rt = baseRuntime({
      getMintAuthorities: () =>
        Effect.succeed({ mintAuthority: null, freezeAuthority: "FreezeAuth111" }),
      config: { jupiterTokenRiskEnabled: false },
    });
    const verdict = await Effect.runPromise(evaluatePostEntrySecurityExit(rt, poolView, null));
    expect(verdict.shouldExit).toBe(false);
  });

  it("detects a mid-position Jupiter isSus on a renounced-freeze token when overlay enabled", async () => {
    const restore = mockFetch(
      async () =>
        new Response(
          JSON.stringify([
            { address: MEME_MINT, audit: { isSus: true }, isVerified: null, organicScore: 5 },
          ]),
          { status: 200 },
        ),
    );
    try {
      const rt = baseRuntime({ config: { jupiterTokenRiskEnabled: true } });
      const verdict = await Effect.runPromise(evaluatePostEntrySecurityExit(rt, poolView, stats()));
      const exit = expectExit(verdict);
      expect(exit.signal).toBe("jupiter-sus");
      expect(exit.reason).toContain(`MEME (${MEME_MINT})`);
    } finally {
      restore();
    }
  });

  it("collects BOTH flagged legs into the exit reason (isSus and GoPlus hard-risk)", async () => {
    const mintA = "MemeLegA1111111111111111111111111111111111";
    const mintB = "MemeLegB1111111111111111111111111111111111";
    const twoLegPool = {
      ...poolView,
      tokenX: mintA,
      tokenY: mintB,
      tokenXSymbol: "LEGA",
      tokenYSymbol: "LEGB",
    };
    const restoreSus = mockFetch(
      async () =>
        new Response(
          JSON.stringify([
            { address: mintA, audit: { isSus: true }, isVerified: null },
            { address: mintB, audit: { isSus: true }, isVerified: null },
          ]),
          { status: 200 },
        ),
    );
    try {
      const rt = baseRuntime({ config: { jupiterTokenRiskEnabled: true } });
      const sus = await Effect.runPromise(evaluatePostEntrySecurityExit(rt, twoLegPool, stats()));
      const susExit = expectExit(sus);
      expect(susExit.signal).toBe("jupiter-sus");
      expect(susExit.reason).toContain(`LEGA (${mintA})`);
      expect(susExit.reason).toContain(`LEGB (${mintB})`);
    } finally {
      restoreSus();
    }

    clearTokenRiskCache();
    clearGoPlusCache();
    const restoreGoPlus = mockFetch(async (input: string | URL | Request) => {
      const url = requestUrl(input);
      if (url.includes("api.jup.ag/tokens/v2/search")) return new Response("[]", { status: 200 });
      if (url.includes("api.gopluslabs.io/api/v1/token")) {
        return new Response(JSON.stringify({ result: { access_token: "tok", expires_in: 3600 } }), {
          status: 200,
        });
      }
      if (url.includes("api.gopluslabs.io/api/v1/solana/token_security")) {
        return new Response(
          JSON.stringify({
            result: {
              [mintA]: { none_transferable: "1" },
              [mintB]: { none_transferable: "1" },
            },
          }),
          { status: 200 },
        );
      }
      return new Response("[]", { status: 200 });
    });
    try {
      const rt = baseRuntime({
        config: {
          jupiterTokenRiskEnabled: false,
          goPlusTokenRiskEnabled: true,
          goPlusApiKey: "app-key",
          goPlusApiSecret: "app-secret",
        },
      });
      const goPlus = await Effect.runPromise(
        evaluatePostEntrySecurityExit(rt, twoLegPool, stats()),
      );
      const goPlusExit = expectExit(goPlus);
      expect(goPlusExit.signal).toBe("goplus-hard-risk");
      expect(goPlusExit.reason).toContain(`LEGA (${mintA})`);
      expect(goPlusExit.reason).toContain(`LEGB (${mintB})`);
    } finally {
      restoreGoPlus();
    }
  });

  it("detects a mid-position GoPlus hard-risk when GoPlus is configured", async () => {
    const calls: string[] = [];
    const restore = mockFetch(async (input: string | URL | Request) => {
      const target = requestUrl(input);
      calls.push(target);
      if (target.includes("api.gopluslabs.io/api/v1/token")) {
        return new Response(JSON.stringify({ result: { access_token: "tok", expires_in: 3600 } }), {
          status: 200,
        });
      }
      if (target.includes("api.gopluslabs.io/api/v1/solana/token_security")) {
        return new Response(
          JSON.stringify({
            result: {
              [MEME_MINT]: {
                none_transferable: "1",
                closable: { status: "0" },
                balance_mutable_authority: { status: "0" },
                transfer_hook: "",
              },
            },
          }),
          { status: 200 },
        );
      }
      // Jupiter tokens search (enabled by default in AppConfig); return empty.
      return new Response("[]", { status: 200 });
    });
    try {
      const rt = baseRuntime({
        config: {
          jupiterTokenRiskEnabled: false,
          goPlusTokenRiskEnabled: true,
          goPlusApiKey: "app-key",
          goPlusApiSecret: "app-secret",
        },
      });
      const verdict = await Effect.runPromise(evaluatePostEntrySecurityExit(rt, poolView, stats()));
      const exit = expectExit(verdict);
      expect(exit.signal).toBe("goplus-hard-risk");
      expect(exit.reason).toContain(`MEME (${MEME_MINT})`);
      expect(calls.some((c) => c.includes("api.gopluslabs.io"))).toBe(true);
    } finally {
      restore();
    }
  });

  it("token-risk consult rejection fails SAFE (no exit)", async () => {
    const restore = mockFetch(async () => {
      throw new Error("network down");
    });
    try {
      const rt = baseRuntime({ config: { jupiterTokenRiskEnabled: true } });
      const verdict = await Effect.runPromise(evaluatePostEntrySecurityExit(rt, poolView, stats()));
      expect(verdict.shouldExit).toBe(false);
    } finally {
      restore();
    }
  });

  it("consults no token-risk when the pair is stablecoin-only or the overlay is disabled", async () => {
    let calls = 0;
    const restore = mockFetch(async () => {
      calls += 1;
      return new Response("[]", { status: 200 });
    });
    try {
      const stablePair = {
        ...poolView,
        tokenX: USDC_MINT,
        tokenY: USDT_MINT,
        tokenXSymbol: "USDC",
        tokenYSymbol: "USDT",
      };
      const rt = baseRuntime({
        config: {
          jupiterTokenRiskEnabled: true,
          stablecoinMints: new Set([USDC_MINT, USDT_MINT]),
        },
      });
      await Effect.runPromise(
        evaluatePostEntrySecurityExit(
          rt,
          stablePair,
          stats({ tokenXFreezeAuthorityDisabled: false, tokenYFreezeAuthorityDisabled: false }),
        ),
      );
      expect(calls).toBe(0);

      const disabled = baseRuntime({ config: { jupiterTokenRiskEnabled: false } });
      await Effect.runPromise(evaluatePostEntrySecurityExit(disabled, poolView, stats()));
      expect(calls).toBe(0);
    } finally {
      restore();
    }
  });

  it("excludes native SOL and allowlisted stablecoins from token-risk queries (SOL/USDC zero lookups; SOL never flagged)", async () => {
    const urls: string[] = [];
    const restore = mockFetch(async (input: string | URL | Request) => {
      const url = requestUrl(input);
      urls.push(url);
      if (url.includes("api.jup.ag/tokens/v2/search")) {
        return new Response(
          JSON.stringify([
            { address: SOL_MINT, audit: { isSus: true }, isVerified: false },
            {
              address: MEME_MINT,
              audit: { isSus: false },
              isVerified: true,
              organicScoreLabel: "high",
            },
          ]),
          { status: 200 },
        );
      }
      return new Response("[]", { status: 200 });
    });
    try {
      const solUsdc = {
        ...poolView,
        tokenX: SOL_MINT,
        tokenY: USDC_MINT,
        tokenXSymbol: "SOL",
        tokenYSymbol: "USDC",
      };
      const rt = baseRuntime({
        config: { jupiterTokenRiskEnabled: true, stablecoinMints: new Set([USDC_MINT]) },
      });
      const verdict = await Effect.runPromise(evaluatePostEntrySecurityExit(rt, solUsdc, stats()));
      expect(verdict.shouldExit).toBe(false);
      expect(urls, "SOL/USDC must trigger zero token-risk lookups").toHaveLength(0);

      // SOL/MEME queries only the non-major mint; a false-positive isSus on
      // native SOL can never force an exit.
      const solMemeRt = baseRuntime({ config: { jupiterTokenRiskEnabled: true } });
      const solMeme = await Effect.runPromise(
        evaluatePostEntrySecurityExit(solMemeRt, poolView, stats()),
      );
      expect(solMeme.shouldExit).toBe(false);
      expect(urls.length).toBeGreaterThan(0);
      expect(
        urls.every((url) => !decodeURIComponent(url).includes(SOL_MINT)),
        `SOL must never be queried: ${stringifySafe(urls)}`,
      ).toBe(true);
      expect(urls.some((url) => decodeURIComponent(url).includes(MEME_MINT))).toBe(true);
    } finally {
      restore();
    }
  });

  it("exits on an untrusted freeze signal when both verification sources are unverified, and respects exemptions", async () => {
    const rt = baseRuntime({ config: { jupiterTokenRiskEnabled: false } });
    const untrusted = await Effect.runPromise(
      evaluatePostEntrySecurityExit(
        rt,
        poolView,
        stats({ tokenYFreezeAuthorityDisabled: false, tokenYVerified: false }),
      ),
    );
    expect(expectExit(untrusted).signal).toBe("untrusted-freeze");

    // Data API verified → exempt
    const verified = await Effect.runPromise(
      evaluatePostEntrySecurityExit(
        rt,
        poolView,
        stats({ tokenYFreezeAuthorityDisabled: false, tokenYVerified: true }),
      ),
    );
    expect(verified.shouldExit).toBe(false);

    // Stablecoin allowlist → exempt
    const stableRt = baseRuntime({
      config: { jupiterTokenRiskEnabled: false, stablecoinMints: new Set([MEME_MINT]) },
    });
    const stable = await Effect.runPromise(
      evaluatePostEntrySecurityExit(
        stableRt,
        poolView,
        stats({ tokenYFreezeAuthorityDisabled: false, tokenYVerified: false }),
      ),
    );
    expect(stable.shouldExit).toBe(false);

    // FREEZE_SMART_SCREENING=true → exempt (pre-entry admitted it)
    const smartRt = baseRuntime({
      config: { jupiterTokenRiskEnabled: false, freezeSmartScreening: true },
    });
    const smart = await Effect.runPromise(
      evaluatePostEntrySecurityExit(
        smartRt,
        poolView,
        stats({ tokenYFreezeAuthorityDisabled: false, tokenYVerified: false }),
      ),
    );
    expect(smart.shouldExit).toBe(false);
  });

  it("keeps a verified freeze token exempt when Jupiter refresh fails and Data API stats disappear", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      const t0 = Date.now();
      const okFetch = (entries: ReadonlyArray<unknown>) =>
        mockFetch(async () => new Response(JSON.stringify(entries), { status: 200 }));
      const restoreOk = okFetch([{ address: MEME_MINT, isVerified: true }]);
      const rt = baseRuntime({ config: { jupiterTokenRiskEnabled: true } });
      try {
        const fresh = await Effect.runPromise(
          evaluatePostEntrySecurityExit(
            rt,
            poolView,
            stats({ tokenYFreezeAuthorityDisabled: false, tokenYVerified: false }),
          ),
        );
        expect(fresh.shouldExit).toBe(false);
      } finally {
        restoreOk();
      }
      // Expire the Jupiter cache entry and fail its refresh.
      vi.setSystemTime(t0 + 31 * 60_000);
      const restoreFail = mockFetch(async () => {
        throw new Error("jupiter down");
      });
      try {
        const jupiterDown = await Effect.runPromise(
          evaluatePostEntrySecurityExit(
            rt,
            poolView,
            stats({ tokenYFreezeAuthorityDisabled: false, tokenYVerified: false }),
          ),
        );
        expect(jupiterDown.shouldExit).toBe(false);
        // Data API stats unavailable too → datapi verification unknown.
        const datapiDown = await Effect.runPromise(
          evaluatePostEntrySecurityExit(rt, poolView, null),
        );
        expect(datapiDown.shouldExit).toBe(false);
      } finally {
        restoreFail();
      }
    } finally {
      vi.useRealTimers();
    }
  });

  it("still exits on blacklist, Jupiter isSus, and GoPlus hard-risk during a Jupiter verification outage", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      const t0 = Date.now();
      // Seed a stale isSus entry, then let refresh fail so isVerified becomes null.
      const restoreSeed = mockFetch(
        async () =>
          new Response(
            JSON.stringify([
              { address: MEME_MINT, audit: { isSus: true }, isVerified: true, organicScore: 5 },
            ]),
            { status: 200 },
          ),
      );
      const rt = baseRuntime({ config: { jupiterTokenRiskEnabled: true } });
      try {
        await Effect.runPromise(
          evaluatePostEntrySecurityExit(
            rt,
            poolView,
            stats({ tokenYFreezeAuthorityDisabled: true }),
          ),
        );
      } finally {
        restoreSeed();
      }
      vi.setSystemTime(t0 + 31 * 60_000);
      const restoreFail = mockFetch(async () => {
        throw new Error("provider outage");
      });
      try {
        const verdict = await Effect.runPromise(
          evaluatePostEntrySecurityExit(
            rt,
            poolView,
            stats({ tokenYFreezeAuthorityDisabled: false, tokenYVerified: false }),
          ),
        );
        expect(expectExit(verdict).signal).toBe("jupiter-sus");
      } finally {
        restoreFail();
      }

      // Blacklist and GoPlus hard-risk still exit even when Jupiter is down.
      vi.setSystemTime(t0 + 62 * 60_000);
      clearTokenRiskCache();
      clearGoPlusCache();
      const restoreMixed = mockFetch(async (input: string | URL | Request) => {
        const url = requestUrl(input);
        if (url.includes("api.jup.ag/tokens/v2/search")) throw new Error("jupiter down");
        if (url.includes("api.gopluslabs.io/api/v1/token")) {
          return new Response(
            JSON.stringify({ result: { access_token: "tok", expires_in: 3600 } }),
            {
              status: 200,
            },
          );
        }
        if (url.includes("api.gopluslabs.io/api/v1/solana/token_security")) {
          return new Response(
            JSON.stringify({ result: { [MEME_MINT]: { none_transferable: "1" } } }),
            { status: 200 },
          );
        }
        return new Response("[]", { status: 200 });
      });
      try {
        const goPlusRt = baseRuntime({
          config: {
            jupiterTokenRiskEnabled: true,
            goPlusTokenRiskEnabled: true,
            goPlusApiKey: "app-key",
            goPlusApiSecret: "app-secret",
          },
        });
        const goPlus = await Effect.runPromise(
          evaluatePostEntrySecurityExit(
            goPlusRt,
            poolView,
            stats({ tokenYFreezeAuthorityDisabled: false, tokenYVerified: false }),
          ),
        );
        expect(expectExit(goPlus).signal).toBe("goplus-hard-risk");
        const blacklisted = await Effect.runPromise(
          evaluatePostEntrySecurityExit(goPlusRt, poolView, stats({ isBlacklisted: true })),
        );
        expect(expectExit(blacklisted).signal).toBe("datapi-blacklisted");
      } finally {
        restoreMixed();
      }
    } finally {
      vi.useRealTimers();
    }
  });

  it("fails SAFE when datapiStats is null and no other positive signal exists", async () => {
    const rt = baseRuntime({ config: { jupiterTokenRiskEnabled: false } });
    const verdict = await Effect.runPromise(evaluatePostEntrySecurityExit(rt, poolView, null));
    expect(verdict.shouldExit).toBe(false);
  });
});

// ─── 3. Cycle wiring (`runPhase1ExitEvaluation` + program cycle) ────────────

function makeBlacklistLayer(opts: {
  adapter: AdapterApi;
  blacklist: BlacklistApi;
  datapi?: MeteoraDatapiApi | undefined;
  configOverrides?: Partial<AppConfig> | undefined;
}) {
  const config = defaultAppConfig({
    watchlistPools: [POOL],
    scanIntervalMs: 3_600_000,
    paperTrading: true,
    agentHttpPort: 0,
    ...opts.configOverrides,
  });
  const dbLayer = DbLive(":memory:");
  const datapiLayer = opts.datapi ?? { getPoolData: () => Effect.succeed(null) };
  return Layer.mergeAll(
    Layer.succeed(ConfigService, config),
    Layer.succeed(AdapterService, opts.adapter),
    StrategyLive,
    Layer.provide(MemoryLive, dbLayer),
    RiskLive({
      confidenceThreshold: 0.65,
      maxRebalanceRangeBins: 50,
      stopLossPct: 0.15,
      maxPerPoolAllocationPct: 0.4,
      maxPositionsPerPool: 2,
    }),
    Layer.succeed(BlacklistService, opts.blacklist),
    Layer.provide(AuditLive, dbLayer),
    Layer.succeed(ScreenerService, { screenPools: () => Effect.succeed([]) }),
    dbLayer,
    Layer.succeed(RevenueConfigService, {
      getConfig: () =>
        Effect.succeed({
          tier: "free",
          platformFeeRate: 0,
          revenueShareEnabled: false,
          revenueShareOperatorPct: 0,
          feeWalletAddress: "",
        }),
      refreshConfig: () =>
        Effect.succeed({
          tier: "free",
          platformFeeRate: 0,
          revenueShareEnabled: false,
          revenueShareOperatorPct: 0,
          feeWalletAddress: "",
        }),
    }),
    AgentStateMutable().layer,
    Layer.succeed(HttpStatusServerService, { start: () => Effect.void, stop: () => Effect.void }),
    Layer.succeed(EntryPrepService, { prepareEntryTokens: () => Effect.succeed(undefined) }),
    Layer.succeed(MeteoraDatapiService, datapiLayer),
    Layer.succeed(GeckoTerminalService, { getPoolStats: () => Effect.succeed(null) }),
    Layer.succeed(AlertService, {
      sendAlert: () => Effect.void,
      recordFeeClaim: () => Effect.void,
    }),
  );
}

const permissiveBlacklist: BlacklistApi = {
  isDeployerBlacklisted: () => false,
  isTokenBlacklisted: () => false,
  checkPool: () => Effect.void,
};

/**
 * Minimal runtime view for the direct `runPhase1ExitEvaluation` test. The
 * helper factory only reads the fields populated here plus `frame.conf1PositionExit`.
 */
function minimalExitRuntime(): LiveProgramRuntime {
  return asOwner<LiveProgramRuntime>({
    config: defaultAppConfig({
      jupiterTokenRiskEnabled: false,
      paperTrading: true,
      rwaMarketHoursGuardEnabled: false,
    }),
    trackedPositions: new Map<string, PositionRecord>(),
    tremorTracker: { prune: () => undefined },
    blacklist: permissiveBlacklist,
    adapter: {
      getMintAuthorities: () => Effect.succeed({ mintAuthority: null, freezeAuthority: null }),
    },
  });
}

type CycleDecisionRow = {
  poolAddress: string;
  action: string;
  confidence: number;
  executed: boolean;
  reasoning: string;
  riskResult: { approved: boolean; reason: string };
};

type CycleOutcome = {
  readonly decisions: ReadonlyArray<CycleDecisionRow>;
  readonly closedPositions: ReadonlyArray<PositionRecord>;
  readonly cooldown: { readonly cooldownUntil: number; readonly reason: string } | null;
};

async function runCycleWithHeldPosition(options: {
  adapter?: AdapterApi;
  blacklist?: BlacklistApi;
  datapi?: MeteoraDatapiApi;
  configOverrides?: Partial<AppConfig>;
  positionMode?: string | null;
  seedPosition?: boolean;
}): Promise<CycleOutcome> {
  const layer = makeBlacklistLayer({
    adapter: options.adapter ?? makeAdapter({ [POOL]: heldPool() }),
    blacklist: options.blacklist ?? permissiveBlacklist,
    datapi: options.datapi,
    configOverrides: options.configOverrides,
  });
  const positionOverrides: Partial<PositionRecord> = {
    poolAddress: POOL,
    positionPubKey: null,
    timestamp: Date.now() - 3_600_000,
    depositedUsd: 100,
    currentValueUsd: 100,
  };
  if (options.positionMode !== undefined) positionOverrides.positionMode = options.positionMode;
  const test = Effect.gen(function* () {
    const db: DbApi = yield* DbService;
    if (options.seedPosition !== false) {
      yield* db.savePosition(makePosition(positionOverrides));
    }
    yield* runProgramCycle(program);
    const audit = yield* AuditService;
    return {
      decisions: yield* audit.getRecentDecisions(300),
      closedPositions: yield* db.getClosedPositions(),
      cooldown: yield* db.getPoolCooldown(POOL).pipe(Effect.catch(() => Effect.succeed(null))),
    };
  });
  return Effect.runPromise(
    asOwner<Effect.Effect<CycleOutcome, Error, never>>(Effect.provide(test, layer)),
  );
}

function decisionSummary(decisions: ReadonlyArray<CycleDecisionRow>): string {
  return JSON.stringify(
    decisions.map((d) => `${d.action}:${d.confidence}:${d.executed}:${d.reasoning}`),
  );
}

describe("post-entry security cycle wiring", () => {
  it("forces a confidence-1 [post-entry-security] EXIT on a held position when Data API blacklists the pool", async () => {
    const outcome = await runCycleWithHeldPosition({
      datapi: {
        getPoolData: () => Effect.succeed(stats({ isBlacklisted: true })),
      },
    });
    const exit = outcome.decisions.find(
      (d) =>
        d.action === "EXIT" &&
        d.confidence === 1 &&
        d.reasoning.includes(POST_ENTRY_SECURITY_TAG) &&
        d.reasoning.includes("blacklisted"),
    );
    expect(
      exit,
      `expected [post-entry-security] EXIT, got: ${decisionSummary(outcome.decisions)}`,
    ).toBeDefined();
    expect(outcome.closedPositions.length).toBeGreaterThan(0);
  }, 30_000);

  it("forces a confidence-1 EXIT on a hot-window position before the hot-lane skip", async () => {
    const pos = makePosition({
      positionId: "pos-hot",
      poolAddress: POOL,
      positionMode: "hot-window",
    });
    const rawDecisions: AgentDecision[] = [];
    const conf1PositionExit = (p: PositionRecord, reasoning: string): AgentDecision => ({
      action: "EXIT",
      poolAddress: POOL,
      positionId: p.positionId,
      confidence: 1,
      reasoning,
    });
    const helpers = createExitEvaluationHelpers(
      minimalExitRuntime(),
      asOwner<LivePoolFrame>({
        poolAddress: POOL,
        pool: makePool({ address: POOL }),
        datapiStats: stats({ isBlacklisted: true }),
        poolPositions: [pos],
        rawDecisions,
        poolExitFired: false,
        hotLane: [{ action: "HOLD", poolAddress: POOL, confidence: 0.5, reasoning: "hot hold" }],
        staleForcedExitIds: new Set<string>(),
        staleSinceMsByPosition: new Map<string, number>(),
        conf1PositionExit,
      }),
    );
    await Effect.runPromise(helpers.runPhase1ExitEvaluation());
    const exit = rawDecisions.find(
      (d) => d.action === "EXIT" && d.reasoning.includes(POST_ENTRY_SECURITY_TAG),
    );
    expect(exit).toBeDefined();
    expect(exit?.reasoning).toContain("blacklisted");
  });

  it("augments a pre-existing hot-window timebox EXIT with [post-entry-security] while keeping one EXIT (loss-cap cooldown)", async () => {
    const pos = makePosition({
      positionId: "pos-hot-timebox",
      poolAddress: POOL,
      positionMode: "hot-window",
    });
    const timeboxExit: AgentDecision = {
      action: "EXIT",
      poolAddress: POOL,
      positionId: pos.positionId,
      confidence: 1,
      reasoning: `[hot-window:timebox] ${pos.positionId} (halted=false, age 60m, hold 30m)`,
    };
    const rawDecisions: AgentDecision[] = [timeboxExit];
    const conf1PositionExit = (p: PositionRecord, reasoning: string): AgentDecision => ({
      action: "EXIT",
      poolAddress: POOL,
      positionId: p.positionId,
      confidence: 1,
      reasoning,
    });
    const frame = asOwner<LivePoolFrame>({
      poolAddress: POOL,
      pool: makePool({ address: POOL }),
      datapiStats: stats({ isBlacklisted: true }),
      poolPositions: [pos],
      rawDecisions,
      poolExitFired: false,
      hotLane: [timeboxExit],
      staleForcedExitIds: new Set<string>(),
      staleSinceMsByPosition: new Map<string, number>(),
      conf1PositionExit,
    });
    const helpers = createExitEvaluationHelpers(minimalExitRuntime(), frame);
    await Effect.runPromise(helpers.runPhase1ExitEvaluation());
    const exits = rawDecisions.filter(
      (d) => d.action === "EXIT" && d.positionId === pos.positionId,
    );
    expect(exits).toHaveLength(1);
    const [exit] = exits;
    expect(exit?.confidence).toBe(1);
    expect(exit?.reasoning).toContain(POST_ENTRY_SECURITY_TAG);
    expect(exit?.reasoning).toContain("[hot-window:timebox]");
    expect(exit?.reasoning).toContain("blacklisted");
    expect(classifyExitCooldownTrigger(exit?.reasoning ?? "", pos, 3)).toBe("loss-cap");
  });

  it("forces a confidence-1 EXIT on a local/deployer blacklist hit even for verified stablecoin legs", async () => {
    writeBlacklistFiles([], [MEME_MINT]);
    const blacklist = Effect.runSync(
      Effect.provide(
        Effect.gen(function* () {
          return yield* BlacklistService;
        }),
        BlacklistLive({ deployerBlacklistPath: deployerPath, tokenBlacklistPath: tokenPath }),
      ),
    );
    const outcome = await runCycleWithHeldPosition({
      blacklist,
      datapi: {
        getPoolData: () =>
          Effect.succeed(
            stats({
              tokenXFreezeAuthorityDisabled: false,
              tokenYFreezeAuthorityDisabled: false,
              tokenXVerified: true,
              tokenYVerified: true,
            }),
          ),
      },
    });
    const exit = outcome.decisions.find(
      (d) =>
        d.action === "EXIT" &&
        d.confidence === 1 &&
        d.reasoning.includes(POST_ENTRY_SECURITY_TAG) &&
        d.reasoning.includes("blacklist hit"),
    );
    expect(
      exit,
      `expected [post-entry-security] blacklist EXIT, got: ${decisionSummary(outcome.decisions)}`,
    ).toBeDefined();
  }, 30_000);

  it("forces a confidence-1 EXIT on Jupiter isSus for a held position", async () => {
    const restore = mockFetch(
      async () =>
        new Response(
          JSON.stringify([
            { address: MEME_MINT, audit: { isSus: true }, isVerified: null, organicScore: 5 },
          ]),
          { status: 200 },
        ),
    );
    try {
      const outcome = await runCycleWithHeldPosition({
        configOverrides: { jupiterTokenRiskEnabled: true },
        adapter: makeAdapter({ [POOL]: heldPool() }),
        datapi: {
          getPoolData: () =>
            Effect.succeed(
              stats({
                tokenYFreezeAuthorityDisabled: false,
                tokenYVerified: true,
              }),
            ),
        },
      });
      const exit = outcome.decisions.find(
        (d) =>
          d.action === "EXIT" &&
          d.confidence === 1 &&
          d.reasoning.includes(POST_ENTRY_SECURITY_TAG) &&
          d.reasoning.includes("suspicious"),
      );
      expect(
        exit,
        `expected [post-entry-security] Jupiter isSus EXIT, got: ${decisionSummary(outcome.decisions)}`,
      ).toBeDefined();
    } finally {
      restore();
    }
  }, 30_000);

  it("transport failures fail SAFE: no [post-entry-security] EXIT is emitted", async () => {
    const restore = mockFetch(async () => {
      throw new Error("provider outage");
    });
    try {
      const outcome = await runCycleWithHeldPosition({
        configOverrides: { jupiterTokenRiskEnabled: true },
        adapter: makeAdapter(
          { [POOL]: heldPool() },
          { getMintAuthorities: () => Effect.fail(new Error("rpc down")) },
        ),
        blacklist: {
          isDeployerBlacklisted: () => false,
          isTokenBlacklisted: () => false,
          checkPool: () => Effect.fail(new Error("blacklist io failed")),
        },
        datapi: {
          getPoolData: () => Effect.succeed(stats({ isBlacklisted: null })),
        },
      });
      expect(outcome.decisions.some((d) => d.reasoning.includes(POST_ENTRY_SECURITY_TAG))).toBe(
        false,
      );
    } finally {
      restore();
    }
  }, 30_000);

  it("maps [post-entry-security] EXITs to the long loss-cap cooldown and arms it even with MIN_REENTRY_COOLDOWN_MS=0", async () => {
    expect(
      classifyExitCooldownTrigger(
        `${POST_ENTRY_SECURITY_TAG} Jupiter token audit flags MEME as suspicious (isSus)`,
        undefined,
        3,
      ),
    ).toBe("loss-cap");

    const lossCapCooldownMs = 6 * 60 * 60 * 1000;
    const restore = mockFetch(
      async () =>
        new Response(
          JSON.stringify([
            { address: MEME_MINT, audit: { isSus: true }, isVerified: null, organicScore: 5 },
          ]),
          { status: 200 },
        ),
    );
    try {
      const outcome = await runCycleWithHeldPosition({
        configOverrides: {
          jupiterTokenRiskEnabled: true,
          minReentryCooldownMs: 0,
          lossCapCooldownMs,
        },
        adapter: makeAdapter({ [POOL]: heldPool() }),
        datapi: {
          getPoolData: () =>
            Effect.succeed(stats({ tokenYFreezeAuthorityDisabled: true, tokenYVerified: true })),
        },
      });
      expect(
        outcome.decisions.some(
          (d) => d.action === "EXIT" && d.reasoning.includes(POST_ENTRY_SECURITY_TAG),
        ),
      ).toBe(true);
      expect(
        outcome.cooldown,
        "post-entry security EXIT must arm the long cooldown even when MIN_REENTRY_COOLDOWN_MS=0",
      ).not.toBeNull();
      expect(outcome.cooldown?.reason).toBe("Loss-cap exit");
      const horizonMs = (outcome.cooldown?.cooldownUntil ?? 0) - Date.now();
      expect(horizonMs).toBeGreaterThan(lossCapCooldownMs - 60_000);
    } finally {
      restore();
    }
  }, 30_000);

  it("never invokes the post-entry gate for a positionless pool", async () => {
    let checkCalls = 0;
    const outcome = await runCycleWithHeldPosition({
      seedPosition: false,
      adapter: makeAdapter({ [POOL]: heldPool() }),
      blacklist: {
        isDeployerBlacklisted: () => false,
        isTokenBlacklisted: () => false,
        checkPool: () =>
          Effect.sync(() => {
            checkCalls += 1;
            return undefined;
          }),
      },
      datapi: {
        getPoolData: () => Effect.succeed(stats()),
      },
    });
    // Positionless pool runs pre-entry safety screening once (one blacklist
    // check); a second call would mean the post-entry gate ran without a
    // held position.
    expect(checkCalls).toBe(1);
    expect(outcome.decisions.some((d) => d.reasoning.includes(POST_ENTRY_SECURITY_TAG))).toBe(
      false,
    );
  }, 30_000);
});

// ─── 4. Pre-entry ↔ post-entry token-risk parity (hot-window + fallen-angel) ──

describe("pre-entry token-risk parity across lanes", () => {
  const HOT_POOL = "PostSecHotPool1111111111111111111111111111111";
  const HOT_MEME = "PostSecHotMeme1111111111111111111111111111111";
  const FA_POOL = "PostSecFallenPool1111111111111111111111111111";
  const FA_MEME = "PostSecFallenMeme1111111111111111111111111111";

  const FA_OHLCV_ROWS = (() => {
    const closes = [10, 8, 8.8, 6, 4.5, 5, 3.2, 2];
    return closes.map((close, i) => [
      1_800_000_000 + i * 86_400,
      close,
      close,
      close,
      close,
      1_000,
    ]);
  })();

  const FA_RUGCHECK = {
    mint: FA_MEME,
    score_normalised: 20,
    rugged: false,
    token: { mintAuthority: null, freezeAuthority: null },
    tokenMeta: { mutable: false },
    totalHolders: 5_000,
    topHolders: [{ address: "a", owner: null, pct: 10, insider: false }],
    risks: [{ name: "Mutable metadata", level: "warn" }],
  };

  function hotPool(): PoolState {
    return makePool({
      address: HOT_POOL,
      tokenX: HOT_MEME,
      tokenY: SOL_MINT,
      tokenXSymbol: "MEME",
      tokenYSymbol: "SOL",
      binStep: 100,
      activeBinId: 5_000,
      currentPrice: 1,
      tvlUsd: 3_000,
      volume24hUsd: 40_000,
      fees24hUsd: 400,
    });
  }

  function hotDatapi(): MeteoraDatapiApi {
    return {
      getPoolData: (addr: string) =>
        Effect.succeed(
          addr === HOT_POOL
            ? makeDatapiStats({
                address: HOT_POOL,
                tvlUsd: 3_000,
                volume24hUsd: 40_000,
                fees24hUsd: 400,
                feeTvlRatio1h: 2,
                currentPrice: 1,
                tokenXSymbol: "MEME",
                tokenYSymbol: "SOL",
                tokenXPriceUsd: 1,
                tokenYPriceUsd: 150,
                tokenXFreezeAuthorityDisabled: true,
                tokenYFreezeAuthorityDisabled: true,
              })
            : null,
        ),
    };
  }

  function fallenPool(): PoolState {
    return makePool({
      address: FA_POOL,
      tokenX: FA_MEME,
      tokenY: SOL_MINT,
      tokenXSymbol: "MEME",
      tokenYSymbol: "SOL",
      binStep: 100,
      activeBinId: 5_000,
      currentPrice: 2,
      tvlUsd: 100_000,
      volume24hUsd: 200_000,
      fees24hUsd: 2_000,
    });
  }

  function fallenDatapi(): MeteoraDatapiApi {
    return {
      getPoolData: (addr: string) =>
        Effect.succeed(
          addr === FA_POOL
            ? makeDatapiStats({
                address: FA_POOL,
                tvlUsd: 100_000,
                volume24hUsd: 200_000,
                fees24hUsd: 2_000,
                currentPrice: 2,
                tokenXSymbol: "MEME",
                tokenYSymbol: "SOL",
                tokenXPriceUsd: 2,
                tokenYPriceUsd: 150,
                tokenXFreezeAuthorityDisabled: true,
                tokenYFreezeAuthorityDisabled: true,
              })
            : null,
        ),
    };
  }

  type RoutedFetchOpts = {
    readonly flaggedMint: string;
    readonly jupiterSus?: boolean;
    readonly goPlusHardRisk?: boolean;
    readonly withFallenAngelFeeds?: boolean;
  };

  function fallenAngelFeedResponse(url: string, opts: RoutedFetchOpts): Response | null {
    if (opts.withFallenAngelFeeds !== true) return null;
    if (url.includes("geckoterminal.com")) {
      return new Response(JSON.stringify({ data: { attributes: { ohlcv_list: FA_OHLCV_ROWS } } }), {
        status: 200,
      });
    }
    if (url.includes("rugcheck.xyz")) {
      return new Response(JSON.stringify(FA_RUGCHECK), { status: 200 });
    }
    return null;
  }

  function tokenRiskResponse(url: string, opts: RoutedFetchOpts): Response | null {
    if (url.includes("api.jup.ag/tokens/v2/search")) {
      const body =
        opts.jupiterSus === true
          ? [
              {
                address: opts.flaggedMint,
                audit: { isSus: true },
                isVerified: null,
                organicScore: 5,
              },
            ]
          : [];
      return new Response(JSON.stringify(body), { status: 200 });
    }
    if (opts.goPlusHardRisk !== true) return null;
    if (url.includes("api.gopluslabs.io/api/v1/token")) {
      return new Response(JSON.stringify({ result: { access_token: "tok", expires_in: 3600 } }), {
        status: 200,
      });
    }
    if (url.includes("api.gopluslabs.io/api/v1/solana/token_security")) {
      return new Response(
        JSON.stringify({ result: { [opts.flaggedMint]: { none_transferable: "1" } } }),
        { status: 200 },
      );
    }
    return null;
  }

  function routedFetch(urls: string[], opts: RoutedFetchOpts): () => void {
    return mockFetch(async (input: string | URL | Request) => {
      const url = requestUrl(input);
      urls.push(url);
      return (
        fallenAngelFeedResponse(url, opts) ??
        tokenRiskResponse(url, opts) ??
        new Response("[]", { status: 200 })
      );
    });
  }

  type LaneCycleOutcome = {
    readonly decisions: ReadonlyArray<CycleDecisionRow>;
    readonly positions: ReadonlyArray<PositionRecord>;
  };

  async function runLaneCycle(layer: ReturnType<typeof makeTestLayer>): Promise<LaneCycleOutcome> {
    const test = Effect.gen(function* () {
      yield* runProgramCycle(program, { fallbackMs: 5_000 });
      const audit = yield* AuditService;
      const db = yield* DbService;
      return {
        decisions: yield* audit.getRecentDecisions(100),
        positions: yield* db.getAllPositions(),
      };
    });
    return Effect.runPromise(
      asOwner<Effect.Effect<LaneCycleOutcome, Error, never>>(Effect.provide(test, layer)),
    );
  }

  it("rejects a renounced-freeze isSus token BEFORE entry on hot-window (zero ENTER→EXIT churn)", async () => {
    const urls: string[] = [];
    const restore = routedFetch(urls, { flaggedMint: HOT_MEME, jupiterSus: true });
    try {
      const layer = makeTestLayer({
        adapter: makeAdapter({ [HOT_POOL]: hotPool() }),
        datapi: hotDatapi(),
        configOverrides: {
          watchlistPools: [HOT_POOL],
          paperTrading: true,
          paperPortfolioUsd: 10_000,
          hotWindowEnabled: true,
          hotWindowEntrySizeUsd: 30,
          hotWindowHoldMaxMs: 1_800_000,
          minPoolTvlUsd: 50_000,
          scanIntervalMs: 3_600_000,
          jupiterTokenRiskEnabled: true,
        },
      });
      const outcome = await runLaneCycle(layer);
      expect(
        outcome.positions,
        `hot-window entered a flagged token: ${stringifySafe(outcome.positions)}`,
      ).toHaveLength(0);
      expect(outcome.decisions.some((d) => d.action === "ENTER" && d.executed)).toBe(false);
      expect(outcome.decisions.some((d) => d.reasoning.includes(POST_ENTRY_SECURITY_TAG))).toBe(
        false,
      );
      const riskUrls = urls.filter((url) => url.includes("api.jup.ag/tokens/v2/search"));
      expect(riskUrls.length).toBeGreaterThan(0);
      expect(riskUrls.some((url) => decodeURIComponent(url).includes(HOT_MEME))).toBe(true);
      expect(riskUrls.every((url) => !decodeURIComponent(url).includes(SOL_MINT))).toBe(true);
    } finally {
      restore();
    }
  }, 30_000);

  it("rejects a renounced-freeze GoPlus hard-risk token BEFORE entry on hot-window", async () => {
    const urls: string[] = [];
    const restore = routedFetch(urls, { flaggedMint: HOT_MEME, goPlusHardRisk: true });
    try {
      const layer = makeTestLayer({
        adapter: makeAdapter({ [HOT_POOL]: hotPool() }),
        datapi: hotDatapi(),
        configOverrides: {
          watchlistPools: [HOT_POOL],
          paperTrading: true,
          paperPortfolioUsd: 10_000,
          hotWindowEnabled: true,
          hotWindowEntrySizeUsd: 30,
          hotWindowHoldMaxMs: 1_800_000,
          minPoolTvlUsd: 50_000,
          scanIntervalMs: 3_600_000,
          jupiterTokenRiskEnabled: false,
          goPlusTokenRiskEnabled: true,
          goPlusApiKey: "app-key",
          goPlusApiSecret: "app-secret",
        },
      });
      const outcome = await runLaneCycle(layer);
      expect(outcome.positions).toHaveLength(0);
      expect(outcome.decisions.some((d) => d.action === "ENTER" && d.executed)).toBe(false);
      expect(urls.some((url) => url.includes("api.gopluslabs.io"))).toBe(true);
    } finally {
      restore();
    }
  }, 30_000);

  it("rejects a renounced-freeze isSus token BEFORE entry on fallen-angel (zero ENTER→EXIT churn)", async () => {
    const urls: string[] = [];
    const restore = routedFetch(urls, {
      flaggedMint: FA_MEME,
      jupiterSus: true,
      withFallenAngelFeeds: true,
    });
    try {
      const discovered = {
        address: FA_POOL,
        tvlUsd: 100_000,
        volume24hUsd: 200_000,
        fees24hUsd: 2_000,
        apr: 730,
        binStep: 100,
        tokenX: FA_MEME,
        tokenY: SOL_MINT,
      };
      const layer = makeTestLayer({
        adapter: makeAdapter(
          { [FA_POOL]: fallenPool() },
          { discoverPools: () => Effect.succeed([discovered]) },
        ),
        datapi: fallenDatapi(),
        configOverrides: {
          watchlistPools: [FA_POOL],
          paperTrading: true,
          paperPortfolioUsd: 10_000,
          enablePoolDiscovery: true,
          fallenAngelEnabled: true,
          fallenAngelMinTvlUsd: 0,
          jupiterTokenRiskEnabled: true,
          stablecoinMints: new Set([USDC_MINT]),
          minPoolTvlUsd: 50_000,
          scanIntervalMs: 3_600_000,
        },
      });
      const outcome = await runLaneCycle(layer);
      expect(
        outcome.positions,
        `fallen-angel entered a flagged token: ${stringifySafe(outcome.positions)}`,
      ).toHaveLength(0);
      expect(outcome.decisions.some((d) => d.action === "ENTER" && d.executed)).toBe(false);
      expect(
        outcome.decisions.some(
          (d) =>
            d.reasoning.includes("[token-risk]") &&
            d.reasoning.includes("fallen-angel ENTER blocked"),
        ),
        `expected [token-risk] fallen-angel rejection, got: ${decisionSummary(outcome.decisions)}`,
      ).toBe(true);
      expect(outcome.decisions.some((d) => d.reasoning.includes(POST_ENTRY_SECURITY_TAG))).toBe(
        false,
      );
    } finally {
      restore();
    }
  }, 30_000);

  it("rejects a renounced-freeze GoPlus hard-risk token BEFORE entry on fallen-angel", async () => {
    const urls: string[] = [];
    const restore = routedFetch(urls, {
      flaggedMint: FA_MEME,
      goPlusHardRisk: true,
      withFallenAngelFeeds: true,
    });
    try {
      const discovered = {
        address: FA_POOL,
        tvlUsd: 100_000,
        volume24hUsd: 200_000,
        fees24hUsd: 2_000,
        apr: 730,
        binStep: 100,
        tokenX: FA_MEME,
        tokenY: SOL_MINT,
      };
      const layer = makeTestLayer({
        adapter: makeAdapter(
          { [FA_POOL]: fallenPool() },
          { discoverPools: () => Effect.succeed([discovered]) },
        ),
        datapi: fallenDatapi(),
        configOverrides: {
          watchlistPools: [FA_POOL],
          paperTrading: true,
          paperPortfolioUsd: 10_000,
          enablePoolDiscovery: true,
          fallenAngelEnabled: true,
          fallenAngelMinTvlUsd: 0,
          jupiterTokenRiskEnabled: false,
          goPlusTokenRiskEnabled: true,
          goPlusApiKey: "app-key",
          goPlusApiSecret: "app-secret",
          stablecoinMints: new Set([USDC_MINT]),
          minPoolTvlUsd: 50_000,
          scanIntervalMs: 3_600_000,
        },
      });
      const outcome = await runLaneCycle(layer);
      expect(outcome.positions).toHaveLength(0);
      expect(outcome.decisions.some((d) => d.action === "ENTER" && d.executed)).toBe(false);
      expect(
        outcome.decisions.some(
          (d) =>
            d.reasoning.includes("[token-risk]") &&
            d.reasoning.includes("fallen-angel ENTER blocked"),
        ),
      ).toBe(true);
    } finally {
      restore();
    }
  }, 30_000);
});
