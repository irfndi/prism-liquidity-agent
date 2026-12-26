/**
 * Fee-conversion output measurement — exercised through the PRODUCTION entry
 * point (`confirmedSwapTokenOutputEffect`), never through an internal helper:
 * the adapter calls exactly this seam after a confirmed swap, so a regression in
 * the effect's wiring (wallet index resolution, v0 key lookup, metadata
 * tolerance) is what the accounting actually depends on.
 *
 * Failure modes enumerated before the code:
 * - recording the QUOTE instead of the confirmed destination delta overstates
 *   converted proceeds by up to the executed slippage cap;
 * - summing only the first token account undercounts a mint held in several
 *   accounts (or in both token programs' ATAs);
 * - missing/malformed balance metadata must yield UNKNOWN (null), never a zero
 *   or a quoted value, so the leg's valuation stays unbooked;
 * - a zero/negative delta is not a received amount;
 * - the wallet's account index must come from the confirmed message: a wrong
 *   index prices another account's lamports as the wallet's SOL output;
 * - a failed `getTransaction` read must resolve to UNKNOWN, never to a
 *   fabricated zero (the signature stays booked, the value does not).
 */
import { describe, expect, it } from "vitest";
import * as Effect from "effect/Effect";
import {
  Keypair,
  PublicKey,
  TransactionMessage,
  type VersionedTransactionResponse,
} from "@solana/web3.js";
import { confirmedSwapTokenOutputEffect } from "../engine/swap-output.js";
import { aggregateConvertedOutput } from "../engine/fee-conversion.js";
import type { FeeConversionLegResult } from "../engine/services.js";
import { SOL_MINT } from "../engine/constants.js";

const WALLET = Keypair.generate().publicKey;
const OTHER_WALLET = Keypair.generate().publicKey;
const MINT = Keypair.generate().publicKey.toBase58();
const OTHER_MINT = Keypair.generate().publicKey.toBase58();

interface BalanceFixture {
  readonly mint: string;
  readonly owner?: string;
  readonly amount: string;
}

function balance(mint: string, owner: string, amount: string): BalanceFixture {
  return { mint, owner, amount };
}

function tokenBalances(fixtures: ReadonlyArray<BalanceFixture>) {
  return fixtures.map((fixture, index) => ({
    accountIndex: index,
    mint: fixture.mint,
    owner: fixture.owner,
    uiTokenAmount: {
      amount: fixture.amount,
      decimals: 6,
      uiAmount: Number(fixture.amount) / 1_000_000,
      uiAmountString: fixture.amount,
    },
  }));
}

function response(input: {
  readonly wallet: PublicKey;
  readonly preBalances?: ReadonlyArray<number>;
  readonly postBalances?: ReadonlyArray<number>;
  readonly fee?: number;
  readonly preTokenBalances?: ReadonlyArray<BalanceFixture> | null;
  readonly postTokenBalances?: ReadonlyArray<BalanceFixture> | null;
}): VersionedTransactionResponse {
  const message = new TransactionMessage({
    payerKey: input.wallet,
    recentBlockhash: "11111111111111111111111111111111",
    instructions: [],
  }).compileToV0Message();
  // `null` is the RPC's real "no balances" shape; the SDK type only admits
  // `undefined`, so the fixture preserves the runtime value explicitly.
  const tokenSide = (
    side: ReadonlyArray<BalanceFixture> | null | undefined,
  ): ReturnType<typeof tokenBalances> | null => (side === null ? null : tokenBalances(side ?? []));
  const meta = {
    fee: input.fee ?? 5_000,
    preBalances: [...(input.preBalances ?? [1_000_000_000])],
    postBalances: [...(input.postBalances ?? [1_000_000_000])],
    err: null,
    innerInstructions: null,
    logMessages: null,
    preTokenBalances: tokenSide(input.preTokenBalances),
    postTokenBalances: tokenSide(input.postTokenBalances),
  };
  return {
    slot: 1,
    transaction: { message, signatures: [] },
    blockTime: null,
    // SAFETY: the fixture mirrors the RPC payload, including the `null` token
    // balance side the SDK type narrows to `undefined`.
    meta: meta as VersionedTransactionResponse["meta"],
  };
}

function measure(input: {
  readonly wallet?: PublicKey;
  readonly mint: string;
  readonly response: VersionedTransactionResponse | null;
}): Promise<bigint | null> {
  return Effect.runPromise(
    confirmedSwapTokenOutputEffect({
      fetchTransaction: () => Effect.succeed(input.response),
      walletKey: input.wallet ?? WALLET,
      signature: "synthetic-confirmed-signature",
      mint: input.mint,
    }),
  );
}

async function measureToken(input: {
  readonly pre?: ReadonlyArray<BalanceFixture> | null;
  readonly post?: ReadonlyArray<BalanceFixture> | null;
  readonly mint?: string;
}): Promise<bigint | null> {
  return measure({
    mint: input.mint ?? MINT,
    response: response({
      wallet: WALLET,
      preTokenBalances: input.pre ?? [],
      postTokenBalances: input.post ?? [],
    }),
  });
}

describe("confirmedSwapTokenOutputEffect — token destination", () => {
  it("returns the confirmed destination delta, not the quoted output", async () => {
    // Quoted 100, delivered 99 (1% slippage within the cap): the measured delta
    // must be the 99 actually received.
    await expect(
      measureToken({
        pre: [balance(MINT, WALLET.toBase58(), "0")],
        post: [balance(MINT, WALLET.toBase58(), "99")],
      }),
    ).resolves.toBe(99n);
  });

  it("sums every account holding the mint for the wallet", async () => {
    await expect(
      measureToken({
        pre: [balance(MINT, WALLET.toBase58(), "10"), balance(MINT, WALLET.toBase58(), "5")],
        post: [balance(MINT, WALLET.toBase58(), "20"), balance(MINT, WALLET.toBase58(), "15")],
      }),
    ).resolves.toBe(20n);
  });

  it("counts a destination ATA created by the transaction", async () => {
    await expect(
      measureToken({
        pre: [],
        post: [balance(MINT, WALLET.toBase58(), "123")],
      }),
    ).resolves.toBe(123n);
  });

  it("ignores other mints and other owners", async () => {
    await expect(
      measureToken({
        pre: [
          balance(OTHER_MINT, WALLET.toBase58(), "0"),
          balance(MINT, OTHER_WALLET.toBase58(), "0"),
        ],
        post: [
          balance(OTHER_MINT, WALLET.toBase58(), "50"),
          balance(MINT, OTHER_WALLET.toBase58(), "70"),
        ],
      }),
    ).resolves.toBeNull();
  });

  it("returns unknown for malformed amounts", async () => {
    await expect(
      measureToken({
        pre: [balance(MINT, WALLET.toBase58(), "0")],
        post: [{ mint: MINT, owner: WALLET.toBase58(), amount: "not-a-number" }],
      }),
    ).resolves.toBeNull();
  });

  it("returns unknown when a balance side is absent", async () => {
    await expect(
      measure({
        mint: MINT,
        response: response({
          wallet: WALLET,
          preTokenBalances: null,
          postTokenBalances: [balance(MINT, WALLET.toBase58(), "1")],
        }),
      }),
    ).resolves.toBeNull();
  });

  it("treats a non-positive delta as no received output", async () => {
    await expect(
      measureToken({
        pre: [balance(MINT, WALLET.toBase58(), "10")],
        post: [balance(MINT, WALLET.toBase58(), "10")],
      }),
    ).resolves.toBeNull();
    await expect(
      measureToken({
        pre: [balance(MINT, WALLET.toBase58(), "10")],
        post: [balance(MINT, WALLET.toBase58(), "4")],
      }),
    ).resolves.toBeNull();
  });
});

describe("confirmedSwapTokenOutputEffect — native SOL destination", () => {
  it("measures the wallet's lamport delta from its resolved message index", async () => {
    await expect(
      measure({
        mint: SOL_MINT,
        response: response({
          // Wallet is the payer: index 0. The second account must never be
          // priced as the wallet's output.
          wallet: WALLET,
          preBalances: [1_000_000_000, 9_000_000_000],
          postBalances: [1_500_000_000, 1_000_000],
        }),
      }),
    ).resolves.toBe(500_000_000n);
  });

  it("returns unknown when the wallet key is absent from the message", async () => {
    await expect(
      measure({
        wallet: WALLET,
        mint: SOL_MINT,
        response: response({ wallet: OTHER_WALLET }),
      }),
    ).resolves.toBeNull();
  });

  it("returns unknown for a non-positive native delta (prep swap pays SOL out)", async () => {
    await expect(
      measure({
        mint: SOL_MINT,
        response: response({
          wallet: WALLET,
          preBalances: [2_000_000_000],
          postBalances: [1_500_000_000],
        }),
      }),
    ).resolves.toBeNull();
  });
});

describe("confirmedSwapTokenOutputEffect — read failures", () => {
  it("returns unknown when the confirmed transaction is unavailable", async () => {
    await expect(measure({ mint: MINT, response: null })).resolves.toBeNull();
  });

  it("returns unknown (never zero) when the transaction read fails", async () => {
    await expect(
      Effect.runPromise(
        confirmedSwapTokenOutputEffect({
          fetchTransaction: () => Effect.fail(new Error("RPC request timeout")),
          walletKey: WALLET,
          signature: "synthetic-confirmed-signature",
          mint: MINT,
        }),
      ),
    ).resolves.toBeNull();
  });

  it("returns unknown when the confirmed transaction carries no meta", async () => {
    const withMeta = response({ wallet: WALLET });
    await expect(
      measure({ mint: MINT, response: { ...withMeta, meta: null } }),
    ).resolves.toBeNull();
  });
});

function leg(overrides: Partial<FeeConversionLegResult>): FeeConversionLegResult {
  return {
    mint: MINT,
    amountAtomic: "1000",
    status: "converted",
    outputAtomic: "1000",
    signature: "sig-converted",
    error: null,
    ...overrides,
  };
}

describe("aggregateConvertedOutput", () => {
  it("sums every measured conversion", () => {
    expect(
      aggregateConvertedOutput([
        leg({ outputAtomic: "700", signature: "sig-a" }),
        leg({ outputAtomic: "300", signature: "sig-b" }),
      ]),
    ).toEqual({ signatures: ["sig-a", "sig-b"], outputAtomic: 1000n });
  });

  it("returns an UNKNOWN total when a converted receipt is unmeasured", () => {
    // Regression (discussion r4990058669): pricing only the measured subtotal
    // (here the whole $5 leg) presented a partial total as complete, and the
    // engine debited the claim against it.
    expect(
      aggregateConvertedOutput([
        leg({ outputAtomic: null, signature: "sig-unmeasured" }),
        leg({ outputAtomic: "300", signature: "sig-b" }),
      ]),
    ).toEqual({ signatures: ["sig-unmeasured", "sig-b"], outputAtomic: null });
  });

  it("excludes passthrough legs from the total but keeps their signature", () => {
    expect(
      aggregateConvertedOutput([
        leg({ passthrough: true, outputAtomic: "500", signature: "sig-pass" }),
        leg({ outputAtomic: "300", signature: "sig-swap" }),
      ]),
    ).toEqual({ signatures: ["sig-pass", "sig-swap"], outputAtomic: 300n });
  });

  it("never counts failed or unresolved legs", () => {
    expect(
      aggregateConvertedOutput([
        leg({ outputAtomic: "300", signature: "sig-swap" }),
        leg({ status: "failed", outputAtomic: null, signature: null, error: "route" }),
        leg({ status: "unresolved", outputAtomic: null, signature: "sig-pending" }),
        leg({ status: "skipped", outputAtomic: null, signature: null }),
      ]),
    ).toEqual({ signatures: ["sig-swap"], outputAtomic: 300n });
  });
});
