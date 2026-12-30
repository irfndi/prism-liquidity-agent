// oxlint-disable anti-slop/require-safety-comment-for-type-assertion, anti-slop/no-known-value-widening, anti-slop/no-chained-type-assertions -- test fixture tables and minimal position shapes.
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { ExtensionType } from "@solana/spl-token";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  BLOOD_KERNEL_SHADOW_FLAG,
  BLOOD_KERNEL_WORKER_FLAG,
  BloodKernelWorker,
  bloodKernelShadowStats,
  createBloodKernelWorker,
  resetBloodKernelShadowStats,
  type BloodKernelBatchItem,
  type BloodKernelBatchOutcome,
} from "../engine/blood-kernels-worker.js";
import {
  authorizeCompanionCommandKernel,
  clampedPriorityFeeKernel,
  driftGateRejectedKernel,
  estimateEntrySolLamportsKernel,
  evaluatePerPoolAllocationKernel,
  laneCapAllowsKernel,
  paperFeeAccrualAllowedKernel,
  rebalanceDirectionOkKernel,
  resolveRiskWalletReserveKernel,
  screenToken2022MintsKernel,
  shouldHoldForSupervisedApprovalKernel,
  versionPolicyBlocksActionKernel,
  WALLET_RESERVE_FAIL_CLOSED_ALLOCATION,
  WALLET_RESERVE_FAIL_CLOSED_DECISIONS,
  WALLET_RESERVE_FAIL_CLOSED_LAMPORTS,
} from "../engine/blood-policy-kernels.js";
import { buildSystemOneReportKernel } from "../engine/systemone-report-kernel.js";
import type { CompanionCommandRequest } from "../engine/companion-guard.js";
import { authorizeCompanionCommand } from "../scripts/blood/oracle-companion-guard.js";
import {
  replayAllocationHeadroomUsd as allocationHeadroomUsd,
  replayEstimateEntrySolLamports as estimateEntrySolLamports,
  replayEvaluatePerPoolAllocation as evaluatePerPoolAllocation,
  replayPortfolioDrawdownExceeded as portfolioDrawdownExceeded,
  replayWithinAllocationCap as withinAllocationCap,
} from "../scripts/blood/oracle-replay-wallet-reserve.js";
import {
  buildSystemOneReport,
  type SystemOneReportVerdictRow,
} from "../engine/systemone-report.js";
import {
  TOKEN2022_OWNER,
  frozenToken2022EntryRejects,
  token2022BytesFor,
} from "../scripts/blood/token2022-projection.js";
import { z } from "zod";
import type { JsonValue } from "../engine/types.js";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const PACKAGE_DIR = join(ROOT, "native/blood");
const WORKER_ENV = { [BLOOD_KERNEL_WORKER_FLAG]: "1" };
const SHADOW_ENV = { [BLOOD_KERNEL_SHADOW_FLAG]: "1" };

class RecordingWorker extends BloodKernelWorker {
  readonly calls: Array<ReadonlyArray<BloodKernelBatchItem>> = [];
  response: ((items: ReadonlyArray<BloodKernelBatchItem>) => BloodKernelBatchOutcome[]) | null =
    null;
  constructor() {
    super({ binary: null });
  }
  override requestBatch(
    items: readonly BloodKernelBatchItem[],
  ): Promise<BloodKernelBatchOutcome[]> {
    this.calls.push([...items]);
    if (this.response !== null) return Promise.resolve(this.response(items));
    return Promise.reject(new Error("simulated worker failure"));
  }
}

class FailingWorker extends BloodKernelWorker {
  override requestBatch(): Promise<BloodKernelBatchOutcome[]> {
    return Promise.reject(new Error("simulated worker failure"));
  }
}

class CombinedPrimaryWorker extends BloodKernelWorker {
  readonly batches: Array<ReadonlyArray<BloodKernelBatchItem>> = [];
  readonly singles: Array<{ family: string; args: JsonValue }> = [];
  batchResponse:
    | ((items: ReadonlyArray<BloodKernelBatchItem>) => BloodKernelBatchOutcome[])
    | null = null;
  singleResponse: ((family: string, args: JsonValue) => string) | null = null;
  constructor() {
    super({ binary: null });
  }
  override requestBatch(
    items: readonly BloodKernelBatchItem[],
  ): Promise<BloodKernelBatchOutcome[]> {
    this.batches.push([...items]);
    if (this.batchResponse !== null) return Promise.resolve(this.batchResponse(items));
    return Promise.reject(new Error("simulated worker failure"));
  }
  override request(family: string, args: JsonValue): Promise<string> {
    this.singles.push({ family, args });
    if (this.singleResponse !== null) return Promise.resolve(this.singleResponse(family, args));
    return Promise.reject(new Error("simulated worker failure"));
  }
}

const COMPANION_REQUESTS: ReadonlyArray<CompanionCommandRequest> = [
  {
    chatId: "42",
    allowlistedChatIds: ["42"],
    command: "status",
    mutationsEnabled: false,
    nowMs: 1_000_000,
  },
  {
    chatId: "42",
    allowlistedChatIds: ["42"],
    command: "config-set",
    configKey: "WALLET_PRIVATE_KEY",
    mutationsEnabled: true,
    nowMs: 1_000_000,
  },
  {
    chatId: "42",
    allowlistedChatIds: ["42"],
    command: "approve",
    mutationsEnabled: true,
    confirmed: true,
    nowMs: 1_000_000,
    expiresAtMs: 999_999,
    ttlMs: 10_000,
  },
  {
    chatId: "7",
    allowlistedChatIds: ["42"],
    command: "status",
    mutationsEnabled: false,
    nowMs: 1_000_000,
  },
];

const TOKEN2022_CASES: ReadonlyArray<{
  readonly name: string;
  readonly entries: ReadonlyArray<{ readonly kind: number; readonly config_unsafe: boolean }>;
  readonly allowTransferFee: boolean;
}> = [
  {
    name: "transfer-fee-unsafe-blocked",
    entries: [{ kind: ExtensionType.TransferFeeConfig, config_unsafe: true }],
    allowTransferFee: false,
  },
  {
    name: "transfer-fee-allowed",
    entries: [{ kind: ExtensionType.TransferFeeConfig, config_unsafe: true }],
    allowTransferFee: true,
  },
  {
    name: "non-transferable",
    entries: [{ kind: ExtensionType.NonTransferable, config_unsafe: false }],
    allowTransferFee: false,
  },
  {
    name: "metadata-pointer-safe",
    entries: [{ kind: ExtensionType.MetadataPointer, config_unsafe: false }],
    allowTransferFee: false,
  },
];

function token2022Input(testCase: (typeof TOKEN2022_CASES)[number]) {
  return {
    owner: TOKEN2022_OWNER,
    data: token2022BytesFor(testCase.entries, null),
    options: { allowTransferFeeTokens: testCase.allowTransferFee },
  };
}

function tsRiskDecisions(input: {
  portfolioValueUsd: number;
  recentPnlUsd: number;
  maxDrawdownPct: number;
  positionSizeUsd: number;
  maxAllocationPct: number;
  existingExposureUsd: number;
}) {
  return {
    drawdownExceeded: portfolioDrawdownExceeded(
      input.portfolioValueUsd,
      input.recentPnlUsd,
      input.maxDrawdownPct,
    ),
    withinAllocationCap: withinAllocationCap(
      input.positionSizeUsd,
      input.portfolioValueUsd,
      input.maxAllocationPct,
      input.existingExposureUsd,
    ),
    allocationHeadroomUsd: allocationHeadroomUsd(
      input.portfolioValueUsd,
      input.maxAllocationPct,
      input.existingExposureUsd,
    ),
  };
}

const RISK_INPUTS = [
  {
    portfolioValueUsd: 1000,
    recentPnlUsd: -150,
    maxDrawdownPct: 0.1,
    positionSizeUsd: 200,
    maxAllocationPct: 0.1,
    existingExposureUsd: 0,
  },
  {
    portfolioValueUsd: 500,
    recentPnlUsd: -10,
    maxDrawdownPct: 0.1,
    positionSizeUsd: 20,
    maxAllocationPct: 0.1,
    existingExposureUsd: 15,
  },
  {
    portfolioValueUsd: 1000,
    recentPnlUsd: 150,
    maxDrawdownPct: 0.1,
    positionSizeUsd: 200,
    maxAllocationPct: 0.1,
    existingExposureUsd: 0,
  },
  {
    portfolioValueUsd: 1000,
    recentPnlUsd: -10,
    maxDrawdownPct: 0.1,
    positionSizeUsd: 100.0001,
    maxAllocationPct: 0.10000049,
    existingExposureUsd: 0,
  },
  {
    portfolioValueUsd: 1000.0000096,
    recentPnlUsd: -10,
    maxDrawdownPct: 0.1,
    positionSizeUsd: 200,
    maxAllocationPct: 0.1,
    existingExposureUsd: 0,
  },
];

const PER_POOL_INPUTS = [
  {
    proposedDepositUsd: 50,
    portfolioValueUsd: 1000,
    openPositions: [{ poolAddress: "pool-a", currentValueUsd: 10 }],
    maxPerPoolAllocationPct: 0.1,
    maxOpenPositions: 3,
    poolAddress: "pool-a",
    maxPositionsPerPool: 2,
  },
  {
    proposedDepositUsd: 200,
    portfolioValueUsd: 1000,
    openPositions: [{ poolAddress: "pool-a", currentValueUsd: 80 }],
    maxPerPoolAllocationPct: 0.1,
    maxOpenPositions: 3,
    poolAddress: "pool-a",
    maxPositionsPerPool: 2,
  },
];

const SOL_INPUTS = [
  {
    positionSizeUsd: 25,
    solPriceUsd: 100,
    poolHasSolLeg: true,
    solFunded: true,
    minEntryLamports: 180_000_000n,
    wrapBufferLamports: 50_000_000n,
  },
  {
    positionSizeUsd: 12.5,
    solPriceUsd: 55.25,
    poolHasSolLeg: false,
    solFunded: false,
  },
];

const TX_PRIORITY_INPUTS = [
  { computeUnitLimit: 200_000, microLamports: 50_000, maxFeeLamports: 100_000 },
  { computeUnitLimit: 1_400_000, microLamports: 120_000, maxFeeLamports: 100_000 },
  {
    computeUnitLimit: 300_000,
    microLamports: 1_000,
    exitMicroLamports: 80_000,
    maxFeeLamports: 50_000,
    isExit: true,
  },
];

const SYSTEMONE_OPTIONS = {
  days: 7,
  minSamples: 20,
  threshold: 0.35,
  dailyBudgetUsd: 0,
  nowMs: 2_000_000,
} as const;

const VERSION_EVALUATION = { blocksEnter: true } as const;

/** Frozen expectations for the three Blood-primary families (TS twins retired). */
const PRIMARY_EXPECTED = {
  txPriorities: [
    { microLamports: 50_000, lamports: 10_000 },
    { microLamports: 71_428, lamports: 99_999 },
    { microLamports: 80_000, lamports: 24_000 },
  ],
  drifts: [true, false, false, false],
  accruals: [true, false, false, false],
  version: [true, false, false, false],
} as const;

/** Per-gate worker-unavailable failure policies: fee→0, drift→reject, accrual→skip, version→fail-open. */
const PRIMARY_FAILURE_POLICY = {
  txPriorities: [
    { microLamports: 0, lamports: 0 },
    { microLamports: 0, lamports: 0 },
    { microLamports: 0, lamports: 0 },
  ],
  drifts: [true, true, true, true],
  accruals: [false, false, false, false],
  version: [false, false, false, false],
} as const;

async function runAllFamilies(deps: { worker?: BloodKernelWorker; env?: Record<string, string> }) {
  const out = {
    companions: [] as string[],
    risks: [] as unknown[],
    perPool: [] as unknown[],
    solEntries: [] as bigint[],
    txPriorities: [] as Array<{ microLamports: number; lamports: number }>,
    drifts: [] as boolean[],
    accruals: [] as boolean[],
    systemone: null as unknown,
    version: [] as boolean[],
  };
  for (const request of COMPANION_REQUESTS) {
    out.companions.push((await authorizeCompanionCommandKernel(request, deps)).verdict);
  }
  for (const input of RISK_INPUTS) {
    out.risks.push(await resolveRiskWalletReserveKernel(input, deps));
  }
  for (const input of PER_POOL_INPUTS) {
    out.perPool.push(await evaluatePerPoolAllocationKernel(input, deps));
  }
  for (const input of SOL_INPUTS) {
    out.solEntries.push(await estimateEntrySolLamportsKernel(input, deps));
  }
  for (const input of TX_PRIORITY_INPUTS) {
    out.txPriorities.push(await clampedPriorityFeeKernel(input, deps));
  }
  for (const [net, maxNeg] of [
    [-12, -8],
    [-8, -8],
    [-3, -8],
    [4, -8],
  ] as const) {
    out.drifts.push(await driftGateRejectedKernel(net, maxNeg, deps));
  }
  out.accruals.push(
    await paperFeeAccrualAllowedKernel(true, null, "datapi", deps),
    await paperFeeAccrualAllowedKernel(false, null, "datapi", deps),
    await paperFeeAccrualAllowedKernel(true, "onchain", "datapi", deps),
    await paperFeeAccrualAllowedKernel(true, null, "geckoterminal", deps),
  );
  out.systemone = await buildSystemOneReportKernel([], SYSTEMONE_OPTIONS, deps);
  for (const action of ["ENTER", "EXIT", "REBALANCE", "HOLD"]) {
    out.version.push(await versionPolicyBlocksActionKernel(action, VERSION_EVALUATION, deps));
  }
  return out;
}

function expectedFromTs() {
  return {
    companions: COMPANION_REQUESTS.map((request) => authorizeCompanionCommand(request).verdict),
    risks: RISK_INPUTS.map((input) => tsRiskDecisions(input)),
    perPool: PER_POOL_INPUTS.map((input) =>
      evaluatePerPoolAllocation(
        input as unknown as Parameters<typeof evaluatePerPoolAllocation>[0],
      ),
    ),
    solEntries: SOL_INPUTS.map((input) => estimateEntrySolLamports(input)),
    txPriorities: PRIMARY_EXPECTED.txPriorities.map((row) => ({ ...row })),
    drifts: [...PRIMARY_EXPECTED.drifts],
    accruals: [...PRIMARY_EXPECTED.accruals],
    systemone: buildSystemOneReport([], SYSTEMONE_OPTIONS, {
      cohortFloor: 10,
      promotionReady: false,
    }),
    version: [...PRIMARY_EXPECTED.version],
  };
}

function expectedPrimaryFailure() {
  return {
    ...expectedFromTs(),
    companions: COMPANION_REQUESTS.map(() => "unknown-command"),
    risks: RISK_INPUTS.map(() => ({ ...WALLET_RESERVE_FAIL_CLOSED_DECISIONS })),
    perPool: PER_POOL_INPUTS.map(() => ({ ...WALLET_RESERVE_FAIL_CLOSED_ALLOCATION })),
    solEntries: SOL_INPUTS.map(() => WALLET_RESERVE_FAIL_CLOSED_LAMPORTS),
  };
}

interface PrimaryResponderArgs {
  readonly cases?: ReadonlyArray<{
    readonly name: string;
    readonly cu_limit: number;
    readonly max_fee: number;
    readonly requested: number;
  }>;
  readonly drift?: ReadonlyArray<{
    readonly name: string;
    readonly neg: boolean;
    readonly mag: number;
    readonly floor_mag: number;
  }>;
  readonly accrual?: ReadonlyArray<{
    readonly name: string;
    readonly paper: boolean;
    readonly onchain: boolean;
    readonly datapi: boolean;
  }>;
  readonly blocks_action?: ReadonlyArray<{
    readonly name: string;
    readonly action_code: number;
    readonly blocks_enter: boolean;
  }>;
}

function primaryResponder(items: ReadonlyArray<BloodKernelBatchItem>): BloodKernelBatchOutcome[] {
  return items.map((item) => {
    // SAFETY: the test responder decodes the kernel request documents this suite builds.
    const args = item.args as unknown as PrimaryResponderArgs;
    if (item.family === "tx-priority") {
      const rows = (args.cases ?? []).map((c) => {
        const cu = BigInt(c.cu_limit);
        const allowed = cu === 0n ? 0n : (BigInt(c.max_fee) * 1_000_000n) / cu;
        const requested = BigInt(c.requested);
        const micro = cu === 0n ? 0n : requested < allowed ? requested : allowed;
        const lamports = cu === 0n ? 0n : (cu * micro) / 1_000_000n;
        return { name: c.name, micro_lamports: Number(micro), lamports: Number(lamports) };
      });
      return { family: item.family, ok: true, result: JSON.stringify(rows) };
    }
    if (item.family === "strategy-guards") {
      const rows = [
        ...(args.drift ?? []).map((c) => ({
          family: "drift_rejects",
          name: c.name,
          verdict: c.neg && c.floor_mag < c.mag,
        })),
        ...(args.accrual ?? []).map((c) => ({
          family: "accrual_allowed",
          name: c.name,
          verdict: c.paper && !c.onchain && c.datapi,
        })),
      ];
      return { family: item.family, ok: true, result: JSON.stringify(rows) };
    }
    if (item.family === "version-policy") {
      const rows = (args.blocks_action ?? []).map((c) => ({
        family: "blocks_action",
        name: c.name,
        verdict: c.action_code === 1 && c.blocks_enter,
      }));
      return { family: item.family, ok: true, result: JSON.stringify(rows) };
    }
    return {
      family: item.family,
      ok: false,
      error: { code: "unknown_family", message: "unexpected primary family" },
    };
  });
}

function familyCount(): number {
  // 4 companion + 3 risk + 2 per-pool + 2 SOL + 3 tx-priority + 4 drift
  // + 4 accrual + 1 systemone + 4 version = 27.
  return 27;
}

describe("Blood policy / ops / companion kernel wiring", () => {
  it("always dispatches the primary families with both flags off and leaves the rest in-process", async () => {
    const worker = new CombinedPrimaryWorker();
    worker.batchResponse = primaryResponder;
    worker.singleResponse = systemOnePrimaryAnswer;
    const result = await runAllFamilies({ worker, env: {} });
    expect(result).toEqual(expectedPrimaryFailure());
    const families = worker.batches.flat().map((item) => item.family);
    expect(families).toHaveLength(28);
    expect(new Set(families)).toEqual(
      new Set([
        "companion-guard",
        "wallet-reserve",
        "tx-priority",
        "strategy-guards",
        "version-policy",
      ]),
    );
    expect(worker.singles).toHaveLength(1);
    expect(worker.singles[0]?.family).toBe("systemone");
    expect(worker.isRunning).toBe(false);
  });

  it("applies each primary family's failure policy when the worker fails", async () => {
    const worker = new FailingWorker();
    const result = await runAllFamilies({ worker, env: WORKER_ENV });
    expect(result).toEqual({
      ...expectedPrimaryFailure(),
      txPriorities: PRIMARY_FAILURE_POLICY.txPriorities.map((row) => ({ ...row })),
      drifts: [...PRIMARY_FAILURE_POLICY.drifts],
      accruals: [...PRIMARY_FAILURE_POLICY.accruals],
      version: [...PRIMARY_FAILURE_POLICY.version],
    });
  });

  it("dispatches the primary families with both flags off and applies failure policies on outage", async () => {
    const worker = new FailingWorker();
    const result = await runAllFamilies({ worker, env: {} });
    expect(result).toEqual({
      ...expectedPrimaryFailure(),
      txPriorities: PRIMARY_FAILURE_POLICY.txPriorities.map((row) => ({ ...row })),
      drifts: [...PRIMARY_FAILURE_POLICY.drifts],
      accruals: [...PRIMARY_FAILURE_POLICY.accruals],
      version: [...PRIMARY_FAILURE_POLICY.version],
    });
  });

  it("keeps the primary families on the Blood verdict when shadow mode is on (no TS twin)", async () => {
    resetBloodKernelShadowStats();
    const worker = new RecordingWorker();
    worker.response = (items) =>
      items.map((item) => ({
        family: item.family,
        ok: true,
        result: JSON.stringify([
          { family: "drift_rejects", name: "strategy-drift", verdict: false },
        ]),
      }));
    const result = await driftGateRejectedKernel(-12, -8, { worker, env: SHADOW_ENV });
    expect(result).toBe(false);
    expect(bloodKernelShadowStats(SHADOW_ENV)).toMatchObject({
      mismatches: 0,
      fallbacks: 0,
      lastMismatchFamily: null,
    });
  });
});

class PrimaryWorker extends BloodKernelWorker {
  readonly calls: Array<{ family: string; args: JsonValue }> = [];
  response: ((family: string, args: JsonValue) => string) | null = null;
  constructor() {
    super({ binary: null });
  }
  override request(family: string, args: JsonValue): Promise<string> {
    this.calls.push({ family, args });
    if (this.response !== null) {
      return Promise.resolve(this.response(family, args));
    }
    return Promise.reject(new Error("simulated worker failure"));
  }
}

const policyGuardArgsSchema = z.object({
  lane_cap: z
    .array(z.object({ name: z.string(), open_count: z.number(), lane_cap: z.number() }))
    .default([]),
  supervised_hold: z
    .array(
      z.object({
        name: z.string(),
        mode: z.string(),
        approved_applied: z.boolean(),
        action: z.string(),
      }),
    )
    .default([]),
  rebalance_direction: z
    .array(z.object({ name: z.string(), direction: z.string(), delta_bins: z.number() }))
    .default([]),
});

// oxlint-disable-next-line complexity -- test-only mirror of the frozen policy-guard kernel's three families.
function policyGuardAnswer(family: string, rawArgs: JsonValue): string {
  if (family !== "policy-guards") throw new Error(`unexpected family ${family}`);
  const args = policyGuardArgsSchema.parse(rawArgs);
  const rows: unknown[] = [];
  for (const c of args.lane_cap) {
    rows.push({
      family: "lane_cap",
      name: c.name,
      allows: c.lane_cap <= 0 || c.open_count < c.lane_cap,
    });
  }
  for (const c of args.supervised_hold) {
    rows.push({
      family: "supervised_hold",
      name: c.name,
      holds:
        c.mode === "supervised" &&
        !c.approved_applied &&
        (c.action === "ENTER" || c.action === "REBALANCE"),
    });
  }
  for (const c of args.rebalance_direction) {
    rows.push({
      family: "rebalance_direction",
      name: c.name,
      ok:
        c.direction === "up"
          ? c.delta_bins >= 0
          : c.direction === "down"
            ? c.delta_bins <= 0
            : true,
    });
  }
  return JSON.stringify(rows);
}

describe("Blood-primary policy-guards gates", () => {
  it("dispatches through the worker with the opt-in flags off", async () => {
    const worker = new PrimaryWorker();
    worker.response = policyGuardAnswer;
    expect(await laneCapAllowsKernel(2, 3, { worker, env: {} })).toBe(true);
    expect(await laneCapAllowsKernel(3, 3, { worker, env: {} })).toBe(false);
    expect(
      await shouldHoldForSupervisedApprovalKernel("supervised", false, "ENTER", {
        worker,
        env: {},
      }),
    ).toBe(true);
    expect(
      await shouldHoldForSupervisedApprovalKernel("supervised", true, "REBALANCE", {
        worker,
        env: {},
      }),
    ).toBe(false);
    expect(await rebalanceDirectionOkKernel("up", 0, { worker, env: {} })).toBe(true);
    expect(await rebalanceDirectionOkKernel("up", -1, { worker, env: {} })).toBe(false);
    expect(await rebalanceDirectionOkKernel("down", 1, { worker, env: {} })).toBe(false);
    expect(worker.calls).toHaveLength(7);
    for (const call of worker.calls) expect(call.family).toBe("policy-guards");
  });

  it("projects a finite half-bin delta to its exact sign before dispatch", async () => {
    const worker = new PrimaryWorker();
    worker.response = policyGuardAnswer;
    expect(await rebalanceDirectionOkKernel("up", -0.5, { worker, env: {} })).toBe(false);
    expect(await rebalanceDirectionOkKernel("down", 0.5, { worker, env: {} })).toBe(false);
    const args = worker.calls[0]?.args as {
      rebalance_direction: Array<{ delta_bins: number }>;
    };
    expect(args.rebalance_direction[0]?.delta_bins).toBe(-1);
  });

  it("fails open per gate when the worker is unavailable or malformed", async () => {
    const failing = new PrimaryWorker();
    expect(await laneCapAllowsKernel(3, 3, { worker: failing, env: {} })).toBe(true);
    expect(
      await shouldHoldForSupervisedApprovalKernel("supervised", false, "ENTER", {
        worker: failing,
        env: {},
      }),
    ).toBe(false);
    expect(await rebalanceDirectionOkKernel("up", -1, { worker: failing, env: {} })).toBe(true);

    const malformed = new PrimaryWorker();
    malformed.response = () => "[]";
    expect(await laneCapAllowsKernel(3, 3, { worker: malformed, env: {} })).toBe(true);
    expect(
      await shouldHoldForSupervisedApprovalKernel("supervised", false, "ENTER", {
        worker: malformed,
        env: {},
      }),
    ).toBe(false);
    expect(await rebalanceDirectionOkKernel("up", -1, { worker: malformed, env: {} })).toBe(true);
  });

  it("fails open without dispatching on out-of-domain inputs", async () => {
    const worker = new PrimaryWorker();
    worker.response = policyGuardAnswer;
    expect(await laneCapAllowsKernel(Number.NaN, 3, { worker, env: {} })).toBe(true);
    expect(await rebalanceDirectionOkKernel("up", Number.NaN, { worker, env: {} })).toBe(true);
    expect(worker.calls).toHaveLength(0);
  });
});

const companionGuardArgsSchema = z.object({
  cases: z
    .array(
      z.object({
        name: z.string(),
        chat_allowlisted: z.boolean(),
        command_code: z.number().int(),
        mutations_enabled: z.boolean(),
        sensitive_key: z.boolean(),
        confirmed: z.boolean(),
        now_ms: z.number().int(),
        expires_at_ms: z.number().int(),
        ttl_ms: z.number().int(),
      }),
    )
    .default([]),
});

function companionGuardPrimaryAnswer(family: string, rawArgs: JsonValue): string {
  if (family !== "companion-guard") throw new Error(`unexpected family ${family}`);
  const args = companionGuardArgsSchema.parse(rawArgs);
  // oxlint-disable-next-line complexity -- test-only mirror of the frozen companion-guard kernel.
  const rows = args.cases.map((c) => {
    const approval = c.command_code === 10 || c.command_code === 11 || c.command_code === 12;
    let verdict = 1;
    if (!c.chat_allowlisted) verdict = 3;
    else if (c.command_code >= 1 && c.command_code <= 8) verdict = 0;
    else if (!(c.command_code >= 9 && c.command_code <= 15)) verdict = 7;
    else if (!c.mutations_enabled) verdict = 4;
    else if (c.command_code === 15 && c.sensitive_key) verdict = 5;
    else if (approval && (c.ttl_ms <= 0 || c.now_ms > c.expires_at_ms)) verdict = 6;
    else if (approval && !c.confirmed) verdict = 2;
    return { name: c.name, verdict };
  });
  return JSON.stringify(rows);
}

describe("Blood-primary companion-guard", () => {
  const request = (overrides: Partial<CompanionCommandRequest> = {}): CompanionCommandRequest => ({
    chatId: "42",
    allowlistedChatIds: ["42"],
    command: "status",
    mutationsEnabled: false,
    nowMs: 1_000_000,
    ...overrides,
  });

  it("dispatches through the worker with the opt-in flags off", async () => {
    const worker = new RecordingWorker();
    worker.response = (items) =>
      items.map((item) => ({
        family: item.family,
        ok: true,
        result: companionGuardPrimaryAnswer(item.family, item.args),
      }));
    expect((await authorizeCompanionCommandKernel(request(), { worker, env: {} })).verdict).toBe(
      "allowed-read",
    );
    expect(
      (
        await authorizeCompanionCommandKernel(
          request({
            command: "approve",
            mutationsEnabled: true,
            confirmed: true,
            expiresAtMs: 2_000_000,
            ttlMs: 1_000,
          }),
          { worker, env: {} },
        )
      ).verdict,
    ).toBe("allowed-mutation");
    expect(
      (
        await authorizeCompanionCommandKernel(
          request({
            command: "config-set",
            mutationsEnabled: true,
            configKey: "WALLET_PRIVATE_KEY",
          }),
          { worker, env: {} },
        )
      ).verdict,
    ).toBe("sensitive-key-blocked");
    expect(worker.calls).toHaveLength(3);
    for (const batch of worker.calls) {
      expect(batch.map((item) => item.family)).toEqual(["companion-guard"]);
    }
  });

  it("fails closed when the worker is unavailable or malformed", async () => {
    const failing = new RecordingWorker();
    const denied = await authorizeCompanionCommandKernel(request(), { worker: failing, env: {} });
    expect(denied.verdict).toBe("unknown-command");
    expect(denied.allowed).toBe(false);

    const malformed = new RecordingWorker();
    malformed.response = (items) =>
      items.map((item) => ({ family: item.family, ok: true, result: "[]" }));
    const malformedDecision = await authorizeCompanionCommandKernel(request(), {
      worker: malformed,
      env: {},
    });
    expect(malformedDecision.verdict).toBe("unknown-command");
    expect(malformedDecision.allowed).toBe(false);
  });
});

const systemOnePrimaryArgsSchema = z.object({
  floor: z.array(z.object({ name: z.string(), min_samples: z.number().int().min(0) })).default([]),
  promotion: z
    .array(
      z.object({
        name: z.string(),
        total: z.number().int().min(0),
        high: z.number().int().min(0),
        low: z.number().int().min(0),
        min_samples: z.number().int().min(0),
        avg_lift: z.boolean(),
        high_avg_pos: z.boolean(),
        win_rate_nonneg: z.boolean(),
        pf_lift: z.boolean(),
        calibration: z.boolean(),
        brier_beats: z.boolean(),
        single_provider: z.boolean(),
      }),
    )
    .default([]),
});

function systemOnePrimaryAnswer(family: string, rawArgs: JsonValue): string {
  if (family !== "systemone") throw new Error(`unexpected family ${family}`);
  const args = systemOnePrimaryArgsSchema.parse(rawArgs);
  const floorOf = (minSamples: number): number => Math.max(10, Math.floor((minSamples + 1) / 2));
  const rows = [
    ...args.floor.map((c) => ({
      family: "systemone_floor",
      name: c.name,
      verdict: floorOf(c.min_samples),
    })),
    ...args.promotion.map((c) => ({
      family: "systemone_promotion",
      name: c.name,
      verdict:
        c.min_samples <= c.total &&
        floorOf(c.min_samples) <= c.high &&
        floorOf(c.min_samples) <= c.low &&
        c.avg_lift &&
        c.high_avg_pos &&
        c.win_rate_nonneg &&
        c.pf_lift &&
        c.calibration &&
        c.brier_beats &&
        c.single_provider,
    })),
  ];
  return JSON.stringify(rows);
}

function minimalClosedRows(): SystemOneReportVerdictRow[] {
  const nowMs = 2_000_000;
  return Array.from({ length: 20 }, (_, index) => {
    const high = index >= 10;
    return {
      id: index + 1,
      timestamp: nowMs - 5_000,
      poolAddress: `PoolSystemOne${index}`,
      positionId: `pos-${index}`,
      provider: "cloudflare-workers-ai",
      model: "clef-2",
      contractVersion: "2026-12-20.v3",
      fromCache: false,
      failure: null,
      estimatedCostUsd: 0.001,
      judgmentsJson: JSON.stringify({ regimeStressNoul: high ? 0.9 : 0.1 }),
      stressScore: high ? 0.9 : 0.1,
      threshold: 0.35,
      halveApplied: false,
      position: {
        realizedPnlUsd: high ? 2 : -1,
        realizedPnlSol: null,
        openedAt: nowMs - 100_000,
        closedAt: nowMs - 1_000,
        exitReason: "take-profit",
        positionMode: "paper",
        depositedUsd: 100,
      },
    };
  });
}

describe("Blood-primary systemone promotion gate", () => {
  const options = {
    days: 30,
    minSamples: 20,
    threshold: 0.35,
    dailyBudgetUsd: 5,
    nowMs: 2_000_000,
  } as const;

  it("dispatches through the worker with the opt-in flags off", async () => {
    const worker = new PrimaryWorker();
    worker.response = systemOnePrimaryAnswer;
    const report = await buildSystemOneReportKernel(minimalClosedRows(), options, {
      worker,
      env: {},
    });
    expect(worker.calls).toHaveLength(1);
    expect(worker.calls[0]?.family).toBe("systemone");
    expect(report.promotionChecks.perCohortMinSamples).toBe(true);
    expect(report.promotionChecks.minSamplesMet).toBe(true);
  });

  it("fails closed with an unattainable cohort floor when the worker is unavailable or malformed", async () => {
    const failing = new PrimaryWorker();
    const failed = await buildSystemOneReportKernel(minimalClosedRows(), options, {
      worker: failing,
      env: {},
    });
    expect(failed.promotionChecks.perCohortMinSamples).toBe(false);
    expect(failed.readyForPromotion).toBe(false);

    const malformed = new PrimaryWorker();
    malformed.response = () => "[]";
    const bad = await buildSystemOneReportKernel(minimalClosedRows(), options, {
      worker: malformed,
      env: {},
    });
    expect(bad.promotionChecks.perCohortMinSamples).toBe(false);
    expect(bad.readyForPromotion).toBe(false);
  });

  it("fails closed without dispatching on out-of-domain inputs", async () => {
    const worker = new PrimaryWorker();
    worker.response = systemOnePrimaryAnswer;
    const report = await buildSystemOneReportKernel(
      minimalClosedRows(),
      {
        ...options,
        minSamples: -1,
      },
      { worker, env: {} },
    );
    expect(worker.calls).toHaveLength(0);
    expect(report.promotionChecks.perCohortMinSamples).toBe(false);
    expect(report.readyForPromotion).toBe(false);
  });
});

class PrimaryBatchWorker extends BloodKernelWorker {
  readonly batches: Array<ReadonlyArray<BloodKernelBatchItem>> = [];
  response: ((items: ReadonlyArray<BloodKernelBatchItem>) => BloodKernelBatchOutcome[]) | null =
    null;
  constructor() {
    super({ binary: null });
  }
  override requestBatch(
    items: readonly BloodKernelBatchItem[],
  ): Promise<BloodKernelBatchOutcome[]> {
    this.batches.push([...items]);
    if (this.response !== null) return Promise.resolve(this.response(items));
    return Promise.reject(new Error("simulated worker failure"));
  }
}

interface Token2022EntryInput {
  readonly name: string;
  readonly kind: number;
  readonly config_unsafe: boolean;
  readonly allow_transfer_fee: boolean;
}

interface Token2022ScreenInput {
  readonly name: string;
  readonly decodable: boolean;
  readonly entries: ReadonlyArray<{ readonly kind: number; readonly config_unsafe: boolean }>;
  readonly allow_transfer_fee: boolean;
}

function token2022KernelAnswer(
  items: ReadonlyArray<BloodKernelBatchItem>,
): BloodKernelBatchOutcome[] {
  return items.map((item) => {
    if (item.family !== "token2022") {
      return {
        family: item.family,
        ok: false,
        error: { code: "unimplemented", message: "token2022 test worker" },
      };
    }
    const args = item.args as {
      readonly entries?: ReadonlyArray<Token2022EntryInput>;
      readonly tlv?: ReadonlyArray<Token2022ScreenInput>;
      readonly screen?: ReadonlyArray<Token2022ScreenInput>;
    };
    const rows: Array<{ family: string; name: string; verdict: boolean }> = [];
    for (const c of args.entries ?? []) {
      rows.push({
        family: "entry",
        name: c.name,
        verdict: frozenToken2022EntryRejects(c.kind, c.config_unsafe, c.allow_transfer_fee),
      });
    }
    for (const c of args.tlv ?? []) {
      const rejects = c.entries.some((e) =>
        frozenToken2022EntryRejects(e.kind, e.config_unsafe, c.allow_transfer_fee),
      );
      rows.push({ family: "tlv", name: c.name, verdict: rejects });
    }
    for (const c of args.screen ?? []) {
      const rejects = c.entries.some((e) =>
        frozenToken2022EntryRejects(e.kind, e.config_unsafe, c.allow_transfer_fee),
      );
      rows.push({ family: "screen", name: c.name, verdict: c.decodable && !rejects });
    }
    return { family: item.family, ok: true, result: JSON.stringify(rows) };
  });
}

// Frozen expectations for TOKEN2022_CASES (the TypeScript screen predicate was
// retired in Phase 4 batch 14; see the committed token2022-cases.json fixture).
const TOKEN2022_EXPECTED_SAFE = [false, true, false, true] as const;

describe("Blood-primary token2022 mint screen", () => {
  it("dispatches through the worker with both opt-in flags off", async () => {
    resetBloodKernelShadowStats();
    const worker = new PrimaryBatchWorker();
    worker.response = token2022KernelAnswer;
    const screens = await screenToken2022MintsKernel(TOKEN2022_CASES.map(token2022Input), {
      worker,
      env: {},
    });
    expect(screens.map((screen) => screen.safe)).toEqual(TOKEN2022_EXPECTED_SAFE);
    expect(screens[0]?.rejectReasons.join(" ").toLowerCase()).toContain("transfer fee");
    expect(screens[2]?.rejectReasons.join(" ").toLowerCase()).toContain("non-transferable");
    expect(screens[1]?.rejectReasons).toEqual([]);
    expect(worker.batches).toHaveLength(1);
    expect(worker.batches[0]?.map((item) => item.family)).toEqual(["token2022"]);
    expect(bloodKernelShadowStats({})).toMatchObject({
      calls: 1,
      mismatches: 0,
      fallbacks: 0,
      lastMismatchFamily: null,
    });
  });

  it("fails closed when the Blood worker is unavailable", async () => {
    const worker = new PrimaryBatchWorker();
    const [screen] = await screenToken2022MintsKernel([token2022Input(TOKEN2022_CASES[1]!)], {
      worker,
      env: {},
    });
    expect(screen).toMatchObject({ decodable: false, safe: false });
    expect(screen?.rejectReasons.join(" ")).toContain("failing closed");
  });

  it("fails closed on a partial kernel response", async () => {
    const worker = new PrimaryBatchWorker();
    worker.response = (items) =>
      items.map((item) => ({
        family: item.family,
        ok: true,
        result: JSON.stringify([{ family: "screen", name: "mint-0", verdict: true }]),
      }));
    const [screen] = await screenToken2022MintsKernel([token2022Input(TOKEN2022_CASES[0]!)], {
      worker,
      env: {},
    });
    expect(screen).toMatchObject({ decodable: false, safe: false });
    expect(screen?.rejectReasons.join(" ")).toContain("partial entry verdict");
  });
});

function hasBloodToolchain(): boolean {
  try {
    execFileSync("blood", ["--version"], { encoding: "utf8", timeout: 30_000, stdio: "pipe" });
    return true;
  } catch {
    return false;
  }
}

describe.skipIf(!hasBloodToolchain())("Blood policy / ops / companion flag-on parity", () => {
  let binary = "";
  let binaryDir = "";

  beforeAll(() => {
    binaryDir = mkdtempSync(join(tmpdir(), "blood-policy-"));
    binary = join(binaryDir, "prism-blood-kernels");
    execFileSync("blood", ["build", "-o", binary], {
      cwd: PACKAGE_DIR,
      stdio: "pipe",
      timeout: 180_000,
    });
  }, 240_000);

  afterAll(() => {
    if (binaryDir.length > 0) rmSync(binaryDir, { recursive: true, force: true });
  });

  it("matches TypeScript across the wired families with the worker flag on", async () => {
    resetBloodKernelShadowStats();
    const worker = createBloodKernelWorker({ binary });
    const env = {
      [BLOOD_KERNEL_WORKER_FLAG]: "1",
      [BLOOD_KERNEL_SHADOW_FLAG]: "1",
    };
    try {
      const result = await runAllFamilies({ worker, env });
      expect(result).toEqual(expectedFromTs());
      expect(bloodKernelShadowStats(env)).toMatchObject({
        calls: familyCount(),
        mismatches: 0,
        fallbacks: 0,
        restarts: 0,
        lastMismatchFamily: null,
      });
    } finally {
      worker.close();
    }
  });

  it("matches the frozen policy-guard fixture through the primary kernels", async () => {
    const fixture = JSON.parse(
      readFileSync(join(ROOT, "native/blood/fixtures/policy-guard-cases.json"), "utf8"),
    ) as {
      lane_cap: Array<{ open_count: number; lane_cap: number; expected_allows: boolean }>;
      supervised_hold: Array<{
        mode: "autonomous" | "supervised";
        approved_applied: boolean;
        action: "ENTER" | "REBALANCE" | "EXIT" | "HOLD";
        expected_holds: boolean;
      }>;
      rebalance_direction: Array<{
        direction: "both" | "up" | "down";
        delta_bins: number;
        expected_ok: boolean;
      }>;
    };
    const worker = createBloodKernelWorker({ binary });
    try {
      for (const row of fixture.lane_cap) {
        expect(await laneCapAllowsKernel(row.open_count, row.lane_cap, { worker, env: {} })).toBe(
          row.expected_allows,
        );
      }
      for (const row of fixture.supervised_hold) {
        expect(
          await shouldHoldForSupervisedApprovalKernel(row.mode, row.approved_applied, row.action, {
            worker,
            env: {},
          }),
        ).toBe(row.expected_holds);
      }
      for (const row of fixture.rebalance_direction) {
        expect(
          await rebalanceDirectionOkKernel(row.direction, row.delta_bins, { worker, env: {} }),
        ).toBe(row.expected_ok);
      }
    } finally {
      worker.close();
    }
  });

  it("evaluates the token2022 screen with the real Blood binary", async () => {
    const worker = createBloodKernelWorker({ binary });
    try {
      const screens = await screenToken2022MintsKernel(TOKEN2022_CASES.map(token2022Input), {
        worker,
        env: {},
      });
      expect(screens.map((screen) => screen.safe)).toEqual(TOKEN2022_EXPECTED_SAFE);
      expect(screens[0]?.rejectReasons.join(" ").toLowerCase()).toContain("transfer fee");
      expect(screens[2]?.rejectReasons.join(" ").toLowerCase()).toContain("non-transferable");
    } finally {
      worker.close();
    }
  });
});
