/* oxlint-disable anti-slop/no-runtime-typeof, anti-slop/no-unknown-parameters, anti-slop/require-safety-comment-for-type-assertion, complexity -- mock JSON-RPC boundary decodes untrusted request bodies and builds canned responses. */
import { describe, expect, it } from "vitest";
import { driftGateRejectedFromFacts } from "../engine/pool-facts.js";
import {
  createRobinhoodEvmReadOnlyAdapter,
  priceFromSqrtPriceX96,
} from "../engine/venues/robinhood-evm-readonly.js";
import {
  ROBINHOOD_MAINNET_CHAIN_ID,
  ROBINHOOD_STOCK_TOKEN_DECIMALS,
  ROBINHOOD_TESTNET_CHAIN_ID,
  parseEvmAddress,
  robinhoodChainDescriptor,
} from "../engine/chains/robinhood.js";
import type { ChainContext } from "../engine/chain-context.js";
import type { EvmRpcFetch } from "../engine/chains/robinhood.js";

const RPC_URL = "https://rpc.robinhood.test";
const POOL = `0x${"aa".repeat(20)}`;
const TOKEN_X = `0x${"11".repeat(20)}`;
const TOKEN_Y = `0x${"22".repeat(20)}`;
const MAINNET_CHAIN_ID = "0x1237";
const TESTNET_CHAIN_ID = "0xb626";
const Q96 = 1n << 96n;

function word(value: bigint): string {
  const hex = value.toString(16);
  return hex.padStart(64, "0");
}

function signedWord(value: bigint): string {
  return word(value < 0n ? (1n << 256n) + value : value);
}

function addressWord(address: string): string {
  return `${"0".repeat(24)}${address.slice(2)}`;
}

function abiString(text: string): string {
  const bytes = Buffer.from(text, "utf8").toString("hex");
  const padded = bytes.padEnd(Math.ceil(bytes.length / 64) * 64, "0");
  return `0x${word(32n)}${word(BigInt(bytes.length / 2))}${padded}`;
}

interface RpcCall {
  readonly id?: unknown;
  readonly method?: unknown;
  readonly params?: unknown;
}

function decodeCall(body: BodyInit | null | undefined): RpcCall {
  if (typeof body !== "string") return {};
  try {
    return JSON.parse(body) as RpcCall;
  } catch {
    return {};
  }
}

interface RpcHandlerOptions {
  readonly chainIdHex?: string;
  readonly decimalsFail?: boolean;
  readonly tickSpacingFail?: boolean;
  readonly baseFeeHex?: string;
  readonly sqrtPriceX96?: bigint;
  readonly tick?: number;
  readonly badEnvelopeId?: boolean;
}

function rpcFetch(options: RpcHandlerOptions = {}) {
  const calls: Array<{
    readonly method: string;
    readonly to: string | null;
    readonly data: string | null;
  }> = [];
  const fetchImpl = async (_input: string, init?: RequestInit): Promise<Response> => {
    const call = decodeCall(init?.body);
    const method = typeof call.method === "string" ? call.method : "";
    const params = Array.isArray(call.params) ? call.params : [];
    const tx = params[0] as { readonly to?: unknown; readonly data?: unknown } | undefined;
    const to = typeof tx?.to === "string" ? tx.to : null;
    const data = typeof tx?.data === "string" ? tx.data : null;
    calls.push({ method, to, data });
    const respond = (result: unknown): Response =>
      new Response(
        JSON.stringify({ jsonrpc: "2.0", id: options.badEnvelopeId === true ? 2 : 1, result }),
        { status: 200 },
      );

    if (method === "eth_chainId") return respond(options.chainIdHex ?? MAINNET_CHAIN_ID);
    if (method === "eth_getBlockByNumber") {
      return respond({ baseFeePerGas: options.baseFeeHex ?? "0x3b9aca00" });
    }
    if (method !== "eth_call") {
      return new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, error: { code: -32601 } }), {
        status: 200,
      });
    }
    const selector = data?.slice(0, 10) ?? "";
    if (selector === "0x0dfe1681") return respond(`0x${addressWord(TOKEN_X)}`);
    if (selector === "0xd21220a7") return respond(`0x${addressWord(TOKEN_Y)}`);
    if (selector === "0xddca3f43") return respond(`0x${word(3000n)}`);
    if (selector === "0xd0c93a7c") {
      if (options.tickSpacingFail === true) {
        return new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, error: { code: -32000 } }), {
          status: 200,
        });
      }
      return respond(`0x${signedWord(60n)}`);
    }
    if (selector === "0x3850c7bd") {
      const sqrtPrice = options.sqrtPriceX96 ?? Q96 * 2n;
      const tick = options.tick ?? 1000;
      return respond(
        `0x${word(sqrtPrice)}${signedWord(BigInt(tick))}${word(0n)}${word(0n)}${word(0n)}${word(0n)}${word(0n)}`,
      );
    }
    if (selector === "0x1a686502") return respond(`0x${word(123_456_789n)}`);
    if (selector === "0x313ce567") {
      if (options.decimalsFail === true) {
        return new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, error: { code: -32000 } }), {
          status: 200,
        });
      }
      return respond(`0x${word(18n)}`);
    }
    if (selector === "0x95d89b41") return respond(abiString(to === TOKEN_X ? "TSLA" : "USD"));
    return respond("0x");
  };
  return { fetchImpl, calls };
}

function adapterFor(options: RpcHandlerOptions = {}) {
  const { fetchImpl, calls } = rpcFetch(options);
  const adapter = createRobinhoodEvmReadOnlyAdapter({
    rpcUrl: RPC_URL,
    fetchImpl,
    now: () => 1_700_000_000_000,
  });
  if (adapter === null) throw new Error("adapter expected");
  return { adapter, calls };
}

describe("Robinhood chain descriptor", () => {
  it("pins both chain ids, ETH gas and 18-decimal stock tokens", () => {
    const mainnet = robinhoodChainDescriptor("mainnet");
    expect(mainnet.chainId).toBe("robinhood");
    expect(mainnet.eip155ChainId).toBe(ROBINHOOD_MAINNET_CHAIN_ID);
    expect(mainnet.eip155ChainId).toBe(4663);
    expect(mainnet.nativeAsset).toEqual({ symbol: "ETH", decimals: 18 });
    expect(mainnet.stockTokenDecimals).toBe(ROBINHOOD_STOCK_TOKEN_DECIMALS);
    expect(robinhoodChainDescriptor("testnet").eip155ChainId).toBe(ROBINHOOD_TESTNET_CHAIN_ID);
    expect(ROBINHOOD_TESTNET_CHAIN_ID).toBe(46630);
  });
});

describe("Robinhood EVM pool normalization", () => {
  it("projects a pool read into VenuePoolSnapshot and PoolFacts with tick geometry", async () => {
    const { adapter } = adapterFor();
    const pool = await adapter.getPool(POOL);
    expect(pool).not.toBeNull();
    if (pool === null) return;
    expect(pool.venue).toBe("robinhood-evm");
    expect(pool.poolAddress).toBe(POOL);
    expect(pool.programId).toBe("robinhood-evm");
    expect(pool.tokenX).toEqual({ mint: TOKEN_X, symbol: "TSLA", decimals: 18, priceUsd: null });
    expect(pool.tokenY).toEqual({ mint: TOKEN_Y, symbol: "USD", decimals: 18, priceUsd: null });
    expect(pool.feeRatePpm).toBe(3000);
    expect(pool.liquidity).toEqual({
      kind: "ticks",
      currentTick: 1000,
      tickSpacing: 60,
      sqrtPriceX64: null,
      sqrtPriceX96: (Q96 * 2n).toString(),
      activeLiquidity: "123456789",
      feeTierPpm: 3000,
      adaptiveFee: null,
    });
    expect(pool.observedAt).toBe(1_700_000_000_000);
    expect(pool.source).toBe("robinhood-evm-rpc:eth_call");

    const facts = await adapter.readPoolFacts(POOL, { lowerTick: 900, upperTick: 1200 });
    expect(facts).not.toBeNull();
    if (facts === null) return;
    expect(facts.venue).toBe("robinhood-evm");
    expect(facts.chainId).toBe("robinhood");
    expect(facts.pricingModel).toBe("concentrated-ticks");
    expect(facts.ranged).toBe(true);
    expect(facts.spacingBps).toBe(60);
    expect(facts.currentTick).toBe(1000);
    expect(facts.lowerTick).toBe(900);
    expect(facts.upperTick).toBe(1200);
    expect(facts.tickSpacing).toBe(60);
    expect(facts.currentPrice).toBeCloseTo(4, 12);
    expect(facts.inRange).toBe(true);
    expect(facts.oorSide).toBeNull();
    expect(facts.lowerEdgeDistanceBps).toBe(100);
    expect(facts.upperEdgeDistanceBps).toBe(198);
    expect(facts.rangeWidthBps).toBe(305);
    expect(facts.netDriftBps).toBeNull();
    expect(facts.activeBinId).toBeNull();
    expect(facts.lowerBinId).toBeNull();
    expect(facts.upperBinId).toBeNull();
    expect(facts.binStep).toBeNull();
    expect(facts.netDriftBins).toBeNull();
    expect(facts.binUtilizationPpm).toBeNull();
  });

  it("leaves every metric the chain does not expose null and fails closed in gates", async () => {
    const { adapter } = adapterFor();
    const pool = await adapter.getPool(POOL);
    expect(pool).not.toBeNull();
    if (pool === null) return;
    expect(pool.tvlUsd).toBeNull();
    expect(pool.volume24hUsd).toBeNull();
    expect(pool.fees24hUsd).toBeNull();
    expect(pool.aprPct).toBeNull();
    expect(pool.statsSource).toBe("unknown");
    expect(pool.safety).toEqual({
      blacklisted: null,
      verifiedX: null,
      verifiedY: null,
      freezeDisabledX: null,
      freezeDisabledY: null,
      hasWarning: null,
    });
    expect(pool.warnings).toContain(
      "Robinhood Chain RPC has no indexer: TVL, 24h volume, 24h fees, APR and token USD prices are null",
    );

    const facts = await adapter.readPoolFacts(POOL);
    expect(facts).not.toBeNull();
    if (facts === null) return;
    expect(facts.inRange).toBeNull();
    expect(facts.oorSide).toBeNull();
    expect(facts.lowerEdgeDistanceBps).toBeNull();
    expect(facts.upperEdgeDistanceBps).toBeNull();
    expect(facts.rangeWidthBps).toBeNull();
    expect(facts.netDriftBps).toBeNull();
    expect(facts.binUtilizationPpm).toBeNull();
    expect(driftGateRejectedFromFacts(facts, 2)).toBe(true);
    expect(driftGateRejectedFromFacts(facts, 0)).toBe(true);
  });

  it("derives the human price only when both token decimals are known", async () => {
    const { adapter } = adapterFor({ decimalsFail: true });
    const facts = await adapter.readPoolFacts(POOL);
    expect(facts).not.toBeNull();
    if (facts === null) return;
    expect(facts.currentPrice).toBeNull();
    expect(facts.currentTick).toBe(1000);
    expect(facts.spacingBps).toBe(60);
    expect(priceFromSqrtPriceX96(Q96, null, 18)).toBeNull();
    expect(priceFromSqrtPriceX96(Q96, 18, 18)).toBe(1);
    expect(priceFromSqrtPriceX96(Q96 * 2n, 18, 18)).toBe(4);
    expect(priceFromSqrtPriceX96(0n, 18, 18)).toBeNull();
    const smallSqrt = Q96 / 1_000_000n;
    expect(priceFromSqrtPriceX96(smallSqrt, 18, 6)).toBeCloseTo(1, 5);
    expect(priceFromSqrtPriceX96(smallSqrt, 6, 18)).toBeCloseTo(1e-24, 30);
  });
});

describe("Robinhood chain context fail-closed behavior", () => {
  it("validates addresses, reads the base fee, and rejects a chain-id mismatch", async () => {
    const { adapter, calls } = adapterFor({ baseFeeHex: "0x77359400" });
    const chain: ChainContext = adapter.chain;
    expect(chain.nativeAsset).toEqual({ symbol: "ETH", decimals: 18 });
    expect(chain.parseAddress(`0x${"AB".repeat(20)}`)).toBe(`0x${"ab".repeat(20)}`);
    expect(adapter.chain.parseAddress("0x1234")).toBeNull();
    expect(parseEvmAddress("So11111111111111111111111111111111111111112")).toBeNull();
    expect(await adapter.chain.readChainId()).toBe(4663);
    expect(await adapter.chain.readBaseFeePerGasWei()).toBe(2_000_000_000n);

    const { adapter: testnetMismatch } = adapterFor({ chainIdHex: TESTNET_CHAIN_ID });
    expect(testnetMismatch.chain.eip155ChainId).toBe(4663);
    expect(await testnetMismatch.chain.readChainId()).toBeNull();
    expect(await testnetMismatch.chain.readBaseFeePerGasWei()).toBeNull();
    expect(await testnetMismatch.chain.call(TOKEN_X, "0x313ce567")).toBeNull();
    expect(await testnetMismatch.getPool(POOL)).toBeNull();
    expect(await testnetMismatch.readPoolFacts(POOL)).toBeNull();
    expect(calls.length).toBeGreaterThan(0);
  });

  it("fails closed on RPC errors, malformed addresses and missing configuration", async () => {
    const { adapter } = adapterFor({ tickSpacingFail: true });
    expect(await adapter.getPool(POOL)).toBeNull();
    expect(await adapter.readPoolFacts(POOL)).toBeNull();
    expect(await adapter.getPool("not-an-address")).toBeNull();

    const down = createRobinhoodEvmReadOnlyAdapter({
      rpcUrl: RPC_URL,
      fetchImpl: async () => {
        throw new TypeError("network down");
      },
    });
    expect(down).not.toBeNull();
    if (down !== null) {
      expect(await down.getPool(POOL)).toBeNull();
      expect(await down.readPoolFacts(POOL)).toBeNull();
    }

    expect(createRobinhoodEvmReadOnlyAdapter({ env: {} })).toBeNull();
    expect(createRobinhoodEvmReadOnlyAdapter({ rpcUrl: "ftp://bad", env: {} })).toBeNull();
    expect(
      createRobinhoodEvmReadOnlyAdapter({ env: { ROBINHOOD_RPC_URL: RPC_URL } }),
    ).not.toBeNull();
  });

  it("rejects a JSON-RPC envelope with a mismatched id", async () => {
    const { adapter } = adapterFor({ badEnvelopeId: true });
    expect(await adapter.getPool(POOL)).toBeNull();
    expect(await adapter.readPoolFacts(POOL)).toBeNull();
    expect(await adapter.chain.readChainId()).toBeNull();
  });

  it("invalidates cached chain verification when a later chain-id read mismatches", async () => {
    const { fetchImpl } = rpcFetch();
    let chainIdCalls = 0;
    const flippingFetch: EvmRpcFetch = async (input, init) => {
      const call = decodeCall(init?.body);
      if (call.method === "eth_chainId") {
        chainIdCalls += 1;
        const body = JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          result: chainIdCalls === 1 ? MAINNET_CHAIN_ID : TESTNET_CHAIN_ID,
        });
        return new Response(body, { status: 200 });
      }
      return fetchImpl(input, init);
    };
    const adapter = createRobinhoodEvmReadOnlyAdapter({
      rpcUrl: RPC_URL,
      fetchImpl: flippingFetch,
    });
    expect(adapter).not.toBeNull();
    if (adapter === null) return;
    expect(await adapter.chain.call(TOKEN_X, "0x313ce567")).not.toBeNull();
    expect(await adapter.chain.readChainId()).toBeNull();
    expect(await adapter.chain.call(TOKEN_X, "0x313ce567")).toBeNull();
    expect(await adapter.chain.readBaseFeePerGasWei()).toBeNull();
  });
});
