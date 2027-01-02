// oxlint-disable anti-slop/require-safety-comment-for-type-assertion, anti-slop/no-known-value-widening -- capture/replay fixtures and production projections are typed JSON documents.
/**
 * Real-binary wire contract for every wired Blood kernel family.
 *
 * The mocked unit suites never invoke `prism-blood-kernels`, so a Blood kernel
 * struct that requires a fixture-only field (`expected_admitted` and friends)
 * passes every test and then rejects 100% of production payloads with
 * `malformed_args` — the live 2026-12-30 failure when RAYDIUM_PAPER_ENABLED /
 * ORCA_PAPER_ENABLED went on. This suite captures the ACTUAL TypeScript
 * production payloads (each family's production request builder, plus the
 * Raydium, Orca and DLMM Pro candidate projection helpers) and replays them
 * straight into the real `prism-blood-kernels serve` binary, asserting zero
 * malformed payloads across every family.
 *
 * Skips cleanly when no Blood binary exists; `BLOOD_PARITY_REQUIRED=1` (CI
 * blood-parity) fails loudly instead of skipping.
 *
 * The negative half needs no Blood toolchain: a protocol-violator child is
 * driven through both transports (worker + sidecar supervisor) to pin the
 * strict failure contract — exact count/order/family correlation,
 * unknown/duplicate request ids, extra fields, and truncated or oversized
 * frames all fail closed as `protocol_error` and restart cleanly.
 */
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { bloodBinaryPath } from "../engine/blood-binary-path.js";
import { BLOOD_KERNEL_MAX_FRAME_BYTES } from "../engine/blood-kernel-protocol.js";
import { evaluateClmmPaperVerdictRows } from "../engine/blood-clmm-paper-kernels.js";
import {
  PROBED_BLOOD_KERNEL_FAMILIES,
  probeBloodKernelFamilies,
} from "../engine/blood-kernel-probe.js";
import {
  createBloodKernelWorker,
  type BloodKernelBatchItem,
  type BloodKernelBatchOutcome,
} from "../engine/blood-kernels-worker.js";
import { BloodSidecarSupervisor } from "../engine/blood-sidecar-supervisor.js";
import { SOL_MINT, USDC_MINT } from "../engine/constants.js";
import type { JsonValue } from "../engine/types.js";
import {
  projectDlmmProCandidateKernel,
  type DlmmProPaperConfig,
} from "../engine/dlmm-pro-paper-service.js";
import type { OrcaPoolObservation } from "../engine/orca-market-service.js";
import {
  projectOrcaPaperCandidateKernel,
  type OrcaPaperConfig,
} from "../engine/orca-paper-service.js";
import { parseRaydiumPool, type RaydiumPoolObservation } from "../engine/raydium-market-service.js";
import type { PoolMetrics } from "../engine/types.js";
import { evaluateReplayPool } from "../ops/backtest/replay/evaluate-pool.js";
import { ReplayKernelSession } from "../ops/backtest/replay/kernel-batch.js";
import { feeIlModelForRatio } from "./fixtures/fee-il-model.js";
import {
  projectRaydiumPaperCandidateKernel,
  type RaydiumPaperConfig,
} from "../engine/raydium-paper-service.js";
import {
  DLMM_PRO_NOW,
  dlmmProConfig,
  dlmmProObservation,
} from "../scripts/blood/clmm-paper-dlmm-pro-vectors.js";
import { RBLX_SOL_CLMM_POOL } from "./fixtures/raydium.js";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const PACKAGE_DIR = join(ROOT, "native/blood");
const BUILT_BIN = join(PACKAGE_DIR, ".out/prism-blood-kernels");
const required = process.env.BLOOD_PARITY_REQUIRED === "1";
const OBSERVED_AT = Date.parse("2026-12-15T00:00:00Z");

function hasBloodToolchain(): boolean {
  try {
    execFileSync("blood", ["--version"], { encoding: "utf8", timeout: 30_000, stdio: "pipe" });
    return true;
  } catch {
    return false;
  }
}

/** The vitest setup substitutes this TS shim when no real Blood binary exists. */
function isTestShim(path: string): boolean {
  return path.endsWith(".ts") || path.includes(`${sep}fixtures${sep}`);
}

/** Existing real binary from env, the local parity build or PATH, else null. */
function existingBinary(): string | null {
  for (const key of ["BLOOD_BIN", "PRISM_BLOOD_BIN"]) {
    const explicit = process.env[key];
    if (explicit !== undefined && explicit.length > 0) {
      if (!existsSync(explicit) || isTestShim(explicit)) continue;
      return explicit;
    }
  }
  if (existsSync(BUILT_BIN)) return BUILT_BIN;
  const resolved = bloodBinaryPath({ ...process.env, PRISM_BLOOD_BIN: "" });
  return resolved !== null && !isTestShim(resolved) ? resolved : null;
}

function raydiumObservation(): RaydiumPoolObservation {
  const base = parseRaydiumPool(RBLX_SOL_CLMM_POOL, OBSERVED_AT);
  if (base === null) throw new Error("raydium fixture pool failed to parse");
  return { ...base, poolAgeHours: base.poolAgeHours ?? 96 };
}

function orcaObservation(): OrcaPoolObservation {
  return {
    protocol: "orca",
    venue: "orca-whirlpool",
    poolAddress: "OrcaWhirlpoolPool111111111111111111111111111",
    pairName: "SOL/USDC",
    tokenX: { mint: SOL_MINT, symbol: "SOL", decimals: 9 },
    tokenY: { mint: USDC_MINT, symbol: "USDC", decimals: 6 },
    tvlUsd: 500_000,
    volume24hUsd: 100_000,
    fees24hUsd: 500,
    feeAprPct: 800,
    feeRatePpm: 400,
    tickSpacing: 4,
    currentTick: 0,
    sqrtPriceX64: "18446744073709551616",
    activeLiquidity: "253850031014081",
    adaptiveFee: false,
    hasWarning: false,
    warnings: [],
    priceNative: 100,
    tokenXPriceUsd: 1,
    tokenYPriceUsd: 100,
    poolCreatedAtMs: OBSERVED_AT - 96 * 3_600_000,
    poolAgeHours: 96,
    observedAt: OBSERVED_AT,
    statsSource: "orca-api-v2",
  };
}

const RAYDIUM_CONFIG: RaydiumPaperConfig = {
  portfolioUsd: 1_000,
  entrySizeUsd: 100,
  maxOpenPositions: 3,
  refreshIntervalMs: 60_000,
  minTvlUsd: 20_000,
  minFeeAprPct: 50,
  minPoolAgeHours: 24,
  rangeHalfWidthPct: 0.15,
  takeProfitPct: 0.1,
  stopLossPct: 0.15,
  maxHoldMs: 12 * 3_600_000,
};

const ORCA_CONFIG: OrcaPaperConfig = RAYDIUM_CONFIG;
const DLMM_PRO_CONFIG: DlmmProPaperConfig = dlmmProConfig();

/** A worker that records every production payload instead of executing it. */
function captureWorker(captured: BloodKernelBatchItem[]) {
  const worker = createBloodKernelWorker({ binary: null });
  worker.request = (family, args) => {
    captured.push({ family, args });
    return Promise.reject(new Error("capture"));
  };
  worker.requestBatch = (items) => {
    const outcomes: BloodKernelBatchOutcome[] = items.map((item) => {
      captured.push({ family: item.family, args: item.args });
      return {
        family: item.family,
        ok: false,
        error: { code: "kernel_error", message: "capture" },
      };
    });
    return Promise.resolve(outcomes);
  };
  return worker;
}

/**
 * Capture one representative production payload per wired family through the
 * production request builders, then add the three `clmm-paper` candidate rows
 * the venue services build from their projection helpers.
 */
async function captureProductionPayloads(): Promise<BloodKernelBatchItem[]> {
  const captured: BloodKernelBatchItem[] = [];
  const recorder = captureWorker(captured);
  try {
    await probeBloodKernelFamilies({ worker: recorder });
    // The probe's own clmm-paper representative is hand-written; drop it and
    // exercise the real projection helpers the venue services call.
    const items = captured.filter((item) => item.family !== "clmm-paper");
    captured.length = 0;
    captured.push(...items);
    const nonClmmCount = captured.length;

    const raydium = raydiumObservation();
    await evaluateClmmPaperVerdictRows(
      "raydium_candidates",
      [
        {
          name: raydium.poolAddress,
          ...projectRaydiumPaperCandidateKernel(raydium, RAYDIUM_CONFIG),
        },
      ],
      { worker: recorder },
    );
    const orca = orcaObservation();
    await evaluateClmmPaperVerdictRows(
      "orca_candidates",
      [{ name: orca.poolAddress, ...projectOrcaPaperCandidateKernel(orca, ORCA_CONFIG) }],
      { worker: recorder },
    );
    const dlmm = dlmmProObservation();
    await evaluateClmmPaperVerdictRows(
      "dlmm_pro_candidates",
      [
        {
          name: dlmm.poolAddress,
          ...projectDlmmProCandidateKernel(dlmm, DLMM_PRO_CONFIG, DLMM_PRO_NOW),
        },
      ],
      { worker: recorder },
    );
    if (captured.length !== nonClmmCount + 3) {
      throw new Error(
        `clmm-paper capture produced ${captured.length - nonClmmCount} payload(s), expected 3`,
      );
    }
  } finally {
    recorder.close();
  }
  return captured;
}

const PROTOCOL_VIOLATOR = fileURLToPath(
  new URL("./fixtures/blood-protocol-violator.ts", import.meta.url),
);

interface NegativeWireClient {
  readonly restarts: number;
  request(family: string, args: JsonValue): Promise<string>;
  requestBatch(items: readonly BloodKernelBatchItem[]): Promise<BloodKernelBatchOutcome[]>;
  close(): void;
}

interface NegativeTransport {
  readonly name: string;
  create(binary: string, env: Readonly<Record<string, string | undefined>>): NegativeWireClient;
}

const NEGATIVE_TRANSPORTS: readonly NegativeTransport[] = [
  {
    name: "worker",
    create: (binary, env) => createBloodKernelWorker({ binary, env, requestTimeoutMs: 30_000 }),
  },
  {
    name: "sidecar",
    create: (binary, env) =>
      new BloodSidecarSupervisor({
        binary,
        env,
        log: () => undefined,
        requestTimeoutMs: 30_000,
        config: { restartBackoffMs: 0, maxRestartBackoffMs: 0 },
      }),
  },
];

const NEGATIVE_BATCH_ITEMS: readonly BloodKernelBatchItem[] = [
  { family: "first-family", args: {} },
  { family: "second-family", args: {} },
];

const BATCH_VIOLATIONS = [
  { mode: "reordered", message: "family mismatch" },
  { mode: "omitted-item", message: "count mismatch" },
  { mode: "wrong-family", message: "family mismatch" },
  { mode: "unknown-id", message: "uncorrelated response" },
  { mode: "extra-trailing-item", message: "count mismatch" },
  { mode: "extra-item-field", message: "protocol schema" },
  { mode: "count-lie", message: "declared count mismatch" },
  { mode: "failure-with-results", message: "failure carries results" },
  { mode: "failure-count-lie", message: "declared count mismatch" },
] as const;

const FRAME_VIOLATIONS = [
  { mode: "truncated-frame", message: "truncated response frame" },
  { mode: "close-stdout", message: "truncated response frame" },
  { mode: "oversized-frame", message: "output line exceeded" },
  { mode: "oversized-line", message: "output line exceeded" },
] as const;

const SINGLE_VIOLATIONS = [
  { mode: "unknown-id", message: "uncorrelated response" },
  { mode: "wrong-family", message: "family mismatch" },
] as const;

function violationBaseEnv(): Record<string, string> {
  const env: Record<string, string> = {};
  const path = process.env.PATH;
  const home = process.env.HOME;
  if (path !== undefined) env.PATH = path;
  if (home !== undefined) env.HOME = home;
  return env;
}

/**
 * Generate a launcher for the protocol violator that injects its fixture-only
 * configuration in its own process. The worker/sidecar child env is scrubbed
 * by `bloodChildEnv` (W2 custody) and deliberately has no arbitrary passthrough,
 * so the test binary itself — not the parent environment — carries the mode.
 */
function writeViolatorWrapper(dir: string, mode: string, statePath: string): string {
  const label = statePath
    .slice(statePath.lastIndexOf("/") + 1)
    .replace(/\.state$/, "")
    .replace(/[^A-Za-z0-9-]/g, "-");
  if (mode === "close-stdout") {
    // Bun's child keeps its stdout pipe open even after stdout.end()/close(1),
    // so use a POSIX shell child that truly closes fd 1 and stays alive; the
    // parent must observe stdout `end` with a partial frame still buffered.
    const wrapper = join(dir, `${label}-close-stdout.sh`);
    const script = `#!/bin/sh
printf '%s' '{"id":"1","ok":true'
exec 1>&-
sleep 60
`;
    writeFileSync(wrapper, script, "utf8");
    chmodSync(wrapper, 0o755);
    return wrapper;
  }
  const wrapper = join(dir, `${label}-violator.ts`);
  const source = `#!/usr/bin/env bun
process.env.PRISM_BLOOD_PROTOCOL_VIOLATION = ${JSON.stringify(mode)};
process.env.PRISM_BLOOD_PROTOCOL_VIOLATION_STATE = ${JSON.stringify(statePath)};
process.env.PRISM_BLOOD_PROTOCOL_OVERSIZE_BYTES = ${JSON.stringify(String(BLOOD_KERNEL_MAX_FRAME_BYTES + 16))};
await import(${JSON.stringify(PROTOCOL_VIOLATOR)});
`;
  writeFileSync(wrapper, source, "utf8");
  chmodSync(wrapper, 0o755);
  return wrapper;
}

function violationClient(
  dir: string,
  transport: NegativeTransport,
  mode: string,
  statePath: string,
): NegativeWireClient {
  return transport.create(writeViolatorWrapper(dir, mode, statePath), violationBaseEnv());
}

describe("Blood kernel strict wire validation (negative contract)", () => {
  let dir = "";

  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), "blood-wire-negative-"));
  });

  afterAll(() => {
    if (dir.length > 0) rmSync(dir, { recursive: true, force: true });
  });

  function statePath(label: string): string {
    return join(dir, `${label.replace(/[^A-Za-z0-9-]/g, "-")}.state`);
  }

  for (const transport of NEGATIVE_TRANSPORTS) {
    describe(transport.name, () => {
      for (const violation of BATCH_VIOLATIONS) {
        it(`rejects a batch response with ${violation.mode}`, async () => {
          const client = violationClient(
            dir,
            transport,
            violation.mode,
            statePath(`${transport.name}-${violation.mode}`),
          );
          try {
            await expect(client.requestBatch(NEGATIVE_BATCH_ITEMS)).rejects.toMatchObject({
              code: "protocol_error",
              message: expect.stringContaining(violation.message),
            });
          } finally {
            client.close();
          }
        });
      }

      it("rejects a duplicate correlation id without misattributing another batch", async () => {
        const client = violationClient(
          dir,
          transport,
          "duplicate-id",
          statePath(`${transport.name}-duplicate-id`),
        );
        const firstItems: readonly BloodKernelBatchItem[] = [
          { family: "duplicate-first", args: {} },
          { family: "duplicate-second", args: {} },
        ];
        const secondItems: readonly BloodKernelBatchItem[] = [
          { family: "other-first", args: {} },
          { family: "other-second", args: {} },
        ];
        try {
          // The first wire line in the child wins the violation (its response
          // is written twice); concurrent callers are not guaranteed to
          // dispatch in invocation order, so exactly one whole batch resolves
          // and the duplicate rejects the other.
          const settled = await Promise.allSettled([
            client.requestBatch(firstItems),
            client.requestBatch(secondItems),
          ]);
          const resolvedFamilies: string[][] = [];
          const failures: unknown[] = [];
          for (const entry of settled) {
            if (entry.status === "fulfilled") {
              resolvedFamilies.push(entry.value.map((outcome) => outcome.family));
            } else {
              failures.push(entry.reason);
            }
          }
          expect(failures, failures.map((failure) => String(failure)).join(" | ")).toHaveLength(1);
          expect(failures[0]).toMatchObject({
            code: "protocol_error",
            message: expect.stringContaining("uncorrelated response"),
          });
          expect(resolvedFamilies).toHaveLength(1);
          expect([
            firstItems.map((item) => item.family),
            secondItems.map((item) => item.family),
          ]).toContainEqual(resolvedFamilies[0]);
        } finally {
          client.close();
        }
      });

      for (const violation of SINGLE_VIOLATIONS) {
        it(`rejects a single response with ${violation.mode}`, async () => {
          const client = violationClient(
            dir,
            transport,
            violation.mode,
            statePath(`${transport.name}-single-${violation.mode}`),
          );
          try {
            await expect(client.request("single-family", {})).rejects.toMatchObject({
              code: "protocol_error",
              message: expect.stringContaining(violation.message),
            });
          } finally {
            client.close();
          }
        });
      }

      it("tolerates additive top-level metadata on a single response", async () => {
        const client = violationClient(
          dir,
          transport,
          "extra-field",
          statePath(`${transport.name}-single-extra-field`),
        );
        try {
          const raw = await client.request("single-family", {});
          expect(JSON.parse(raw)).toEqual([]);
        } finally {
          client.close();
        }
      });

      it("tolerates additive top-level metadata on a batch response", async () => {
        const client = violationClient(
          dir,
          transport,
          "extra-field",
          statePath(`${transport.name}-batch-extra-field`),
        );
        try {
          const outcomes = await client.requestBatch(NEGATIVE_BATCH_ITEMS);
          expect(outcomes.map((outcome) => outcome.family)).toEqual(
            NEGATIVE_BATCH_ITEMS.map((item) => item.family),
          );
          expect(outcomes.every((outcome) => outcome.ok)).toBe(true);
        } finally {
          client.close();
        }
      });

      for (const violation of FRAME_VIOLATIONS) {
        it(`rejects a ${violation.mode} as a protocol error`, async () => {
          const client = violationClient(
            dir,
            transport,
            violation.mode,
            statePath(`${transport.name}-${violation.mode}`),
          );
          try {
            await expect(client.request("frame-family", {})).rejects.toMatchObject({
              code: "protocol_error",
              message: expect.stringContaining(violation.message),
            });
          } finally {
            client.close();
          }
        });
      }

      it("restarts cleanly after a protocol violation and serves the next batch", async () => {
        const client = violationClient(
          dir,
          transport,
          "wrong-family",
          statePath(`${transport.name}-restart-after-violation`),
        );
        try {
          await expect(client.requestBatch(NEGATIVE_BATCH_ITEMS)).rejects.toMatchObject({
            code: "protocol_error",
          });
          const outcomes = await client.requestBatch(NEGATIVE_BATCH_ITEMS);
          expect(outcomes).toHaveLength(NEGATIVE_BATCH_ITEMS.length);
          expect(outcomes.every((item) => item.ok)).toBe(true);
          expect(client.restarts).toBe(1);
        } finally {
          client.close();
        }
      });
    });
  }
});

const preexisting = existingBinary();
const toolchain = preexisting === null && hasBloodToolchain();

if (required && preexisting === null && !toolchain) {
  describe("Blood runtime wire contract (required)", () => {
    it("requires a prism-blood-kernels binary", () => {
      throw new Error(
        "BLOOD_PARITY_REQUIRED=1 but no prism-blood-kernels binary resolved; build it with `bun run scripts/blood/parity.ts --build` or set PRISM_BLOOD_BIN",
      );
    });
  });
} else {
  describe.skipIf(preexisting === null && !toolchain)(
    "Blood runtime wire contract (real binary)",
    () => {
      let binary = preexisting ?? "";
      let binaryDir = "";

      beforeAll(() => {
        if (preexisting !== null) return;
        binaryDir = mkdtempSync(join(tmpdir(), "blood-wire-"));
        binary = join(binaryDir, "prism-blood-kernels");
        execFileSync("blood", ["build", "-o", binary], {
          cwd: PACKAGE_DIR,
          stdio: "pipe",
          timeout: 600_000,
        });
      }, 720_000);

      afterAll(() => {
        if (binaryDir.length > 0) rmSync(binaryDir, { recursive: true, force: true });
      });

      it("every wired family accepts the production payload with zero malformed_args", async () => {
        const items = await captureProductionPayloads();
        const families = new Set(items.map((item) => item.family));
        expect([...families].sort()).toEqual([...PROBED_BLOOD_KERNEL_FAMILIES].sort());
        expect(items.length).toBeGreaterThanOrEqual(PROBED_BLOOD_KERNEL_FAMILIES.length);

        const worker = createBloodKernelWorker({ binary, requestTimeoutMs: 30_000 });
        try {
          const outcomes = await worker.requestBatch(items);
          expect(outcomes).toHaveLength(items.length);
          const failures: string[] = [];
          for (let index = 0; index < items.length; index += 1) {
            const item = items[index];
            const outcome = outcomes[index];
            if (item === undefined) {
              failures.push(`index ${index}: missing captured item`);
              continue;
            }
            if (outcome === undefined || outcome.family !== item.family) {
              failures.push(`${item.family}: response order mismatch`);
              continue;
            }
            if (!outcome.ok) {
              failures.push(`${item.family}: ${outcome.error.code} (${outcome.error.message})`);
            }
          }
          expect(failures).toEqual([]);
        } finally {
          worker.close();
        }
      });

      it("the replay decision path produces zero kernel errors against the real binary", async () => {
        // The offline replay drivers build kernel documents through a separate
        // builder chain (`ops/backtest/replay/`), invisible to the live-probe
        // capture above. A fixture-shape regression there — e.g. a missing
        // `ops-market-guards` section — is tolerated by the lenient test shim
        // but rejected as malformed_args by the strict binary, and the
        // documented failure policy then silently blocks every ENTER. Drive
        // one ENTER evaluation through a recording pass-through worker so the
        // whole replay gate chain executes against the real binary.
        const errors: string[] = [];
        const inner = createBloodKernelWorker({ binary, requestTimeoutMs: 30_000 });
        const recorder = createBloodKernelWorker({ binary: null });
        recorder.request = (family, args) => inner.request(family, args);
        recorder.requestBatch = async (items) => {
          const outcomes = await inner.requestBatch(items);
          for (const outcome of outcomes) {
            if (!outcome.ok) {
              errors.push(`${outcome.family}: ${outcome.error.code} (${outcome.error.message})`);
            }
          }
          return outcomes;
        };
        try {
          const replayMetrics: PoolMetrics = {
            // SAFETY: wire-probe fixture — the kernel document builders only read the scalar fields set here.
            pool: { tvlUsd: 200_000, binStep: 10 } as PoolMetrics["pool"],
            // SAFETY: same fixture justification as above.
            binArray: {} as PoolMetrics["binArray"],
            tvlVelocity: 0,
            feeIlRatio: 3,
            feeIlModel: feeIlModelForRatio(3),
            volumeAuthenticity: 0.9,
            binUtilization: 0.8,
            provenance: "datapi",
            binUtilizationKnown: true,
            farmAprPct: null,
          };
          const replaySession = new ReplayKernelSession({ worker: recorder });
          const evaluation = await evaluateReplayPool(
            {
              poolAddress: "pool-a",
              activeBinId: 100,
              metrics: replayMetrics,
              portfolioValueUsd: 10_000,
              recentPnlUsd: 0,
              trailingStopPct: 0.1,
              risk: {
                confidenceThreshold: 0.65,
                maxRebalanceRangeBins: 50,
                stopLossPct: 0.15,
                maxPerPoolAllocationPct: 0.4,
                maxPositionsPerPool: 2,
              },
              proposedSizeUsd: 9_000,
              ilProtectionEnabled: true,
              position: undefined,
              openPositions: [],
            },
            replaySession,
          );
          expect(errors).toEqual([]);
          expect(evaluation.decision.action).toBe("ENTER");
          expect(evaluation.riskApproved).toBe(true);
        } finally {
          recorder.close();
          inner.close();
        }
      });

      it("the Raydium, Orca and DLMM Pro candidate projections produce a decodeable clmm-paper document", async () => {
        const worker = createBloodKernelWorker({ binary, requestTimeoutMs: 30_000 });
        try {
          const raydium = raydiumObservation();
          const rayKey = raydium.poolAddress;
          const orca = orcaObservation();
          const orcaKey = orca.poolAddress;
          const dlmm = dlmmProObservation();
          const dlmmKey = dlmm.poolAddress;
          const doc = {
            raydium_paper_runs: [],
            raydium_candidates: [
              {
                name: rayKey,
                ...projectRaydiumPaperCandidateKernel(raydium, RAYDIUM_CONFIG),
              },
            ],
            raydium_exits: [],
            raydium_close_costs: [],
            raydium_realized: [],
            orca_paper_runs: [],
            orca_candidates: [
              { name: orcaKey, ...projectOrcaPaperCandidateKernel(orca, ORCA_CONFIG) },
            ],
            orca_exits: [],
            orca_close_costs: [],
            orca_realized: [],
            dlmm_pro_candidates: [
              {
                name: dlmmKey,
                ...projectDlmmProCandidateKernel(dlmm, DLMM_PRO_CONFIG, DLMM_PRO_NOW),
                expected_admitted: false,
              },
            ],
            dlmm_pro_max_holds: [],
          };
          const args: JsonValue = doc;
          const outcomes = await worker.requestBatch([{ family: "clmm-paper", args }]);
          expect(outcomes).toHaveLength(1);
          const outcome = outcomes[0];
          expect(outcome?.ok, outcome?.ok === false ? outcome.error.message : undefined).toBe(true);
          if (outcome?.ok) {
            const rows = JSON.parse(outcome.result) as Array<{
              family: string;
              name: string;
              verdict: boolean;
            }>;
            const verdictOf = (family: string, name: string): boolean | undefined =>
              rows.find((row) => row.family === family && row.name === name)?.verdict;
            expect(verdictOf("raydium_candidates", rayKey)).toBe(true);
            expect(verdictOf("orca_candidates", orcaKey)).toBe(true);
            expect(verdictOf("dlmm_pro_candidates", dlmmKey)).toBe(true);
          }
        } finally {
          worker.close();
        }
      });
    },
  );
}
