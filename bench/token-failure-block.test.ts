import { describe, expect, it } from "vitest";
import { SOL_MINT, USDC_MINT } from "../engine/constants.js";
import { tokenFailureBlockMints } from "../engine/execution-helpers.js";

describe("tokenFailureBlockMints", () => {
  const TOKEN = "TokenRisk111111111111111111111111111111111";
  const STABLE = USDC_MINT;

  it("excludes native SOL and allowlisted stablecoins from execution-failure blocks", () => {
    expect(
      tokenFailureBlockMints({
        tokenX: TOKEN,
        tokenY: SOL_MINT,
        stablecoinMints: new Set([STABLE]),
      }),
    ).toEqual([TOKEN]);
    expect(
      tokenFailureBlockMints({
        tokenX: STABLE,
        tokenY: TOKEN,
        stablecoinMints: new Set([STABLE]),
      }),
    ).toEqual([TOKEN]);
    expect(
      tokenFailureBlockMints({
        tokenX: SOL_MINT,
        tokenY: STABLE,
        stablecoinMints: new Set([STABLE]),
      }),
    ).toEqual([]);
  });

  it("keeps both non-major legs blocked and drops missing/empty legs", () => {
    const OTHER = "TokenOther11111111111111111111111111111111";
    expect(
      tokenFailureBlockMints({ tokenX: TOKEN, tokenY: OTHER, stablecoinMints: new Set<string>() }),
    ).toEqual([TOKEN, OTHER]);
    expect(
      tokenFailureBlockMints({
        tokenX: TOKEN,
        tokenY: undefined,
        stablecoinMints: new Set<string>(),
      }),
    ).toEqual([TOKEN]);
    expect(
      tokenFailureBlockMints({ tokenX: "", tokenY: TOKEN, stablecoinMints: new Set<string>() }),
    ).toEqual([TOKEN]);
  });
});
