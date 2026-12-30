import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";
import { replayVolumeAuthFeeBandForPool } from "../scripts/blood/oracle-replay-ops-market-guards.js";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import {
  Connection,
  Keypair,
  PublicKey,
  Transaction,
  TransactionInstruction,
} from "@solana/web3.js";
import bs58 from "bs58";
import {
  RPC_SECRET_ENV_KEYS,
  redactConfiguredSecrets,
  redactRpcText,
  redactRpcUrl,
  rpcUrlContainsSecret,
} from "../engine/rpc-url.js";
import {
  applyConfigTomlLayer,
  configValueContainsSecret,
  redactConfigValue,
} from "../engine/config-toml.js";
import { redactSecrets } from "../engine/logger.js";
import { probeRpcEndpoint, probeTransportError } from "../cli/doctor.js";
import {
  ConfigLive,
  ConfigService,
  normalizeHeliusUrlList,
  resolveRpcFallbackUrl,
  PUBLIC_SOLANA_RPC_URL,
  PUBLICNODE_SOLANA_RPC_URL,
  POCKET_SOLANA_RPC_URL,
  type AppConfig,
} from "../engine/config-service.js";
import {
  AUTH_QUOTA_QUARANTINE_MS,
  isAuthOrQuotaError,
  isEndpointCapabilityError,
  isJsonRpcBatchUnsupportedError,
  isSendRpcFailoverError,
} from "../engine/adapter-retry.js";
import { AdapterLive } from "../engine/adapter-service.js";
import { takeRpcDegradation } from "../engine/cycle-health.js";
import { AdapterService, DbService, type AdapterApi, type MemoryApi } from "../engine/services.js";
import { AuditLive } from "../engine/audit-service.js";
import { DbLive, type PositionRecord } from "../engine/db-service.js";
import { reconcilePositions } from "../engine/program.js";
import { processSettlementJobs, sweepOrphanSettlements } from "../engine/autonomous-runtime.js";
import {
  jupiterFetch,
  resetJupiterGateForTest,
  setJupiterGateForTest,
} from "../engine/jupiter-client.js";
import {
  awaitCycleDrain,
  interruptEngineFibers,
  runGracefulShutdown,
} from "../engine/shutdown-drain.js";
import { createHttpTxHistoryChain } from "../engine/tx-history-reconcile.js";
import { evaluateStatsSourceComparableKernel } from "../engine/blood-provenance-kernels.js";
import { detectDepegAndLiquidityDrain } from "../engine/depeg-liquidity-detector.js";
import { DLMMStrategy } from "../engine/strategy-service.js";
import { SOL_MINT, USDC_MINT } from "../engine/constants.js";
import type { PoolSnapshot, PoolState, SettlementJobRecord } from "../engine/types.js";
import {
  asOwner,
  defaultAppConfig,
  makeAdapter,
  makeBinArray,
  makeDb,
  makePool,
  makePosition,
  mockFetch,
} from "./helpers.js";

const WALLET = Keypair.generate();
const WALLET_PRIVATE_KEY = bs58.encode(WALLET.secretKey);
const PRIMARY = "https://primary.example/rpc";
const FALLBACK = "https://fallback.example/rpc";

function loadConfig() {
  return Effect.runPromise(
    Effect.provide(
      Effect.gen(function* () {
        return yield* ConfigService;
      }),
      ConfigLive,
      { local: true },
    ),
  );
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  resetJupiterGateForTest();
});

function makeRpcAdapterLayer(
  overrides: Partial<AppConfig> = {},
): Layer.Layer<AdapterService, never, never> {
  const config = defaultAppConfig({
    walletPrivateKey: WALLET_PRIVATE_KEY,
    solanaRpcUrl: PRIMARY,
    solanaRpcFallbackUrl: FALLBACK,
    rpcMinIntervalMs: 0,
    sqliteDbPath: ":memory:",
    autoUpdate: false,
    paperTrading: false,
    ...overrides,
  });
  const configLayer = Layer.succeed(ConfigService, config);
  const auditLayer = Layer.provide(AuditLive, DbLive(":memory:"));
  // SAFETY: Test fixture provides every service required by AdapterLive.
  return Layer.provide(
    AdapterLive,
    Layer.merge(configLayer, Layer.merge(auditLayer, DbLive(":memory:"))),
  ) as Layer.Layer<AdapterService, never, never>;
}

function runAdapter<T>(
  layer: Layer.Layer<AdapterService, never, never>,
  fn: (adapter: AdapterApi) => Effect.Effect<T, Error>,
): Promise<T> {
  return Effect.runPromise(
    Effect.gen(function* () {
      const adapter = yield* AdapterService;
      return yield* fn(adapter);
    }).pipe(Effect.provide(layer)),
  );
}

function makeDummyIx(): TransactionInstruction {
  // Opaque aggregator-shaped instruction (SystemProgram's id would decode
  // as a malformed system instruction in the swap verifier).
  return new TransactionInstruction({
    keys: [],
    programId: new PublicKey("JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4"),
    data: Buffer.from([1]),
  });
}

function jupiterQuoteJson(inputMint: string, outputMint: string, amountAtomic: bigint) {
  return {
    inputMint,
    outputMint,
    inAmount: amountAtomic.toString(),
    outAmount: "990000",
    otherAmountThreshold: "980000",
    slippageBps: 50,
    priceImpactPct: "0.001",
    routePlan: [
      {
        swapInfo: {
          inputMint,
          outputMint,
          inAmount: amountAtomic.toString(),
          outAmount: "990000",
        },
        percent: 100,
      },
    ],
  };
}

function makeLegacySwapFixture(): string {
  return new Transaction({
    feePayer: WALLET.publicKey,
    recentBlockhash: "11111111111111111111111111111111",
  })
    .add(makeDummyIx())
    .serialize({ requireAllSignatures: false, verifySignatures: false })
    .toString("base64");
}

function mockJupiterSwap(): () => void {
  const swapTransactionBase64 = makeLegacySwapFixture();
  return mockFetch(async (url: string | URL | Request) => {
    // SAFETY: mock URL is always string-like in these tests.
    const u = String(url as unknown);
    if (u.includes("/swap/v1/quote")) {
      return new Response(JSON.stringify(jupiterQuoteJson(USDC_MINT, SOL_MINT, 1_000_000n)), {
        status: 200,
      });
    }
    if (u.includes("/swap/v1/swap")) {
      return new Response(JSON.stringify({ swapTransaction: swapTransactionBase64 }), {
        status: 200,
      });
    }
    return new Response("unexpected", { status: 500 });
  });
}

function mockConfirmRpc(): void {
  vi.spyOn(Connection.prototype, "simulateTransaction").mockResolvedValue(
    asOwner<never>({
      context: { slot: 1 },
      value: { err: null, logs: [], unitsConsumed: 1, innerInstructions: [] },
    }),
  );
  vi.spyOn(Connection.prototype, "getSignatureStatuses").mockResolvedValue(
    asOwner<never>({
      context: { slot: 1 },
      value: [{ slot: 1, confirmations: 1, err: null, confirmationStatus: "confirmed" }],
    }),
  );
}

/**
 * Best-of-N per-run elapsed time. CI noise only ever INFLATES a sample, so the
 * minimum is the cleanest complexity signal; `iterations` amplifies sub-ms
 * scans above timer resolution without changing the N-vs-M ratio.
 */
function bestPerRunMs(scan: () => void, iterations: number, rounds = 3): number {
  let best = Number.POSITIVE_INFINITY;
  for (let round = 0; round < rounds; round += 1) {
    const startedAt = performance.now();
    for (let i = 0; i < iterations; i += 1) scan();
    best = Math.min(best, (performance.now() - startedAt) / iterations);
  }
  return best;
}

describe("unified RPC URL/text redaction", () => {
  it("redacts QuickNode, Alchemy, Triton, Chainstack and DRPC credentials while keeping host", () => {
    const quicknode = redactRpcUrl(
      "https://abc123.quiknode.pro/0123456789abcdef0123456789abcdef01234567/",
    );
    expect(quicknode).toBe("https://abc123.quiknode.pro/***/");
    expect(quicknode).not.toContain("0123456789abcdef");

    const alchemy = redactRpcUrl(
      "https://solana-mainnet.g.alchemy.com/v2/AbCdEf1234567890AbCdEf1234567890",
    );
    expect(alchemy).toBe("https://solana-mainnet.g.alchemy.com/v2/***");

    const triton = redactRpcUrl("https://mainnet.triton.rpcpool.com/abc123def456ghi789jkl012mno");
    expect(triton).toBe("https://mainnet.triton.rpcpool.com/***");

    const chainstack = redactRpcUrl(
      "https://solana-mainnet.core.chainstack.com/123e4567-e89b-12d3-a456-426614174000",
    );
    expect(chainstack).toBe("https://solana-mainnet.core.chainstack.com/***");

    const drpc = redactRpcUrl("https://lb.drpc.org/ogrpc?network=solana&dkey=DRPC_SECRET_KEY");
    expect(drpc).toBe("https://lb.drpc.org/ogrpc?network=solana&dkey=***");
  });

  it("masks userinfo and all secret query params while keeping scheme + host readable", () => {
    const redacted = redactRpcUrl(
      "https://alice:hunter2@rpc.example/v1?api-key=a&api_key=b&token=c&secret=d&password=e&key=f&cluster=mainnet",
    );
    expect(redacted).toBe(
      "https://***@rpc.example/v1?api-key=***&api_key=***&token=***&secret=***&password=***&key=***&cluster=mainnet",
    );
    expect(rpcUrlContainsSecret("https://rpc.example/v1?api-key=abc")).toBe(true);
    expect(rpcUrlContainsSecret("https://rpc.example/v1?cluster=mainnet")).toBe(false);
  });

  it("redacts URLs embedded in text and configured exact env URL values", () => {
    vi.stubEnv("SOLANA_RPC_URL", "https://custom.example/private-token-path-1234567890");
    vi.stubEnv("TX_HISTORY_RPC_URL", "https://history.example/?token=HISTORY_SECRET");
    const text = redactRpcText(
      "fetch failed https://mainnet.helius-rpc.com/?api-key=SECRET failed at https://rpc.example/",
    );
    expect(text).not.toContain("SECRET");
    expect(text).toContain("mainnet.helius-rpc.com");
    const exact = redactConfiguredSecrets(
      "config https://custom.example/private-token-path-1234567890 and https://history.example/?token=HISTORY_SECRET",
      RPC_SECRET_ENV_KEYS,
    );
    expect(exact).not.toContain("private-token-path");
    expect(exact).not.toContain("HISTORY_SECRET");
    expect(redactSecrets("url https://history.example/?token=HISTORY_SECRET")).not.toContain(
      "HISTORY_SECRET",
    );
  });

  it("configured-secret cache tracks env value changes and removals", () => {
    const keys = ["SOLANA_RPC_URL"] as const;
    vi.stubEnv("SOLANA_RPC_URL", "https://first.example/secret-token-1111111111");
    expect(redactConfiguredSecrets("https://first.example/secret-token-1111111111", keys)).toBe(
      "[REDACTED]",
    );
    vi.stubEnv("SOLANA_RPC_URL", "https://second.example/secret-token-2222222222");
    expect(redactConfiguredSecrets("https://second.example/secret-token-2222222222", keys)).toBe(
      "[REDACTED]",
    );
    expect(redactConfiguredSecrets("https://first.example/secret-token-1111111111", keys)).toBe(
      "https://first.example/secret-token-1111111111",
    );
    vi.stubEnv("SOLANA_RPC_URL", "");
    expect(redactConfiguredSecrets("https://second.example/secret-token-2222222222", keys)).toBe(
      "https://second.example/secret-token-2222222222",
    );

    vi.stubEnv("WALLET_PRIVATE_KEY", "first-secret-value-123456");
    expect(redactSecrets("key first-secret-value-123456")).toBe("key [REDACTED]");
    vi.stubEnv("WALLET_PRIVATE_KEY", "second-secret-value-654321");
    expect(redactSecrets("key first-secret-value-123456")).toBe("key first-secret-value-123456");
    expect(redactSecrets("key second-secret-value-654321")).toBe("key [REDACTED]");
  });

  it("masks fragment/semicolon creds, refresh tokens and every comma-separated pool leg", () => {
    expect(redactRpcUrl("https://rpc.example/#token=DEMO")).toBe("https://rpc.example/#token=***");
    expect(redactRpcUrl("https://rpc.example/v1?network=mainnet;token=DEMO&refresh_token=RT")).toBe(
      "https://rpc.example/v1?network=mainnet;token=***&refresh_token=***",
    );
    expect(redactRpcText("legs https://user:a@one.example,https://user:b@two.example/rpc")).toBe(
      "legs https://***@one.example,https://***@two.example/rpc",
    );
  });

  it("masks the COMPLETE secret value when a password contains semicolons", () => {
    expect(redactRpcUrl("https://rpc.example/?password=pa;ss&cluster=mainnet")).toBe(
      "https://rpc.example/?password=***&cluster=mainnet",
    );
    // A semicolon-delimited credential still masks everything to the next
    // `&`/`#`; a bare suffix is part of that value, never a new field.
    expect(redactRpcUrl("https://rpc.example/?password=pa;ss;word")).toBe(
      "https://rpc.example/?password=***",
    );
    expect(redactRpcUrl("https://rpc.example/?token=a=b&cluster=mainnet")).toBe(
      "https://rpc.example/?token=***&cluster=mainnet",
    );
    // The non-URL fallback (URL parse failure) gets the same treatment.
    expect(redactRpcUrl("rpc ?password=pa;ss")).toBe("rpc ?password=***");
    expect(redactRpcText("boom https://rpc.example/?password=pa;ss end")).not.toContain("pa;ss");
    expect(redactConfigValue("SOLANA_RPC_URL", "https://rpc.example/?password=pa;ss&x=1")).toBe(
      "https://rpc.example/?password=***&x=1",
    );
  });

  it("masks complete quoted query passwords before URL prose matching (CWE-200)", () => {
    // The prose URL pattern stops at `"`; a quoted password would otherwise
    // survive as trailing text outside the parsed URL and print in `config get`.
    const raw = 'rpc https://rpc.example/?password="hunter2"&cluster=mainnet tail';
    const redacted = redactRpcText(raw);
    expect(redacted).not.toContain("hunter2");
    expect(redacted).toContain("https://rpc.example/?password=***&cluster=mainnet");
    expect(
      redactConfigValue(
        "SOLANA_RPC_URL",
        'https://rpc.example/?password="hunter2"&cluster=mainnet',
      ),
    ).toBe("https://rpc.example/?password=***&cluster=mainnet");
    expect(redactSecrets(raw)).not.toContain("hunter2");
    expect(redactRpcText("rpc https://rpc.example/?token='single-quoted'&cluster=mainnet")).toBe(
      "rpc https://rpc.example/?token=***&cluster=mainnet",
    );
    // Ordinary URLs and comma-separated pools keep their non-secret params.
    expect(redactRpcText("a https://one.example/rpc?cluster=mainnet,b https://two.example/")).toBe(
      "a https://one.example/rpc?cluster=mainnet,b https://two.example/",
    );
  });

  it("does not swallow the second comma-separated URL while masking a quoted password", () => {
    const raw =
      'rpc https://one.example/?cluster=mainnet,https://two.example/?password="hunter2"&cluster=mainnet tail';
    const redacted = redactRpcText(raw);
    expect(redacted).not.toContain("hunter2");
    expect(redacted).toContain(
      "https://one.example/?cluster=mainnet,https://two.example/?password=***&cluster=mainnet",
    );
    // The first (non-secret) query value stops at the next URL instead of
    // consuming it whole; both legs survive with only the secret masked.
    expect(
      redactConfigValue(
        "SOLANA_RPC_FALLBACK_URL",
        'https://one.example/?cluster=mainnet,https://two.example/?password="hunter2"&cluster=mainnet',
      ),
    ).toBe(
      "https://one.example/?cluster=mainnet,https://two.example/?password=***&cluster=mainnet",
    );
  });

  it("masks a complete quoted secret value before trailing prose punctuation", () => {
    // The next-URL boundary belongs to the unquoted alternative only. With the
    // boundary applied to quoted values too, the closing quote is followed by
    // `)`, so the quoted branch fails and the unquoted fallback stops at an
    // internal comma that looks like a pool separator — leaking the suffix.
    expect(
      redactRpcText(
        'fetch (https://rpc.example/?password="alpha,https://beta.example/path"), retry',
      ),
    ).toBe("fetch (https://rpc.example/?password=***), retry");
    expect(
      redactRpcText("fetch (https://rpc.example/?password='alpha,www.beta.example'), retry"),
    ).toBe("fetch (https://rpc.example/?password=***), retry");
    // Non-secret quoted values stay untouched.
    expect(redactRpcText('rpc https://rpc.example/?cluster="mainnet", retry')).toBe(
      'rpc https://rpc.example/?cluster="mainnet", retry',
    );
  });

  it("masks userinfo behind a digit-prefixed scheme", () => {
    expect(redactRpcText("1https://alice:pass;token=tail@rpc.example/")).toBe(
      "1https://***@rpc.example/",
    );
    const redacted = redactRpcText("1https://alice:pass;token=tail@rpc.example/");
    expect(redacted).not.toContain("alice");
    expect(redacted).not.toContain("pass");
    expect(redactRpcText("retry 1wss://alice:pass;token=tail@rpc.example/ now")).toBe(
      "retry 1wss://***@rpc.example/ now",
    );
  });

  it("masks userinfo in a single linear pass — 4x URL-free input stays linear", () => {
    // The previous lookbehind regex skipped `1https://` and rescanned long
    // scheme-class runs (quadratic per 128 KiB). The indexOf scanner is one
    // forward pass: 4x the input must stay near 4x, not the ~16x an O(n²)
    // rescanner produces. Best-of-3 per-run timing keeps a busy runner from
    // turning this into a wall-clock assertion; the generous ceiling only
    // excludes pathological work.
    const base = "a".repeat(1_048_576);
    const scaled = "a".repeat(4_194_304);
    // Warm the scanner/JIT so the ratio measures complexity, not first-call compile.
    expect(redactRpcText(base)).toBe(base);
    expect(redactRpcText(scaled)).toBe(scaled);
    let linear = false;
    let lastScaledMs = 0;
    for (let attempt = 0; attempt < 5 && !linear; attempt += 1) {
      const baseMs = bestPerRunMs(() => redactRpcText(base), 20);
      const scaledMs = bestPerRunMs(() => redactRpcText(scaled), 10);
      lastScaledMs = scaledMs;
      linear = scaledMs < baseMs * 12 && scaledMs < 2_000;
    }
    expect(linear, `scaled run ${lastScaledMs}ms did not stay linear`).toBe(true);
    // A long run that really is a scheme + userinfo still masks from its start.
    const withUserinfo = `${"a".repeat(50_000)}://user:pass@rpc.example/`;
    expect(redactRpcText(withUserinfo)).toBe(`${"a".repeat(50_000)}://***@rpc.example/`);
  });

  it("never treats an @ in a URL path or query as userinfo", () => {
    const pathHandle = "https://rpc.example/path/@handle";
    expect(redactRpcText(pathHandle)).toBe(pathHandle);
    expect(redactRpcText("see (https://rpc.example/path/@handle), ok")).toBe(
      "see (https://rpc.example/path/@handle), ok",
    );
    expect(redactRpcText("https://rpc.example/?next=a@b")).toBe("https://rpc.example/?next=a@b");
    expect(redactRpcText("(https://a:1@one.example/rpc), 1https://b:2@two.example/rpc")).toBe(
      "(https://***@one.example/rpc), 1https://***@two.example/rpc",
    );
  });

  it("masks userinfo that contains a semicolon-delimited query-like tail", () => {
    // The userinfo itself contains `;token=tail@`; masking that query value
    // first would delete the authority `@` and leave `alice:demo` visible.
    const raw = "https://alice:demo;token=tail@rpc.example/";
    const redacted = redactRpcText(raw);
    expect(redacted).toBe("https://***@rpc.example/");
    expect(redacted).not.toContain("alice");
    expect(redacted).not.toContain("demo");
    expect(redactConfigValue("COPY_SIGNALS_ENDPOINT", raw)).toBe("https://***@rpc.example/");
    expect(redactSecrets(raw)).not.toContain("alice:demo");
  });

  it("masks userinfo with an interior apostrophe without breaking the URL token", () => {
    // An apostrophe is only an authority terminator when it closes a
    // single-quoted token; unquoted and double-quoted URLs keep it inside the
    // authority so the `@` is still found and the credentials are masked.
    const unquoted = redactRpcText("https://alice:p'ass@rpc.example/");
    expect(unquoted).toBe("https://***@rpc.example/");
    expect(unquoted).not.toContain("alice");
    expect(unquoted).not.toContain("p'ass");

    expect(redactRpcText('"https://alice:p\'ass@rpc.example/"')).toBe('"https://***@rpc.example/"');
    expect(redactRpcText("'https://alice:pass@rpc.example/'")).toBe("'https://***@rpc.example/'");
  });

  it("masks 16,384 @-free URLs in linear time", () => {
    const base = "https://rpc.example/ ".repeat(8_192);
    const scaled = "https://rpc.example/ ".repeat(65_536);
    // Warm the URL parser/JIT so the bound measures scan complexity, not the
    // first-call compile. The quadratic `lastIndexOf("@")` scan took ~519 ms
    // at 16,384 URLs; 8x that input would take minutes and trip the ceiling.
    expect(redactRpcText(base)).toBe(base);
    expect(redactRpcText(scaled)).toBe(scaled);
    // 8x the URLs must stay O(n)-shaped (~8x); a quadratic rescan is ~64x.
    // Wall-clock is load-sensitive (a shared runner can stretch the ratio), so
    // the scaling bound is deliberately loose, the absolute ceiling is the
    // hard guard against pathological work, and a transient preemption gets a
    // fresh measurement instead of failing the suite.
    let linear = false;
    let lastScaledMs = 0;
    for (let attempt = 0; attempt < 5 && !linear; attempt += 1) {
      const baseMs = bestPerRunMs(() => redactRpcText(base), 1);
      const scaledMs = bestPerRunMs(() => redactRpcText(scaled), 1);
      lastScaledMs = scaledMs;
      linear = scaledMs < baseMs * 32 && scaledMs < 2_000;
    }
    expect(linear, `scaled run ${lastScaledMs}ms did not stay linear`).toBe(true);
  });

  it("matches Alchemy's domain boundary before treating a path as a credential slot", () => {
    const publicFeed = "https://alchemy-feed.example/v2/public-feed";
    expect(redactRpcUrl(publicFeed)).toBe(publicFeed);
    expect(configValueContainsSecret(publicFeed)).toBe(false);
    expect(rpcUrlContainsSecret(publicFeed, { requireCredentialEvidence: true })).toBe(false);
    // Real Alchemy (and subdomains) still hide /v2/<key>.
    expect(redactRpcUrl("https://g.alchemy.com/v2/AbCdEf1234567890")).toBe(
      "https://g.alchemy.com/v2/***",
    );
    expect(configValueContainsSecret("https://g.alchemy.com/v2/AbCdEf1234567890")).toBe(true);
    const env: Record<string, string | undefined> = {};
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    applyConfigTomlLayer(new Map([["COPY_SIGNALS_ENDPOINT", publicFeed]]), env);
    expect(env["COPY_SIGNALS_ENDPOINT"]).toBe(publicFeed);
    expect(warn).not.toHaveBeenCalled();
  });

  it("redacts a longer configured fallback URL before its shorter primary prefix", () => {
    const env = {
      SOLANA_RPC_URL: "https://prefix.example/opaque",
      SOLANA_RPC_FALLBACK_URL: "https://prefix.example/opaque/secret-tail",
    };
    const text =
      "fallback https://prefix.example/opaque/secret-tail and primary https://prefix.example/opaque";
    const out = redactConfiguredSecrets(text, RPC_SECRET_ENV_KEYS, env);
    expect(out).not.toContain("secret-tail");
    expect(out).not.toContain("opaque");
    // The shorter URL on its own is still masked.
    expect(
      redactConfiguredSecrets("only https://prefix.example/opaque", RPC_SECRET_ENV_KEYS, env),
    ).toBe("only [REDACTED]");
  });

  it("refuses remote cleartext RPC probes before sending the embedded credential", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    expect(probeTransportError("https://rpc.example/?api-key=SECRET")).toBeNull();
    expect(probeTransportError("http://127.0.0.1:8899")).toBeNull();
    expect(probeTransportError("http://localhost:8899/rpc")).toBeNull();
    expect(probeTransportError("http://127.0.0.1:8899/?token=SECRET")).not.toBeNull();
    expect(probeTransportError("http://rpc.example/?api-key=SECRET")).not.toBeNull();
    await expect(probeRpcEndpoint("http://rpc.example/?api-key=SECRET")).resolves.toMatchObject({
      ok: false,
      status: 0,
    });
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("keeps UUID paths public for config refusal but masks them in diagnostics", () => {
    const feed = "https://feed.example/feeds/123e4567-e89b-12d3-a456-426614174000";
    expect(configValueContainsSecret(feed)).toBe(false);
    expect(rpcUrlContainsSecret(feed)).toBe(true);
    expect(redactRpcUrl(feed)).toBe("https://feed.example/feeds/***");
  });

  it("treats a bare hex feed id as public for config refusal but masks it in diagnostics", () => {
    const feed = "https://feed.example/feeds/0123456789abcdef";
    // A 16-digit hex segment is not credential evidence by itself...
    expect(configValueContainsSecret(feed)).toBe(false);
    // ...but diagnostics still mask the opaque path token.
    expect(rpcUrlContainsSecret(feed)).toBe(true);
    expect(redactRpcUrl(feed)).toBe("https://feed.example/feeds/***");
    // Documented provider credential positions still refuse.
    expect(
      configValueContainsSecret(
        "https://abc123.quiknode.pro/0123456789abcdef0123456789abcdef01234567/",
      ),
    ).toBe(true);
    expect(configValueContainsSecret("https://rpc.example/api-key/secret")).toBe(true);
    expect(configValueContainsSecret("https://mainnet.helius-rpc.com/?api-key=K")).toBe(true);
    const env: Record<string, string | undefined> = {};
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    applyConfigTomlLayer(new Map([["COPY_SIGNALS_ENDPOINT", feed]]), env);
    expect(env["COPY_SIGNALS_ENDPOINT"]).toBe(feed);
    expect(warn).not.toHaveBeenCalled();
  });

  it("masks exact configured URLs before URL normalization lowercases the host", () => {
    vi.stubEnv("SOLANA_RPC_URL", "https://RPC.example/opaqueletters");
    const redacted = redactSecrets("boom https://RPC.example/opaqueletters failed");
    expect(redacted).not.toContain("opaqueletters");
  });

  it("wires the redactor into config display and refuses secret-bearing config.toml values", () => {
    expect(
      redactConfigValue("SOLANA_RPC_URL", "https://rpc.example/?dkey=secret&cluster=mainnet"),
    ).toBe("https://rpc.example/?dkey=***&cluster=mainnet");
    expect(configValueContainsSecret("https://rpc.example/?api-key=abc")).toBe(true);
    const env: Record<string, string | undefined> = {};
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    applyConfigTomlLayer(
      new Map([
        ["SCAN_INTERVAL_MS", "1234"],
        ["COPY_SIGNALS_ENDPOINT", "https://api.example/signals?token=leak"],
        ["HELIUS_API_KEY", "secret"],
      ]),
      env,
    );
    expect(env["SCAN_INTERVAL_MS"]).toBe("1234");
    expect(env["COPY_SIGNALS_ENDPOINT"]).toBeUndefined();
    expect(env["HELIUS_API_KEY"]).toBeUndefined();
    expect(warn.mock.calls.map(([line]) => String(line)).join("\n")).toContain(
      "secret-looking value",
    );
  });
});

describe("RPC pool configuration + multi-key Helius", () => {
  it("does not auto-inject public fallbacks behind a paid/keyed primary, but keeps them for keyless public", () => {
    expect(resolveRpcFallbackUrl("", "https://mainnet.helius-rpc.com/?api-key=k", false)).toBe("");
    expect(resolveRpcFallbackUrl("", "https://primary.paid.example/rpc", false)).toBe("");
    expect(resolveRpcFallbackUrl("", PUBLIC_SOLANA_RPC_URL, false)).toBe(
      `${PUBLICNODE_SOLANA_RPC_URL},${POCKET_SOLANA_RPC_URL}`,
    );
  });

  it("reads a comma-separated SOLANA_RPC_FALLBACK_URL list", async () => {
    vi.stubEnv("SOLANA_RPC_URL", "https://paid.example/rpc?api-key=K");
    vi.stubEnv(
      "SOLANA_RPC_FALLBACK_URL",
      "https://fb1.example/rpc, https://fb2.example/rpc, https://fb3.example/rpc",
    );
    const cfg = await loadConfig();
    expect(cfg.solanaRpcFallbackUrl).toBe(
      "https://fb1.example/rpc,https://fb2.example/rpc,https://fb3.example/rpc",
    );
  });

  it("preserves distinct per-URL embedded Helius keys while keying bare legs", () => {
    const out = normalizeHeliusUrlList(
      "https://mainnet.helius-rpc.com/?api-key=K1,https://mainnet.helius-rpc.com/?api-key=K2,https://mainnet.helius-rpc.com/",
      "SHARED",
    );
    const legs = out.split(",");
    expect(legs[0]).toBe("https://mainnet.helius-rpc.com/?api-key=K1");
    expect(legs[1]).toBe("https://mainnet.helius-rpc.com/?api-key=K2");
    expect(legs[2]).toBe("https://mainnet.helius-rpc.com/?api-key=SHARED");
  });
});

describe("sticky-primary RPC pool failover + quarantine", () => {
  it("sends 100% of healthy traffic to primary, fails over, and returns to primary on recovery", async () => {
    const endpoints: string[] = [];
    let primaryHealthy = true;
    let now = Date.parse("2026-12-19T00:00:00Z");
    vi.spyOn(Date, "now").mockImplementation(() => now);
    vi.spyOn(Connection.prototype, "getAccountInfo").mockImplementation(async function (
      this: Connection,
    ) {
      endpoints.push(this.rpcEndpoint);
      if (this.rpcEndpoint === PRIMARY && !primaryHealthy) {
        throw Object.assign(new Error("HTTP 500"), { code: 500 });
      }
      return null;
    });
    const layer = makeRpcAdapterLayer();
    const pubkey = Keypair.generate().publicKey.toBase58();
    const calls: string[][] = [];
    const snapshot = () => {
      calls.push([...endpoints]);
      endpoints.length = 0;
    };

    await runAdapter(layer, (adapter) =>
      Effect.gen(function* () {
        yield* adapter.getPositionAccountExists!(pubkey);
        yield* adapter.getPositionAccountExists!(pubkey);
        snapshot();
        primaryHealthy = false;
        yield* adapter.getPositionAccountExists!(pubkey);
        snapshot();
        yield* adapter.getPositionAccountExists!(pubkey);
        snapshot();
        yield* adapter.getPositionAccountExists!(pubkey);
        snapshot();
        // Breaker is OPEN: fallback only (sticky primary skipped).
        primaryHealthy = true;
        yield* adapter.getPositionAccountExists!(pubkey);
        snapshot();
        // After breaker reset timeout, primary is tried again and wins back traffic.
        now += 31_000;
        yield* adapter.getPositionAccountExists!(pubkey);
        snapshot();
      }),
    );
    expect(calls).toEqual([
      [PRIMARY, PRIMARY],
      [PRIMARY, FALLBACK],
      [PRIMARY, FALLBACK],
      [PRIMARY, FALLBACK],
      [FALLBACK],
      [PRIMARY],
    ]);
  });

  it.each([401, 402, 403])(
    "quarantines HTTP %i endpoints for a long window and rotates to fallback",
    async (status) => {
      const endpoints: string[] = [];
      let now = Date.parse("2026-12-19T00:00:00Z");
      vi.spyOn(Date, "now").mockImplementation(() => now);
      vi.spyOn(Connection.prototype, "getAccountInfo").mockImplementation(async function (
        this: Connection,
      ) {
        endpoints.push(this.rpcEndpoint);
        if (this.rpcEndpoint === PRIMARY) {
          throw Object.assign(new Error(`HTTP ${status}`), { code: status });
        }
        return null;
      });
      expect(isAuthOrQuotaError({ code: status })).toBe(true);
      const layer = makeRpcAdapterLayer();
      const pubkey = Keypair.generate().publicKey.toBase58();
      const calls: string[][] = [];
      const snapshot = () => {
        calls.push([...endpoints]);
        endpoints.length = 0;
      };

      await runAdapter(layer, (adapter) =>
        Effect.gen(function* () {
          yield* adapter.getPositionAccountExists!(pubkey);
          snapshot();
          yield* adapter.getPositionAccountExists!(pubkey);
          snapshot();
          now += AUTH_QUOTA_QUARANTINE_MS + 1_000;
          yield* adapter.getPositionAccountExists!(pubkey);
          snapshot();
        }),
      );
      expect(calls).toEqual([
        [PRIMARY, FALLBACK],
        // Still quarantined: no primary probe at all.
        [FALLBACK],
        [PRIMARY, FALLBACK],
      ]);
    },
  );

  it("rotates batch account-limit 403/-32602 errors without quarantining or tripping the breaker", async () => {
    const batchLimitError = () =>
      new Error(
        '403 Forbidden: {"jsonrpc":"2.0","error":{"code":-32602,"message":"A maximum of 10 accounts is allowed. No limit on a dedicated node: https://www.allnodes.com/sol/host/full-node"}}',
      );
    const sample = batchLimitError();
    expect(isAuthOrQuotaError(sample)).toBe(false);
    expect(isEndpointCapabilityError(sample)).toBe(true);

    const endpoints: string[] = [];
    vi.spyOn(Connection.prototype, "getAccountInfo").mockImplementation(async function (
      this: Connection,
    ) {
      endpoints.push(this.rpcEndpoint);
      if (this.rpcEndpoint === PRIMARY) throw batchLimitError();
      return null;
    });
    const layer = makeRpcAdapterLayer();
    const pubkey = Keypair.generate().publicKey.toBase58();
    const calls: string[][] = [];
    const snapshot = () => {
      calls.push([...endpoints]);
      endpoints.length = 0;
    };

    await runAdapter(layer, (adapter) =>
      Effect.gen(function* () {
        yield* adapter.getPositionAccountExists!(pubkey);
        snapshot();
        yield* adapter.getPositionAccountExists!(pubkey);
        snapshot();
      }),
    );
    // Per-call capability rotation: primary is never quarantined for 30m.
    expect(calls).toEqual([
      [PRIMARY, FALLBACK],
      [PRIMARY, FALLBACK],
    ]);

    vi.restoreAllMocks();

    // Single endpoint: three failures must not open its circuit breaker.
    let singleCalls = 0;
    vi.spyOn(Connection.prototype, "getAccountInfo").mockImplementation(async () => {
      singleCalls += 1;
      if (singleCalls <= 3) throw batchLimitError();
      return null;
    });
    const singleLayer = makeRpcAdapterLayer({ solanaRpcFallbackUrl: "" });
    await runAdapter(singleLayer, (adapter) =>
      Effect.gen(function* () {
        for (let attempt = 0; attempt < 3; attempt += 1) {
          yield* adapter.getPositionAccountExists!(pubkey).pipe(Effect.catch(() => Effect.void));
        }
        const present = yield* adapter.getPositionAccountExists!(pubkey);
        expect(present).toBe(false);
      }),
    );
    expect(singleCalls).toBe(4);
  });

  it("rotates on the first 429 instead of letting web3.js serially retry the throttled leg", async () => {
    takeRpcDegradation();
    const requestedUrls: string[] = [];
    const restore = mockFetch(async (input: string | URL | Request) => {
      const url = input instanceof Request ? input.url : input.toString();
      requestedUrls.push(url);
      if (url === PRIMARY) {
        return new Response(
          JSON.stringify({
            jsonrpc: "2.0",
            id: "1",
            error: { code: 429, message: "Too many requests for a specific RPC call" },
          }),
          { status: 429, statusText: "Too Many Requests" },
        );
      }
      return new Response(
        JSON.stringify({ jsonrpc: "2.0", id: "1", result: { context: { slot: 1 }, value: null } }),
        { status: 200 },
      );
    });
    try {
      const layer = makeRpcAdapterLayer();
      const pubkey = Keypair.generate().publicKey.toBase58();
      const exists = await runAdapter(layer, (adapter) =>
        adapter.getPositionAccountExists!(pubkey),
      );
      expect(exists).toBe(false);
      expect(requestedUrls).toEqual([PRIMARY, FALLBACK]);
      expect(takeRpcDegradation()).toMatchObject({
        rpc429s: 1,
        failovers: 1,
        degraded: true,
      });
    } finally {
      restore();
      takeRpcDegradation();
      vi.restoreAllMocks();
    }
  });

  it("learns JSON-RPC batch rejection only from protocol errors, not local slice validation", () => {
    expect(
      isJsonRpcBatchUnsupportedError(
        new Error(
          '400 Bad Request: {"jsonrpc":"2.0","id":null,"error":{"code":-32600,"message":"invalid request: invalid request: solana: missing or empty method field"}}',
        ),
      ),
    ).toBe(true);
    expect(
      isJsonRpcBatchUnsupportedError(
        new Error('RPC batch error: {"code":-32600,"message":"Invalid Request"}'),
      ),
    ).toBe(true);
    expect(isJsonRpcBatchUnsupportedError(new Error("RPC batch account slice invalid"))).toBe(
      false,
    );
    expect(isJsonRpcBatchUnsupportedError(new Error("RPC batch response shape mismatch"))).toBe(
      false,
    );
    expect(
      isJsonRpcBatchUnsupportedError(
        new Error(
          'RPC batch error: {"code":-32602,"message":"A maximum of 10 accounts is allowed."}',
        ),
      ),
    ).toBe(false);
    // A payload-encoding refusal is not a refused batch protocol, and the phrase
    // list alone cannot tell them apart: "not supported" is a batch-rejection
    // phrase, so a wrapper that says "RPC batch error: … not supported" WOULD be
    // learned as a capability failure and disable batching for the process. That
    // is why the slice reader classifies a refusal on a zstd request by the
    // request itself rather than by the provider's wording, and throws the
    // encoding form instead.
    expect(
      isJsonRpcBatchUnsupportedError(
        new Error("RPC slice encoding refused: base64+zstd is not supported"),
      ),
    ).toBe(false);
    expect(
      isJsonRpcBatchUnsupportedError(
        new Error('RPC batch error: {"message":"unsupported encoding: base64+zstd"}'),
      ),
    ).toBe(false);
    expect(
      isJsonRpcBatchUnsupportedError(new Error("RPC batch error: base64+zstd is not supported")),
    ).toBe(true);
  });

  it("treats -32601 / method-disabled as a capability failure that rotates immediately", async () => {
    const endpoints: string[] = [];
    vi.spyOn(Connection.prototype, "getAccountInfo").mockImplementation(async function (
      this: Connection,
    ) {
      endpoints.push(this.rpcEndpoint);
      if (this.rpcEndpoint === PRIMARY) {
        throw Object.assign(new Error("Method not found"), { code: -32601 });
      }
      return null;
    });
    expect(isEndpointCapabilityError({ code: -32601 })).toBe(true);
    expect(isEndpointCapabilityError(new Error("method not supported"))).toBe(true);
    const layer = makeRpcAdapterLayer();
    const pubkey = Keypair.generate().publicKey.toBase58();
    const calls: string[][] = [];
    const snapshot = () => {
      calls.push([...endpoints]);
      endpoints.length = 0;
    };

    await runAdapter(layer, (adapter) =>
      Effect.gen(function* () {
        yield* adapter.getPositionAccountExists!(pubkey);
        snapshot();
        yield* adapter.getPositionAccountExists!(pubkey);
        snapshot();
      }),
    );
    // Per-call capability rotation (never a global quarantine of the leg).
    expect(calls).toEqual([
      [PRIMARY, FALLBACK],
      [PRIMARY, FALLBACK],
    ]);
  });

  it("does not open the endpoint breaker on repeated capability errors", async () => {
    let calls = 0;
    vi.spyOn(Connection.prototype, "getAccountInfo").mockImplementation(async () => {
      calls += 1;
      if (calls <= 3) {
        throw Object.assign(new Error("Method not found"), { code: -32601 });
      }
      return null;
    });
    const layer = makeRpcAdapterLayer({ solanaRpcFallbackUrl: "" });
    const pubkey = Keypair.generate().publicKey.toBase58();

    await runAdapter(layer, (adapter) =>
      Effect.gen(function* () {
        for (let attempt = 0; attempt < 3; attempt += 1) {
          yield* adapter.getPositionAccountExists!(pubkey).pipe(Effect.catch(() => Effect.void));
        }
        // Three capability failures must not trip the endpoint-wide breaker:
        // the supported method still reaches the provider.
        const present = yield* adapter.getPositionAccountExists!(pubkey);
        expect(present).toBe(false);
      }),
    );
    expect(calls).toBe(4);
  });

  it("fails a single-endpoint tx-history 401 immediately instead of sleeping the quarantine", async () => {
    const sleeps: number[] = [];
    const chain = createHttpTxHistoryChain({
      rpcUrls: ["https://mainnet.helius-rpc.com/?api-key=bad"],
      rpcMinIntervalMs: 0,
      enhancedHost: null,
      heliusApiKey: "",
      sleep: async (ms) => {
        sleeps.push(ms);
      },
      resolvePool: async () => null,
      fetchImpl: async () => new Response(null, { status: 401 }),
    });
    await expect(chain.getSignaturesForAddress("wallet", { limit: 10 })).rejects.toThrow(
      /HTTP 401/,
    );
    expect(sleeps).toEqual([]);
  });

  it("tx-history rotates 401/402/403 with a long quarantine", async () => {
    let primaryCalls = 0;
    let fallbackCalls = 0;
    const chain = createHttpTxHistoryChain({
      rpcUrls: ["https://mainnet.helius-rpc.com/?api-key=bad", PUBLICNODE_SOLANA_RPC_URL],
      rpcMinIntervalMs: 0,
      enhancedHost: null,
      heliusApiKey: "",
      sleep: async () => {},
      resolvePool: async () => null,
      fetchImpl: async (input) => {
        // SAFETY: fetch input is string-like in tests.
        const url = String(input as unknown);
        if (url.includes("helius-rpc.com")) {
          primaryCalls += 1;
          return new Response(null, { status: 401 });
        }
        fallbackCalls += 1;
        return Response.json({
          jsonrpc: "2.0",
          id: 1,
          result: [{ signature: "sig", blockTime: 1 }],
        });
      },
    });
    const page = await chain.getSignaturesForAddress("wallet", { limit: 10 });
    expect(page.endpointId).toBe("1");
    await chain.getSignaturesForAddress("wallet", { limit: 10 });
    expect(primaryCalls).toBe(1);
    expect(fallbackCalls).toBe(2);
  });
});

describe("multi-send RPC pool + read-pool fallback", () => {
  it("tries every send leg then falls back to the read pool with the exact same signed bytes", async () => {
    const restoreFetch = mockJupiterSwap();
    mockConfirmRpc();
    const attempts: Array<{ readonly endpoint: string; readonly raw: Uint8Array }> = [];
    vi.spyOn(Connection.prototype, "sendRawTransaction").mockImplementation(function (
      this: Connection,
      rawTransaction: Parameters<Connection["sendRawTransaction"]>[0],
    ) {
      const bytes =
        rawTransaction instanceof Uint8Array ? rawTransaction : Uint8Array.from(rawTransaction);
      attempts.push({ endpoint: this.rpcEndpoint, raw: bytes });
      if (this.rpcEndpoint.startsWith("https://send-a.example")) {
        return Promise.reject(Object.assign(new Error("HTTP 502"), { code: 502 }));
      }
      if (this.rpcEndpoint.startsWith("https://send-b.example")) {
        return Promise.reject(Object.assign(new Error("HTTP 401"), { code: 401 }));
      }
      return Promise.resolve("mock-sig");
    });
    try {
      const layer = makeRpcAdapterLayer({
        solanaRpcUrl: "https://read.example.com",
        solanaRpcFallbackUrl: "",
        solanaSendTxRpcUrl: "https://send-a.example/rpc,https://send-b.example/rpc",
      });
      const sig = await runAdapter(layer, (adapter) =>
        adapter.swapUSDCForToken(SOL_MINT, 1_000_000n),
      );
      expect(sig).toBe("mock-sig");
      expect(attempts.map((a) => a.endpoint)).toEqual([
        "https://send-a.example/rpc",
        "https://send-b.example/rpc",
        "https://read.example.com",
      ]);
      const first = attempts[0]!.raw;
      for (const attempt of attempts) {
        expect(Buffer.from(attempt.raw).equals(Buffer.from(first))).toBe(true);
      }
      expect(isSendRpcFailoverError({ code: 402 })).toBe(true);
    } finally {
      restoreFetch();
    }
  });

  it("rotates between multiple send legs when the first fails", async () => {
    const restoreFetch = mockJupiterSwap();
    mockConfirmRpc();
    const endpoints: string[] = [];
    vi.spyOn(Connection.prototype, "sendRawTransaction").mockImplementation(function (
      this: Connection,
    ) {
      endpoints.push(this.rpcEndpoint);
      if (this.rpcEndpoint.startsWith("https://send-a.example")) {
        return Promise.reject(new TypeError("fetch failed"));
      }
      return Promise.resolve("mock-sig");
    });
    try {
      const layer = makeRpcAdapterLayer({
        solanaRpcUrl: "https://read.example.com",
        solanaRpcFallbackUrl: "",
        solanaSendTxRpcUrl: "https://send-a.example/rpc,https://send-b.example/rpc",
      });
      const sig = await runAdapter(layer, (adapter) =>
        adapter.swapUSDCForToken(SOL_MINT, 1_000_000n),
      );
      expect(sig).toBe("mock-sig");
      expect(endpoints).toEqual(["https://send-a.example/rpc", "https://send-b.example/rpc"]);
    } finally {
      restoreFetch();
    }
  });
});

describe("pending-close direct resolution on Data API fallback", () => {
  it("resolves a pending close via direct getAccountInfo even when wallet-wide getProgramAccounts fails", async () => {
    const dbLayer = DbLive(":memory:");
    const pos = makePosition({
      poolAddress: "pool-pending",
      positionId: "pending-pos",
      positionPubKey: "PendingPubkey1111111111111111111111111111111",
    });
    const adapter = makeAdapter(
      {},
      {
        hasWallet: () => true,
        getWalletAddress: () => "Wallet111111111111111111111111111111111111111",
        getAllWalletPositions: () => Effect.fail(new Error("429 too many requests")),
        getWalletPositionsFromDatapi: () => Effect.succeed([]),
        getPositionAccountExists: () => Effect.succeed(false),
      },
    );
    const memory: MemoryApi = {
      initialize: () => Effect.void,
      upsert: () => Effect.void,
      getRelevantContext: () => Effect.succeed([]),
      pruneExpired: () => Effect.succeed(0),
      recordOutcome: () => Effect.void,
    };
    const tracked = new Map<string, PositionRecord>([[pos.positionId, pos]]);
    const result = await Effect.runPromise(
      Effect.gen(function* () {
        const db = yield* DbService;
        yield* db.savePosition(pos);
        yield* db.markClosePendingVerification(pos.positionId, 123);
        return yield* reconcilePositions(adapter, db, memory, tracked, ["pool-pending"]);
      }).pipe(Effect.provide(dbLayer)),
    );
    expect(result.succeeded).toBe(true);
    expect(tracked.has(pos.positionId)).toBe(false);
  });

  it("keeps the pending close when the direct probe fails", async () => {
    const dbLayer = DbLive(":memory:");
    const pos = makePosition({
      poolAddress: "pool-pending",
      positionId: "pending-pos-2",
      positionPubKey: "PendingPubkey2222222222222222222222222222222",
    });
    const adapter = makeAdapter(
      {},
      {
        hasWallet: () => true,
        getWalletAddress: () => "Wallet111111111111111111111111111111111111111",
        getAllWalletPositions: () => Effect.fail(new Error("429 too many requests")),
        getWalletPositionsFromDatapi: () => Effect.succeed([]),
        getPositionAccountExists: () => Effect.fail(new Error("RPC timeout")),
      },
    );
    const memory: MemoryApi = {
      initialize: () => Effect.void,
      upsert: () => Effect.void,
      getRelevantContext: () => Effect.succeed([]),
      pruneExpired: () => Effect.succeed(0),
      recordOutcome: () => Effect.void,
    };
    const tracked = new Map<string, PositionRecord>([[pos.positionId, pos]]);
    await Effect.runPromise(
      Effect.gen(function* () {
        const db = yield* DbService;
        yield* db.savePosition(pos);
        yield* db.markClosePendingVerification(pos.positionId, 123);
        const reconciled = yield* reconcilePositions(adapter, db, memory, tracked, [
          "pool-pending",
        ]);
        expect(reconciled.succeeded).toBe(true);
        expect(yield* db.getPendingCloseVerificationPositions()).toEqual([pos.positionId]);
      }).pipe(Effect.provide(dbLayer)),
    );
    expect(tracked.has(pos.positionId)).toBe(true);
  });
});

describe("prepared settlement with no signature never double-submits", () => {
  function job(overrides: Partial<SettlementJobRecord> = {}): SettlementJobRecord {
    return {
      id: "job-prepared",
      walletAddress: "wallet-1",
      agentInstanceId: "primary",
      positionId: "position-1",
      poolAddress: "pool-1",
      tokenMint: "token-1",
      amountAtomic: "1000000",
      destinationAsset: "SOL",
      status: "prepared",
      attempts: 1,
      nextRetryAt: null,
      txSignature: null,
      confirmedOutputAtomic: null,
      outputUsd: null,
      executionCostUsd: null,
      finalizedAt: null,
      realizedPnlUsd: null,
      expiresAt: 100_000,
      error: "prepared",
      createdAt: 1,
      updatedAt: 1,
      ...overrides,
    };
  }

  it("keeps prepared/no-sig durable and never calls quote/submit on retry", async () => {
    let quoteCalls = 0;
    let submitCalls = 0;
    const adapter = makeAdapter(
      {},
      {
        getTokenPrices: () => Effect.succeed({ [SOL_MINT]: 100, "token-1": 1 }),
        getTokenDecimals: () => Effect.succeed(6),
        getTokenBalance: () => Effect.succeed(10_000_000n),
        getNativeSolBalance: () => Effect.succeed(1_000_000_000n),
        quoteSwap: () =>
          Effect.sync(() => {
            quoteCalls += 1;
          }).pipe(Effect.andThen(Effect.fail(new Error("must not quote")))),
        prepareSwap: () => Effect.fail(new Error("must not prepare")),
        simulateSwap: () => Effect.fail(new Error("must not simulate")),
        submitSwap: () =>
          Effect.sync(() => {
            submitCalls += 1;
          }).pipe(Effect.andThen(Effect.fail(new Error("must not submit")))),
      },
    );
    const saved: SettlementJobRecord[] = [];
    const db = makeDb({
      saveSettlementJob: (j) =>
        Effect.sync(() => {
          saved.push(j);
        }),
      getPosition: () => Effect.succeed(null),
    });
    const first = await Effect.runPromise(
      processSettlementJobs({
        adapter,
        db,
        jobs: [job()],
        mode: "live",
        now: 10_000,
        maxSwapSlippageBps: 50,
        settlementDustUsd: 0.1,
      }),
    );
    expect(first[0]).toMatchObject({ status: "prepared", nextRetryAt: expect.any(Number) });
    expect(first[0]?.error).toContain("reconciliation required");
    expect(quoteCalls).toBe(0);
    expect(submitCalls).toBe(0);

    const retry = await Effect.runPromise(
      processSettlementJobs({
        adapter,
        db,
        jobs: [job({ nextRetryAt: 5_000, attempts: 2 })],
        mode: "live",
        now: 20_000,
        maxSwapSlippageBps: 50,
        settlementDustUsd: 0.1,
      }),
    );
    expect(retry[0]).toMatchObject({ status: "prepared" });
    expect(quoteCalls).toBe(0);
    expect(submitCalls).toBe(0);
    expect(saved.some((j) => j.status === "retryable")).toBe(false);
  });
});

describe("orphan settlement revival classification", () => {
  function terminalJob(error: string): SettlementJobRecord {
    return {
      id: "job-terminal",
      walletAddress: "wallet-1",
      agentInstanceId: "primary",
      positionId: "orphan:token-1",
      poolAddress: "pool-1",
      tokenMint: "token-1",
      amountAtomic: "1000000",
      destinationAsset: "SOL",
      status: "terminal",
      attempts: 3,
      nextRetryAt: null,
      txSignature: null,
      confirmedOutputAtomic: null,
      outputUsd: null,
      executionCostUsd: null,
      finalizedAt: null,
      realizedPnlUsd: null,
      expiresAt: 100_000,
      error,
      createdAt: 1,
      updatedAt: 1,
    };
  }

  function sweepTerminal(error: string) {
    const adapter = makeAdapter(
      {},
      {
        hasWallet: () => true,
        getWalletAddress: () => "wallet-1",
        getWalletHoldings: () =>
          Effect.succeed(new Map([["token-1", { amountAtomic: 1_000_000n, decimals: 6 }]])),
        getTokenPrices: () => Effect.succeed({ [SOL_MINT]: 100, "token-1": 1 }),
      },
    );
    const db = makeDb({
      listSettlementJobs: () => Effect.succeed([terminalJob(error)]),
      getAllPositions: () => Effect.succeed([]),
      getClosedPositions: () => Effect.succeed([]),
    });
    return Effect.runPromise(
      sweepOrphanSettlements({
        adapter,
        db,
        walletAddress: "wallet-1",
        agentInstanceId: "primary",
        settlementMaxPendingMs: 100_000,
        settlementDustUsd: 0,
        now: 1_000,
      }),
    );
  }

  it("revives a deterministic terminal failure on the escalating retry schedule, not every cycle", async () => {
    const jobs = await sweepTerminal("Jupiter quote failed: 400");
    expect(jobs).toHaveLength(1);
    expect(jobs[0]?.status).toBe("pending");
    // `attempts` carries over, so the next attempt is backoff-scheduled —
    // not eligible immediately on the next sweep.
    expect(jobs[0]?.attempts).toBe(4);
    expect(jobs[0]?.nextRetryAt).toBeGreaterThan(1_000);
  });

  it("revives a transient/outage-expired terminal job", async () => {
    const jobs = await sweepTerminal("Jupiter quote failed: 429 — expired during outage; terminal");
    expect(jobs).toHaveLength(1);
    expect(jobs[0]?.status).toBe("pending");
  });
});

describe("Jupiter advisory vs execution breaker split", () => {
  it("does not let an advisory 429 cooldown block execution-lane requests", async () => {
    resetJupiterGateForTest();
    setJupiterGateForTest({ intervalMs: 0, baseCooldownMs: 60_000 });
    const urls: string[] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      // SAFETY: URL-like input in test.
      const url = String(input as unknown);
      urls.push(url);
      if (url.includes("tokens/v2")) return new Response(null, { status: 429 });
      return new Response("{}", { status: 200 });
    });
    const advisory = await jupiterFetch(
      "https://api.jup.ag/tokens/v2/search?query=x",
      undefined,
      "advisory",
    );
    expect(advisory.status).toBe(429);
    const advisory2 = await jupiterFetch(
      "https://api.jup.ag/tokens/v2/search?query=y",
      undefined,
      "advisory",
    );
    expect(advisory2.status).toBe(429);
    expect(urls).toHaveLength(1);
    const execution = await jupiterFetch(
      "https://api.jup.ag/swap/v1/quote?x=1",
      undefined,
      "execution",
    );
    expect(execution.status).toBe(200);
    expect(urls).toHaveLength(2);
    expect(urls[1]).toContain("/swap/v1/quote");
  });
});

describe("zero-TVL and source-switch false-EXIT guards", () => {
  const basePool: PoolState = makePool({
    address: "pool-guard",
    tokenX: "USDC",
    tokenY: "USDT",
    tokenXSymbol: "USDC",
    tokenYSymbol: "USDT",
    tvlUsd: 50_000,
    volume24hUsd: 30_000,
    fees24hUsd: 300,
    currentPrice: 1,
    timestamp: 10,
    statsSource: "datapi",
  });

  const snapshot = (tvlUsd: number, source: PoolSnapshot["statsSource"]): PoolSnapshot => ({
    poolAddress: "pool-guard",
    timestamp: 1,
    activeBinId: 5000,
    tvlUsd,
    volume24hUsd: 30_000,
    fees24hUsd: 300,
    apr: 60,
    currentPrice: 1,
    binStep: 10,
    tokenXSymbol: "USDC",
    tokenYSymbol: "USDT",
    statsSource: source,
    binArray: makeBinArray(),
  });

  it("does not compute TVL velocity on zero TVL or a source switch", async () => {
    const binArray = makeBinArray();
    const comparableToDatapi = async (source: PoolState["statsSource"]) =>
      evaluateStatsSourceComparableKernel(
        { source, provider: undefined },
        { source: "datapi", provider: undefined },
      );
    const zero = DLMMStrategy.computeMetrics(
      { ...basePool, tvlUsd: 0 },
      binArray,
      100_000,
      undefined,
      await comparableToDatapi("datapi"),
      replayVolumeAuthFeeBandForPool(basePool),
    );
    expect(zero.tvlVelocity).toBe(0);
    const sourceSwitch = DLMMStrategy.computeMetrics(
      { ...basePool, statsSource: "geckoterminal" },
      binArray,
      100_000,
      undefined,
      await comparableToDatapi("geckoterminal"),
      replayVolumeAuthFeeBandForPool(basePool),
    );
    expect(sourceSwitch.tvlVelocity).toBe(0);
    const compatible = DLMMStrategy.computeMetrics(
      basePool,
      binArray,
      100_000,
      undefined,
      await comparableToDatapi("datapi"),
      replayVolumeAuthFeeBandForPool(basePool),
    );
    expect(compatible.tvlVelocity).toBeCloseTo(-0.5, 5);
  });

  it("suppresses W15 liquidity-drain on fetch-failure zero TVL and source switches", async () => {
    const config = {
      stablecoinMints: new Set(["USDC", "USDT"]),
      depegAbsoluteUsd: 0.02,
      depegRelativePct: 0.02,
      liquidityDrainPct: 0.1,
      liquidityDrainLookbackSnapshots: 2,
    };
    const history = [snapshot(100_000, "datapi"), snapshot(100_000, "datapi")];
    expect(
      (await detectDepegAndLiquidityDrain({ ...basePool, tvlUsd: 0 }, history, config))
        .liquidityDrain,
    ).toBeNull();
    expect(
      (
        await detectDepegAndLiquidityDrain(
          { ...basePool, tvlUsd: 40_000, statsSource: "geckoterminal" },
          history,
          config,
        )
      ).liquidityDrain,
    ).toBeNull();
    expect(
      (
        await detectDepegAndLiquidityDrain(
          { ...basePool, tvlUsd: 40_000, volume24hUsd: 10_000 },
          history,
          config,
        )
      ).liquidityDrain,
    ).toEqual({ tvlPct: -0.6, volumePct: -0.6666666666666666 });
  });
});

describe("graceful SIGTERM cycle drain", () => {
  it("waits for an in-flight cycle until it completes (within deadline)", async () => {
    let now = 0;
    let inFlight = true;
    const sleeps: number[] = [];
    const result = await Effect.runPromise(
      awaitCycleDrain({
        isCycleInFlight: () => inFlight,
        deadlineMs: 1_000,
        pollIntervalMs: 100,
        now: () => now,
        sleep: (ms) =>
          Effect.sync(() => {
            sleeps.push(ms);
            now += ms;
            if (sleeps.length >= 3) inFlight = false;
          }),
      }),
    );
    expect(result).toEqual({ drained: true, waitedMs: 300 });
    expect(sleeps).toEqual([100, 100, 100]);
  });

  it("bounds the drain at the deadline and exits after ordered cleanup", async () => {
    const events: string[] = [];
    const logs: string[] = [];
    let now = 0;
    let exitCode: number | null = null;
    await Effect.runPromise(
      runGracefulShutdown({
        signal: "SIGTERM",
        isCycleInFlight: () => true,
        deadlineMs: 250,
        pollIntervalMs: 100,
        now: () => now,
        sleep: (ms) =>
          Effect.sync(() => {
            now += ms;
          }),
        log: (message) => logs.push(message),
        interruptScheduler: () =>
          Effect.sync(() => {
            events.push("interruptScheduler");
          }),
        interruptOrca: () =>
          Effect.sync(() => {
            events.push("interruptOrca");
          }),
        postStoppedStatus: () =>
          Effect.sync(() => {
            events.push("postStoppedStatus");
          }),
        stopHttp: () =>
          Effect.sync(() => {
            events.push("stopHttp");
          }),
        stopErrorReporter: () =>
          Effect.sync(() => {
            events.push("stopErrorReporter");
          }),
        closeDb: () =>
          Effect.sync(() => {
            events.push("closeDb");
          }),
        exit: (code) => {
          exitCode = code;
          events.push(`exit:${code}`);
        },
      }),
    );
    expect(exitCode).toBe(0);
    expect(events).toEqual([
      "interruptScheduler",
      "interruptOrca",
      "postStoppedStatus",
      "stopHttp",
      "stopErrorReporter",
      "closeDb",
      "exit:0",
    ]);
    expect(logs.some((line) => line.includes("deadline exceeded"))).toBe(true);
  });

  it("waits for an active cycle before interrupting and cleans up in order", async () => {
    const events: string[] = [];
    let now = 0;
    let inFlight = true;
    await Effect.runPromise(
      runGracefulShutdown({
        signal: "SIGTERM",
        isCycleInFlight: () => inFlight,
        deadlineMs: 1_000,
        pollIntervalMs: 100,
        now: () => now,
        sleep: (ms) =>
          Effect.sync(() => {
            now += ms;
            if (now >= 200) inFlight = false;
          }),
        log: (message) => events.push(`log:${message}`),
        interruptScheduler: () =>
          Effect.sync(() => {
            events.push("interruptScheduler");
          }),
        interruptOrca: () =>
          Effect.sync(() => {
            events.push("interruptOrca");
          }),
        postStoppedStatus: () => Effect.void,
        stopHttp: () => Effect.void,
        stopErrorReporter: () => Effect.void,
        closeDb: () => Effect.void,
        exit: (code) => events.push(`exit:${code}`),
      }),
    );
    expect(events.some((e) => e.startsWith("log:Shutdown drain complete"))).toBe(true);
    expect(events.indexOf("interruptScheduler")).toBeGreaterThan(
      events.findIndex((e) => e.startsWith("log:Shutdown drain complete")),
    );
    expect(events).toContain("exit:0");
  });

  it("interrupts both the initial-cycle and scheduler fibers on drain", async () => {
    const events: string[] = [];
    const initialCycleFiber = Effect.runFork(
      Effect.never.pipe(
        Effect.ensuring(
          Effect.sync(() => {
            events.push("initial-cycle");
          }),
        ),
      ),
    );
    const schedulerFiber = Effect.runFork(
      Effect.never.pipe(
        Effect.ensuring(
          Effect.sync(() => {
            events.push("scheduler");
          }),
        ),
      ),
    );
    await Effect.runPromise(interruptEngineFibers([initialCycleFiber, schedulerFiber]));
    expect(events.sort()).toEqual(["initial-cycle", "scheduler"]);
  });

  it("registers SIGTERM/SIGINT handlers before the initial scan cycle", () => {
    // `program` and its lifecycle wiring live in the assembly module; program.ts
    // is the entrypoint shim that re-exports them.
    const programSource = readFileSync("engine/cycle/program-runtime.ts", "utf8");
    const startupSource = readFileSync("engine/cycle/startup-and-hydration.ts", "utf8");
    const shutdownSource = readFileSync("engine/cycle/shutdown-stage.ts", "utf8");
    const lifecycleSource = readFileSync("engine/cycle/program-lifecycle.ts", "utf8");
    const handlerIndex = shutdownSource.indexOf('process.on("SIGTERM"');
    expect(handlerIndex).toBeGreaterThan(-1);
    expect(startupSource).toContain("rt.shutdownSignalBinding = installShutdownListeners(rt)");
    // program.ts must run startup (which installs the handlers) before the
    // lifecycle (which starts the initial scan cycle).
    const startupCall = programSource.indexOf("yield* startupLiveRuntime(rt)");
    const lifecycleCall = programSource.indexOf("yield* runLiveProgramLifecycle(rt)");
    expect(startupCall).toBeGreaterThan(-1);
    expect(lifecycleCall).toBeGreaterThan(startupCall);
    expect(lifecycleSource).toContain("yield* rt.runScanCycle();");
    // The drain callback must include the startup reconcile + initial scan
    // fiber, not only the scheduler created after the first cycle.
    expect(shutdownSource).toContain("state.startupReconcileFiber,");
    expect(shutdownSource).toContain("state.initialCycleFiber,");
    expect(shutdownSource).toContain("state.schedulerFiber,");
    expect(startupSource).toContain("rt.startupReconcileFiber = rt.startupReconcile;");
    expect(startupSource).toContain("Fiber.join(rt.startupReconcile)");
    // A shutdown signal during startup reconcile must stop progression before
    // the HTTP server starts.
    const reconcileJoin = startupSource.indexOf(
      "rt.initialReconcileResult = yield* Fiber.join(rt.startupReconcile);",
    );
    const shutdownGuard = startupSource.indexOf(
      "if (rt.shuttingDown) return false;",
      reconcileJoin,
    );
    const refresh = startupSource.indexOf(
      "rt.refreshPoolsToScan(rt.initialReconcileResult);",
      reconcileJoin,
    );
    expect(reconcileJoin).toBeGreaterThan(-1);
    expect(shutdownGuard).toBeGreaterThan(reconcileJoin);
    expect(shutdownGuard).toBeLessThan(refresh);
  });

  it("forks all venue paper refresh loops from the program fiber, not inside the initial cycle", () => {
    const programSource = readFileSync("engine/cycle/program-runtime.ts", "utf8");
    const lifecycleSource = readFileSync("engine/cycle/program-lifecycle.ts", "utf8");
    const shutdownSource = readFileSync("engine/cycle/shutdown-stage.ts", "utf8");
    const programStart = programSource.indexOf("export const program = Effect.gen");
    expect(programStart).toBeGreaterThan(-1);
    expect(programSource).toContain("yield* runLiveProgramLifecycle(rt)");
    const initialCycleIndex = lifecycleSource.indexOf("rt.initialCycle = Effect.gen");
    const initialCycleEnd = lifecycleSource.indexOf(
      "rt.initialCycleFiber = yield* Effect.forkChild(rt.initialCycle)",
      initialCycleIndex,
    );
    expect(initialCycleIndex).toBeGreaterThan(-1);
    expect(initialCycleEnd).toBeGreaterThan(initialCycleIndex);
    for (const lane of ["raydium", "orca", "dlmmPro"] as const) {
      const forkIndex = lifecycleSource.indexOf(
        `rt.${lane}PaperRefreshFiber = yield* forkOrcaPaperRefreshLoop({`,
      );
      expect(forkIndex, `${lane} loop fork`).toBeGreaterThan(-1);
      expect(forkIndex, `${lane} fork before initial cycle`).toBeLessThan(initialCycleIndex);
      expect(shutdownSource).toContain(
        `interruptOrcaPaperRefreshLoop(state.${lane}PaperRefreshFiber)`,
      );
    }
    // forkChild ties the loop to its parent: inside the short-lived initial
    // cycle it would die after the first scan.
    expect(lifecycleSource.slice(initialCycleIndex, initialCycleEnd)).not.toContain(
      "forkOrcaPaperRefreshLoop",
    );
  });
});
