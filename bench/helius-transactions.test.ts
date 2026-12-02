import { describe, expect, it } from "vitest";
import {
  computeWalletTransactionDelta,
  fetchEnhancedTransactions,
  parseEnhancedTransaction,
} from "../engine/helius-transactions.js";

const WALLET = "wallet";
const VAULT = "vault";

function transaction(signature = "sig-1") {
  return {
    signature,
    timestamp: 1_800_000_000,
    fee: 5_000,
    feePayer: WALLET,
    source: "METEORA",
    type: "UNKNOWN",
    nativeTransfers: [
      { fromUserAccount: WALLET, toUserAccount: VAULT, amount: 2_000_000_000 },
      { fromUserAccount: VAULT, toUserAccount: WALLET, amount: 1_500_000_000 },
    ],
    tokenTransfers: [
      {
        mint: "USDC",
        fromUserAccount: WALLET,
        toUserAccount: VAULT,
        tokenAmount: "10.25",
        decimals: 2,
      },
      {
        mint: "USDC",
        fromUserAccount: VAULT,
        toUserAccount: WALLET,
        tokenAmount: 8.5,
        decimals: 2,
      },
    ],
  };
}

describe("Helius transaction parsing", () => {
  it("parses native and token transfers without floating-point atomic amounts", () => {
    const parsed = parseEnhancedTransaction(transaction());
    expect(parsed?.timestampMs).toBe(1_800_000_000_000);
    expect(parsed?.nativeTransfers[0]?.amountLamports).toBe(2_000_000_000n);
    expect(parsed?.tokenTransfers[0]?.amountAtomic).toBe(1_025n);
  });

  it("computes the wallet delta including the fee and net token movement", () => {
    const parsed = parseEnhancedTransaction(transaction())!;
    const delta = computeWalletTransactionDelta(parsed, WALLET);
    expect(delta.nativeDeltaLamports).toBe(-500_005_000n);
    expect(delta.tokenDeltas).toEqual([{ mint: "USDC", amountAtomic: -175n, decimals: 2 }]);
    expect(delta.complete).toBe(true);
  });

  it("fails closed when a token transfer has no attributable owner", () => {
    const raw = {
      ...transaction(),
      tokenTransfers: [
        { ...transaction().tokenTransfers[0], fromUserAccount: null },
        ...transaction().tokenTransfers.slice(1),
      ],
    };
    const parsed = parseEnhancedTransaction(raw)!;
    const delta = computeWalletTransactionDelta(parsed, WALLET);
    expect(delta.complete).toBe(false);
    expect(delta.reasons.join(" ")).toContain("no attributable owner");
  });

  it("rejects malformed rows", () => {
    expect(parseEnhancedTransaction({ signature: "sig" })).toBeNull();
    expect(parseEnhancedTransaction({ ...transaction(), tokenTransfers: [{}] })).toBeNull();
  });
});

describe("Helius transaction fetch", () => {
  it("deduplicates signatures and preserves requested order", async () => {
    const fetchImpl = async (_url: string | URL | Request, init?: RequestInit) => {
      // SAFETY: fetchEnhancedTransactions writes a JSON string body.
      const body = JSON.parse(init?.body as string) as { transactions: string[] };
      return Response.json(body.transactions.map((signature) => transaction(signature)));
    };
    const rows = await fetchEnhancedTransactions({
      enhancedHost: "api-mainnet.helius-rpc.com",
      apiKey: "secret-key",
      signatures: ["sig-2", "sig-1", "sig-2"],
      fetchImpl,
    });
    expect(rows.map((row) => row.signature)).toEqual(["sig-2", "sig-1"]);
  });

  it("rejects missing signatures", async () => {
    const fetchImpl = async () => Response.json([transaction("sig-1")]);
    await expect(
      fetchEnhancedTransactions({
        enhancedHost: "api-mainnet.helius-rpc.com",
        apiKey: "secret-key",
        signatures: ["sig-1", "sig-2"],
        fetchImpl,
      }),
    ).rejects.toThrow("missed 1 requested signature");
  });

  it("does not expose the API key in failures", async () => {
    const fetchImpl = async () => new Response("down", { status: 503 });
    await expect(
      fetchEnhancedTransactions({
        enhancedHost: "api-mainnet.helius-rpc.com",
        apiKey: "secret-key",
        signatures: ["sig-1"],
        fetchImpl,
      }),
    ).rejects.toThrow("HTTP 503");
    await expect(
      fetchEnhancedTransactions({
        enhancedHost: "api-mainnet.helius-rpc.com",
        apiKey: "secret-key",
        signatures: ["sig-1"],
        fetchImpl,
      }),
    ).rejects.not.toThrow("secret-key");
  });
});
