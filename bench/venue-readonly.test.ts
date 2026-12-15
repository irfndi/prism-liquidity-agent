import { describe, expect, it } from "vitest";
import {
  getRaydiumPool,
  listRaydiumPoolsByTvl,
  parseRaydiumPool,
} from "../engine/venues/raydium-readonly.js";
import { getOrcaPool, parseOrcaPool } from "../engine/venues/orca-readonly.js";
import {
  getDammV2Pool,
  listDammV2Pools,
  parseDammV2Pool,
} from "../engine/venues/damm-v2-readonly.js";
import type { FetchLike } from "../engine/venues/readonly-http.js";
import bs58 from "bs58";
import { venueById } from "../engine/venue.js";

// Fixtures below are trimmed shapes of live read-only API responses observed
// 2026-12-15:
//   Raydium: https://api-v3.raydium.io/pools/info/ids?ids=<pool>
//   Orca:    https://api.orca.so/v2/solana/pools?addresses=<pool>&stats=24h,7d
//   DAMM v2: https://damm-v2.datapi.meteora.ag/pools/<pool>
// All tests inject fetchImpl — no network calls are made.

// Deterministic fixture addresses (no literal high-entropy keys in source).
function testAddress(seed: number): string {
  const bytes = new Uint8Array(32);
  let state = (seed + 1) >>> 0;
  for (let i = 0; i < 32; i += 1) {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    bytes[i] = state & 0xff;
  }
  return bs58.encode(bytes);
}

const RAYDIUM_CLMM_POOL_ID = testAddress(1);
const RAYDIUM_CPMM_POOL_ID = testAddress(2);
const RAYDIUM_AMM_POOL_ID = testAddress(3);
const RAYDIUM_CLMM_PROGRAM_ID = venueById("raydium-clmm").programId;
const RAYDIUM_CPMM_PROGRAM_ID = venueById("raydium-cpmm").programId;
const RAYDIUM_AMM_PROGRAM_ID = venueById("raydium-amm-v4").programId;
const RAYDIUM_MINT_A = testAddress(4);
const RAYDIUM_CLMM_CONFIG_ID = testAddress(5);
const RAYDIUM_CPMM_MINT_A = testAddress(6);
const RAYDIUM_CPMM_MINT_B = testAddress(7);
const RAYDIUM_CPMM_CONFIG_ID = testAddress(8);
const RAYDIUM_CPMM_LP_MINT = testAddress(9);
const RAYDIUM_AMM_MINT_A = testAddress(10);
const RAYDIUM_AMM_LP_MINT = testAddress(11);
const MINT_USDC = testAddress(12);
const MINT_WSOL = testAddress(13);
const TOKEN_PROGRAM = testAddress(14);
const ORCA_POOL_ID = testAddress(15);
const ORCA_PROGRAM_ID = venueById("orca-whirlpool").programId;
const ORCA_CONFIG_ID = testAddress(16);
const ORCA_VAULT_A = testAddress(17);
const ORCA_VAULT_B = testAddress(18);
const DAMM_POOL_ADDRESS = testAddress(19);
const DAMM_PROGRAM_ID = venueById("meteora-damm-v2").programId;
const DAMM_MINT_X = testAddress(20);
const DAMM_MINT_Y = testAddress(21);
const DAMM_VAULT_X = testAddress(22);
const DAMM_VAULT_Y = testAddress(23);

// ─── Mock transport helpers ──────────────────────────────────────────────────

function jsonResponse<T>(body: T, init?: { readonly status?: number }): Response {
  return new Response(JSON.stringify(body) ?? "null", { status: init?.status ?? 200 });
}

function capturingFetch(respond: () => Promise<Response>) {
  const calls: string[] = [];
  const fetchImpl: FetchLike = async (input) => {
    // SAFETY: The fetch input is stringified only to assert the requested URL in tests.
    calls.push(String(input as unknown));
    return respond();
  };
  return { fetchImpl, calls };
}

function fetchJson<T>(body: T): FetchLike {
  return capturingFetch(async () => jsonResponse(body)).fetchImpl;
}

const rejectingFetch: FetchLike = async () => {
  throw new TypeError("network down");
};

const invalidJsonFetch: FetchLike = async () => new Response("{not json", { status: 200 });

const httpErrorFetch =
  (status: number): FetchLike =>
  async () =>
    jsonResponse({ error: "upstream failed" }, { status });

// ─── Raydium fixtures ────────────────────────────────────────────────────────

const raydiumClmmRow = {
  type: "Concentrated",
  programId: RAYDIUM_CLMM_PROGRAM_ID,
  id: RAYDIUM_CLMM_POOL_ID,
  mintA: {
    chainId: 101,
    address: RAYDIUM_MINT_A,
    symbol: "PIEVERSE",
    decimals: 6,
    tags: [],
  },
  mintB: {
    chainId: 101,
    address: MINT_USDC,
    symbol: "USDC",
    decimals: 6,
    tags: ["hasFreeze"],
  },
  price: 3.57051685486423,
  mintAmountA: 20908693.337831,
  mintAmountB: 15069.481197,
  feeRate: 0.0001,
  tvl: 74669911.46,
  day: {
    volume: 146978.06836010082,
    volumeQuote: 146989.0642537037,
    volumeFee: 14.697829111997184,
    apr: 0.01,
    feeApr: 0.01,
    priceMin: 3.5700181371401825,
    priceMax: 3.5710932733186405,
    rewardApr: [],
  },
  pooltype: ["Clmm"],
  config: {
    id: RAYDIUM_CLMM_CONFIG_ID,
    index: 4,
    protocolFeeRate: 120000,
    tradeFeeRate: 100,
    tickSpacing: 1,
    fundFeeRate: 40000,
  },
  hasDynamicFee: false,
};

const raydiumCpmmRow = {
  type: "Standard",
  programId: RAYDIUM_CPMM_PROGRAM_ID,
  id: RAYDIUM_CPMM_POOL_ID,
  mintA: {
    chainId: 101,
    address: RAYDIUM_CPMM_MINT_A,
    symbol: "NNBT",
    decimals: 9,
    tags: [],
  },
  mintB: {
    chainId: 101,
    address: RAYDIUM_CPMM_MINT_B,
    symbol: "GDTC",
    decimals: 9,
    tags: [],
  },
  config: {
    id: RAYDIUM_CPMM_CONFIG_ID,
    tradeFeeRate: 2500,
  },
  price: 0.18125935326193893,
  mintAmountA: 49965.836184343,
  mintAmountB: 9056.775151966,
  feeRate: 0.0025,
  tvl: 113215.84,
  day: {
    volume: 8262.656722313517,
    volumeQuote: 1295.5001700252137,
    volumeFee: 20.6566418057838,
    apr: 6.66,
    feeApr: 6.66,
    priceMin: 0.18009390198457714,
    priceMax: 0.1840645763344686,
    rewardApr: [],
  },
  pooltype: ["Cpmm"],
  lpMint: {
    address: RAYDIUM_CPMM_LP_MINT,
    decimals: 9,
  },
  lpPrice: 5.349266987899914,
  lpAmount: 21164.739156578,
};

const raydiumAmmRow = {
  type: "Standard",
  programId: RAYDIUM_AMM_PROGRAM_ID,
  id: RAYDIUM_AMM_POOL_ID,
  mintA: {
    chainId: 101,
    address: RAYDIUM_AMM_MINT_A,
    symbol: "Old Slerf",
    decimals: 9,
    tags: [],
  },
  mintB: {
    chainId: 101,
    address: MINT_WSOL,
    symbol: "WSOL",
    decimals: 9,
    tags: [],
  },
  price: 0.00019573524679610988,
  mintAmountA: 435319820.60379964,
  mintAmountB: 85207.432521123,
  feeRate: 0.0025,
  tvl: 9419701.31,
  day: {
    volume: 97.3613065160102,
    volumeQuote: 1.7439062254306017,
    volumeFee: 0.24340326629002543,
    apr: 0,
    feeApr: 0,
    priceMin: 0.00019525019794831443,
    priceMax: 0.0001962354782504641,
    rewardApr: [0, 0],
  },
  pooltype: ["Amm", "OpenBookMarket"],
  lpMint: {
    address: RAYDIUM_AMM_LP_MINT,
    decimals: 9,
  },
  lpPrice: 1.8214872262361073,
  lpAmount: 5171434.183391601,
};

describe("raydium-readonly", () => {
  it("maps live-shaped CLMM, CPMM and AMM v4 pools through venueByProgramId", async () => {
    const before = Date.now();
    const clmm = await getRaydiumPool(RAYDIUM_CLMM_POOL_ID, {
      fetchImpl: fetchJson({ success: true, data: [raydiumClmmRow] }),
    });
    const after = Date.now();

    expect(clmm).not.toBeNull();
    if (clmm === null) return;
    expect(clmm.venue).toBe("raydium-clmm");
    expect(clmm.programId).toBe(RAYDIUM_CLMM_PROGRAM_ID);
    expect(clmm.poolAddress).toBe(RAYDIUM_CLMM_POOL_ID);
    expect(clmm.tokenX).toEqual({
      mint: RAYDIUM_MINT_A,
      symbol: "PIEVERSE",
      decimals: 6,
      priceUsd: null,
    });
    expect(clmm.tokenY).toEqual({
      mint: MINT_USDC,
      symbol: "USDC",
      decimals: 6,
      priceUsd: null,
    });
    expect(clmm.tvlUsd).toBe(74669911.46);
    expect(clmm.volume24hUsd).toBe(146978.06836010082);
    expect(clmm.fees24hUsd).toBe(14.697829111997184);
    expect(clmm.aprPct).toBe(0.01);
    expect(clmm.feeRatePpm).toBe(100);
    expect(clmm.statsSource).toBe("raydium-api-v3");
    expect(clmm.statsSource).not.toBe("datapi");
    expect(clmm.safety).toEqual({
      blacklisted: null,
      verifiedX: null,
      verifiedY: null,
      freezeDisabledX: null,
      freezeDisabledY: null,
      hasWarning: null,
    });
    expect(clmm.liquidity.kind).toBe("unknown");
    if (clmm.liquidity.kind === "unknown") {
      expect(clmm.liquidity.reason).toContain("tickSpacing=1");
      expect(clmm.liquidity.reason).toContain("on-chain read required");
    }
    expect(clmm.warnings).toEqual([]);
    expect(clmm.source).toBe(
      `https://api-v3.raydium.io/pools/info/ids?ids=${RAYDIUM_CLMM_POOL_ID}`,
    );
    expect(clmm.observedAt).toBeGreaterThanOrEqual(before);
    expect(clmm.observedAt).toBeLessThanOrEqual(after);

    const cpmm = await getRaydiumPool(RAYDIUM_CPMM_POOL_ID, {
      fetchImpl: fetchJson({ success: true, data: [raydiumCpmmRow] }),
    });
    expect(cpmm).not.toBeNull();
    if (cpmm === null) return;
    expect(cpmm.venue).toBe("raydium-cpmm");
    expect(cpmm.programId).toBe(RAYDIUM_CPMM_PROGRAM_ID);
    expect(cpmm.feeRatePpm).toBe(2500);
    expect(cpmm.aprPct).toBe(6.66);
    expect(cpmm.liquidity.kind).toBe("unknown");
    if (cpmm.liquidity.kind === "unknown") {
      expect(cpmm.liquidity.reason).toContain("atomic reserves/lp_supply");
    }

    const amm = await getRaydiumPool(RAYDIUM_AMM_POOL_ID, {
      fetchImpl: fetchJson({ success: true, data: [raydiumAmmRow] }),
    });
    expect(amm).not.toBeNull();
    if (amm === null) return;
    expect(amm.venue).toBe("raydium-amm-v4");
    expect(amm.programId).toBe(RAYDIUM_AMM_PROGRAM_ID);
    expect(amm.tokenX.symbol).toBe("Old Slerf");
    expect(amm.tokenY.symbol).toBe("WSOL");
    expect(amm.feeRatePpm).toBe(2500);
    expect(amm.safety).toEqual({
      blacklisted: null,
      verifiedX: null,
      verifiedY: null,
      freezeDisabledX: null,
      freezeDisabledY: null,
      hasWarning: null,
    });
  });

  it("accepts the documented mint1/mint2 + apr24h + config.tradeFeeRate shape", async () => {
    const row = {
      type: "Standard",
      programId: RAYDIUM_CPMM_PROGRAM_ID,
      id: "DocShapeCpmmPool1111111111111111111111111111",
      mint1: {
        address: "MintOne1111111111111111111111111111111111111",
        symbol: "ONE",
        decimals: 6,
        price: 1.25,
      },
      mint2: {
        address: "MintTwo1111111111111111111111111111111111111",
        symbol: "TWO",
        decimals: 9,
      },
      apr24h: 12.5,
      config: { tradeFeeRate: 500 },
      tvl: 1000.5,
      day: { volume: 10, fees: 1 },
    };
    const snapshot = await getRaydiumPool(row.id, {
      fetchImpl: fetchJson({ success: true, data: [row] }),
    });
    expect(snapshot).not.toBeNull();
    if (snapshot === null) return;
    expect(snapshot.venue).toBe("raydium-cpmm");
    expect(snapshot.tokenX).toEqual({
      mint: "MintOne1111111111111111111111111111111111111",
      symbol: "ONE",
      decimals: 6,
      priceUsd: 1.25,
    });
    expect(snapshot.tokenY.priceUsd).toBeNull();
    expect(snapshot.aprPct).toBe(12.5);
    expect(snapshot.fees24hUsd).toBe(1);
    expect(snapshot.volume24hUsd).toBe(10);
    expect(snapshot.feeRatePpm).toBe(500);
  });

  it("turns invalid optional numbers into null instead of NaN or fabricated defaults", async () => {
    const dirty = {
      ...raydiumAmmRow,
      tvl: "not-a-number",
      feeRate: -0.5,
      mintA: { ...raydiumAmmRow.mintA, decimals: 9999 },
      day: { volume: "NaN", volumeFee: -3, feeApr: Infinity },
    };
    const snapshot = await getRaydiumPool(RAYDIUM_AMM_POOL_ID, {
      fetchImpl: fetchJson({ success: true, data: [dirty] }),
    });
    expect(snapshot).not.toBeNull();
    if (snapshot === null) return;
    expect(snapshot.tvlUsd).toBeNull();
    expect(snapshot.feeRatePpm).toBeNull();
    expect(snapshot.tokenX.decimals).toBeNull();
    expect(snapshot.volume24hUsd).toBeNull();
    expect(snapshot.fees24hUsd).toBeNull();
    expect(snapshot.aprPct).toBeNull();
    expect(snapshot.liquidity).toEqual({
      kind: "unknown",
      reason:
        "raydium-api-v3 exposes no atomic reserves/lp_supply for constant-product pools; on-chain read required",
    });
  });

  it("fails closed on wrong envelopes, malformed pools and transport errors", async () => {
    const cases: ReadonlyArray<unknown> = [
      null,
      [],
      { success: false, msg: "query error" },
      { success: true, data: "not-an-array" },
      { success: true, data: [] },
      {
        success: true,
        data: [{ ...raydiumAmmRow, id: "DifferentPool111111111111111111111111111111" }],
      },
      {
        success: true,
        data: [{ ...raydiumAmmRow, programId: "UnknownProgram111111111111111111111111111111" }],
      },
      { success: true, data: [{ ...raydiumAmmRow, mintB: undefined }] },
      { success: true, data: [null, 42, "x"] },
    ];
    for (const body of cases) {
      await expect(
        getRaydiumPool(RAYDIUM_AMM_POOL_ID, { fetchImpl: fetchJson(body) }),
      ).resolves.toBeNull();
      expect(parseRaydiumPool(body)).toBeNull();
    }
    await expect(
      getRaydiumPool(RAYDIUM_AMM_POOL_ID, { fetchImpl: httpErrorFetch(500) }),
    ).resolves.toBeNull();
    await expect(
      getRaydiumPool(RAYDIUM_AMM_POOL_ID, { fetchImpl: rejectingFetch }),
    ).resolves.toBeNull();
    await expect(
      getRaydiumPool(RAYDIUM_AMM_POOL_ID, { fetchImpl: invalidJsonFetch }),
    ).resolves.toBeNull();
  });

  it("does not fetch for an empty pool address", async () => {
    const { fetchImpl, calls } = capturingFetch(async () =>
      jsonResponse({ success: true, data: [] }),
    );
    await expect(getRaydiumPool("   ", { fetchImpl })).resolves.toBeNull();
    expect(calls).toEqual([]);
  });

  it("rejects fee ppm above 100% and handles malformed URI addresses without throwing", async () => {
    const overBound = parseRaydiumPool({
      ...raydiumAmmRow,
      feeRate: undefined,
      config: { tradeFeeRate: 1_000_001 },
    });
    expect(overBound).not.toBeNull();
    expect(overBound?.feeRatePpm).toBeNull();
    const atBound = parseRaydiumPool({
      ...raydiumAmmRow,
      feeRate: undefined,
      config: { tradeFeeRate: 1_000_000 },
    });
    expect(atBound?.feeRatePpm).toBe(1_000_000);

    const { fetchImpl, calls } = capturingFetch(async () =>
      jsonResponse({ success: true, data: [] }),
    );
    await expect(getRaydiumPool("\uD800", { fetchImpl })).resolves.toBeNull();
    expect(calls).toEqual([]);
  });

  it("listRaydiumPoolsByTvl uses list-v2 cursor params and omits poolType=all", async () => {
    const body = {
      success: true,
      data: {
        data: [raydiumClmmRow, raydiumCpmmRow],
        nextPageId: "cursor-2",
      },
    };
    const { fetchImpl, calls } = capturingFetch(async () => jsonResponse(body));
    const page = await listRaydiumPoolsByTvl({
      limit: 2,
      nextPageId: "cursor-1",
      fetchImpl,
    });
    expect(page).not.toBeNull();
    if (page === null) return;
    expect(page.pools.map((pool) => pool.venue)).toEqual(["raydium-clmm", "raydium-cpmm"]);
    expect(page.nextPageId).toBe("cursor-2");
    expect(calls).toHaveLength(1);
    const url = new URL(calls[0] ?? "");
    expect(url.origin + url.pathname).toBe("https://api-v3.raydium.io/pools/info/list-v2");
    expect(url.searchParams.get("sortField")).toBe("liquidity");
    expect(url.searchParams.get("sortType")).toBe("desc");
    expect(url.searchParams.get("size")).toBe("2");
    expect(url.searchParams.get("nextPageId")).toBe("cursor-1");
    expect(url.searchParams.has("poolType")).toBe(false);
    for (const pool of page.pools) {
      expect(pool.statsSource).toBe("raydium-api-v3");
      expect(pool.source).toBe(calls[0]);
    }

    const standard = await listRaydiumPoolsByTvl({
      limit: 1,
      poolType: "Standard",
      fetchImpl: fetchJson(body),
    });
    expect(standard?.pools).toHaveLength(2);
  });

  it("listRaydiumPoolsByTvl fails closed on malformed envelopes/rows and invalid options", async () => {
    await expect(
      listRaydiumPoolsByTvl({
        limit: 0,
        fetchImpl: fetchJson({ success: true, data: { data: [] } }),
      }),
    ).resolves.toBeNull();
    await expect(
      listRaydiumPoolsByTvl({
        limit: 5,
        nextPageId: "   ",
        fetchImpl: fetchJson({ success: true, data: { data: [] } }),
      }),
    ).resolves.toBeNull();
    await expect(
      listRaydiumPoolsByTvl({
        limit: 5,
        fetchImpl: fetchJson({ success: true, data: { data: "bad", nextPageId: null } }),
      }),
    ).resolves.toBeNull();
    await expect(
      listRaydiumPoolsByTvl({
        limit: 5,
        fetchImpl: fetchJson({ success: true, data: { data: [null, 1, "x"], nextPageId: null } }),
      }),
    ).resolves.toBeNull();
    await expect(
      listRaydiumPoolsByTvl({
        limit: 5,
        fetchImpl: fetchJson({ success: true, data: { data: [raydiumAmmRow], nextPageId: 42 } }),
      }),
    ).resolves.toBeNull();
    await expect(
      listRaydiumPoolsByTvl({ limit: 5, fetchImpl: httpErrorFetch(503) }),
    ).resolves.toBeNull();
    await expect(
      listRaydiumPoolsByTvl({ limit: 5, fetchImpl: rejectingFetch }),
    ).resolves.toBeNull();

    const mixed = await listRaydiumPoolsByTvl({
      limit: 5,
      fetchImpl: fetchJson({
        success: true,
        data: { data: [raydiumAmmRow, { id: "broken" }], nextPageId: null },
      }),
    });
    expect(mixed).not.toBeNull();
    expect(mixed?.pools).toHaveLength(1);
    expect(mixed?.nextPageId).toBeNull();
  });
});

// ─── Orca fixtures ───────────────────────────────────────────────────────────

const orcaPoolRow = {
  address: ORCA_POOL_ID,
  whirlpoolsConfig: ORCA_CONFIG_ID,
  whirlpoolBump: [255],
  tickSpacing: 4,
  tickSpacingSeed: [4, 0],
  feeRate: 400,
  protocolFeeRate: 1300,
  liquidity: "253850031014081",
  sqrtPrice: "4330218751954987547",
  tickCurrentIndex: -28987,
  tokenMintA: MINT_WSOL,
  tokenVaultA: ORCA_VAULT_A,
  tokenMintB: MINT_USDC,
  tokenVaultB: ORCA_VAULT_B,
  tokenA: {
    address: MINT_WSOL,
    programId: TOKEN_PROGRAM,
    name: "Solana",
    symbol: "SOL",
    decimals: 9,
    tags: [],
  },
  tokenB: {
    address: MINT_USDC,
    programId: TOKEN_PROGRAM,
    name: "USD Coin",
    symbol: "USDC",
    decimals: 6,
    tags: [],
  },
  price: "55.10363234348604319000",
  tvlUsdc: "13659875.4989558643228900",
  yieldOverTvl: "0.0020695927169632",
  hasWarning: false,
  adaptiveFeeEnabled: false,
  adaptiveFee: null,
  feeTierIndex: 4,
  poolType: "whirlpool",
  stats: {
    "24h": {
      volume: "70675947.11815800",
      fees: "28271.77195227301592546000",
      rewards: "0",
      yieldOverTvl: "0.00206809297204742000",
      volumeDelta: "0.5379944518382900",
      feesDelta: "0.53819585843617207199",
      rewardsDelta: null,
      yieldOverTvlDelta: "0.602473982682925555659003862723021068",
      tvlDelta: "-0.04085465961170437708",
      priceDelta: "-0.04461098640152616155840960775914",
    },
    "7d": {
      volume: "431083751.02494800",
      fees: "172420.23559803548262189900",
      rewards: "0",
      yieldOverTvl: "0.0126220546922310",
    },
  },
};

describe("orca-readonly", () => {
  it("maps a live-shaped Whirlpool to ticks with ppm feeRate and null safety unknowns", async () => {
    const before = Date.now();
    const body = { data: [orcaPoolRow], meta: { cursor: { previous: null, next: null } } };
    const { fetchImpl, calls } = capturingFetch(async () => jsonResponse(body));
    const snapshot = await getOrcaPool(ORCA_POOL_ID, { fetchImpl });
    const after = Date.now();

    expect(snapshot).not.toBeNull();
    if (snapshot === null) return;
    expect(snapshot.venue).toBe("orca-whirlpool");
    expect(snapshot.programId).toBe(ORCA_PROGRAM_ID);
    expect(snapshot.poolAddress).toBe(ORCA_POOL_ID);
    expect(snapshot.tokenX).toEqual({
      mint: MINT_WSOL,
      symbol: "SOL",
      decimals: 9,
      priceUsd: null,
    });
    expect(snapshot.tokenY).toEqual({
      mint: MINT_USDC,
      symbol: "USDC",
      decimals: 6,
      priceUsd: null,
    });
    expect(snapshot.tvlUsd).toBeCloseTo(13659875.498955864, 6);
    expect(snapshot.volume24hUsd).toBeCloseTo(70675947.118158, 3);
    expect(snapshot.fees24hUsd).toBeCloseTo(28271.771952273, 6);
    expect(snapshot.aprPct).toBeCloseTo((28271.771952273 * 365 * 100) / 13659875.498955864, 6);
    expect(snapshot.feeRatePpm).toBe(400);
    expect(snapshot.statsSource).toBe("orca-api-v2");
    expect(snapshot.statsSource).not.toBe("datapi");
    expect(snapshot.safety).toEqual({
      blacklisted: null,
      verifiedX: null,
      verifiedY: null,
      freezeDisabledX: null,
      freezeDisabledY: null,
      hasWarning: false,
    });
    expect(snapshot.liquidity).toEqual({
      kind: "ticks",
      currentTick: -28987,
      tickSpacing: 4,
      sqrtPriceX64: "4330218751954987547",
      activeLiquidity: "253850031014081",
      feeTierPpm: 400,
      adaptiveFee: false,
    });
    expect(snapshot.warnings).toEqual([]);
    expect(calls).toEqual([
      `https://api.orca.so/v2/solana/pools?addresses=${ORCA_POOL_ID}&stats=24h,7d`,
    ]);
    expect(snapshot.source).toBe(calls[0]);
    expect(snapshot.observedAt).toBeGreaterThanOrEqual(before);
    expect(snapshot.observedAt).toBeLessThanOrEqual(after);
  });

  it("keeps feeRate ppm semantics (3000 = 0.30%), sets adaptiveFee and surfaces blocked warnings", async () => {
    const row = {
      ...orcaPoolRow,
      feeRate: 3000,
      adaptiveFeeEnabled: true,
      hasWarning: true,
      blocked: true,
      tokenA: { ...orcaPoolRow.tokenA, price: 55.1 },
      tokenB: { ...orcaPoolRow.tokenB, price: "not-a-number" },
    };
    const snapshot = await getOrcaPool(ORCA_POOL_ID, {
      fetchImpl: fetchJson({ data: [row] }),
    });
    expect(snapshot).not.toBeNull();
    if (snapshot === null) return;
    expect(snapshot.feeRatePpm).toBe(3000);
    expect(snapshot.liquidity.kind).toBe("ticks");
    if (snapshot.liquidity.kind === "ticks") {
      expect(snapshot.liquidity.feeTierPpm).toBe(3000);
      expect(snapshot.liquidity.adaptiveFee).toBe(true);
    }
    expect(snapshot.safety.hasWarning).toBe(true);
    expect(snapshot.safety.blacklisted).toBeNull();
    expect(snapshot.safety.verifiedX).toBeNull();
    expect(snapshot.safety.freezeDisabledX).toBeNull();
    expect(snapshot.warnings).toContain("orca-api-v2 reports blocked=true");
    expect(snapshot.tokenX.priceUsd).toBe(55.1);
    expect(snapshot.tokenY.priceUsd).toBeNull();
  });

  it("degrades missing tick fields / stats to explicit unknown instead of fabricating", async () => {
    const row = {
      ...orcaPoolRow,
      tickCurrentIndex: "not-an-int",
      tvlUsdc: "NaN",
      stats: undefined,
      hasWarning: undefined,
      tokenA: { ...orcaPoolRow.tokenA, address: "MismatchedToken1111111111111111111111111111" },
      tokenB: { ...orcaPoolRow.tokenB, price: -5 },
    };
    const snapshot = await getOrcaPool(ORCA_POOL_ID, {
      fetchImpl: fetchJson({ data: [row] }),
    });
    expect(snapshot).not.toBeNull();
    if (snapshot === null) return;
    expect(snapshot.liquidity).toEqual({
      kind: "unknown",
      reason: "orca-api-v2 payload missing valid tickSpacing/tickCurrentIndex",
    });
    expect(snapshot.tvlUsd).toBeNull();
    expect(snapshot.volume24hUsd).toBeNull();
    expect(snapshot.fees24hUsd).toBeNull();
    expect(snapshot.aprPct).toBeNull();
    expect(snapshot.tokenX.symbol).toBeNull();
    expect(snapshot.tokenX.decimals).toBeNull();
    expect(snapshot.tokenY.priceUsd).toBeNull();
    expect(snapshot.safety.hasWarning).toBeNull();
    expect(snapshot.feeRatePpm).toBe(400);
  });

  it("fails closed on empty/malformed payloads and transport errors", async () => {
    const cases: ReadonlyArray<unknown> = [
      null,
      [],
      {},
      { data: "not-an-array" },
      { data: [] },
      { data: [{ ...orcaPoolRow, address: "OtherPool111111111111111111111111111111111" }] },
      { data: [{ ...orcaPoolRow, tokenMintB: undefined }] },
      { data: [null] },
    ];
    for (const body of cases) {
      await expect(getOrcaPool(ORCA_POOL_ID, { fetchImpl: fetchJson(body) })).resolves.toBeNull();
      expect(parseOrcaPool(body)).toBeNull();
    }
    await expect(getOrcaPool(ORCA_POOL_ID, { fetchImpl: httpErrorFetch(500) })).resolves.toBeNull();
    await expect(getOrcaPool(ORCA_POOL_ID, { fetchImpl: rejectingFetch })).resolves.toBeNull();
    await expect(getOrcaPool(ORCA_POOL_ID, { fetchImpl: invalidJsonFetch })).resolves.toBeNull();
    expect(parseOrcaPool(orcaPoolRow)?.venue).toBe("orca-whirlpool");
  });

  it("does not fetch for an empty pool address", async () => {
    const { fetchImpl, calls } = capturingFetch(async () => jsonResponse({ data: [] }));
    await expect(getOrcaPool("", { fetchImpl })).resolves.toBeNull();
    expect(calls).toEqual([]);
  });

  it("rejects fee tiers above 100% and handles malformed URI addresses without throwing", async () => {
    const overBound = parseOrcaPool({ ...orcaPoolRow, feeRate: 1_000_001 });
    expect(overBound).not.toBeNull();
    expect(overBound?.feeRatePpm).toBeNull();
    const atBound = parseOrcaPool({ ...orcaPoolRow, feeRate: 1_000_000 });
    expect(atBound?.feeRatePpm).toBe(1_000_000);

    const { fetchImpl, calls } = capturingFetch(async () => jsonResponse({ data: [] }));
    await expect(getOrcaPool("\uD800", { fetchImpl })).resolves.toBeNull();
    expect(calls).toEqual([]);
  });
});

// ─── DAMM v2 fixtures ────────────────────────────────────────────────────────

const dammV2PoolFixture = {
  address: DAMM_POOL_ADDRESS,
  name: "PSTR-WBTC",
  token_x: {
    address: DAMM_MINT_X,
    name: "PUPSTRATEGY",
    symbol: "PSTR",
    decimals: 6,
    is_verified: false,
    holders: 1299,
    freeze_authority_disabled: true,
    total_supply: 999989499.715221,
    price: 0.00011393016766445128,
    market_cap: 113928.97136524587,
  },
  token_y: {
    address: DAMM_MINT_Y,
    name: "Wrapped BTC (Portal)",
    symbol: "WBTC",
    decimals: 8,
    is_verified: true,
    holders: 253768,
    freeze_authority_disabled: true,
    total_supply: 2756.86078644,
    price: 44741.03484707153,
    market_cap: 123344804.51463708,
  },
  token_x_amount: 97306155.831951,
  token_y_amount: 0.24949281,
  created_at: 1797270579000,
  vault_x: DAMM_VAULT_X,
  vault_y: DAMM_VAULT_Y,
  alpha_vault: "11111111111111111111111111111111",
  pool_config: {
    collect_fee_mode: 1,
    base_fee_mode: 0,
    base_fee_pct: 1.5599999999999998,
    protocol_fee_pct: 20,
    partner_fee_pct: 0,
    referral_fee_pct: 20,
    dynamic_fee_initialized: false,
    compounding_fee_pct: 0.0,
    pool_type: 1,
    concentrated_liquidity: false,
    has_fee_scheduler: false,
    is_fee_scheduler_active: false,
  },
  tvl: 22211.563193494138,
  current_price: 2.563999325152056e-9,
  has_farm: false,
  farm_apr: 0.0,
  farm_apy: 0.0,
  permanent_lock_liquidity: 23636.087492532548,
  vested_liquidity: { months_3: 0.0, months_6: 0.0 },
  volume: {
    "30m": 5441.854907117537,
    "1h": 18923.829843624106,
    "2h": 59112.564373434325,
    "4h": 104464.84581338074,
    "12h": 1566877.4758490417,
    "24h": 1566877.4758490417,
  },
  fees: {
    "30m": 68.36998736803395,
    "1h": 238.4769879998209,
    "2h": 743.5293517048158,
    "4h": 1314.354304998622,
    "12h": 19718.69392466748,
    "24h": 19718.69392466748,
  },
  protocol_fees: {
    "30m": 17.058861799491737,
    "1h": 59.51808264222332,
    "2h": 185.6150961915456,
    "4h": 328.05225824991,
    "12h": 4909.2441762050275,
    "24h": 4909.2441762050275,
  },
  fee_tvl_ratio: {
    "30m": 0.3078125874006914,
    "1h": 1.0736614344625317,
    "2h": 3.347487726224504,
    "4h": 5.917432706328395,
    "12h": 88.77670496619153,
    "24h": 88.77670496619153,
  },
  cumulative_metrics: {
    volume: 1566877.4758490385,
    fees: 19718.693924667372,
  },
  is_blacklisted: false,
  launchpad: "met-dbc",
  tags: [],
};

describe("damm-v2-readonly", () => {
  it("maps a live-shaped detail response with safety flags and constant-product unknowns", async () => {
    const before = Date.now();
    const { fetchImpl, calls } = capturingFetch(async () => jsonResponse(dammV2PoolFixture));
    const snapshot = await getDammV2Pool(DAMM_POOL_ADDRESS, { fetchImpl });
    const after = Date.now();

    expect(snapshot).not.toBeNull();
    if (snapshot === null) return;
    expect(snapshot.venue).toBe("meteora-damm-v2");
    expect(snapshot.programId).toBe(DAMM_PROGRAM_ID);
    expect(snapshot.poolAddress).toBe(DAMM_POOL_ADDRESS);
    expect(snapshot.tokenX).toEqual({
      mint: DAMM_MINT_X,
      symbol: "PSTR",
      decimals: 6,
      priceUsd: 0.00011393016766445128,
    });
    expect(snapshot.tokenY).toEqual({
      mint: DAMM_MINT_Y,
      symbol: "WBTC",
      decimals: 8,
      priceUsd: 44741.03484707153,
    });
    expect(snapshot.tvlUsd).toBeCloseTo(22211.563193494138, 6);
    expect(snapshot.volume24hUsd).toBeCloseTo(1566877.4758490417, 6);
    expect(snapshot.fees24hUsd).toBeCloseTo(19718.69392466748, 6);
    expect(snapshot.aprPct).toBeCloseTo((19718.69392466748 * 365 * 100) / 22211.563193494138, 6);
    expect(snapshot.feeRatePpm).toBe(15600);
    expect(snapshot.statsSource).toBe("meteora-datapi");
    expect(snapshot.statsSource).not.toBe("datapi");
    expect(snapshot.safety).toEqual({
      blacklisted: false,
      verifiedX: false,
      verifiedY: true,
      freezeDisabledX: true,
      freezeDisabledY: true,
      hasWarning: null,
    });
    expect(snapshot.liquidity.kind).toBe("constant-product");
    if (snapshot.liquidity.kind === "constant-product") {
      expect(snapshot.liquidity.reserveXAtomic).toBeNull();
      expect(snapshot.liquidity.reserveYAtomic).toBeNull();
      expect(snapshot.liquidity.lpSupplyAtomic).toBeNull();
      expect(snapshot.liquidity.feeBps).toBeCloseTo(156, 6);
      expect(snapshot.liquidity.status).toBeNull();
      expect(snapshot.liquidity.locked).toBeNull();
    }
    expect(snapshot.warnings).toEqual([
      "meteora-datapi exposes token_x_amount/token_y_amount in UI units only; atomic reserves left null",
      "meteora-datapi exposes no lp supply; lpSupplyAtomic left null",
    ]);
    expect(calls).toEqual([`https://damm-v2.datapi.meteora.ag/pools/${DAMM_POOL_ADDRESS}`]);
    expect(snapshot.source).toBe(calls[0]);
    expect(snapshot.observedAt).toBeGreaterThanOrEqual(before);
    expect(snapshot.observedAt).toBeLessThanOrEqual(after);
  });

  it("leaves absent safety/stats/fee fields null without fabricating defaults", async () => {
    const row = {
      address: "MinimalDammPool11111111111111111111111111111",
      token_x: {
        address: "MinimalMintX11111111111111111111111111111111",
        symbol: "MX",
        decimals: 6,
        price: 0,
      },
      token_y: {
        address: "MinimalMintY11111111111111111111111111111111",
        decimals: "6",
      },
      tvl: 0,
      volume: { "24h": "bad" },
      fees: {},
    };
    const snapshot = await getDammV2Pool(row.address, {
      fetchImpl: fetchJson(row),
    });
    expect(snapshot).not.toBeNull();
    if (snapshot === null) return;
    expect(snapshot.statsSource).toBe("meteora-datapi");
    expect(snapshot.tokenX.priceUsd).toBeNull();
    expect(snapshot.tokenY.symbol).toBeNull();
    expect(snapshot.tokenY.decimals).toBe(6);
    expect(snapshot.tvlUsd).toBe(0);
    expect(snapshot.volume24hUsd).toBeNull();
    expect(snapshot.fees24hUsd).toBeNull();
    expect(snapshot.aprPct).toBeNull();
    expect(snapshot.feeRatePpm).toBeNull();
    expect(snapshot.safety).toEqual({
      blacklisted: null,
      verifiedX: null,
      verifiedY: null,
      freezeDisabledX: null,
      freezeDisabledY: null,
      hasWarning: null,
    });
    if (snapshot.liquidity.kind === "constant-product") {
      expect(snapshot.liquidity.feeBps).toBeNull();
    }
  });

  it("fails closed on malformed detail payloads and transport errors", async () => {
    const mismatchedAddress = {
      ...dammV2PoolFixture,
      address: "OtherDammPool1111111111111111111111111111",
    };
    await expect(
      getDammV2Pool(DAMM_POOL_ADDRESS, { fetchImpl: fetchJson(mismatchedAddress) }),
    ).resolves.toBeNull();
    const cases: ReadonlyArray<unknown> = [
      null,
      [],
      {},
      "text",
      { ...dammV2PoolFixture, token_x: undefined },
      { ...dammV2PoolFixture, token_y: { symbol: "NO_MINT" } },
      { ...dammV2PoolFixture, programId: "UnknownProgram111111111111111111111111111111" },
    ];
    for (const body of cases) {
      await expect(
        getDammV2Pool(DAMM_POOL_ADDRESS, { fetchImpl: fetchJson(body) }),
      ).resolves.toBeNull();
      expect(parseDammV2Pool(body)).toBeNull();
    }
    await expect(
      getDammV2Pool(DAMM_POOL_ADDRESS, { fetchImpl: httpErrorFetch(404) }),
    ).resolves.toBeNull();
    await expect(
      getDammV2Pool(DAMM_POOL_ADDRESS, { fetchImpl: httpErrorFetch(500) }),
    ).resolves.toBeNull();
    await expect(
      getDammV2Pool(DAMM_POOL_ADDRESS, { fetchImpl: rejectingFetch }),
    ).resolves.toBeNull();
    await expect(
      getDammV2Pool(DAMM_POOL_ADDRESS, { fetchImpl: invalidJsonFetch }),
    ).resolves.toBeNull();
    expect(parseDammV2Pool(dammV2PoolFixture)?.venue).toBe("meteora-damm-v2");
  });

  it("does not fetch for an empty pool address", async () => {
    const { fetchImpl, calls } = capturingFetch(async () => jsonResponse(dammV2PoolFixture));
    await expect(getDammV2Pool(" ", { fetchImpl })).resolves.toBeNull();
    expect(calls).toEqual([]);
  });

  it("bounds base_fee_pct before conversion and keeps 0.01% valid", () => {
    const huge = parseDammV2Pool({
      ...dammV2PoolFixture,
      pool_config: { ...dammV2PoolFixture.pool_config, base_fee_pct: "1e308" },
    });
    expect(huge).not.toBeNull();
    expect(huge?.feeRatePpm).toBeNull();
    if (huge?.liquidity.kind === "constant-product") {
      expect(huge.liquidity.feeBps).toBeNull();
    }
    const small = parseDammV2Pool({
      ...dammV2PoolFixture,
      pool_config: { ...dammV2PoolFixture.pool_config, base_fee_pct: 0.01 },
    });
    expect(small?.feeRatePpm).toBe(100);
    if (small?.liquidity.kind === "constant-product") {
      expect(small.liquidity.feeBps).toBe(1);
    }
  });

  it("handles malformed URI addresses without throwing", async () => {
    const { fetchImpl, calls } = capturingFetch(async () => jsonResponse(dammV2PoolFixture));
    await expect(getDammV2Pool("\uD800", { fetchImpl })).resolves.toBeNull();
    expect(calls).toEqual([]);
  });

  it("listDammV2Pools maps pagination and skips malformed rows", async () => {
    const body = {
      total: 2,
      pages: 3,
      current_page: 1,
      page_size: 20,
      data: [dammV2PoolFixture],
    };
    const { fetchImpl, calls } = capturingFetch(async () => jsonResponse(body));
    const page = await listDammV2Pools({ page: 1, pageSize: 20, fetchImpl });
    expect(page).not.toBeNull();
    if (page === null) return;
    expect(page.pools).toHaveLength(1);
    expect(page.pools[0]?.venue).toBe("meteora-damm-v2");
    expect(page.pools[0]?.statsSource).toBe("meteora-datapi");
    expect(page.nextPage).toBe(2);
    expect(calls).toEqual(["https://damm-v2.datapi.meteora.ag/pools?page=1&page_size=20"]);

    const lastPage = await listDammV2Pools({
      page: 3,
      pageSize: 20,
      fetchImpl: fetchJson({ ...body, current_page: 3 }),
    });
    expect(lastPage?.nextPage).toBeNull();

    const mixed = await listDammV2Pools({
      fetchImpl: fetchJson({ ...body, data: [dammV2PoolFixture, { address: "broken" }] }),
    });
    expect(mixed?.pools).toHaveLength(1);
  });

  it("listDammV2Pools fails closed on invalid pagination, envelopes and errors", async () => {
    const { fetchImpl, calls } = capturingFetch(async () =>
      jsonResponse({ total: 0, pages: 0, current_page: 1, page_size: 20, data: [] }),
    );
    await expect(listDammV2Pools({ page: 0, fetchImpl })).resolves.toBeNull();
    await expect(listDammV2Pools({ pageSize: -1, fetchImpl })).resolves.toBeNull();
    expect(calls).toEqual([]);
    await expect(
      listDammV2Pools({ fetchImpl: fetchJson({ total: 1, data: "bad" }) }),
    ).resolves.toBeNull();
    await expect(
      listDammV2Pools({ fetchImpl: fetchJson({ current_page: 1, pages: 1, data: [null, "x"] }) }),
    ).resolves.toBeNull();
    await expect(listDammV2Pools({ fetchImpl: httpErrorFetch(500) })).resolves.toBeNull();
    await expect(listDammV2Pools({ fetchImpl: rejectingFetch })).resolves.toBeNull();
  });
});

describe("venue-readonly stats provenance", () => {
  it("never tags snapshots with the engine's measured-fee 'datapi' source", async () => {
    const snapshots = await Promise.all([
      getRaydiumPool(RAYDIUM_AMM_POOL_ID, {
        fetchImpl: fetchJson({ success: true, data: [raydiumAmmRow] }),
      }),
      getOrcaPool(ORCA_POOL_ID, {
        fetchImpl: fetchJson({ data: [orcaPoolRow] }),
      }),
      getDammV2Pool(DAMM_POOL_ADDRESS, {
        fetchImpl: fetchJson(dammV2PoolFixture),
      }),
    ]);
    const sources = snapshots.map((snapshot) => snapshot?.statsSource);
    expect(sources).toEqual(["raydium-api-v3", "orca-api-v2", "meteora-datapi"]);
    for (const source of sources) {
      expect(source).not.toBe("datapi");
    }
  });
});
