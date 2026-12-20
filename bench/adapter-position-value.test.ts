import { describe, it, expect, vi, afterEach } from "vitest";
import { Effect, Layer } from "effect";
import { Connection, Keypair, PublicKey, TransactionInstruction } from "@solana/web3.js";
import { BN } from "@coral-xyz/anchor";
import bs58 from "bs58";
import { AdapterService, type AdapterApi } from "../engine/services.js";
import { makeAdapterLive, type MeteoraDlmmClient } from "../engine/adapter-service.js";
import { ConfigService } from "../engine/config-service.js";
import { AuditLive } from "../engine/audit-service.js";
import { DbLive } from "../engine/db-service.js";
import { defaultAppConfig, mockFetch } from "./helpers.js";
import { unsupportedDlmmMethods } from "./dlmm-test-double.js";
import { BIN_ARRAY_BINS_OFFSET, BIN_SLOT_SIZE, deriveBinArrayPda } from "../engine/bin-layout.js";
import {
  DLMM_PROGRAM_ID,
  POSITION_LIQUIDITY_SHARES_OFFSET,
  POSITION_LOWER_BIN_OFFSET,
  POSITION_MARK_FULL_SLICE,
  POSITION_SHARES_SLICE,
  POSITION_V2_DISCRIMINATOR,
} from "../engine/position-layout.js";

// ─── Mocked Meteora DLMM SDK ─────────────────────────────────────────────────
// getPositionValueUsd must price the position's REAL on-chain X/Y holdings at
// LIVE token prices (no static fallbacks), fail open to null when a leg is
// unpriced, and never serve a pre-mutation mark after a position mutation
// (rebalance preserves positionPubKey, so the shared invalidation path must
// clear the mark cache too).

const POOL_ADDRESS = Keypair.generate().publicKey.toBase58();
const POSITION_ADDRESS = Keypair.generate().publicKey.toBase58();
const TOKEN_X = new PublicKey("So11111111111111111111111111111111111111112");
const TOKEN_Y = new PublicKey("EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v");
const ACTIVE_BIN_ID = 5000;
const BIN_STEP = 10;
const BIN_ARRAY_FEE_SOL = 0.07143744;
const BITMAP_FEE_SOL = 0.01180416;

function makeIx(): TransactionInstruction {
  return new TransactionInstruction({
    keys: [],
    programId: Keypair.generate().publicKey,
    data: Buffer.from([1]),
  });
}

interface FakePositionData {
  totalXAmount: string;
  totalYAmount: string;
  lowerBinId: number;
  upperBinId: number;
  feeX: BN;
  feeY: BN;
  totalXAmountExcludeTransferFee: BN;
  totalYAmountExcludeTransferFee: BN;
  feeXExcludeTransferFee: BN;
  feeYExcludeTransferFee: BN;
  rewardOne: BN;
  rewardTwo: BN;
  rewardOneExcludeTransferFee: BN;
  rewardTwoExcludeTransferFee: BN;
  lastUpdatedAt: number;
}

function makePositionData(overrides: Partial<FakePositionData> = {}): FakePositionData {
  return {
    totalXAmount: "2000000000", // 2 SOL (9 decimals)
    totalYAmount: "300000000", // 300 USDC (6 decimals)
    lowerBinId: 4960,
    upperBinId: 4980,
    feeX: new BN(0),
    feeY: new BN(0),
    totalXAmountExcludeTransferFee: new BN(2_000_000_000),
    totalYAmountExcludeTransferFee: new BN(300_000_000),
    feeXExcludeTransferFee: new BN(0),
    feeYExcludeTransferFee: new BN(0),
    rewardOne: new BN(0),
    rewardTwo: new BN(0),
    rewardOneExcludeTransferFee: new BN(0),
    rewardTwoExcludeTransferFee: new BN(0),
    lastUpdatedAt: 0,
    ...overrides,
  };
}

function makeFakeDlmm(opts: { positionData: FakePositionData }) {
  return {
    ...unsupportedDlmmMethods,
    lbPair: {
      activeId: ACTIVE_BIN_ID,
      binStep: BIN_STEP,
      tokenXMint: TOKEN_X,
      tokenYMint: TOKEN_Y,
      reserveX: Keypair.generate().publicKey,
      reserveY: Keypair.generate().publicKey,
      rewardInfos: [],
    },
    tokenX: { publicKey: TOKEN_X, mint: { decimals: 9 } },
    tokenY: { publicKey: TOKEN_Y, mint: { decimals: 6 } },
    refetchStates: vi.fn(async () => {}),
    getPosition: vi.fn(async (pubkey: PublicKey) => ({
      publicKey: pubkey,
      positionData: opts.positionData,
    })),
    simulateRebalancePosition: vi.fn(async () => ({
      rebalancePosition: { address: new PublicKey(POSITION_ADDRESS) },
      simulationResult: { actualAmountXDeposited: new BN(0) },
      binArrayCost: 2 * BIN_ARRAY_FEE_SOL,
      binArrayCount: 2,
      binArrayExistence: new Set<string>(),
      bitmapExtensionCost: BITMAP_FEE_SOL,
    })),
    rebalancePosition: vi.fn(async () => ({
      initBinArrayInstructions: [makeIx()],
      rebalancePositionInstruction: [makeIx(), makeIx()],
    })),
    removeLiquidity: vi.fn(async () => {
      throw new Error("removeLiquidity must not be called");
    }),
    initializePositionAndAddLiquidityByStrategy: vi.fn(async () => {
      throw new Error("initializePositionAndAddLiquidityByStrategy must not be called");
    }),
  } satisfies MeteoraDlmmClient;
}

const dlmmState = vi.hoisted(() => ({
  // SAFETY: This test fixture is constructed to satisfy the asserted service/domain contract and is exercised by the surrounding test.
  current: null as ReturnType<typeof makeFakeDlmm> | null,
}));

const createFakeDlmm = async () => {
  if (!dlmmState.current) throw new Error("fake DLMM instance not set");
  const fake = dlmmState.current;
  if (!fake) throw new Error("fake DLMM instance not set");
  return fake;
};

// ─── Adapter layer wiring (mirrors bench/adapter-rebalance.test.ts) ─────────

const walletKeypair = Keypair.generate();
const walletPrivateKey = bs58.encode(walletKeypair.secretKey);

function makeAdapterLayer(
  overrides: Parameters<typeof defaultAppConfig>[0] = {},
): Layer.Layer<AdapterService, never, never> {
  const configLayer = Layer.succeed(
    ConfigService,
    defaultAppConfig({
      walletPrivateKey,
      solanaRpcUrl: "https://example.com",
      solanaRpcFallbackUrl: "",
      sqliteDbPath: ":memory:",
      autoUpdate: false,
      paperTrading: false,
      solPriceUsd: 150, // static fallback price — must NEVER be used by the mark
      ...overrides,
    }),
  );
  const auditLayer = Layer.provide(AuditLive, DbLive(":memory:"));
  // SAFETY: This test fixture is constructed to satisfy the asserted service/domain contract and is exercised by the surrounding test.
  return Layer.provide(
    makeAdapterLive(createFakeDlmm),
    Layer.merge(configLayer, Layer.merge(auditLayer, DbLive(":memory:"))),
  ) as Layer.Layer<AdapterService, never, never>;
}

async function runWithAdapter<A, E>(effect: Effect.Effect<A, E, AdapterService>): Promise<A> {
  return Effect.runPromise(
    // SAFETY: This test fixture is constructed to satisfy the asserted service/domain contract and is exercised by the surrounding test.
    Effect.provide(effect, makeAdapterLayer()) as Effect.Effect<A, E, never>,
  );
}

// getPositionValueUsd is optional in the service contract (program.ts guards
// it too); the adapter under test always provides it.
function readPositionValueUsd(
  adapter: AdapterApi,
  poolAddress: string,
  positionPubKey: string,
): Effect.Effect<number | null, never, never> {
  const read = adapter.getPositionValueUsd;
  if (read == null) return Effect.succeed(null);
  return read(poolAddress, positionPubKey);
}

function mockTokenPrices(prices: Record<string, number>): () => void {
  return mockFetch(async (url: string | URL | Request) => {
    // SAFETY: The value is intentionally opaque at this boundary and is validated by the enclosing parser or schema before domain use.
    const u = String(url as unknown);
    if (u.includes("api.jup.ag/price/v3")) {
      const body: Record<string, { usdPrice: number }> = {};
      for (const [mint, price] of Object.entries(prices)) body[mint] = { usdPrice: price };
      return new Response(JSON.stringify(body), { status: 200 });
    }
    if (u.includes("example.com")) {
      // Slice reads are unavailable in these fallback-mark tests: return a
      // null account so the sliced path fails closed quickly to dlmm.getPosition.
      return new Response(
        JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          result: { context: { slot: 1 }, value: null },
        }),
        { status: 200 },
      );
    }
    return new Response("unexpected", { status: 500 });
  });
}

function mockRpcSendPipeline(): void {
  vi.spyOn(Connection.prototype, "getLatestBlockhash").mockResolvedValue({
    blockhash: bs58.encode(new Uint8Array(32).fill(7)),
    lastValidBlockHeight: 1_000_000,
  });
  let n = 0;
  vi.spyOn(Connection.prototype, "sendRawTransaction").mockImplementation(() => {
    n += 1;
    return Promise.resolve(`mock-sig-${n}`);
  });
  vi.spyOn(Connection.prototype, "getSignatureStatuses").mockResolvedValue({
    context: { slot: 1 },
    value: [
      {
        slot: 1,
        confirmations: 1,
        err: null,
        confirmationStatus: "confirmed",
      },
    ],
  });
}

afterEach(() => {
  vi.restoreAllMocks();
  dlmmState.current = null;
});

// ─── Real on-chain position mark ─────────────────────────────────────────────

describe("adapter.getPositionValueUsd (real on-chain mark)", () => {
  it("prices the position's on-chain X/Y holdings at live token prices", async () => {
    const positionData = makePositionData(); // 2 SOL + 300 USDC
    dlmmState.current = makeFakeDlmm({ positionData });
    const restore = mockTokenPrices({ [TOKEN_X.toBase58()]: 200, [TOKEN_Y.toBase58()]: 1 });

    try {
      const value = await runWithAdapter(
        Effect.gen(function* () {
          const adapter = yield* AdapterService;
          return yield* readPositionValueUsd(adapter, POOL_ADDRESS, POSITION_ADDRESS);
        }),
      );
      // 2 SOL × $200 + 300 USDC × $1 = $700
      expect(value).toBeCloseTo(700, 5);
    } finally {
      restore();
    }
  });

  it("serves the cached mark within the TTL without re-reading the position", async () => {
    const positionData = makePositionData();
    const fake = makeFakeDlmm({ positionData });
    dlmmState.current = fake;
    const restore = mockTokenPrices({ [TOKEN_X.toBase58()]: 200, [TOKEN_Y.toBase58()]: 1 });

    try {
      const [first, second] = await runWithAdapter(
        Effect.gen(function* () {
          const adapter = yield* AdapterService;
          const a = yield* readPositionValueUsd(adapter, POOL_ADDRESS, POSITION_ADDRESS);
          const b = yield* readPositionValueUsd(adapter, POOL_ADDRESS, POSITION_ADDRESS);
          return [a, b] as const;
        }),
      );
      expect(first).toBeCloseTo(700, 5);
      expect(second).toBeCloseTo(700, 5);
      expect(fake.getPosition).toHaveBeenCalledTimes(1);
    } finally {
      restore();
    }
  });

  it("returns null when a leg's live price is unavailable — never a static fallback mark", async () => {
    // Jupiter prices only USDC; SOL has no live price. The config carries a
    // static solPriceUsd=150 fallback — if the mark used fallback prices it
    // would fabricate 2×150 + 300×1 = $600 and skip the HODL-anchored
    // fallback. Fail-open null is the only correct answer.
    const positionData = makePositionData();
    dlmmState.current = makeFakeDlmm({ positionData });
    const restore = mockTokenPrices({ [TOKEN_Y.toBase58()]: 1 });

    try {
      const value = await runWithAdapter(
        Effect.gen(function* () {
          const adapter = yield* AdapterService;
          return yield* readPositionValueUsd(adapter, POOL_ADDRESS, POSITION_ADDRESS);
        }),
      );
      expect(value).toBeNull();
    } finally {
      restore();
    }
  });

  it("returns null when a leg's live price is non-positive", async () => {
    const positionData = makePositionData();
    dlmmState.current = makeFakeDlmm({ positionData });
    // Jupiter reports a 0 price for SOL — treat as unpriced, fail open.
    const restore = mockTokenPrices({ [TOKEN_X.toBase58()]: 0, [TOKEN_Y.toBase58()]: 1 });

    try {
      const value = await runWithAdapter(
        Effect.gen(function* () {
          const adapter = yield* AdapterService;
          return yield* readPositionValueUsd(adapter, POOL_ADDRESS, POSITION_ADDRESS);
        }),
      );
      expect(value).toBeNull();
    } finally {
      restore();
    }
  });

  it("clears the mark cache on the shared invalidation path after a position mutation", async () => {
    // A rebalance preserves positionPubKey; without cache invalidation the
    // next valuation would serve the pre-rebalance mark for up to 60s.
    const positionData = makePositionData(); // 2 SOL + 300 USDC → $700
    const fake = makeFakeDlmm({ positionData });
    dlmmState.current = fake;
    mockRpcSendPipeline();
    const restore = mockTokenPrices({ [TOKEN_X.toBase58()]: 200, [TOKEN_Y.toBase58()]: 1 });

    try {
      const first = await runWithAdapter(
        Effect.gen(function* () {
          const adapter = yield* AdapterService;
          return yield* readPositionValueUsd(adapter, POOL_ADDRESS, POSITION_ADDRESS);
        }),
      );
      expect(first).toBeCloseTo(700, 5);

      // Mutate the position's on-chain holdings (what a rebalance would do).
      positionData.totalXAmount = "1000000000"; // 1 SOL + 300 USDC → $500
      positionData.totalYAmount = "300000000";

      const result = await runWithAdapter(
        Effect.gen(function* () {
          const adapter = yield* AdapterService;
          return yield* adapter.rebalancePosition(POOL_ADDRESS, POSITION_ADDRESS, 4990, 5030);
        }),
      );
      expect(result.positionPubKey).toBe(POSITION_ADDRESS);
      expect(fake.removeLiquidity).not.toHaveBeenCalled();
      expect(fake.initializePositionAndAddLiquidityByStrategy).not.toHaveBeenCalled();

      // The mark after the mutation must be the FRESH read ($500), not the
      // stale pre-rebalance $700.
      const second = await runWithAdapter(
        Effect.gen(function* () {
          const adapter = yield* AdapterService;
          return yield* readPositionValueUsd(adapter, POOL_ADDRESS, POSITION_ADDRESS);
        }),
      );
      expect(second).toBeCloseTo(500, 5);
      // 1 initial read + 1 rebalance read + 1 fill-proof read + 1
      // post-rebalance read — the last read must NOT have hit the cache.
      expect(fake.getPosition).toHaveBeenCalledTimes(4);
    } finally {
      restore();
    }
  });
});

// ─── BR23: sliced position-mark reads + SDK parity ────────────────────────────

interface MarkScenario {
  readonly name: string;
  readonly lowerBinId: number;
  readonly upperBinId: number;
  readonly shareForBin: (binId: number) => bigint;
  readonly bins: (binId: number) => { xAmount: bigint; yAmount: bigint; supply: bigint };
}

interface RpcRequestRecord {
  readonly method: string;
  readonly pubkey: string;
  readonly slice: { readonly offset: number; readonly length: number } | undefined;
}

const DEFAULT_MARK_BIN = (binId: number) => ({
  xAmount: BigInt((binId + 1000) * 7 + 3),
  yAmount: BigInt((binId + 2000) * 11 + 5),
  supply: BigInt((binId + 3000) * 17 + 9),
});

function encodeMarkShares(scenario: MarkScenario): Buffer {
  const head = Buffer.alloc(POSITION_SHARES_SLICE.length);
  Buffer.from(POSITION_V2_DISCRIMINATOR).copy(head, 0);
  new PublicKey(POOL_ADDRESS).toBuffer().copy(head, 8);
  for (let index = 0; index <= scenario.upperBinId - scenario.lowerBinId; index += 1) {
    const share = scenario.shareForBin(scenario.lowerBinId + index);
    const offset = POSITION_LIQUIDITY_SHARES_OFFSET + index * 16;
    head.writeBigUInt64LE(share & ((1n << 64n) - 1n), offset);
    head.writeBigUInt64LE(share >> 64n, offset + 8);
  }
  return head;
}

function encodeMarkTail(scenario: MarkScenario): Buffer {
  const tail = Buffer.alloc(8);
  tail.writeInt32LE(scenario.lowerBinId, 0);
  tail.writeInt32LE(scenario.upperBinId, 4);
  return tail;
}

interface MarkTotals {
  readonly totalX: bigint;
  readonly totalY: bigint;
}

function expectedMarkTotals(scenario: MarkScenario): MarkTotals {
  let totalX = 0n;
  let totalY = 0n;
  for (let binId = scenario.lowerBinId; binId <= scenario.upperBinId; binId += 1) {
    const share = scenario.shareForBin(binId);
    if (share === 0n) continue;
    const bin = scenario.bins(binId);
    if (bin.supply === 0n) continue;
    totalX += (share * bin.xAmount) / bin.supply;
    totalY += (share * bin.yAmount) / bin.supply;
  }
  return { totalX, totalY };
}

function expectedMarkUsd(scenario: MarkScenario): number {
  const totals = expectedMarkTotals(scenario);
  return (Number(totals.totalX) / 10 ** 9) * 200 + (Number(totals.totalY) / 10 ** 6) * 1;
}

function binArrayBuffer(arrayIndex: number, scenario: MarkScenario): Buffer {
  const buf = Buffer.alloc(70 * BIN_SLOT_SIZE);
  for (let slot = 0; slot < 70; slot += 1) {
    const binId = arrayIndex * 70 + slot;
    const bin = scenario.bins(binId);
    const offset = slot * BIN_SLOT_SIZE;
    buf.writeBigUInt64LE(bin.xAmount, offset);
    buf.writeBigUInt64LE(bin.yAmount, offset + 8);
    const price = 150n << 64n;
    buf.writeBigUInt64LE(price & ((1n << 64n) - 1n), offset + 16);
    buf.writeBigUInt64LE(price >> 64n, offset + 24);
    buf.writeBigUInt64LE(bin.supply, offset + 32);
  }
  return buf;
}

function rpcAccountInfo(
  id: string | number | undefined,
  data: Buffer,
  owner: PublicKey = DLMM_PROGRAM_ID,
): Response {
  return new Response(
    JSON.stringify({
      jsonrpc: "2.0",
      id: id ?? 1,
      result: {
        context: { slot: 1 },
        value: {
          data: [data.toString("base64"), "base64"],
          executable: false,
          lamports: 1,
          owner: owner.toBase58(),
          rentEpoch: 0,
        },
      },
    }),
    { status: 200 },
  );
}

function rpcNullAccount(id: string | number | undefined): Response {
  return new Response(
    JSON.stringify({
      jsonrpc: "2.0",
      id: id ?? 1,
      result: { context: { slot: 1 }, value: null },
    }),
    { status: 200 },
  );
}

function mockMarkFetch(
  scenario: MarkScenario,
  opts: {
    readonly serveSlices: boolean;
    readonly headOverride?: Buffer;
    readonly record?: RpcRequestRecord[];
  },
): () => void {
  const poolPk = new PublicKey(POOL_ADDRESS);
  const arrayPdas = new Map<string, number>();
  for (let arrayIndex = 60; arrayIndex <= 80; arrayIndex += 1) {
    arrayPdas.set(deriveBinArrayPda(poolPk, arrayIndex).toBase58(), arrayIndex);
  }
  const head = opts.headOverride ?? encodeMarkShares(scenario);
  const tail = encodeMarkTail(scenario);
  // Single-slice mark read: one 7920 B buffer carrying head at 0, tail at 7912.
  const fullMark = Buffer.alloc(POSITION_MARK_FULL_SLICE.length);
  head.copy(fullMark, 0);
  tail.copy(fullMark, POSITION_LOWER_BIN_OFFSET);
  const arrayBuffers = new Map<number, Buffer>();
  const getArrayBuffer = (arrayIndex: number): Buffer => {
    let buf = arrayBuffers.get(arrayIndex);
    if (buf === undefined) {
      buf = binArrayBuffer(arrayIndex, scenario);
      arrayBuffers.set(arrayIndex, buf);
    }
    return buf;
  };
  // oxlint-disable-next-line complexity -- deterministic RPC fixture with slice routing branches.
  return mockFetch(async (input: string | URL | Request, init?: RequestInit) => {
    const url = input instanceof Request ? input.url : String(input);
    if (url.includes("api.jup.ag/price/v3")) {
      return new Response(
        JSON.stringify({
          [TOKEN_X.toBase58()]: { usdPrice: 200 },
          [TOKEN_Y.toBase58()]: { usdPrice: 1 },
        }),
        { status: 200 },
      );
    }
    const rawBody =
      init?.body === undefined
        ? "{}"
        : await new Request("http://rpc.invalid/", { method: "POST", body: init.body }).text();
    // SAFETY: stub parses only JSON-RPC request bodies sent by the adapter under test.
    const request = JSON.parse(rawBody) as {
      readonly id?: string | number;
      readonly method?: string;
      readonly params?: readonly [
        string | undefined,
        { readonly dataSlice?: { readonly offset: number; readonly length: number } } | undefined,
      ];
    };
    const pubkey = request.params?.[0] ?? "";
    const slice = request.params?.[1]?.dataSlice;
    opts.record?.push({ method: request.method ?? "", pubkey, slice });
    if (!opts.serveSlices) return rpcNullAccount(request.id);
    if (request.method !== "getAccountInfo") return rpcNullAccount(request.id);
    if (pubkey === positionAddressForMark()) {
      if (slice?.offset === 0 && slice.length === POSITION_MARK_FULL_SLICE.length) {
        return rpcAccountInfo(request.id, fullMark);
      }
      return rpcNullAccount(request.id);
    }
    if (pubkey === POOL_ADDRESS && slice?.offset === 76 && slice.length === 6) {
      const active = Buffer.alloc(6);
      active.writeInt32LE(5000, 0);
      active.writeUInt16LE(10, 4);
      return rpcAccountInfo(request.id, active);
    }
    const arrayIndex = arrayPdas.get(pubkey);
    if (arrayIndex !== undefined && slice !== undefined) {
      if (
        slice.offset < BIN_ARRAY_BINS_OFFSET ||
        slice.length % BIN_SLOT_SIZE !== 0 ||
        slice.offset + slice.length > 70 * BIN_SLOT_SIZE + BIN_ARRAY_BINS_OFFSET
      ) {
        return rpcNullAccount(request.id);
      }
      const array = getArrayBuffer(arrayIndex);
      const start = slice.offset - BIN_ARRAY_BINS_OFFSET;
      return rpcAccountInfo(request.id, array.subarray(start, start + slice.length));
    }
    return rpcNullAccount(request.id);
  });
}

function positionAddressForMark(): string {
  return POSITION_ADDRESS;
}

const MARK_SCENARIOS: ReadonlyArray<MarkScenario> = [
  {
    name: "in-range",
    lowerBinId: 4990,
    upperBinId: 5005,
    shareForBin: (binId) => BigInt((binId % 4) + 1) * 3n,
    bins: DEFAULT_MARK_BIN,
  },
  {
    name: "OOR-below",
    lowerBinId: 4900,
    upperBinId: 4920,
    shareForBin: (binId) => BigInt(binId - 4890),
    bins: DEFAULT_MARK_BIN,
  },
  {
    name: "OOR-above",
    lowerBinId: 5060,
    upperBinId: 5080,
    shareForBin: (binId) => BigInt(binId - 5050),
    bins: DEFAULT_MARK_BIN,
  },
  {
    name: "partial-bin lines across two bin arrays",
    lowerBinId: 4960,
    upperBinId: 5000,
    shareForBin: (binId) =>
      binId === 4962 || binId === 4965 || binId === 4980 || binId === 5000
        ? BigInt(binId - 4950)
        : 0n,
    bins: DEFAULT_MARK_BIN,
  },
];

async function runMarkScenario(
  scenario: MarkScenario,
  opts: {
    readonly serveSlices: boolean;
    readonly headOverride?: Buffer;
    readonly record?: RpcRequestRecord[];
  },
): Promise<{
  readonly value: number | null;
  readonly getPositionCalls: number;
}> {
  const totals = expectedMarkTotals(scenario);
  const fake = makeFakeDlmm({
    positionData: makePositionData({
      totalXAmount: totals.totalX.toString(),
      totalYAmount: totals.totalY.toString(),
    }),
  });
  dlmmState.current = fake;
  const restore = mockMarkFetch(scenario, opts);
  try {
    const value = await runWithAdapter(
      Effect.gen(function* () {
        const adapter = yield* AdapterService;
        return yield* readPositionValueUsd(adapter, POOL_ADDRESS, POSITION_ADDRESS);
      }),
    );
    return { value, getPositionCalls: fake.getPosition.mock.calls.length };
  } finally {
    restore();
  }
}

describe("BR23 sliced position-mark parity (via adapter.getPositionValueUsd)", () => {
  it.each(MARK_SCENARIOS)(
    "matches the SDK getPosition valuation for $name with slices and falls back identically when slices are unavailable",
    async (scenario) => {
      const expected = expectedMarkUsd(scenario);
      const sliced = await runMarkScenario(scenario, { serveSlices: true });
      expect(sliced.value).toBeCloseTo(expected, 6);
      expect(sliced.getPositionCalls, "sliced path must not call dlmm.getPosition").toBe(0);

      const fallback = await runMarkScenario(scenario, { serveSlices: false });
      expect(fallback.value).toBeCloseTo(expected, 6);
      expect(fallback.getPositionCalls).toBe(1);
      expect(fallback.value).toBe(sliced.value);
    },
  );

  it("reuses the cached ±20 bin window and fetches only the missing minimal slice", async () => {
    const scenario: MarkScenario = {
      name: "partial cached coverage",
      lowerBinId: 4975,
      upperBinId: 4990,
      shareForBin: (binId) => (binId === 4976 || binId === 4985 ? (binId === 4976 ? 9n : 14n) : 0n),
      bins: DEFAULT_MARK_BIN,
    };
    const totals = expectedMarkTotals(scenario);
    const fake = makeFakeDlmm({
      positionData: makePositionData({
        totalXAmount: totals.totalX.toString(),
        totalYAmount: totals.totalY.toString(),
      }),
    });
    dlmmState.current = fake;
    const calls: RpcRequestRecord[] = [];
    const restore = mockMarkFetch(scenario, { serveSlices: true, record: calls });
    try {
      const result = await runWithAdapter(
        Effect.gen(function* () {
          const adapter = yield* AdapterService;
          yield* adapter.getBinArray(POOL_ADDRESS);
          calls.length = 0;
          const mark = yield* readPositionValueUsd(adapter, POOL_ADDRESS, POSITION_ADDRESS);
          return mark;
        }),
      );
      expect(result).toBeCloseTo(expectedMarkUsd(scenario), 6);
      expect(fake.getPosition).not.toHaveBeenCalled();
      // Cached ±20 window covers 4980..5020; only bins 4975-4979 need a
      // slice, and only bin 4976 carries position liquidity.
      const binArrayCalls = calls.filter((call) => call.pubkey !== POSITION_ADDRESS);
      expect(binArrayCalls).toHaveLength(1);
      expect(binArrayCalls[0]?.pubkey).toBe(
        deriveBinArrayPda(new PublicKey(POOL_ADDRESS), 71).toBase58(),
      );
      expect(binArrayCalls[0]?.slice).toEqual({
        offset: BIN_ARRAY_BINS_OFFSET + 6 * BIN_SLOT_SIZE,
        length: BIN_SLOT_SIZE,
      });
      // Single-slice mark read: exactly ONE position getAccountInfo (7920 B).
      const positionCalls = calls.filter((call) => call.pubkey === POSITION_ADDRESS);
      expect(positionCalls).toHaveLength(1);
      expect(positionCalls[0]?.slice).toEqual({
        offset: 0,
        length: POSITION_MARK_FULL_SLICE.length,
      });
    } finally {
      restore();
    }
  });

  it("fails closed to dlmm.getPosition on a short/anomalous position slice", async () => {
    const scenario = MARK_SCENARIOS[0]!;
    const fallback = await runMarkScenario(scenario, {
      serveSlices: true,
      headOverride: Buffer.alloc(40),
    });
    expect(fallback.value).toBeCloseTo(expectedMarkUsd(scenario), 6);
    expect(fallback.getPositionCalls).toBe(1);
  });
});
