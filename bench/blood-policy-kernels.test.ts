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
  buildSystemOneReportKernel,
  screenToken2022MintsKernel,
  shouldHoldForSupervisedApprovalKernel,
  versionPolicyBlocksActionKernel,
} from "../engine/blood-policy-kernels.js";
import {
  authorizeCompanionCommand,
  type CompanionCommandRequest,
} from "../engine/companion-guard.js";
import { driftGateRejected } from "../engine/strategy-service.js";
import { paperFeeAccrualAllowed } from "../engine/cycle/live-pool-valuation.js";
import {
  evaluatePerPoolAllocation,
  portfolioDrawdownExceeded,
  withinAllocationCap,
  allocationHeadroomUsd,
} from "../engine/risk-service.js";
import { estimateEntrySolLamports } from "../engine/entry-sol-budget.js";
import { cappedPriorityFeeMicroLamports } from "../engine/tx-priority.js";
import { buildSystemOneReport } from "../engine/systemone-report.js";
import { versionPolicyBlocksAction } from "../engine/version-policy.js";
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
    txPriorities: TX_PRIORITY_INPUTS.map((input) => {
      const micro = cappedPriorityFeeMicroLamports(input);
      return {
        microLamports: Number(micro),
        lamports: Math.floor((input.computeUnitLimit * Number(micro)) / 1_000_000),
      };
    }),
    drifts: [
      driftGateRejected(-12, -8),
      driftGateRejected(-8, -8),
      driftGateRejected(-3, -8),
      driftGateRejected(4, -8),
    ],
    accruals: [
      paperFeeAccrualAllowed(true, null, "datapi"),
      paperFeeAccrualAllowed(false, null, "datapi"),
      paperFeeAccrualAllowed(true, "onchain", "datapi"),
      paperFeeAccrualAllowed(true, null, "geckoterminal"),
    ],
    systemone: buildSystemOneReport([], SYSTEMONE_OPTIONS),
    version: ["ENTER", "EXIT", "REBALANCE", "HOLD"].map((action) =>
      versionPolicyBlocksAction(action, VERSION_EVALUATION),
    ),
  };
}

function familyCount(): number {
  // 4 companion + 3 risk + 2 per-pool + 2 SOL + 3 tx-priority + 4 drift
  // + 4 accrual + 1 systemone + 4 version = 27.
  return 27;
}

describe("Blood policy / ops / companion kernel wiring", () => {
  it("flag off is identical to today and never touches the worker", async () => {
    const worker = new RecordingWorker();
    const result = await runAllFamilies({ worker, env: {} });
    expect(result).toEqual(expectedFromTs());
    expect(worker.calls).toHaveLength(0);
    expect(worker.isRunning).toBe(false);
  });

  it("falls back to TypeScript when the worker fails", async () => {
    const worker = new FailingWorker();
    const result = await runAllFamilies({ worker, env: WORKER_ENV });
    expect(result).toEqual(expectedFromTs());
  });

  it("shadow mismatch returns the TypeScript value and records the mismatch", async () => {
    resetBloodKernelShadowStats();
    const worker = new RecordingWorker();
    worker.response = (items) =>
      items.map((item) => ({
        family: item.family,
        ok: true,
        result: JSON.stringify([
          {
            family: "drift",
            name: "strategy-drift",
            verdict: false,
          },
        ]),
      }));
    const result = await driftGateRejectedKernel(-12, -8, { worker, env: SHADOW_ENV });
    expect(result).toBe(true);
    expect(bloodKernelShadowStats(SHADOW_ENV)).toMatchObject({
      calls: 1,
      mismatches: 1,
      fallbacks: 0,
      lastMismatchFamily: "strategy-guards",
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
