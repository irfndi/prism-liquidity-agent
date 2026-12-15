/**
 * End-to-end lifecycle proof for the Raydium CLMM live adapter seam:
 * drives the REAL adapter against the deterministic fake SDK port through
 * enter → read/mark → increase → collect → close, then re-derives the
 * realized identity from the recorded transcript artifact. No network, no
 * wallet key, no signing. Also proves the default-off gate refuses the
 * whole lifecycle before any port call.
 */
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";
import {
  createRaydiumClmmLiveAdapter,
  raydiumLiveGateFromConfig,
  type RaydiumClmmLiveDeps,
} from "../engine/raydium-clmm-live.js";
import type { VenueLiveGateInput } from "../engine/venue-execution.js";
import {
  FAKE_MINT_A,
  FAKE_MINT_B,
  FAKE_OWNER,
  FAKE_POOL_ID,
  createFakeRaydiumClmmPort,
} from "./raydium-clmm-fake.js";

const ARTIFACT_DIR = "bench/tmp-raydium-live";
const ARTIFACT_PATH = `${ARTIFACT_DIR}/transcript.json`;
const LIVE_GATE: VenueLiveGateInput = {
  enabled: true,
  paperTrading: false,
  hasWallet: true,
  executionPortAvailable: true,
};

function makeDeps(port: RaydiumClmmLiveDeps["port"], gate: VenueLiveGateInput) {
  const prices = new Map<string, number>([
    [FAKE_MINT_A, 100],
    [FAKE_MINT_B, 1],
  ]);
  return {
    port,
    gate,
    ownerAddress: FAKE_OWNER,
    priceUsd: async (mint: string) => prices.get(mint) ?? null,
    solPriceUsd: async () => 100,
    stablecoinMints: new Set([FAKE_MINT_B]),
  } satisfies RaydiumClmmLiveDeps;
}

describe("Raydium CLMM live adapter lifecycle E2E", () => {
  it("default-off config refuses the lifecycle before any port call", async () => {
    const fake = createFakeRaydiumClmmPort();
    // Resolved defaults: RAYDIUM_LIVE_ENABLED unset → false.
    const gateResult = raydiumLiveGateFromConfig(
      { paperTrading: true, walletPrivateKey: "" },
      true,
    );
    expect(gateResult.allowed).toBe(false);
    const adapter = createRaydiumClmmLiveAdapter(
      makeDeps(fake.port, {
        enabled: false,
        paperTrading: true,
        hasWallet: false,
        executionPortAvailable: false,
      }),
    );
    await expect(
      adapter.openPosition({
        poolAddress: FAKE_POOL_ID,
        range: { kind: "ticks", lowerTick: -1000, upperTick: 1000 },
        sizeUsd: 150,
        amountXAtomic: "1000000000",
        amountYAtomic: "50000000",
        base: "x",
        slippageBps: 100,
      }),
    ).rejects.toThrow(/refused/);
    expect(fake.calls).toHaveLength(0);
  });

  it("enter → mark → increase → collect → close produces a verifiable transcript", async () => {
    const fake = createFakeRaydiumClmmPort();
    const adapter = createRaydiumClmmLiveAdapter(makeDeps(fake.port, LIVE_GATE));

    const entered = await adapter.openPosition({
      poolAddress: FAKE_POOL_ID,
      range: { kind: "ticks", lowerTick: -1000, upperTick: 1000 },
      sizeUsd: 150,
      amountXAtomic: "1000000000",
      amountYAtomic: "50000000",
      base: "x",
      slippageBps: 100,
    });
    expect(entered.entryOverheadUsd).toBeCloseTo(1.0);

    const refs = await adapter.listWalletPositions();
    expect(refs).toHaveLength(1);
    const valueUsd = await adapter.getPositionValueUsd(entered.reference);
    expect(valueUsd).toBeCloseTo(150);

    const increased = await adapter.increasePosition({
      reference: entered.reference,
      amountXAtomic: "100000000",
      amountYAtomic: "5000000",
      base: "y",
      slippageBps: 50,
    });
    expect(increased.txSignatures).toHaveLength(1);

    const claimed = await adapter.claimFees(entered.reference);
    expect(claimed.txSignatures).toHaveLength(1);
    expect(claimed.feesUsd).toBeCloseTo(12);

    const priorFeesUsd = claimed.feesUsd ?? 0;
    const closed = await adapter.closePosition({
      reference: entered.reference,
      depositedUsd: 150,
      priorFeesUsd,
      priorRewardsUsd: 0,
      closeCostsUsd: 2,
      entryOverheadUsd: entered.entryOverheadUsd,
    });
    expect(closed.txSignatures).toHaveLength(2);
    // Fees were already swept by the collect step, so the close withdraws
    // principal only: $150 gross, $149 net of the $1 measured overhead.
    expect(closed.grossWithdrawnUsd).toBeCloseTo(150);
    expect(closed.withdrawnUsd).toBeCloseTo(149);
    // Realized identity: net withdrawal + prior claimed fees − basis − costs.
    expect(closed.realizedPnlUsd).toBeCloseTo(149 + 12 - 150 - 2);
    expect(closed.directLegProceedsUsd).toBeCloseTo(50.1);
    expect(fake.positions).toHaveLength(0);

    const transcript = {
      venue: "raydium-clmm",
      portMethods: fake.calls.map((c) => c.method),
      entered: {
        reference: entered.reference,
        entryOverheadUsd: entered.entryOverheadUsd,
        txSignatures: entered.txSignatures,
      },
      markUsd: valueUsd,
      claimedFeesUsd: claimed.feesUsd,
      closed: {
        txSignatures: closed.txSignatures,
        tokenXMint: closed.tokenXMint,
        tokenYMint: closed.tokenYMint,
        withdrawnXAtomic: closed.withdrawnXAtomic,
        withdrawnYAtomic: closed.withdrawnYAtomic,
        grossWithdrawnUsd: closed.grossWithdrawnUsd,
        withdrawnUsd: closed.withdrawnUsd,
        directLegProceedsUsd: closed.directLegProceedsUsd,
        realizedPnlUsd: closed.realizedPnlUsd,
      },
      identityCheck: {
        expectedRealizedUsd: (closed.withdrawnUsd ?? Number.NaN) + priorFeesUsd - 150 - 2,
        matches:
          closed.realizedPnlUsd !== null &&
          Math.abs(closed.realizedPnlUsd - ((closed.withdrawnUsd ?? 0) + priorFeesUsd - 150 - 2)) <
            1e-9,
      },
    };
    await mkdir(ARTIFACT_DIR, { recursive: true });
    await writeFile(ARTIFACT_PATH, `${JSON.stringify(transcript, null, 2)}\n`, "utf8");
    const persisted: unknown = JSON.parse(await readFile(ARTIFACT_PATH, "utf8"));
    expect(persisted).toMatchObject({
      venue: "raydium-clmm",
      identityCheck: { matches: true },
      closed: { tokenYMint: FAKE_MINT_B },
    });
    // SAFETY: the artifact was written by this test from a typed transcript
    // object and round-tripped through JSON immediately above.
    const methods = (persisted as { portMethods: string[] }).portMethods;
    expect(methods.indexOf("openPositionFromBase")).toBeLessThan(
      methods.indexOf("increasePositionFromBase"),
    );
    expect(methods.indexOf("increasePositionFromBase")).toBeLessThan(
      methods.lastIndexOf("decreaseLiquidity"),
    );
    expect(methods.lastIndexOf("decreaseLiquidity")).toBeLessThan(
      methods.lastIndexOf("closePosition"),
    );
    await rm(ARTIFACT_DIR, { recursive: true, force: true });
  });
});
