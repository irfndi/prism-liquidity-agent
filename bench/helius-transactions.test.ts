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

// Field-verified 2026-12-13 new shape: no `decimals` key on any
// tokenTransfer, plus fromTokenAccount/toTokenAccount/tokenStandard extras.
function transactionMissingDecimals(signature = "sig-1") {
  return {
    signature,
    timestamp: 1_800_000_000,
    fee: 5_000,
    feePayer: WALLET,
    source: "METEORA",
    type: "UNKNOWN",
    nativeTransfers: [],
    tokenTransfers: [
      {
        fromTokenAccount: "from-ata",
        fromUserAccount: WALLET,
        mint: "USDC",
        toTokenAccount: "to-ata",
        toUserAccount: VAULT,
        tokenAmount: "10.25",
        tokenStandard: "SPL",
      },
      {
        fromTokenAccount: "to-ata",
        fromUserAccount: VAULT,
        mint: "USDC",
        toTokenAccount: "from-ata",
        toUserAccount: WALLET,
        tokenAmount: 8.5,
        tokenStandard: "SPL",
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

  it("converts exponent-notation token amounts exactly (field: 7.6e-7 killed sweep batches)", async () => {
    // Real Helius payloads emit tokenAmount as a JSON number; below 1e-6 JS
    // String() switches to exponent form ("7.6e-7"), which the plain-decimal
    // regex rejected → whole batch malformed. Expansion is digit-exact.
    const row = {
      ...transaction("sig-exp"),
      tokenTransfers: [
        {
          mint: "SMALL",
          fromUserAccount: WALLET,
          toUserAccount: VAULT,
          tokenAmount: 7.6e-7,
          decimals: 8,
        },
        {
          mint: "SMALLSTR",
          fromUserAccount: WALLET,
          toUserAccount: VAULT,
          tokenAmount: "7.6e-7",
          decimals: 8,
        },
        {
          mint: "BIGEXP",
          fromUserAccount: WALLET,
          toUserAccount: VAULT,
          tokenAmount: "1.5e3",
          decimals: 2,
        },
        {
          mint: "NEGEXP",
          fromUserAccount: WALLET,
          toUserAccount: VAULT,
          tokenAmount: "-1.5e-3",
          decimals: 6,
        },
      ],
    };
    const fetchImpl = async () => Response.json([row]);
    const rows = await fetchEnhancedTransactions({
      enhancedHost: "api-mainnet.helius-rpc.com",
      apiKey: "secret-key",
      signatures: ["sig-exp"],
      fetchImpl,
    });
    const byMint = new Map(rows[0]!.tokenTransfers.map((t) => [t.mint, t.amountAtomic]));
    expect(byMint.get("SMALL")).toBe(76n);
    expect(byMint.get("SMALLSTR")).toBe(76n);
    expect(byMint.get("BIGEXP")).toBe(150000n);
    expect(byMint.get("NEGEXP")).toBe(-1500n);
  });

  it("rejects absurd exponents without unbounded allocation", async () => {
    // "1e-999999999" must fail fast: expansion is bounded before any
    // repeat() allocation (CodeRabbit #402). The row is malformed → reject.
    const row = {
      ...transaction("sig-huge-exp"),
      tokenTransfers: [
        {
          mint: "HUGEEXP",
          fromUserAccount: WALLET,
          toUserAccount: VAULT,
          tokenAmount: "1e-999999999",
          decimals: 8,
        },
      ],
    };
    const fetchImpl = async () => Response.json([row]);
    await expect(
      fetchEnhancedTransactions({
        enhancedHost: "api-mainnet.helius-rpc.com",
        apiKey: "secret-key",
        signatures: ["sig-huge-exp"],
        fetchImpl,
      }),
    ).rejects.toThrow("malformed row");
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

  it("resolves decimals for new-shape transfers that lack them, caching per call", async () => {
    const resolved: string[] = [];
    const resolveDecimals = async (mint: string) => {
      resolved.push(mint);
      return mint === "USDC" ? 2 : null;
    };
    const fetchImpl = async (_url: string | URL | Request, init?: RequestInit) => {
      // SAFETY: fetchEnhancedTransactions writes a JSON string body.
      const body = JSON.parse(init?.body as string) as { transactions: string[] };
      return Response.json(
        body.transactions.map((signature) => transactionMissingDecimals(signature)),
      );
    };
    // 101 signatures span two 100-batches; the mint must resolve only once.
    const signatures = Array.from({ length: 101 }, (_, i) => `sig-${i}`);
    const rows = await fetchEnhancedTransactions({
      enhancedHost: "api-mainnet.helius-rpc.com",
      apiKey: "secret-key",
      signatures,
      fetchImpl,
      resolveDecimals,
    });
    expect(rows).toHaveLength(101);
    expect(rows[0]?.tokenTransfers).toEqual([
      {
        mint: "USDC",
        fromUserAccount: WALLET,
        toUserAccount: VAULT,
        amountAtomic: 1025n,
        decimals: 2,
      },
      {
        mint: "USDC",
        fromUserAccount: VAULT,
        toUserAccount: WALLET,
        amountAtomic: 850n,
        decimals: 2,
      },
    ]);
    expect(resolved).toEqual(["USDC"]);
  });

  it("does not consult the resolver when decimals are present in the payload", async () => {
    let calls = 0;
    const resolveDecimals = async () => {
      calls += 1;
      return 9;
    };
    const fetchImpl = async () => Response.json([transaction("sig-1")]);
    const rows = await fetchEnhancedTransactions({
      enhancedHost: "api-mainnet.helius-rpc.com",
      apiKey: "secret-key",
      signatures: ["sig-1"],
      fetchImpl,
      resolveDecimals,
    });
    expect(calls).toBe(0);
    expect(rows[0]?.tokenTransfers[0]).toEqual({
      mint: "USDC",
      fromUserAccount: WALLET,
      toUserAccount: VAULT,
      amountAtomic: 1025n,
      decimals: 2,
    });
  });

  it("rejects new-shape transfers when the resolver returns null (strict)", async () => {
    const fetchImpl = async () => Response.json([transactionMissingDecimals("sig-1")]);
    await expect(
      fetchEnhancedTransactions({
        enhancedHost: "api-mainnet.helius-rpc.com",
        apiKey: "secret-key",
        signatures: ["sig-1"],
        fetchImpl,
        resolveDecimals: async () => null,
      }),
    ).rejects.toThrow("Helius transaction parse returned a malformed row");
  });

  it("rejects new-shape transfers when no resolver is supplied (strict)", async () => {
    const fetchImpl = async () => Response.json([transactionMissingDecimals("sig-1")]);
    await expect(
      fetchEnhancedTransactions({
        enhancedHost: "api-mainnet.helius-rpc.com",
        apiKey: "secret-key",
        signatures: ["sig-1"],
        fetchImpl,
      }),
    ).rejects.toThrow("Helius transaction parse returned a malformed row");
  });

  it.each([256, 1.5, -1])(
    "rejects when the resolver returns invalid decimals %s",
    async (value) => {
      const fetchImpl = async () => Response.json([transactionMissingDecimals("sig-1")]);
      await expect(
        fetchEnhancedTransactions({
          enhancedHost: "api-mainnet.helius-rpc.com",
          apiKey: "secret-key",
          signatures: ["sig-1"],
          fetchImpl,
          resolveDecimals: async () => value,
        }),
      ).rejects.toThrow("Helius transaction parse returned a malformed row");
    },
  );
});
