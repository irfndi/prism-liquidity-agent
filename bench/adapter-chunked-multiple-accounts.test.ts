import { describe, expect, it } from "vitest";
import { Keypair, PublicKey } from "@solana/web3.js";
import { ChunkedAccountConnection } from "../engine/adapter/live/chunked-connection.js";

interface RpcRequestBody {
  readonly id: number;
  readonly method: string;
  readonly params: [string[]];
}

interface RpcResult {
  readonly context: { readonly slot: number };
  readonly value: ReadonlyArray<unknown>;
}

function accountForIndex(index: number) {
  return {
    data: [Buffer.alloc(4, index).toString("base64"), "base64"],
    executable: false,
    lamports: 1_000 + index,
    owner: "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA",
    rentEpoch: 0,
  };
}

function rpcResponse(body: { id: number }, result: RpcResult): Response {
  return new Response(JSON.stringify({ jsonrpc: "2.0", id: body.id, result }), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
}

async function readRpcBody(input: RequestInfo | URL, init?: RequestInit): Promise<RpcRequestBody> {
  const bodyText = await new Request(input, init).text();
  // SAFETY: the request originates from this test's own Connection JSON-RPC client.
  return JSON.parse(bodyText) as RpcRequestBody;
}

function stubRpc(pubkeys: PublicKey[], options: { slots?: readonly number[] } = {}) {
  const indexByKey = new Map(pubkeys.map((key, index) => [key.toBase58(), index]));
  const requests: string[][] = [];
  let chunkIndex = 0;
  const fetchImpl = Object.assign(
    async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      const body = await readRpcBody(input, init);
      const keys = body.params[0];
      requests.push(keys);
      const currentChunk = chunkIndex;
      chunkIndex += 1;
      const value = keys.map((key) => {
        const index = indexByKey.get(key);
        if (index === undefined) throw new Error(`unexpected key ${key}`);
        return index % 7 === 5 ? null : accountForIndex(index);
      });
      return rpcResponse(body, { context: { slot: options.slots?.[currentChunk] ?? 42 }, value });
    },
    { preconnect: () => {} },
  );
  return { requests, fetch: fetchImpl };
}

function failOnChunkRpc(failChunkIndex: number) {
  const requests: string[][] = [];
  let chunkIndex = 0;
  const fetchImpl = Object.assign(
    async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      const body = await readRpcBody(input, init);
      requests.push(body.params[0]);
      const currentChunk = chunkIndex;
      chunkIndex += 1;
      if (currentChunk === failChunkIndex) {
        return new Response(
          JSON.stringify({
            jsonrpc: "2.0",
            id: body.id,
            error: { code: -32602, message: "A maximum of 10 accounts is allowed" },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return rpcResponse(body, {
        context: { slot: 42 },
        value: body.params[0].map(() => accountForIndex(0)),
      });
    },
    { preconnect: () => {} },
  );
  return { requests, fetch: fetchImpl };
}

function keyedPubkeys(count: number): PublicKey[] {
  return Array.from(
    { length: count },
    (_, index) => Keypair.fromSeed(new Uint8Array(32).fill(index + 1)).publicKey,
  );
}

describe("ChunkedAccountConnection multiple-account reads", () => {
  it("never asks for more than 10 accounts and preserves exact order and nulls", async () => {
    const pubkeys = keyedPubkeys(23);
    const rpc = stubRpc(pubkeys);
    const conn = new ChunkedAccountConnection("https://rpc.example.com", {
      fetch: rpc.fetch,
      disableRetryOnRateLimit: true,
    });

    const infos = await conn.getMultipleAccountsInfo(pubkeys);

    expect(rpc.requests.map((keys) => keys.length)).toEqual([10, 10, 3]);
    expect(Math.max(...rpc.requests.map((keys) => keys.length))).toBeLessThanOrEqual(10);
    expect(infos.map((info) => info?.lamports ?? null)).toEqual(
      pubkeys.map((_, index) => (index % 7 === 5 ? null : 1_000 + index)),
    );
  });

  it("propagates the failing chunk error and stops issuing further chunks", async () => {
    const pubkeys = keyedPubkeys(27);
    const rpc = failOnChunkRpc(1);
    const conn = new ChunkedAccountConnection("https://rpc.example.com", {
      fetch: rpc.fetch,
      disableRetryOnRateLimit: true,
    });

    await expect(conn.getMultipleAccountsInfo(pubkeys)).rejects.toThrow(/maximum of 10 accounts/i);
    expect(rpc.requests.map((keys) => keys.length)).toEqual([10, 10]);
  });

  it("merges the with-context result in order and keeps the oldest slot", async () => {
    const pubkeys = keyedPubkeys(12);
    const rpc = stubRpc(pubkeys, { slots: [120, 119] });
    const conn = new ChunkedAccountConnection("https://rpc.example.com", {
      fetch: rpc.fetch,
      disableRetryOnRateLimit: true,
    });

    const response = await conn.getMultipleAccountsInfoAndContext(pubkeys);

    expect(rpc.requests.map((keys) => keys.length)).toEqual([10, 2]);
    expect(response.value.map((info) => info?.lamports ?? null)).toEqual(
      pubkeys.map((_, index) => (index % 7 === 5 ? null : 1_000 + index)),
    );
    expect(response.context.slot).toBe(119);
  });
});
