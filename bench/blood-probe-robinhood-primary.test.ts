import { join } from "node:path";
import { tmpdir } from "node:os";
import { describe, expect, it } from "vitest";
import {
  evaluateSettlementProbePlanKernel,
  feeConversionProbeChunks,
} from "../engine/blood-probe-kernels.js";
import {
  evaluateRobinhoodDescriptorKernel,
  evaluateRobinhoodFeeKernel,
  evaluateRobinhoodSessionKernel,
  evaluateRobinhoodStockKernel,
  robinhoodDescriptorGuardKernel,
  robinhoodTokenTransferAllowedKernel,
} from "../engine/blood-robinhood-kernels.js";

const FLAGS_OFF_ENV = {
  ...process.env,
  PRISM_BLOOD_KERNEL_WORKER: undefined,
  PRISM_BLOOD_KERNEL_SHADOW: undefined,
};

const MISSING_BIN_ENV = {
  ...process.env,
  PRISM_BLOOD_BIN: join(tmpdir(), "definitely-missing-probe-robinhood-bin"),
};

describe("probe Blood primary", () => {
  it("dispatches the settlement ladder with both flags off", async () => {
    const plan = await evaluateSettlementProbePlanKernel(1_000n, { env: FLAGS_OFF_ENV });
    expect(plan).toEqual([
      { chunkAtomic: 500n, remainderAtomic: 500n },
      { chunkAtomic: 250n, remainderAtomic: 750n },
      { chunkAtomic: 125n, remainderAtomic: 875n },
    ]);
    expect(await evaluateSettlementProbePlanKernel(1n, { env: FLAGS_OFF_ENV })).toEqual([]);
    expect(await feeConversionProbeChunks(100n, { env: FLAGS_OFF_ENV })).toEqual([100n, 50n, 25n]);
    expect(await feeConversionProbeChunks(3n, { env: FLAGS_OFF_ENV })).toEqual([3n, 1n]);
  });

  it("fails closed when the kernel is unavailable or the amount is out of grid", async () => {
    expect(await evaluateSettlementProbePlanKernel(1_000n, { env: MISSING_BIN_ENV })).toBeNull();
    expect(await feeConversionProbeChunks(100n, { env: MISSING_BIN_ENV })).toEqual([]);
    expect(
      await evaluateSettlementProbePlanKernel(BigInt(Number.MAX_SAFE_INTEGER) + 1n, {
        env: FLAGS_OFF_ENV,
      }),
    ).toBeNull();
  });
});

describe("robinhood families Blood primary", () => {
  it("dispatches fee, stock, session, descriptor and permission kernels with flags off", async () => {
    const fee = await evaluateRobinhoodFeeKernel(
      {
        baseFeePerGas: 10_000_000_000n,
        maxPriorityFeePerGas: 2_000_000_000n,
        maxFeePerGas: 30_000_000_000n,
        gasLimit: 210_000,
        feeBudgetWei: 10_000_000_000_000_000n,
      },
      { env: FLAGS_OFF_ENV },
    );
    expect(fee).toEqual({
      feeCapOk: true,
      effectivePriorityFee: 2_000_000_000n,
      budgetOk: true,
    });

    const stock = await evaluateRobinhoodStockKernel(
      {
        amountBaseUnits: 12_345_678_901_234_567_890n,
        lotSizeBaseUnits: 10n ** 16n,
        decimals: 18,
        wholeUnits: 12,
      },
      { env: FLAGS_OFF_ENV },
    );
    expect(stock).toEqual({
      decimalsOk: true,
      wholeBaseUnits: 12_000_000_000_000_000_000n,
      lots: 1234n,
      remainder: 5_678_901_234_567_890n,
      orderBaseUnits: 12_340_000_000_000_000_000n,
    });

    const session = await evaluateRobinhoodSessionKernel(
      {
        nowUtcSecs: 1_798_468_200,
        openUtcSecs: 1_798_468_200,
        closeUtcSecs: 1_798_491_600,
        venueAlwaysOpen: false,
      },
      { env: FLAGS_OFF_ENV },
    );
    expect(session).toEqual({ weekday: 0, windowOpen: true, sessionOpen: true });

    const descriptor = await evaluateRobinhoodDescriptorKernel(
      {
        network: "mainnet",
        eip155ChainId: 4663,
        nativeAssetDecimals: 18,
        stockTokenDecimals: 18,
      },
      { env: FLAGS_OFF_ENV },
    );
    expect(descriptor).toEqual({ chainIdOk: true, descriptorOk: true });

    expect(
      await robinhoodTokenTransferAllowedKernel(
        {
          known: true,
          paused: false,
          frozen: false,
          blacklisted: false,
          whitelistRequired: true,
          whitelisted: false,
          transferAgentBlocked: false,
          jurisdictionBlocked: false,
        },
        { env: FLAGS_OFF_ENV },
      ),
    ).toBe(false);
    expect(
      await robinhoodTokenTransferAllowedKernel(
        {
          known: true,
          paused: false,
          frozen: false,
          blacklisted: false,
          whitelistRequired: true,
          whitelisted: true,
          transferAgentBlocked: false,
          jurisdictionBlocked: false,
        },
        { env: FLAGS_OFF_ENV },
      ),
    ).toBe(true);
  });

  it("fails closed when the kernel is unavailable or inputs are out of domain", async () => {
    expect(
      await evaluateRobinhoodFeeKernel(
        {
          baseFeePerGas: 10n,
          maxPriorityFeePerGas: 1n,
          maxFeePerGas: 20n,
          gasLimit: 21_000,
          feeBudgetWei: 1_000_000n,
        },
        { env: MISSING_BIN_ENV },
      ),
    ).toBeNull();
    expect(
      await evaluateRobinhoodFeeKernel(
        {
          baseFeePerGas: -1n,
          maxPriorityFeePerGas: 1n,
          maxFeePerGas: 20n,
          gasLimit: 21_000,
          feeBudgetWei: 1_000_000n,
        },
        { env: FLAGS_OFF_ENV },
      ),
    ).toBeNull();
    expect(
      await robinhoodDescriptorGuardKernel(
        {
          network: "mainnet",
          eip155ChainId: 4663,
          nativeAssetDecimals: 18,
          stockTokenDecimals: 18,
        },
        { env: MISSING_BIN_ENV },
      ),
    ).toBe(false);
    expect(
      await robinhoodTokenTransferAllowedKernel(
        {
          known: true,
          paused: false,
          frozen: false,
          blacklisted: false,
          whitelistRequired: false,
          whitelisted: false,
          transferAgentBlocked: false,
          jurisdictionBlocked: false,
        },
        { env: MISSING_BIN_ENV },
      ),
    ).toBe(false);
  });
});
