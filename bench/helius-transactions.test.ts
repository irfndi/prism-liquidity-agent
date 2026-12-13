import { describe, expect, it } from "vitest";
import { fetchEnhancedTransactions } from "../engine/helius-transactions.js";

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

  it("posts to /v0/transactions without a trailing slash (real Helius 404s the slashed path)", async () => {
    // Emulates the live router (field-verified 2026-12-13): only the exact
    // /v0/transactions path serves; /v0/transactions/ answers 404 on both
    // api-mainnet.helius-rpc.com and api.helius.xyz. The production URL
    // carried the slash and every hourly tx-history sweep failed on it.
    let seenPath = "";
    let seenApiKey: string | null = null;
    const fetchImpl = async (url: string | URL | Request, init?: RequestInit) => {
      // SAFETY: the production caller always passes a string URL.
      const parsed = new URL(url as string);
      seenPath = parsed.pathname;
      seenApiKey = parsed.searchParams.get("api-key");
      if (seenPath !== "/v0/transactions") return new Response("Not Found", { status: 404 });
      // SAFETY: fetchEnhancedTransactions writes a JSON string body.
      const body = JSON.parse(init?.body as string) as { transactions: string[] };
      return Response.json(body.transactions.map((signature) => transaction(signature)));
    };
    const rows = await fetchEnhancedTransactions({
      enhancedHost: "api-mainnet.helius-rpc.com",
      apiKey: "secret-key",
      signatures: ["sig-1"],
      fetchImpl,
    });
    expect(rows.map((row) => row.signature)).toEqual(["sig-1"]);
    expect(seenPath).toBe("/v0/transactions");
    expect(seenApiKey).toBe("secret-key");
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
