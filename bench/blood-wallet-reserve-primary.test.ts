/**
 * Phase 4 batch 11 — wallet-reserve Blood-primary wiring.
 *
 * The wallet-reserve family always dispatches through the persistent Blood
 * worker regardless of `PRISM_BLOOD_KERNEL_WORKER` / `PRISM_BLOOD_KERNEL_SHADOW`.
 * These tests pin the primary dispatch (flags off), the kernel verdicts
 * against the frozen replay oracle, and every fail-closed failure policy.
 */
import { chmodSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  BloodKernelWorker,
  createBloodKernelWorker,
  type BloodKernelBatchItem,
  type BloodKernelBatchOutcome,
} from "../engine/blood-kernels-worker.js";
import {
  estimateEntrySolLamportsKernel,
  evaluatePerPoolAllocationKernel,
  prepareProposalWalletReserveKernel,
  resolveRiskWalletReserveKernel,
  WALLET_RESERVE_FAIL_CLOSED_ALLOCATION,
  WALLET_RESERVE_FAIL_CLOSED_DECISIONS,
  WALLET_RESERVE_FAIL_CLOSED_LAMPORTS,
} from "../engine/blood-policy-kernels.js";
import {
  replayEstimateEntrySolLamports,
  replayPortfolioDrawdownExceeded,
  replayWithinAllocationCap,
} from "../scripts/blood/oracle-replay-wallet-reserve.js";

const SHIM = fileURLToPath(new URL("./fixtures/blood-ta-enter-shim.ts", import.meta.url));

class ScriptedWorker extends BloodKernelWorker {
  readonly calls: Array<ReadonlyArray<BloodKernelBatchItem>> = [];
  constructor(
    private readonly responder: (
      items: readonly BloodKernelBatchItem[],
    ) => BloodKernelBatchOutcome[],
  ) {
    super({ binary: null });
  }
  override requestBatch(
    items: readonly BloodKernelBatchItem[],
  ): Promise<BloodKernelBatchOutcome[]> {
    this.calls.push([...items]);
    return Promise.resolve(this.responder(items));
  }
}

const RISK_INPUT = {
  portfolioValueUsd: 1_000,
  recentPnlUsd: -150,
  maxDrawdownPct: 0.1,
  positionSizeUsd: 200,
  maxAllocationPct: 0.1,
  existingExposureUsd: 0,
};

const ALLOCATION_INPUT = {
  proposedDepositUsd: 50,
  portfolioValueUsd: 1_000,
  openPositions: [{ poolAddress: "pool-a", currentValueUsd: 10, id: "p1" }],
  maxPerPoolAllocationPct: 0.1,
  maxOpenPositions: 3,
  poolAddress: "pool-a",
  maxPositionsPerPool: 2,
};

const ENTRY_INPUT = {
  positionSizeUsd: 25,
  solPriceUsd: 100,
  poolHasSolLeg: true,
  solFunded: true,
  minEntryLamports: 180_000_000n,
  wrapBufferLamports: 50_000_000n,
};

describe("wallet-reserve Blood-primary dispatch", () => {
  it("dispatches with both opt-in flags off and matches the frozen replay oracle", async () => {
    chmodSync(SHIM, 0o755);
    const worker = createBloodKernelWorker({ binary: SHIM });
    try {
      const decisions = await resolveRiskWalletReserveKernel(RISK_INPUT, { worker, env: {} });
      expect(decisions).toEqual({
        drawdownExceeded: replayPortfolioDrawdownExceeded(
          RISK_INPUT.portfolioValueUsd,
          RISK_INPUT.recentPnlUsd,
          RISK_INPUT.maxDrawdownPct,
        ),
        withinAllocationCap: replayWithinAllocationCap(
          RISK_INPUT.positionSizeUsd,
          RISK_INPUT.portfolioValueUsd,
          RISK_INPUT.maxAllocationPct,
          RISK_INPUT.existingExposureUsd,
        ),
        allocationHeadroomUsd: 100,
      });
      const allocation = await evaluatePerPoolAllocationKernel(ALLOCATION_INPUT, {
        worker,
        env: {},
      });
      expect(allocation).toEqual({
        approved: true,
        reason: "Within per-pool allocation cap",
        adjustedDepositUsd: 50,
      });
      const lamports = await estimateEntrySolLamportsKernel(ENTRY_INPUT, { worker, env: {} });
      expect(lamports).toBe(replayEstimateEntrySolLamports(ENTRY_INPUT));
    } finally {
      worker.close();
    }
  });

  it("fails closed for every gate when the worker is unavailable", async () => {
    const worker = new BloodKernelWorker({ binary: null });
    expect(await resolveRiskWalletReserveKernel(RISK_INPUT, { worker })).toEqual(
      WALLET_RESERVE_FAIL_CLOSED_DECISIONS,
    );
    expect(await evaluatePerPoolAllocationKernel(ALLOCATION_INPUT, { worker })).toEqual(
      WALLET_RESERVE_FAIL_CLOSED_ALLOCATION,
    );
    expect(await estimateEntrySolLamportsKernel(ENTRY_INPUT, { worker })).toBe(
      WALLET_RESERVE_FAIL_CLOSED_LAMPORTS,
    );
  });

  it("fails closed on a malformed kernel response", async () => {
    const worker = new ScriptedWorker((items) =>
      items.map((item) => ({ family: item.family, ok: true, result: "not-json" })),
    );
    expect(await resolveRiskWalletReserveKernel(RISK_INPUT, { worker })).toEqual(
      WALLET_RESERVE_FAIL_CLOSED_DECISIONS,
    );
    expect(await evaluatePerPoolAllocationKernel(ALLOCATION_INPUT, { worker })).toEqual(
      WALLET_RESERVE_FAIL_CLOSED_ALLOCATION,
    );
    expect(await estimateEntrySolLamportsKernel(ENTRY_INPUT, { worker })).toBe(
      WALLET_RESERVE_FAIL_CLOSED_LAMPORTS,
    );
    expect(worker.calls.length).toBeGreaterThan(0);
  });

  it("fails closed for agent-proposal caps when the kernel is unavailable", async () => {
    const worker = new BloodKernelWorker({ binary: null });
    const decisions = await prepareProposalWalletReserveKernel(
      {
        portfolioValueUsd: 1_000,
        agentProposalMaxPositionSizePct: 0.2,
        maxPerPoolAllocationPct: 0.1,
        proposedDepositUsd: 50,
        action: "ENTER",
        poolAddress: "pool-a",
        openPositions: [{ id: "p1", poolAddress: "pool-a", currentValueUsd: 10 }],
        maxOpenPositions: 3,
        maxPositionsPerPool: 2,
      },
      { worker },
    );
    expect(decisions).toEqual({ agentMaxSizeUsd: 0, perPoolCapUsd: 0, unavailable: true });
  });

  it("decodes agent-proposal caps and allocation through the kernel", async () => {
    chmodSync(SHIM, 0o755);
    const worker = createBloodKernelWorker({ binary: SHIM });
    try {
      const decisions = await prepareProposalWalletReserveKernel(
        {
          portfolioValueUsd: 1_000,
          agentProposalMaxPositionSizePct: 0.2,
          maxPerPoolAllocationPct: 0.1,
          proposedDepositUsd: 50,
          action: "ENTER",
          poolAddress: "pool-a",
          openPositions: [{ id: "p1", poolAddress: "pool-a", currentValueUsd: 10 }],
          maxOpenPositions: 3,
          maxPositionsPerPool: 2,
        },
        { worker, env: {} },
      );
      expect(decisions?.agentMaxSizeUsd).toBe(200);
      expect(decisions?.perPoolCapUsd).toBe(100);
      expect(decisions?.allocation?.approved).toBe(true);
      expect(decisions?.allocation?.adjustedDepositUsd).toBe(50);
    } finally {
      worker.close();
    }
  });
});
