/**
 * Fee-conversion output measurement.
 *
 * Failure modes enumerated before the code:
 * - recording the QUOTE instead of the confirmed destination delta overstates
 *   converted proceeds by up to the executed slippage cap;
 * - summing only the first token account undercounts a mint held in several
 *   accounts (or in both token programs' ATAs);
 * - missing/malformed balance metadata must yield UNKNOWN (null), never a zero
 *   or a quoted value, so the leg's valuation stays unbooked;
 * - a zero/negative delta is not a received amount.
 */
import { describe, expect, it } from "vitest";
import { confirmedTokenOutputAtomic } from "../engine/swap-output.js";

const WALLET = "SyntheticWallet1111111111111111111111111111";
const MINT = "SyntheticMint1111111111111111111111111111111";
const OTHER_MINT = "OtherMint11111111111111111111111111111111111";
const OTHER_WALLET = "OtherWallet11111111111111111111111111111111";

function balance(mint: string, owner: string, amount: string) {
  return { mint, owner, uiTokenAmount: { amount } };
}

describe("confirmedTokenOutputAtomic", () => {
  it("returns the confirmed destination delta, not the quoted output", () => {
    // Quoted 100, delivered 99 (1% slippage within the cap): the measured delta
    // must be the 99 actually received.
    expect(
      confirmedTokenOutputAtomic(
        [balance(MINT, WALLET, "0")],
        [balance(MINT, WALLET, "99")],
        MINT,
        WALLET,
      ),
    ).toBe(99n);
  });

  it("sums every account holding the mint for the wallet", () => {
    expect(
      confirmedTokenOutputAtomic(
        [balance(MINT, WALLET, "10"), balance(MINT, WALLET, "5")],
        [balance(MINT, WALLET, "20"), balance(MINT, WALLET, "15")],
        MINT,
        WALLET,
      ),
    ).toBe(20n);
  });

  it("counts a destination ATA created by the transaction", () => {
    expect(confirmedTokenOutputAtomic([], [balance(MINT, WALLET, "123")], MINT, WALLET)).toBe(123n);
  });

  it("ignores other mints and other owners", () => {
    expect(
      confirmedTokenOutputAtomic(
        [balance(OTHER_MINT, WALLET, "0"), balance(MINT, OTHER_WALLET, "0")],
        [balance(OTHER_MINT, WALLET, "50"), balance(MINT, OTHER_WALLET, "70")],
        MINT,
        WALLET,
      ),
    ).toBeNull();
  });

  it("returns unknown for absent or malformed metadata", () => {
    expect(confirmedTokenOutputAtomic(null, [balance(MINT, WALLET, "1")], MINT, WALLET)).toBeNull();
    expect(confirmedTokenOutputAtomic([balance(MINT, WALLET, "0")], null, MINT, WALLET)).toBeNull();
    expect(
      confirmedTokenOutputAtomic(
        [balance(MINT, WALLET, "0")],
        [{ mint: MINT, owner: WALLET, uiTokenAmount: { amount: "not-a-number" } }],
        MINT,
        WALLET,
      ),
    ).toBeNull();
  });

  it("treats a non-positive delta as no received output", () => {
    expect(
      confirmedTokenOutputAtomic(
        [balance(MINT, WALLET, "10")],
        [balance(MINT, WALLET, "10")],
        MINT,
        WALLET,
      ),
    ).toBeNull();
    expect(
      confirmedTokenOutputAtomic(
        [balance(MINT, WALLET, "10")],
        [balance(MINT, WALLET, "4")],
        MINT,
        WALLET,
      ),
    ).toBeNull();
  });
});
