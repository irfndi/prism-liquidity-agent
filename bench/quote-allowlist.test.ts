import { afterEach, describe, expect, it, vi } from "vitest";
import * as Effect from "effect/Effect";
import { DEFAULT_ALLOWED_QUOTE_MINTS, evaluateQuoteAllowlist } from "../engine/quote-allowlist.js";
import { EURC_MINT } from "../engine/depeg-liquidity-detector.js";
import { SOL_MINT, USDC_MINT } from "../engine/constants.js";
import { ConfigService, ConfigLive } from "../engine/config-service.js";

const USDT_MINT = "Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB";
const PYUSD_MINT = "2b1kV6DkPAnxd5ixfnxCpjxmKwqjjaYmCZfHsFu24GXo";
const HYPE_MINT = "HYPE1111111111111111111111111111111111111111";
const SPCX_MINT = "SPCX1111111111111111111111111111111111111111";

async function loadConfig() {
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

describe("evaluateQuoteAllowlist", () => {
  it("admits a pool whose quote leg (token Y) is allowlisted", () => {
    const asset = "AssetMint11111111111111111111111111111111111";
    expect(
      evaluateQuoteAllowlist({
        tokenX: asset,
        tokenY: SOL_MINT,
        tokenXSymbol: "WIF",
        tokenYSymbol: "SOL",
        allowedQuoteMints: undefined,
      }),
    ).toEqual({ allowed: true, reason: null });
    expect(
      evaluateQuoteAllowlist({
        tokenX: asset,
        tokenY: USDC_MINT,
        tokenXSymbol: "HYPE",
        tokenYSymbol: "USDC",
        allowedQuoteMints: undefined,
      }),
    ).toEqual({ allowed: true, reason: null });
  });

  it("rejects SOL/HYPE (quote HYPE) even though the base leg is SOL", () => {
    const verdict = evaluateQuoteAllowlist({
      tokenX: SOL_MINT,
      tokenY: HYPE_MINT,
      tokenXSymbol: "SOL",
      tokenYSymbol: "HYPE",
      allowedQuoteMints: undefined,
    });
    expect(verdict.allowed).toBe(false);
    expect(verdict.reason).toContain("[quote-allowlist]");
    expect(verdict.reason).toContain("HYPE");
  });

  it("rejects exotic quote pools with a [quote-allowlist] reason naming both legs", () => {
    const verdict = evaluateQuoteAllowlist({
      tokenX: SOL_MINT,
      tokenY: HYPE_MINT,
      tokenXSymbol: "SOL",
      tokenYSymbol: "HYPE",
      allowedQuoteMints: undefined,
    });
    expect(verdict.allowed).toBe(false);
    expect(verdict.reason).toContain("[quote-allowlist]");
    expect(verdict.reason).toContain("SOL");
    expect(verdict.reason).toContain("HYPE");
    expect(verdict.reason).toContain("ALLOWED_QUOTE_MINTS");
  });

  it("rejects a meme/meme pool and a */SPCX pool under the default allowlist", () => {
    expect(
      evaluateQuoteAllowlist({
        tokenX: HYPE_MINT,
        tokenY: SPCX_MINT,
        allowedQuoteMints: undefined,
      }).allowed,
    ).toBe(false);
    expect(
      evaluateQuoteAllowlist({
        tokenX: "MemeMint111111111111111111111111111111111111",
        tokenY: SPCX_MINT,
        allowedQuoteMints: undefined,
      }).allowed,
    ).toBe(false);
  });

  it("disables the gate on an explicit empty allowlist (legacy compatibility)", () => {
    expect(
      evaluateQuoteAllowlist({
        tokenX: SOL_MINT,
        tokenY: HYPE_MINT,
        allowedQuoteMints: new Set<string>(),
      }),
    ).toEqual({ allowed: true, reason: null });
  });
});

describe("ALLOWED_QUOTE_MINTS config", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("defaults to SOL + USDC + USDT + PYUSD + EURC", async () => {
    const cfg = await loadConfig();
    expect(cfg.allowedQuoteMints).toBeInstanceOf(Set);
    expect(cfg.allowedQuoteMints?.size).toBe(5);
    for (const mint of [SOL_MINT, USDC_MINT, USDT_MINT, PYUSD_MINT, EURC_MINT]) {
      expect(cfg.allowedQuoteMints?.has(mint)).toBe(true);
    }
    expect(DEFAULT_ALLOWED_QUOTE_MINTS).toHaveLength(5);
  });

  it("an explicit empty value disables the allowlist (empty set, never undefined)", async () => {
    vi.stubEnv("ALLOWED_QUOTE_MINTS", "");
    const cfg = await loadConfig();
    expect(cfg.allowedQuoteMints).toBeInstanceOf(Set);
    expect(cfg.allowedQuoteMints?.size).toBe(0);
  });

  it("parses a custom pubkey list", async () => {
    vi.stubEnv("ALLOWED_QUOTE_MINTS", `${SOL_MINT},${USDC_MINT}`);
    const cfg = await loadConfig();
    expect([...(cfg.allowedQuoteMints ?? [])]).toEqual([SOL_MINT, USDC_MINT]);
  });
});

describe("Net-EV config defaults", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("ships the Net-EV gate off with documented defaults", async () => {
    const cfg = await loadConfig();
    expect(cfg.netEvEntryGateEnabled).toBe(false);
    expect(cfg.netEvMinUsd).toBe(0.05);
    expect(cfg.netEvMinFeeToCostRatio).toBe(1.5);
    expect(cfg.netEvHoldHours).toBe(4);
  });

  it("clamps NET_EV_HOLD_HOURS to the 1..4 window", async () => {
    vi.stubEnv("NET_EV_HOLD_HOURS", "0");
    expect((await loadConfig()).netEvHoldHours).toBe(1);
    vi.stubEnv("NET_EV_HOLD_HOURS", "20");
    expect((await loadConfig()).netEvHoldHours).toBe(4);
  });
});
