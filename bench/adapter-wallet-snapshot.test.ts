/**
 * BR17: unparsed wallet holdings snapshot + snapshot-backed readTokenBalance.
 * All RPC goes through stubbed global fetch (the adapter Connection uses
 * meteredFetch), so request shapes, decoded balances, and wire bytes are
 * asserted end-to-end.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Effect, Exit, Layer } from "effect";
import { Keypair, PublicKey } from "@solana/web3.js";
import { TOKEN_2022_PROGRAM_ID, TOKEN_PROGRAM_ID, unpackAccount } from "@solana/spl-token";
import bs58 from "bs58";
import { AdapterService } from "../engine/services.js";
import { makeAdapterLive, type MeteoraDlmmClient } from "../engine/adapter-service.js";
import { ConfigService } from "../engine/config-service.js";
import { AuditLive } from "../engine/audit-service.js";
import { DbLive } from "../engine/db-service.js";
import { SOL_MINT, USDC_MINT } from "../engine/constants.js";
import {
  SPL_MINT_DECIMALS_OFFSET,
  decodeMintDecimals,
  decodeSplTokenAccount,
} from "../engine/wallet-account-layout.js";
import {
  settleWireMeterResponses,
  setWireMeterEnabled,
  snapshotAndResetWireBytes,
} from "../engine/wire-meter.js";
import { defaultAppConfig, mockFetch } from "./helpers.js";
import { unsupportedDlmmMethods } from "./dlmm-test-double.js";

const POOL = new PublicKey(new Uint8Array(32).fill(7)).toBase58();
const EXOTIC_MINT = new PublicKey(new Uint8Array(32).fill(9));
const TOKEN_2022 = TOKEN_2022_PROGRAM_ID.toBase58();
const TOKEN_LEGACY = TOKEN_PROGRAM_ID.toBase58();
const walletKeypair = Keypair.generate();

type JsonValue =
  | string
  | number
  | boolean
  | null
  | readonly JsonValue[]
  | { readonly [key: string]: JsonValue };

interface RpcCall {
  readonly method: string;
  readonly params: JsonValue;
}

interface StubTokenAccount {
  readonly pubkey: PublicKey;
  readonly mint: PublicKey;
  amount: bigint;
  readonly stateByte?: number;
  readonly extended?: boolean;
  readonly malformed?: boolean;
}

interface WalletRpcFixture {
  legacy: StubTokenAccount[];
  token2022: StubTokenAccount[];
  readonly mintDecimals: Map<string, number>;
  readonly mintPrograms: Map<string, PublicKey>;
  readonly prices: Record<string, number>;
  nativeLamports: number;
  parsedFallback: "ok" | "error";
}

interface ParsedRpcRequest {
  readonly id: number;
  readonly method: string;
  readonly params: JsonValue;
}

interface TokenAccountsFilter {
  readonly programId?: string;
  readonly mint?: string;
}

type TokenAccountsParams = readonly [
  string,
  TokenAccountsFilter,
  (
    | {
        readonly encoding?: string;
        readonly dataSlice?: { readonly offset: number; readonly length: number };
      }
    | undefined
  ),
];

type MultipleAccountsParams = readonly [
  ReadonlyArray<string>,
  { readonly dataSlice?: { readonly offset: number; readonly length: number } } | undefined,
];

interface RpcCallConfig {
  readonly encoding?: string;
  readonly commitment?: string;
  readonly dataSlice?: { readonly offset: number; readonly length: number } | undefined;
}

interface RawAccountInfo {
  readonly data: JsonValue;
  readonly executable: false;
  readonly lamports: number;
  readonly owner: string;
  readonly rentEpoch: 0;
}

interface RpcAccountEntry {
  readonly pubkey: string;
  readonly account: RawAccountInfo;
}

interface TokenAccountsResult {
  readonly context: { readonly slot: number };
  readonly value: ReadonlyArray<RpcAccountEntry>;
}

interface MultipleAccountsResult {
  readonly context: { readonly slot: number };
  readonly value: ReadonlyArray<RawAccountInfo | null>;
}

interface BalanceResult {
  readonly context: { readonly slot: number };
  readonly value: number;
}

interface RpcErrorResult {
  readonly jsonrpc: "2.0";
  readonly id: number;
  readonly error: { readonly code: number; readonly message: string };
}

interface RpcSuccess<T> {
  readonly jsonrpc: "2.0";
  readonly id: number;
  readonly result: T;
}

type RpcResponse =
  | RpcSuccess<TokenAccountsResult>
  | RpcSuccess<MultipleAccountsResult>
  | RpcSuccess<BalanceResult>
  | RpcErrorResult;

const rpcCalls: RpcCall[] = [];
// web3 serializes `{mint, programId}` with only the mint filter; the adapter's
// legacy loop still expects legacy then Token-2022 results for the two calls.
let mintFilterProgramCursor = 0;

function makeFakeDlmm(): MeteoraDlmmClient {
  return {
    ...unsupportedDlmmMethods,
    lbPair: {
      activeId: 5000,
      binStep: 10,
      tokenXMint: new PublicKey(SOL_MINT),
      tokenYMint: new PublicKey(USDC_MINT),
      reserveX: Keypair.generate().publicKey,
      reserveY: Keypair.generate().publicKey,
      rewardInfos: [],
    },
    tokenX: { publicKey: new PublicKey(SOL_MINT), mint: { decimals: 9 } },
    tokenY: { publicKey: new PublicKey(USDC_MINT), mint: { decimals: 6 } },
    getPosition: vi.fn(async () => {
      throw new Error("position not found");
    }),
  } satisfies MeteoraDlmmClient;
}

function makeAdapterLayer(): Layer.Layer<AdapterService, never, never> {
  const configLayer = Layer.succeed(
    ConfigService,
    defaultAppConfig({
      walletPrivateKey: bs58.encode(walletKeypair.secretKey),
      solanaRpcUrl: "https://rpc.example.com",
      solanaRpcFallbackUrl: "",
      sqliteDbPath: ":memory:",
      autoUpdate: false,
      paperTrading: false,
      solPriceUsd: 150,
    }),
  );
  const auditLayer = Layer.provide(AuditLive, DbLive(":memory:"));
  // SAFETY: This test fixture is constructed to satisfy the asserted service/domain contract and is exercised by the surrounding test.
  return Layer.provide(
    makeAdapterLive(async () => makeFakeDlmm()),
    Layer.merge(configLayer, Layer.merge(auditLayer, DbLive(":memory:"))),
  ) as Layer.Layer<AdapterService, never, never>;
}

function tokenAccountData(account: StubTokenAccount): Buffer {
  if (account.malformed === true) return Buffer.alloc(12);
  const data = Buffer.alloc(account.extended === true ? 166 : 165);
  account.mint.toBuffer().copy(data, 0);
  walletKeypair.publicKey.toBuffer().copy(data, 32);
  data.writeBigUInt64LE(account.amount, 64);
  data.writeUInt8(account.stateByte ?? 1, 108);
  if (account.extended === true) data.writeUInt8(2, 165);
  return data;
}

function rawAccountInfoJson(data: JsonValue, owner: string): RawAccountInfo {
  return {
    data,
    executable: false,
    lamports: 2_039_280,
    owner,
    rentEpoch: 0,
  };
}

function accountInfoJson(pubkey: string, data: JsonValue, owner: string): RpcAccountEntry {
  return {
    pubkey,
    account: rawAccountInfoJson(data, owner),
  };
}

function parsedAccountInfo(
  account: StubTokenAccount,
  owner: string,
  decimals: number,
): RpcAccountEntry {
  const amount = account.amount.toString();
  const uiAmount = Number(account.amount) / 10 ** decimals;
  return accountInfoJson(
    account.pubkey.toBase58(),
    {
      program: "spl-token",
      parsed: {
        info: {
          mint: account.mint.toBase58(),
          owner: walletKeypair.publicKey.toBase58(),
          state: "initialized",
          tokenAmount: { amount, decimals, uiAmount, uiAmountString: String(uiAmount) },
        },
        type: "account",
      },
      space: 165,
    },
    owner,
  );
}

function parsedResponseBody(
  accounts: ReadonlyArray<StubTokenAccount>,
  owner: string,
  decimals: number,
): string {
  return JSON.stringify({
    jsonrpc: "2.0",
    id: 1,
    result: {
      context: { slot: 1 },
      value: accounts.map((account) => parsedAccountInfo(account, owner, decimals)),
    },
  } satisfies RpcSuccess<TokenAccountsResult>);
}

interface SelectedMintAccounts {
  readonly programId: string;
  readonly accounts: ReadonlyArray<StubTokenAccount>;
}

function selectMintAccounts(
  filter: TokenAccountsFilter,
  fixture: WalletRpcFixture,
): SelectedMintAccounts {
  let programId = filter.programId ?? TOKEN_LEGACY;
  if (filter.mint !== undefined && filter.programId === undefined) {
    programId = mintFilterProgramCursor % 2 === 1 ? TOKEN_2022 : TOKEN_LEGACY;
    mintFilterProgramCursor += 1;
  }
  const source = programId === TOKEN_2022 ? fixture.token2022 : fixture.legacy;
  return {
    programId,
    accounts:
      filter.mint === undefined
        ? source
        : source.filter((account) => account.mint.toBase58() === filter.mint),
  };
}

function base64TokenAccountsResponse(
  id: number,
  programId: string,
  accounts: ReadonlyArray<StubTokenAccount>,
  dataSlice?: { readonly offset: number; readonly length: number },
): RpcSuccess<TokenAccountsResult> {
  return {
    jsonrpc: "2.0",
    id,
    result: {
      context: { slot: 1 },
      value: accounts.map((account) => {
        const full = tokenAccountData(account);
        const data =
          dataSlice === undefined
            ? full
            : full.subarray(dataSlice.offset, dataSlice.offset + dataSlice.length);
        return accountInfoJson(
          account.pubkey.toBase58(),
          [data.toString("base64"), "base64"],
          programId,
        );
      }),
    },
  };
}

function parsedTokenAccountsResponse(
  id: number,
  programId: string,
  accounts: ReadonlyArray<StubTokenAccount>,
  fixture: WalletRpcFixture,
): RpcSuccess<TokenAccountsResult> | RpcErrorResult {
  if (fixture.parsedFallback === "error") {
    return {
      jsonrpc: "2.0",
      id,
      error: { code: -32000, message: "parsed fallback unavailable" },
    };
  }
  return {
    jsonrpc: "2.0",
    id,
    result: {
      context: { slot: 1 },
      value: accounts.map((account) =>
        parsedAccountInfo(
          account,
          programId,
          fixture.mintDecimals.get(account.mint.toBase58()) ?? 6,
        ),
      ),
    },
  };
}

function handleTokenAccountsByOwner(req: ParsedRpcRequest, fixture: WalletRpcFixture): RpcResponse {
  // SAFETY: params captured from this test's own JSON-RPC request.
  const params = req.params as TokenAccountsParams;
  const selected = selectMintAccounts(params[1], fixture);
  if (params[2]?.encoding === "jsonParsed") {
    return parsedTokenAccountsResponse(req.id, selected.programId, selected.accounts, fixture);
  }
  return base64TokenAccountsResponse(
    req.id,
    selected.programId,
    selected.accounts,
    params[2]?.dataSlice,
  );
}

function handleMultipleAccounts(req: ParsedRpcRequest, fixture: WalletRpcFixture): RpcResponse {
  // SAFETY: params captured from this test's own JSON-RPC request.
  const params = req.params as MultipleAccountsParams;
  const values = params[0].map((mint): RawAccountInfo | null => {
    const decimals = fixture.mintDecimals.get(mint);
    if (decimals === undefined) return null;
    const owner = fixture.mintPrograms.get(mint) ?? TOKEN_PROGRAM_ID;
    return rawAccountInfoJson(
      [Buffer.from([decimals]).toString("base64"), "base64"],
      owner.toBase58(),
    );
  });
  return {
    jsonrpc: "2.0",
    id: req.id,
    result: { context: { slot: 1 }, value: values },
  };
}

function rpcResultFor(req: ParsedRpcRequest, fixture: WalletRpcFixture): RpcResponse {
  if (req.method === "getBalance") {
    return {
      jsonrpc: "2.0",
      id: req.id,
      result: { context: { slot: 1 }, value: fixture.nativeLamports },
    };
  }
  if (req.method === "getTokenAccountsByOwner") {
    return handleTokenAccountsByOwner(req, fixture);
  }
  if (req.method === "getMultipleAccounts") {
    return handleMultipleAccounts(req, fixture);
  }
  return {
    jsonrpc: "2.0",
    id: req.id,
    error: { code: -32601, message: `unsupported method ${req.method}` },
  };
}

function installRpcStub(fixture: WalletRpcFixture): () => void {
  return mockFetch(async (input: string | URL | Request, init?: RequestInit) => {
    const url = input instanceof Request ? input.url : String(input);
    if (url.includes("api.jup.ag/price/v3") || url.includes("lite-api.jup.ag/price/v3")) {
      const body: Record<string, { usdPrice: number }> = {};
      for (const [mint, usdPrice] of Object.entries(fixture.prices)) {
        body[mint] = { usdPrice };
      }
      return new Response(JSON.stringify(body), { status: 200 });
    }
    const bodyText = await new Request(input, init).text();
    // SAFETY: stub parses only this test's own JSON-RPC request strings.
    const req = JSON.parse(bodyText) as ParsedRpcRequest;
    rpcCalls.push({ method: req.method, params: req.params });
    return new Response(JSON.stringify(rpcResultFor(req, fixture)), { status: 200 });
  });
}

function baseFixture(): WalletRpcFixture {
  return {
    legacy: [
      { pubkey: Keypair.generate().publicKey, mint: new PublicKey(USDC_MINT), amount: 3_000_000n },
      { pubkey: Keypair.generate().publicKey, mint: new PublicKey(USDC_MINT), amount: 0n },
      {
        pubkey: Keypair.generate().publicKey,
        mint: new PublicKey(SOL_MINT),
        amount: 1_000_000_000n,
      },
    ],
    token2022: [
      {
        pubkey: Keypair.generate().publicKey,
        mint: new PublicKey(USDC_MINT),
        amount: 1_000_000n,
        extended: true,
      },
      {
        pubkey: Keypair.generate().publicKey,
        mint: EXOTIC_MINT,
        amount: 2_000_000n,
        extended: true,
      },
    ],
    mintDecimals: new Map([
      [USDC_MINT, 6],
      [SOL_MINT, 9],
      [EXOTIC_MINT.toBase58(), 6],
    ]),
    mintPrograms: new Map([[EXOTIC_MINT.toBase58(), TOKEN_2022_PROGRAM_ID]]),
    prices: { [SOL_MINT]: 200, [USDC_MINT]: 1, [EXOTIC_MINT.toBase58()]: 5 },
    nativeLamports: 1_000_000_000,
    parsedFallback: "ok",
  };
}

function rpcConfigOf(call: RpcCall): RpcCallConfig {
  // SAFETY: params captured from this test's own JSON-RPC requests.
  const params = call.params as ReadonlyArray<JsonValue>;
  const last = params.at(-1);
  if (last === null || last === undefined || Array.isArray(last)) return {};
  // SAFETY: JSON-RPC config objects are plain records captured from our request.
  return last as RpcCallConfig;
}

function tokenAccountCalls(): RpcCall[] {
  return rpcCalls.filter((call) => call.method === "getTokenAccountsByOwner");
}

beforeEach(() => {
  rpcCalls.length = 0;
  mintFilterProgramCursor = 0;
  setWireMeterEnabled(true);
  snapshotAndResetWireBytes();
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  setWireMeterEnabled(true);
  snapshotAndResetWireBytes();
});

describe("BR17 wallet snapshot", () => {
  it("decodes legacy + Token-2022 base64 accounts to the same holdings and valuation", async () => {
    const fixture = baseFixture();
    const restore = installRpcStub(fixture);
    try {
      const result = await Effect.runPromise(
        Effect.provide(
          Effect.gen(function* () {
            const adapter = yield* AdapterService;
            const holdings = yield* adapter.getWalletHoldings();
            const balance = yield* adapter.getWalletBalanceUsd();
            return { holdings, balance };
          }),
          makeAdapterLayer(),
        ),
      );
      expect(result.holdings.get(USDC_MINT)).toEqual({ amountAtomic: 4_000_000n, decimals: 6 });
      expect(result.holdings.get(SOL_MINT)).toEqual({ amountAtomic: 1_000_000_000n, decimals: 9 });
      expect(result.holdings.get(EXOTIC_MINT.toBase58())).toEqual({
        amountAtomic: 2_000_000n,
        decimals: 6,
      });
      expect(result.balance).toBeCloseTo(414, 5);

      const accountCalls = tokenAccountCalls();
      expect(accountCalls).toHaveLength(2);
      for (const call of accountCalls) {
        expect(rpcConfigOf(call).encoding).toBe("base64");
        // BR25a: 72-byte header slice (mint + owner + amount u64).
        expect(rpcConfigOf(call).dataSlice).toEqual({ offset: 0, length: 72 });
      }
      const mintCalls = rpcCalls.filter((call) => call.method === "getMultipleAccounts");
      expect(mintCalls).toHaveLength(1);
      // SAFETY: params captured from this test's own JSON-RPC request.
      const mintParams = mintCalls[0]!.params as [ReadonlyArray<string>, unknown];
      expect(mintParams[0]).toEqual([EXOTIC_MINT.toBase58()]);
      expect(rpcConfigOf(mintCalls[0]!)).toMatchObject({
        dataSlice: { offset: SPL_MINT_DECIMALS_OFFSET, length: 1 },
      });
    } finally {
      restore();
    }
  });

  it("wire proof: base64 token-account responses are smaller than parsed fixtures", async () => {
    const fixture = baseFixture();
    fixture.legacy = [
      { pubkey: Keypair.generate().publicKey, mint: new PublicKey(USDC_MINT), amount: 3_000_000n },
    ];
    fixture.token2022 = [
      { pubkey: Keypair.generate().publicKey, mint: new PublicKey(USDC_MINT), amount: 1_000_000n },
    ];
    const restore = installRpcStub(fixture);
    try {
      await Effect.runPromise(
        Effect.provide(
          Effect.gen(function* () {
            const adapter = yield* AdapterService;
            yield* adapter.getWalletHoldings();
          }),
          makeAdapterLayer(),
        ),
      );
      await settleWireMeterResponses();
      const snap = snapshotAndResetWireBytes();
      const key = "rpc.example.com|POST|rpc:getTokenAccountsByOwner";
      const unparsed = snap.byKey[key];
      expect(unparsed?.count).toBe(2);
      const parsedBaseline =
        parsedResponseBody(fixture.legacy, TOKEN_LEGACY, 6) +
        parsedResponseBody(fixture.token2022, TOKEN_2022, 6);
      expect(unparsed!.respBytes).toBeLessThan(Buffer.byteLength(parsedBaseline));
    } finally {
      restore();
    }
  });

  it("snapshot-backed getTokenBalance pays 0 RPC within TTL and refreshes after expiry", async () => {
    const fixture = baseFixture();
    const restore = installRpcStub(fixture);
    const realNow = Date.now.bind(Date);
    let fakeNow = realNow();
    vi.spyOn(Date, "now").mockImplementation(() => fakeNow);
    try {
      await Effect.runPromise(
        Effect.provide(
          Effect.gen(function* () {
            const adapter = yield* AdapterService;
            yield* adapter.getWalletBalanceUsd();
            rpcCalls.length = 0;
            expect(yield* adapter.getTokenBalance(USDC_MINT)).toBe(4_000_000n);
            expect(yield* adapter.getTokenBalance(EXOTIC_MINT.toBase58())).toBe(2_000_000n);
            expect(rpcCalls).toHaveLength(0);

            fakeNow += 30_001;
            fixture.legacy[0]!.amount = 5_000_000n;
            expect(yield* adapter.getTokenBalance(USDC_MINT)).toBe(6_000_000n);
            const programFiltered = tokenAccountCalls();
            expect(programFiltered).toHaveLength(2);
            const requestedPrograms = programFiltered.map((call) => {
              // SAFETY: params captured from this test's own JSON-RPC request.
              const params = call.params as [string, { readonly programId?: string }];
              return params[1].programId;
            });
            expect(new Set(requestedPrograms)).toEqual(new Set([TOKEN_LEGACY, TOKEN_2022]));
          }),
          makeAdapterLayer(),
        ),
      );
    } finally {
      restore();
    }
  });

  it("rejects a malformed mint even when a fresh wallet snapshot exists", async () => {
    const fixture = baseFixture();
    const restore = installRpcStub(fixture);
    try {
      await Effect.runPromise(
        Effect.provide(
          Effect.gen(function* () {
            const adapter = yield* AdapterService;
            yield* adapter.getWalletBalanceUsd();
            const result = yield* Effect.exit(adapter.getTokenBalance("mint-2"));
            expect(Exit.isFailure(result)).toBe(true);
          }),
          makeAdapterLayer(),
        ),
      );
    } finally {
      restore();
    }
  });

  it("mutation invalidation clears the snapshot marker so getTokenBalance refreshes", async () => {
    const fixture = baseFixture();
    const restore = installRpcStub(fixture);
    try {
      await Effect.runPromise(
        Effect.provide(
          Effect.gen(function* () {
            const adapter = yield* AdapterService;
            yield* adapter.getWalletHoldings();
            rpcCalls.length = 0;
            fixture.legacy[0]!.amount = 5_000_000n;
            // exitPosition fails at getPosition, but its ensuring block still
            // runs invalidateBalanceCaches; the stale snapshot must be gone.
            const exit = yield* Effect.result(
              adapter.exitPosition(POOL, Keypair.generate().publicKey.toBase58()),
            );
            expect(exit._tag).toBe("Failure");
            expect(yield* adapter.getTokenBalance(USDC_MINT)).toBe(6_000_000n);
            expect(tokenAccountCalls()).toHaveLength(2);
          }),
          makeAdapterLayer(),
        ),
      );
    } finally {
      restore();
    }
  });

  it("falls back to parsed accounts when a base64 token account is malformed", async () => {
    const fixture = baseFixture();
    fixture.legacy = [
      {
        pubkey: Keypair.generate().publicKey,
        mint: new PublicKey(USDC_MINT),
        amount: 1_000_000n,
        malformed: true,
      },
    ];
    fixture.token2022 = [];
    const restore = installRpcStub(fixture);
    try {
      const holdings = await Effect.runPromise(
        Effect.provide(
          Effect.gen(function* () {
            const adapter = yield* AdapterService;
            return yield* adapter.getWalletHoldings();
          }),
          makeAdapterLayer(),
        ),
      );
      expect(holdings.get(USDC_MINT)).toEqual({ amountAtomic: 1_000_000n, decimals: 6 });
      expect(tokenAccountCalls().some((call) => rpcConfigOf(call).encoding === "jsonParsed")).toBe(
        true,
      );
    } finally {
      restore();
    }
  });

  it("failed base64 + failed parsed fallback degrades to SOL-only and never feeds a degraded snapshot to getTokenBalance", async () => {
    const fixture = baseFixture();
    fixture.legacy = [
      {
        pubkey: Keypair.generate().publicKey,
        mint: new PublicKey(USDC_MINT),
        amount: 1_000_000n,
        malformed: true,
      },
    ];
    fixture.token2022 = [];
    fixture.parsedFallback = "error";
    const restore = installRpcStub(fixture);
    try {
      const result = await Effect.runPromise(
        Effect.provide(
          Effect.gen(function* () {
            const adapter = yield* AdapterService;
            const balance = yield* adapter.getWalletBalanceUsd();
            const holdings = yield* adapter.getWalletHoldings();
            rpcCalls.length = 0;
            const tokenBalance = yield* adapter.getTokenBalance(EXOTIC_MINT.toBase58());
            return { balance, holdings, tokenBalance };
          }),
          makeAdapterLayer(),
        ),
      );
      expect(result.balance).toBeCloseTo(200, 5);
      expect(result.holdings.size).toBe(0);
      // readTokenBalance must NOT trust the degraded SOL-only snapshot: it
      // performs its own both-program chain read (malformed accounts skipped).
      expect(result.tokenBalance).toBe(0n);
      expect(tokenAccountCalls()).toHaveLength(2);
    } finally {
      restore();
    }
  });
});

describe("wallet token account layout decoder", () => {
  it("validates length, program owner, initialized state, and Token-2022 TLV", () => {
    const mint = new PublicKey(new Uint8Array(32).fill(1));
    const account = (overrides: Partial<StubTokenAccount> = {}) => {
      const data = tokenAccountData({
        pubkey: Keypair.generate().publicKey,
        mint,
        amount: 123n,
        ...overrides,
      });
      return {
        pubkey: Keypair.generate().publicKey,
        account: {
          data,
          executable: false,
          lamports: 1,
          owner: TOKEN_PROGRAM_ID,
          rentEpoch: 0,
        },
      };
    };
    const valid = account();
    const decoded = decodeSplTokenAccount(valid.pubkey, valid.account, TOKEN_PROGRAM_ID);
    expect(decoded?.mint.toBase58()).toBe(mint.toBase58());
    expect(decoded?.amount).toBe(123n);
    expect(decoded?.state).toBe("initialized");
    expect(unpackAccount(valid.pubkey, valid.account, TOKEN_PROGRAM_ID).amount).toBe(123n);

    const wrongOwner = account();
    expect(
      decodeSplTokenAccount(wrongOwner.pubkey, wrongOwner.account, TOKEN_2022_PROGRAM_ID),
    ).toBeNull();
    const short = account({ malformed: true });
    expect(decodeSplTokenAccount(short.pubkey, short.account, TOKEN_PROGRAM_ID)).toBeNull();
    const uninitialized = account({ stateByte: 0 });
    expect(
      decodeSplTokenAccount(uninitialized.pubkey, uninitialized.account, TOKEN_PROGRAM_ID),
    ).toBeNull();
    const frozen = account({ stateByte: 2 });
    expect(decodeSplTokenAccount(frozen.pubkey, frozen.account, TOKEN_PROGRAM_ID)?.state).toBe(
      "frozen",
    );

    const extended = tokenAccountData({
      pubkey: Keypair.generate().publicKey,
      mint,
      amount: 456n,
      extended: true,
    });
    const token2022Account = {
      pubkey: Keypair.generate().publicKey,
      account: {
        data: extended,
        executable: false,
        lamports: 1,
        owner: TOKEN_2022_PROGRAM_ID,
        rentEpoch: 0,
      },
    };
    expect(
      decodeSplTokenAccount(
        token2022Account.pubkey,
        token2022Account.account,
        TOKEN_2022_PROGRAM_ID,
      )?.amount,
    ).toBe(456n);
    const badTlv = Buffer.from(extended);
    badTlv.writeUInt8(3, 165);
    token2022Account.account.data = badTlv;
    expect(
      decodeSplTokenAccount(
        token2022Account.pubkey,
        token2022Account.account,
        TOKEN_2022_PROGRAM_ID,
      ),
    ).toBeNull();
    const header = tokenAccountData({
      pubkey: Keypair.generate().publicKey,
      mint,
      amount: 789n,
    }).subarray(0, 72);
    const headerAccount = {
      pubkey: valid.pubkey,
      account: {
        data: Buffer.from(header),
        executable: false,
        lamports: 1,
        owner: TOKEN_PROGRAM_ID,
        rentEpoch: 0,
      },
    };
    const decodedHeader = decodeSplTokenAccount(
      headerAccount.pubkey,
      headerAccount.account,
      TOKEN_PROGRAM_ID,
    );
    expect(decodedHeader?.mint.toBase58()).toBe(mint.toBase58());
    expect(decodedHeader?.amount).toBe(789n);
    expect(
      decodeSplTokenAccount(
        headerAccount.pubkey,
        { ...headerAccount.account, data: Buffer.alloc(73) },
        TOKEN_PROGRAM_ID,
      ),
    ).toBeNull();

    expect(decodeMintDecimals(Buffer.from([9]))).toBe(9);
    expect(decodeMintDecimals(Buffer.alloc(45, 0).fill(6, 44))).toBe(6);
    expect(decodeMintDecimals(Buffer.alloc(2))).toBeNull();
  });

  it("decodes standard mint authorities from an 82-byte header slice and falls back for Token-2022", async () => {
    const { decodeMintAuthorities } = await import("../engine/wallet-account-layout.js");
    const mintAuthority = Keypair.generate().publicKey;
    const freezeAuthority = Keypair.generate().publicKey;
    const header = Buffer.alloc(82);
    header.writeUInt32LE(1, 0);
    mintAuthority.toBuffer().copy(header, 4);
    header.writeBigUInt64LE(1_000_000n, 36);
    header.writeUInt8(9, 44);
    header.writeUInt8(1, 45);
    header.writeUInt32LE(1, 46);
    freezeAuthority.toBuffer().copy(header, 50);
    expect(decodeMintAuthorities(header)).toEqual({
      mintAuthority: mintAuthority.toBase58(),
      freezeAuthority: freezeAuthority.toBase58(),
    });
    const noAuthorities = Buffer.from(header);
    noAuthorities.writeUInt32LE(0, 0);
    noAuthorities.writeUInt32LE(0, 46);
    expect(decodeMintAuthorities(noAuthorities)).toEqual({
      mintAuthority: null,
      freezeAuthority: null,
    });
    expect(decodeMintAuthorities(header.subarray(0, 81))).toBeNull();

    const standardMint = Keypair.generate().publicKey.toBase58();
    const token2022Mint = Keypair.generate().publicKey.toBase58();
    const rpcCalls: Array<{ method: string; params: JsonValue }> = [];
    const restore = mockFetch(async (input: string | URL | Request, init?: RequestInit) => {
      const bodyText = await new Request(input, init).text();
      // SAFETY: stub parses only JSON-RPC bodies built by this test's adapter.
      const req = JSON.parse(bodyText) as { id?: number; method?: string; params?: JsonValue };
      rpcCalls.push({ method: req.method ?? "", params: req.params ?? null });
      if (req.method === "getMultipleAccounts") {
        // SAFETY: stub parses only JSON-RPC request params built by this test's adapter.
        const params = req.params as [ReadonlyArray<string>, { dataSlice?: unknown }];
        expect(params[1]?.dataSlice).toEqual({ offset: 0, length: 82 });
        const pubkeys = params[0];
        const value = pubkeys.map((pubkey) => ({
          data: [header.toString("base64"), "base64"],
          executable: false,
          lamports: 1,
          owner:
            pubkey === token2022Mint
              ? TOKEN_2022_PROGRAM_ID.toBase58()
              : TOKEN_PROGRAM_ID.toBase58(),
          rentEpoch: 0,
        }));
        return new Response(
          JSON.stringify({
            jsonrpc: "2.0",
            id: req.id ?? 1,
            result: { context: { slot: 1 }, value },
          }),
          { status: 200 },
        );
      }
      if (req.method === "getAccountInfo") {
        return new Response(
          JSON.stringify({
            jsonrpc: "2.0",
            id: req.id ?? 1,
            result: {
              context: { slot: 1 },
              value: {
                data: {
                  parsed: {
                    info: {
                      mintAuthority: null,
                      freezeAuthority: null,
                      extensions: [
                        {
                          extension: "transferFeeConfig",
                          state: {
                            newerTransferFee: {
                              transferFeeBasisPoints: 100,
                              maximumFee: "1000000",
                            },
                          },
                        },
                      ],
                    },
                    type: "mint",
                  },
                  program: "spl-token-2022",
                  space: 200,
                },
                executable: false,
                lamports: 1,
                owner: TOKEN_2022_PROGRAM_ID.toBase58(),
                rentEpoch: 0,
              },
            },
          }),
          { status: 200 },
        );
      }
      return new Response(JSON.stringify({ jsonrpc: "2.0", id: req.id ?? 1, result: null }), {
        status: 200,
      });
    });
    try {
      const result = await Effect.runPromise(
        Effect.provide(
          Effect.gen(function* () {
            const adapter = yield* AdapterService;
            const standard = yield* adapter.getMintAuthorities(standardMint);
            const token2022 = yield* adapter.getMintAuthorities(token2022Mint);
            return { standard, token2022 };
          }),
          makeAdapterLayer(),
        ),
      );
      expect(result.standard).toEqual({
        mintAuthority: mintAuthority.toBase58(),
        freezeAuthority: freezeAuthority.toBase58(),
        transferFeeEnabled: false,
      });
      expect(result.token2022).toEqual({
        mintAuthority: null,
        freezeAuthority: null,
        transferFeeEnabled: true,
      });
      expect(rpcCalls.filter((call) => call.method === "getMultipleAccounts")).toHaveLength(2);
      expect(rpcCalls.some((call) => call.method === "getAccountInfo")).toBe(true);
    } finally {
      restore();
    }
  });
});
