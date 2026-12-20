import { describe, expect, it } from "vitest";
import * as fc from "fast-check";
import {
  createRaydiumClmmLiveAdapter,
  createUnavailableRaydiumClmmSdkPort,
  raydiumClmmCanRebalance,
  raydiumLiveGateFromConfig,
  type RaydiumClmmLiveDeps,
} from "../engine/raydium-clmm-live.js";
import {
  cappedOtherAmountMaxAtomic,
  composeDirectLegProceedsUsd,
  computeVenueRealizedUsd,
  evaluateVenueLiveGate,
  measureEntryOverheadUsd,
  netWithdrawnAfterOverheadUsd,
  priceWithdrawnUsd,
  type VenueEnterRequest,
  type VenueLiveGateInput,
} from "../engine/venue-execution.js";
import { canRebalancePosition } from "../engine/venue-guards.js";
import { venueById } from "../engine/venue.js";
import {
  FAKE_MINT_A,
  FAKE_MINT_B,
  FAKE_OWNER,
  FAKE_POOL_ID,
  createFakeRaydiumClmmPort,
  seedRawPosition,
  type FakeRaydiumClmmPort,
  type FakeRaydiumClmmPortOptions,
} from "./raydium-clmm-fake.js";

const PRICES = new Map<string, number>([
  [FAKE_MINT_A, 100],
  [FAKE_MINT_B, 1],
]);
const LIVE_GATE: VenueLiveGateInput = {
  enabled: true,
  paperTrading: false,
  hasWallet: true,
  executionPortAvailable: true,
};

function makeAdapter(
  fake: FakeRaydiumClmmPort,
  gate: Partial<VenueLiveGateInput> = {},
  depsOverrides: Partial<RaydiumClmmLiveDeps> = {},
) {
  return createRaydiumClmmLiveAdapter({
    port: fake.port,
    gate: { ...LIVE_GATE, ...gate },
    ownerAddress: FAKE_OWNER,
    priceUsd: async (mint: string) => PRICES.get(mint) ?? null,
    solPriceUsd: async () => 100,
    stablecoinMints: new Set([FAKE_MINT_B]),
    ...depsOverrides,
  });
}

function seededFake(options: FakeRaydiumClmmPortOptions = {}): FakeRaydiumClmmPort {
  const fake = createFakeRaydiumClmmPort(options);
  fake.positions.push(seedRawPosition());
  return fake;
}

const REF = {
  kind: "position-nft",
  venue: "raydium-clmm",
  poolAddress: FAKE_POOL_ID,
  positionPubKey: "FakePersonalPos11111111111111111111111111111",
  nftMint: "FakeNftMint11111111111111111111111111111111111",
  nftTokenAccount: "FakeNftTokenAcct1111111111111111111111111111",
} as const;

const ENTER_REQUEST = {
  poolAddress: FAKE_POOL_ID,
  range: { kind: "ticks", lowerTick: -1000, upperTick: 1000 },
  sizeUsd: 150,
  amountXAtomic: "1000000000",
  amountYAtomic: "50000000",
  base: "x",
  slippageBps: 100,
} as const;

describe("venue live gate (fail-closed)", () => {
  it("allows only when every precondition holds, and names each failure", () => {
    expect(evaluateVenueLiveGate("raydium-clmm", LIVE_GATE)).toEqual({
      allowed: true,
      reasons: [],
    });
    const cases: Array<[Partial<VenueLiveGateInput>, string]> = [
      [{ enabled: false }, "disabled"],
      [{ paperTrading: true }, "paper mode"],
      [{ hasWallet: false }, "without a wallet"],
      [{ executionPortAvailable: false }, "no execution port"],
    ];
    for (const [overrides, fragment] of cases) {
      const result = evaluateVenueLiveGate("raydium-clmm", { ...LIVE_GATE, ...overrides });
      expect(result.allowed).toBe(false);
      expect(result.reasons.join(" ")).toContain(fragment);
    }
    const allBad = evaluateVenueLiveGate("raydium-clmm", {
      enabled: false,
      paperTrading: true,
      hasWallet: false,
      executionPortAvailable: false,
    });
    expect(allBad.reasons).toHaveLength(4);
  });

  it("gate truth table matches the conjunction (fuzz)", async () => {
    await fc.assert(
      fc.property(
        fc.boolean(),
        fc.boolean(),
        fc.boolean(),
        fc.boolean(),
        (enabled, paperTrading, hasWallet, executionPortAvailable) => {
          const result = evaluateVenueLiveGate("raydium-clmm", {
            enabled,
            paperTrading,
            hasWallet,
            executionPortAvailable,
          });
          return (
            result.allowed ===
            (enabled === true &&
              paperTrading !== true &&
              hasWallet === true &&
              executionPortAvailable === true)
          );
        },
      ),
    );
  });

  it("refuses every action BEFORE any port call when the flag is off", async () => {
    const fake = seededFake();
    const adapter = makeAdapter(fake, { enabled: false });
    await expect(adapter.openPosition(ENTER_REQUEST)).rejects.toThrow(/disabled/);
    await expect(
      adapter.increasePosition({
        reference: REF,
        amountXAtomic: "1",
        amountYAtomic: "1",
        base: "x",
        slippageBps: 10,
      }),
    ).rejects.toThrow(/disabled/);
    await expect(
      adapter.decreasePosition({
        reference: REF,
        liquidityAtomic: "1",
        amountMinXAtomic: "0",
        amountMinYAtomic: "0",
      }),
    ).rejects.toThrow(/disabled/);
    await expect(adapter.claimFees(REF)).rejects.toThrow(/disabled/);
    await expect(
      adapter.closePosition({
        reference: REF,
        depositedUsd: 150,
        priorFeesUsd: 0,
        entryOverheadUsd: 1,
      }),
    ).rejects.toThrow(/disabled/);
    expect(fake.calls).toHaveLength(0);
  });

  it("refuses in paper mode, without a wallet, and without a port", async () => {
    for (const gate of [
      { paperTrading: true },
      { hasWallet: false },
      { executionPortAvailable: false },
    ] as const) {
      const fake = seededFake();
      const adapter = makeAdapter(fake, gate);
      await expect(adapter.openPosition(ENTER_REQUEST)).rejects.toThrow(/refused/);
      expect(fake.callsTo("openPositionFromBase")).toHaveLength(0);
    }
  });

  it("reads stay available while actions are gated off", async () => {
    const fake = seededFake();
    const adapter = makeAdapter(fake, { enabled: false });
    const pool = await adapter.getPool(FAKE_POOL_ID);
    expect(pool?.venue).toBe("raydium-clmm");
    expect(pool?.liquidity.kind).toBe("ticks");
    const refs = await adapter.listWalletPositions();
    expect(refs).toHaveLength(1);
    const read = await adapter.readPosition(REF);
    expect(read?.amountXAtomic).toBe("1000000000");
  });

  it("raydiumLiveGateFromConfig maps resolved config fail-closed", () => {
    const base = { raydiumLiveEnabled: false, paperTrading: false, walletPrivateKey: "key" };
    expect(raydiumLiveGateFromConfig(base, true).allowed).toBe(false);
    expect(raydiumLiveGateFromConfig({ ...base, raydiumLiveEnabled: true }, true).allowed).toBe(
      true,
    );
    expect(
      raydiumLiveGateFromConfig({ ...base, raydiumLiveEnabled: true, paperTrading: true }, true)
        .allowed,
    ).toBe(false);
    expect(
      raydiumLiveGateFromConfig({ ...base, raydiumLiveEnabled: true, walletPrivateKey: "" }, true)
        .allowed,
    ).toBe(false);
    expect(raydiumLiveGateFromConfig({ ...base, raydiumLiveEnabled: true }, false).allowed).toBe(
      false,
    );
    // Absent flag (legacy config objects) fails closed.
    expect(
      raydiumLiveGateFromConfig({ paperTrading: false, walletPrivateKey: "key" }, true).allowed,
    ).toBe(false);
  });

  it("unavailable production port fails closed on every method", async () => {
    const port = createUnavailableRaydiumClmmSdkPort();
    await expect(port.getPoolInfoFromRpc(FAKE_POOL_ID)).rejects.toThrow(/SDK port unavailable/);
    await expect(port.getRpcClmmPoolInfo(FAKE_POOL_ID)).rejects.toThrow(/SDK port unavailable/);
    await expect(port.fetchOwnerPositions(FAKE_OWNER)).rejects.toThrow(/SDK port unavailable/);
    await expect(
      port.computePositionAmounts({
        liquidityAtomic: "1",
        sqrtPriceX64: "1",
        tickLower: 0,
        tickUpper: 10,
      }),
    ).rejects.toThrow(/SDK port unavailable/);
    await expect(
      port.openPositionFromBase({
        poolId: FAKE_POOL_ID,
        tickLower: 0,
        tickUpper: 10,
        base: "MintA",
        baseAmountAtomic: "1",
        otherAmountMaxAtomic: "1",
      }),
    ).rejects.toThrow(/SDK port unavailable/);
    // Defense in depth: even with gate inputs optimistic, the port refuses.
    const adapter = createRaydiumClmmLiveAdapter({
      port,
      gate: LIVE_GATE,
      ownerAddress: FAKE_OWNER,
      priceUsd: async () => null,
      solPriceUsd: async () => null,
      stablecoinMints: new Set(),
    });
    await expect(adapter.openPosition(ENTER_REQUEST)).rejects.toThrow(/unreadable/);
  });
});

describe("Raydium CLMM live adapter reads", () => {
  it("getPool resolves venue by program id and returns tick liquidity (no bin fields)", async () => {
    const adapter = makeAdapter(seededFake());
    const pool = await adapter.getPool(FAKE_POOL_ID);
    expect(pool?.venue).toBe("raydium-clmm");
    expect(pool?.programId).toBe(venueById("raydium-clmm").programId);
    expect(pool?.liquidity).toMatchObject({ kind: "ticks", tickSpacing: 10, currentTick: 0 });
    expect(pool?.safety.blacklisted).toBeNull();
    expect(JSON.stringify(pool)).not.toContain("binStep");
  });

  it("getPool returns null for a non-CLMM program id (never defaults to a venue)", async () => {
    const fake = seededFake({
      programId: "LBUZKhRxPF3XUpBCjp4YzTKgLccjZhTSDM9YuVaPwxo",
    });
    const adapter = makeAdapter(fake);
    expect(await adapter.getPool(FAKE_POOL_ID)).toBeNull();
  });

  it("listWalletPositions keeps two same-pool NFT positions distinct", async () => {
    const fake = seededFake();
    fake.positions.push(
      seedRawPosition({
        nftMint: "FakeNftMint21111111111111111111111111111111111",
        positionNftAccount: "FakeNftTokenAcct2111111111111111111111111",
        personalPosition: "FakePersonalPos21111111111111111111111111111",
      }),
    );
    const adapter = makeAdapter(fake);
    const refs = await adapter.listWalletPositions();
    expect(refs).toHaveLength(2);
    expect(refs[0]).toMatchObject({ kind: "position-nft", positionPubKey: REF.positionPubKey });
    expect(refs[1]).toMatchObject({
      kind: "position-nft",
      positionPubKey: "FakePersonalPos21111111111111111111111111111",
    });
  });

  it("readPosition maps amounts, pending fees and in-range; missing position is null", async () => {
    const adapter = makeAdapter(seededFake());
    const read = await adapter.readPosition(REF);
    expect(read?.amountXAtomic).toBe("1000000000");
    expect(read?.amountYAtomic).toBe("50000000");
    expect(read?.pendingFeeXAtomic).toBe("100000000");
    expect(read?.pendingFeeYAtomic).toBe("2000000");
    expect(read?.inRange).toBe(true);
    expect(read?.exitBlocked).toBe(false);
    expect(read?.range).toEqual({ kind: "ticks", lowerTick: -1000, upperTick: 1000 });
    const missing = await adapter.readPosition({
      ...REF,
      positionPubKey: "FakePersonalPos99999999999999999999999999999",
    });
    expect(missing).toBeNull();
  });

  it("readPosition rejects a wrong-venue reference", async () => {
    const adapter = makeAdapter(seededFake());
    await expect(adapter.readPosition({ ...REF, venue: "orca-whirlpool" })).rejects.toThrow(
      /does not match/,
    );
  });

  it("getPositionValueUsd prices principal only and fails closed unpriced", async () => {
    const adapter = makeAdapter(seededFake());
    // Principal 1 FAKEA ($100) + 50 FAKEB ($50); pending fees excluded.
    expect(await adapter.getPositionValueUsd(REF)).toBeCloseTo(150);
    const unpriced = makeAdapter(seededFake(), {}, { priceUsd: async () => null });
    expect(await unpriced.getPositionValueUsd(REF)).toBeNull();
  });

  it("getClaimableFeesUsd: zero owed is 0, priced otherwise, null unreadable", async () => {
    const adapter = makeAdapter(seededFake());
    // 0.1 FAKEA ($10) + 2 FAKEB ($2).
    expect(await adapter.getClaimableFeesUsd(REF)).toBeCloseTo(12);
    const zeroFake = createFakeRaydiumClmmPort();
    zeroFake.positions.push(
      seedRawPosition({ tokenFeeOwedAAtomic: "0", tokenFeeOwedBAtomic: "0" }),
    );
    expect(await makeAdapter(zeroFake).getClaimableFeesUsd(REF)).toBe(0);
    const unpriced = makeAdapter(seededFake(), {}, { priceUsd: async () => null });
    expect(await unpriced.getClaimableFeesUsd(REF)).toBeNull();
  });
});

describe("Raydium CLMM live adapter enter", () => {
  it("opens via openPositionFromBase with capped other leg and measured overhead", async () => {
    const fake = createFakeRaydiumClmmPort();
    const adapter = makeAdapter(fake);
    const result = await adapter.openPosition(ENTER_REQUEST);
    const call = fake.callsTo("openPositionFromBase")[0];
    expect(call?.input).toMatchObject({
      poolId: FAKE_POOL_ID,
      tickLower: -1000,
      tickUpper: 1000,
      base: "MintA",
      baseAmountAtomic: "1000000000",
      otherAmountMaxAtomic: "50500000",
    });
    expect(result.reference).toMatchObject({
      kind: "position-nft",
      venue: "raydium-clmm",
      poolAddress: FAKE_POOL_ID,
    });
    expect(result.txSignatures).toHaveLength(1);
    // Overhead: SOL entry fee 0.005 SOL ($0.50) + other-leg fill at the cap
    // (50.5 FAKEB vs 50 deposited = $0.50) = $1.00.
    expect(result.entryOverheadUsd).toBeCloseTo(1.0);
  });

  it("refuses bin ranges, bad tick alignment, zero base, and bad slippage before any tx", async () => {
    const cases: Array<VenueEnterRequest> = [
      { ...ENTER_REQUEST, range: { kind: "bins", lowerBinId: 0, upperBinId: 10 } },
      { ...ENTER_REQUEST, range: { kind: "none" } },
      { ...ENTER_REQUEST, range: { kind: "ticks", lowerTick: -1005, upperTick: 1000 } },
      { ...ENTER_REQUEST, range: { kind: "ticks", lowerTick: 1000, upperTick: -1000 } },
      { ...ENTER_REQUEST, amountXAtomic: "0" },
      { ...ENTER_REQUEST, amountXAtomic: "-5" },
      { ...ENTER_REQUEST, slippageBps: 0 },
      { ...ENTER_REQUEST, slippageBps: 1001 },
      { ...ENTER_REQUEST, slippageBps: 1.5 },
      { ...ENTER_REQUEST, sizeUsd: 0 },
    ];
    for (const request of cases) {
      const fake = createFakeRaydiumClmmPort();
      const adapter = makeAdapter(fake);
      await expect(adapter.openPosition(request)).rejects.toThrow();
      expect(fake.callsTo("openPositionFromBase")).toHaveLength(0);
    }
  });

  it("refuses a non-CLMM pool program before any tx", async () => {
    const fake = createFakeRaydiumClmmPort({
      programId: "whirLbMiicVdio4qvUfM5KAg6Ct8VwpYzGff3uctyCc",
    });
    const adapter = makeAdapter(fake);
    await expect(adapter.openPosition(ENTER_REQUEST)).rejects.toThrow(/not a Raydium CLMM/);
    expect(fake.callsTo("openPositionFromBase")).toHaveLength(0);
  });

  it("records null overhead (never 0) when the SOL price is unavailable", async () => {
    const fake = createFakeRaydiumClmmPort();
    const adapter = makeAdapter(fake, {}, { solPriceUsd: async () => null });
    const result = await adapter.openPosition(ENTER_REQUEST);
    expect(result.reference.kind).toBe("position-nft");
    expect(result.entryOverheadUsd).toBeNull();
  });
});

describe("Raydium CLMM live adapter increase / decrease / claim", () => {
  it("increasePosition adds via increasePositionFromBase with capped other leg", async () => {
    const fake = seededFake();
    const adapter = makeAdapter(fake);
    const result = await adapter.increasePosition({
      reference: REF,
      amountXAtomic: "100000000",
      amountYAtomic: "5000000",
      base: "y",
      slippageBps: 50,
    });
    expect(result.txSignatures).toHaveLength(1);
    expect(fake.callsTo("increasePositionFromBase")[0]?.input).toMatchObject({
      base: "MintB",
      baseAmountAtomic: "5000000",
      otherAmountMaxAtomic: "100500000",
    });
  });

  it("increasePosition on a missing position refuses before the port action", async () => {
    const fake = seededFake();
    const adapter = makeAdapter(fake);
    await expect(
      adapter.increasePosition({
        reference: { ...REF, positionPubKey: "FakePersonalPos99999999999999999999999999999" },
        amountXAtomic: "1",
        amountYAtomic: "1",
        base: "x",
        slippageBps: 10,
      }),
    ).rejects.toThrow(/not found on-chain/);
    expect(fake.callsTo("increasePositionFromBase")).toHaveLength(0);
  });

  it("decreasePosition enforces 0 < liquidity <= position liquidity", async () => {
    const fake = seededFake();
    const adapter = makeAdapter(fake);
    const ok = await adapter.decreasePosition({
      reference: REF,
      liquidityAtomic: "500000",
      amountMinXAtomic: "0",
      amountMinYAtomic: "0",
    });
    expect(ok.txSignatures).toHaveLength(1);
    await expect(
      adapter.decreasePosition({
        reference: REF,
        liquidityAtomic: "999999999",
        amountMinXAtomic: "0",
        amountMinYAtomic: "0",
      }),
    ).rejects.toThrow(/exceeds position/);
    await expect(
      adapter.decreasePosition({
        reference: REF,
        liquidityAtomic: "0",
        amountMinXAtomic: "0",
        amountMinYAtomic: "0",
      }),
    ).rejects.toThrow(/liquidity > 0/);
  });

  it("claimFees collects via decreaseLiquidity(0) and leaves principal untouched", async () => {
    const fake = seededFake();
    const adapter = makeAdapter(fake);
    const result = await adapter.claimFees(REF);
    expect(fake.callsTo("decreaseLiquidity")[0]?.input).toMatchObject({
      liquidityAtomic: "0",
      amountMinAAtomic: "0",
      amountMinBAtomic: "0",
    });
    expect(result.feeXAtomic).toBe("100000000");
    expect(result.feeYAtomic).toBe("2000000");
    expect(result.feesUsd).toBeCloseTo(12);
    expect(result.txSignatures).toHaveLength(1);
    // Principal liquidity unchanged by the collect.
    expect(fake.positions[0]?.liquidityAtomic).toBe("1000000");
    expect(fake.positions[0]?.tokenFeeOwedAAtomic).toBe("0");
  });

  it("claimFees returns landed tx and atomics when pricing rejects, with USD null", async () => {
    const fake = seededFake();
    fake.positions[0] = seedRawPosition({
      rewardOwed: [{ mint: FAKE_MINT_A, amountAtomic: "1000" }],
    });
    const adapter = makeAdapter(
      fake,
      {},
      {
        priceUsd: async () => {
          throw new Error("price provider unavailable");
        },
        decimalsOf: async () => {
          throw new Error("decimals provider unavailable");
        },
      },
    );
    const result = await adapter.claimFees(REF);
    expect(result.txSignatures).toHaveLength(1);
    expect(result.feeXAtomic).toBe("100000000");
    expect(result.feeYAtomic).toBe("2000000");
    expect(result.feesUsd).toBeNull();
    expect(result.rewards).toHaveLength(1);
    expect(result.rewards[0]).toMatchObject({
      mint: FAKE_MINT_A,
      amountAtomic: "1000",
      amountUsd: null,
    });
    expect(fake.callsTo("decreaseLiquidity")).toHaveLength(1);
  });

  it("claimFees with nothing owed is an idempotent no-op (no tx)", async () => {
    const fake = createFakeRaydiumClmmPort();
    fake.positions.push(seedRawPosition({ tokenFeeOwedAAtomic: "0", tokenFeeOwedBAtomic: "0" }));
    const adapter = makeAdapter(fake);
    const result = await adapter.claimFees(REF);
    expect(result.txSignatures).toEqual([]);
    expect(result.feesUsd).toBe(0);
    expect(fake.callsTo("decreaseLiquidity")).toHaveLength(0);
  });

  it("claimFees refuses unreadable owed balances instead of treating them as zero", async () => {
    const variants = [
      seedRawPosition({ tokenFeeOwedAAtomic: "bad", tokenFeeOwedBAtomic: "0" }),
      seedRawPosition({
        tokenFeeOwedAAtomic: "0",
        tokenFeeOwedBAtomic: "0",
        rewardOwed: [{ mint: FAKE_MINT_A, amountAtomic: "bad" }],
      }),
    ];
    for (const position of variants) {
      const fake = createFakeRaydiumClmmPort();
      fake.positions.push(position);
      const adapter = makeAdapter(fake);
      await expect(adapter.claimFees(REF)).rejects.toThrow(/owed balances are unreadable/);
      expect(fake.callsTo("decreaseLiquidity")).toHaveLength(0);
    }
  });
});

describe("Raydium CLMM live adapter close", () => {
  const CLOSE_REQUEST = {
    reference: REF,
    depositedUsd: 150,
    priorFeesUsd: 5,
    priorRewardsUsd: 0,
    closeCostsUsd: 2,
    entryOverheadUsd: 12,
  } as const;

  it("decreases fully then closes, pricing both legs and composing direct-leg proceeds once", async () => {
    const fake = seededFake();
    const adapter = makeAdapter(fake);
    const result = await adapter.closePosition(CLOSE_REQUEST);
    const methods = fake.calls.map((c) => c.method);
    const decreaseAt = methods.indexOf("decreaseLiquidity");
    const closeAt = methods.indexOf("closePosition");
    expect(decreaseAt).toBeGreaterThan(-1);
    expect(closeAt).toBeGreaterThan(decreaseAt);
    expect(fake.callsTo("decreaseLiquidity")[0]?.input).toMatchObject({
      liquidityAtomic: "1000000",
    });
    // Withdrawn = principal (1 FAKEA + 50 FAKEB) + swept fees (0.1 + 2).
    expect(result.withdrawnXAtomic).toBe("1100000000");
    expect(result.withdrawnYAtomic).toBe("52000000");
    expect(result.tokenXMint).toBe(FAKE_MINT_A);
    expect(result.tokenYMint).toBe(FAKE_MINT_B);
    expect(result.grossWithdrawnUsd).toBeCloseTo(162);
    expect(result.withdrawnUsd).toBeCloseTo(150);
    // Realized: 150 net + 5 prior fees − 150 deposited − 2 close costs.
    expect(result.realizedPnlUsd).toBeCloseTo(3);
    expect(result.pendingFeeUsd).toBeCloseTo(12);
    // Direct leg: SOL delta (+1_000_000 lamports = $0.10) + stable FAKEB leg ($52).
    expect(result.directLegProceedsUsd).toBeCloseTo(52.1);
    expect(result.txSignatures).toHaveLength(2);
    expect(fake.positions).toHaveLength(0);
  });

  it("never blocks the close on pricing, but books realized/direct-leg NULL unpriced", async () => {
    const fake = seededFake();
    const adapter = makeAdapter(fake, {}, { priceUsd: async () => null });
    const result = await adapter.closePosition(CLOSE_REQUEST);
    expect(result.txSignatures).toHaveLength(2);
    expect(result.withdrawnXAtomic).toBe("1100000000");
    expect(result.grossWithdrawnUsd).toBeNull();
    expect(result.withdrawnUsd).toBeNull();
    expect(result.realizedPnlUsd).toBeNull();
    expect(result.directLegProceedsUsd).toBeNull();
    expect(fake.positions).toHaveLength(0);
  });

  it("returns landed tx and atomics when pricing rejects, with USD fields null", async () => {
    const fake = seededFake();
    fake.positions[0] = seedRawPosition({
      rewardOwed: [{ mint: FAKE_MINT_A, amountAtomic: "1000" }],
    });
    const adapter = makeAdapter(
      fake,
      {},
      {
        priceUsd: async () => {
          throw new Error("price provider unavailable");
        },
        solPriceUsd: async () => {
          throw new Error("SOL price provider unavailable");
        },
        decimalsOf: async () => {
          throw new Error("decimals provider unavailable");
        },
      },
    );
    const result = await adapter.closePosition(CLOSE_REQUEST);
    expect(result.txSignatures).toHaveLength(2);
    expect(result.withdrawnXAtomic).toBe("1100000000");
    expect(result.withdrawnYAtomic).toBe("52000000");
    expect(result.grossWithdrawnUsd).toBeNull();
    expect(result.withdrawnUsd).toBeNull();
    expect(result.directLegProceedsUsd).toBeNull();
    expect(result.realizedPnlUsd).toBeNull();
    expect(result.pendingFeeUsd).toBeNull();
    expect(result.sweptRewards[0]?.amountUsd).toBeNull();
    expect(fake.positions).toHaveLength(0);
  });

  it("keeps direct-leg proceeds unknown when pool metadata is unavailable", async () => {
    const fake = seededFake({ failPoolInfo: true });
    const adapter = makeAdapter(fake);
    const result = await adapter.closePosition(CLOSE_REQUEST);
    expect(result.txSignatures).toHaveLength(2);
    expect(result.tokenXMint).toBeNull();
    expect(result.tokenYMint).toBeNull();
    expect(result.grossWithdrawnUsd).toBeNull();
    expect(result.withdrawnUsd).toBeNull();
    expect(result.realizedPnlUsd).toBeNull();
    expect(result.directLegProceedsUsd).toBeNull();
    expect(fake.positions).toHaveLength(0);
  });

  it("unmeasured entry overhead keeps realized NULL even when gross prices", async () => {
    const fake = seededFake();
    const adapter = makeAdapter(fake);
    const result = await adapter.closePosition({ ...CLOSE_REQUEST, entryOverheadUsd: null });
    expect(result.grossWithdrawnUsd).toBeCloseTo(162);
    expect(result.withdrawnUsd).toBeNull();
    expect(result.realizedPnlUsd).toBeNull();
  });

  it("priced gross below measured overhead resolves NULL, never a floored $0", async () => {
    const fake = seededFake();
    const adapter = makeAdapter(fake);
    const result = await adapter.closePosition({ ...CLOSE_REQUEST, entryOverheadUsd: 500 });
    expect(result.grossWithdrawnUsd).toBeCloseTo(162);
    expect(result.withdrawnUsd).toBeNull();
    expect(result.realizedPnlUsd).toBeNull();
  });

  it("refuses a close when position liquidity is unreadable instead of treating it as zero", async () => {
    const fake = seededFake();
    fake.positions[0] = seedRawPosition({ liquidityAtomic: "bad" });
    const adapter = makeAdapter(fake);
    await expect(adapter.closePosition(CLOSE_REQUEST)).rejects.toThrow(
      /position liquidity is unreadable/,
    );
    expect(fake.callsTo("decreaseLiquidity")).toHaveLength(0);
    expect(fake.callsTo("closePosition")).toHaveLength(0);
    expect(fake.positions).toHaveLength(1);
  });

  it("a failed NFT close after a landed decrease surfaces the partial-close state", async () => {
    const fake = seededFake({ failClosePosition: true });
    const adapter = makeAdapter(fake);
    await expect(adapter.closePosition(CLOSE_REQUEST)).rejects.toThrow(
      /decrease landed .* but the NFT close failed.*zero liquidity/s,
    );
    expect(fake.callsTo("decreaseLiquidity")).toHaveLength(1);
    expect(fake.positions[0]?.liquidityAtomic).toBe("0");
  });

  it("zero-liquidity close with owed fees sweeps them before burning the NFT", async () => {
    const fake = createFakeRaydiumClmmPort();
    fake.positions.push(seedRawPosition({ liquidityAtomic: "0" }));
    const beforeX = fake.tokenAtomic.get(FAKE_MINT_A) ?? 0n;
    const beforeY = fake.tokenAtomic.get(FAKE_MINT_B) ?? 0n;
    const adapter = makeAdapter(fake);
    const result = await adapter.closePosition(CLOSE_REQUEST);
    const decreases = fake.callsTo("decreaseLiquidity");
    expect(decreases).toHaveLength(1);
    expect(decreases[0]?.input).toMatchObject({
      liquidityAtomic: "0",
      amountMinAAtomic: "0",
      amountMinBAtomic: "0",
    });
    const methods = fake.calls.map((c) => c.method);
    expect(methods.indexOf("decreaseLiquidity")).toBeLessThan(methods.indexOf("closePosition"));
    expect(result.txSignatures).toHaveLength(2);
    expect(result.withdrawnXAtomic).toBe("100000000");
    expect(result.withdrawnYAtomic).toBe("2000000");
    expect(result.grossWithdrawnUsd).toBeCloseTo(12);
    expect((fake.tokenAtomic.get(FAKE_MINT_A) ?? 0n) - beforeX).toBe(100000000n);
    expect((fake.tokenAtomic.get(FAKE_MINT_B) ?? 0n) - beforeY).toBe(2000000n);
    expect(fake.positions).toHaveLength(0);
  });

  it("zero-liquidity close with owed rewards sweeps before burning; nothing owed burns only", async () => {
    const rewardsOnly = createFakeRaydiumClmmPort();
    rewardsOnly.positions.push(
      seedRawPosition({
        liquidityAtomic: "0",
        tokenFeeOwedAAtomic: "0",
        tokenFeeOwedBAtomic: "0",
        rewardOwed: [{ mint: FAKE_MINT_B, amountAtomic: "1000000" }],
      }),
    );
    const rewarded = await makeAdapter(rewardsOnly).closePosition(CLOSE_REQUEST);
    expect(rewardsOnly.callsTo("decreaseLiquidity")).toHaveLength(1);
    expect(rewardsOnly.callsTo("decreaseLiquidity")[0]?.input).toMatchObject({
      liquidityAtomic: "0",
    });
    expect(rewarded.txSignatures).toHaveLength(2);
    expect(rewarded.sweptRewards).toHaveLength(1);
    expect(rewardsOnly.positions).toHaveLength(0);

    const empty = createFakeRaydiumClmmPort();
    empty.positions.push(
      seedRawPosition({
        liquidityAtomic: "0",
        tokenFeeOwedAAtomic: "0",
        tokenFeeOwedBAtomic: "0",
      }),
    );
    const burnOnly = await makeAdapter(empty).closePosition(CLOSE_REQUEST);
    expect(empty.callsTo("decreaseLiquidity")).toHaveLength(0);
    expect(burnOnly.txSignatures).toHaveLength(1);
    expect(burnOnly.withdrawnXAtomic).toBe("0");
    expect(burnOnly.withdrawnYAtomic).toBe("0");
    expect(burnOnly.grossWithdrawnUsd).toBeCloseTo(0);
    expect(empty.positions).toHaveLength(0);
  });
});

describe("venue execution helpers + capability honesty", () => {
  it("Raydium CLMM has no atomic rebalance: method absent, guard denies", () => {
    const adapter = makeAdapter(seededFake());
    expect(adapter.rebalancePosition).toBeUndefined();
    expect(raydiumClmmCanRebalance()).toBe(false);
    expect(canRebalancePosition("raydium-clmm").allowed).toBe(false);
  });

  it("priceWithdrawnUsd is both-legs-or-NULL (fuzz over prices and amounts)", async () => {
    await fc.assert(
      fc.property(
        fc.bigInt({ min: 0n, max: 10n ** 12n }),
        fc.bigInt({ min: 0n, max: 10n ** 12n }),
        fc.integer({ min: 0, max: 18 }),
        fc.integer({ min: 0, max: 18 }),
        fc.option(fc.double({ min: 0.001, max: 1000, noNaN: true }), { nil: null }),
        fc.option(fc.double({ min: 0.001, max: 1000, noNaN: true }), { nil: null }),
        (xAtomic, yAtomic, decimalsX, decimalsY, priceXUsd, priceYUsd) => {
          const result = priceWithdrawnUsd({
            amountXAtomic: xAtomic.toString(),
            amountYAtomic: yAtomic.toString(),
            decimalsX,
            decimalsY,
            priceXUsd,
            priceYUsd,
          });
          return (priceXUsd === null || priceYUsd === null) === (result === null);
        },
      ),
    );
  });

  it("composeDirectLegProceedsUsd nulls on any unpriceable component (fuzz)", async () => {
    await fc.assert(
      fc.property(
        fc.option(fc.double({ min: -10, max: 1000, noNaN: true }), { nil: null }),
        fc.array(fc.option(fc.double({ min: 0, max: 1000, noNaN: true }), { nil: null }), {
          maxLength: 4,
        }),
        (solDeltaUsd, legs) => {
          const result = composeDirectLegProceedsUsd(solDeltaUsd, legs);
          const anyNull = solDeltaUsd === null || legs.some((leg) => leg === null);
          if (anyNull) return result === null;
          const expected =
            (solDeltaUsd ?? 0) + legs.reduce<number>((sum, leg) => sum + (leg ?? 0), 0);
          return result !== null && Math.abs(result - expected) < 1e-9;
        },
      ),
    );
  });

  it("netWithdrawnAfterOverheadUsd and computeVenueRealizedUsd follow both-legs-or-NULL", () => {
    expect(netWithdrawnAfterOverheadUsd(null, 5)).toBeNull();
    expect(netWithdrawnAfterOverheadUsd(100, null)).toBeNull();
    expect(netWithdrawnAfterOverheadUsd(100, 0)).toBeNull();
    expect(netWithdrawnAfterOverheadUsd(50, 100)).toBeNull();
    expect(netWithdrawnAfterOverheadUsd(100, 30)).toBeCloseTo(70);
    expect(
      computeVenueRealizedUsd({
        withdrawnNetUsd: null,
        priorFeesUsd: 5,
        depositedUsd: 100,
      }),
    ).toBeNull();
    expect(
      computeVenueRealizedUsd({
        withdrawnNetUsd: 70,
        priorFeesUsd: 5,
        priorRewardsUsd: 2,
        depositedUsd: 100,
        closeCostsUsd: 3,
      }),
    ).toBeCloseTo(-26);
  });

  it("measureEntryOverheadUsd mirrors DLMM semantics", () => {
    const base = {
      solSpentLamports: 5_000_000n,
      tokenXSpentAtomic: 1_000_000_000n,
      tokenYSpentAtomic: 50_000_000n,
      depositXAtomic: "1000000000",
      depositYAtomic: "50000000",
      decimalsX: 9,
      decimalsY: 6,
      priceXUsd: 100,
      priceYUsd: 1,
      solPriceUsd: 100,
    };
    // Spent exactly the deposit + 0.005 SOL fee ($0.50).
    expect(measureEntryOverheadUsd(base)).toBeCloseTo(0.5);
    // Non-positive gap on a positive deposit is unmeasurable, never 0.
    expect(measureEntryOverheadUsd({ ...base, solSpentLamports: 0n })).toBeNull();
    // Unpriced SOL leg with SOL spent → null.
    expect(measureEntryOverheadUsd({ ...base, solPriceUsd: null })).toBeNull();
    // Unmeasured snapshot → null.
    expect(measureEntryOverheadUsd({ ...base, solSpentLamports: null })).toBeNull();
  });

  it("cappedOtherAmountMaxAtomic bounds and validation", async () => {
    expect(cappedOtherAmountMaxAtomic("50000000", 100)).toBe("50500000");
    expect(cappedOtherAmountMaxAtomic("0", 100)).toBe("0");
    expect(cappedOtherAmountMaxAtomic("1", 1)).toBe("2");
    expect(() => cappedOtherAmountMaxAtomic("10", 0)).toThrow(/slippageBps/);
    expect(() => cappedOtherAmountMaxAtomic("10", 1001)).toThrow(/slippageBps/);
    expect(() => cappedOtherAmountMaxAtomic("x", 10)).toThrow(/atomic/);
    await fc.assert(
      fc.property(
        fc.bigInt({ min: 0n, max: 10n ** 15n }),
        fc.integer({ min: 1, max: 1000 }),
        (other, bps) => {
          const capped = BigInt(cappedOtherAmountMaxAtomic(other.toString(), bps));
          return capped >= other && capped * 10_000n <= other * BigInt(10_000 + bps) + 9_999n;
        },
      ),
    );
  });
});
