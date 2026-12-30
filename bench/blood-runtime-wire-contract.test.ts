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
 */
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { bloodBinaryPath } from "../engine/blood-binary-path.js";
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
