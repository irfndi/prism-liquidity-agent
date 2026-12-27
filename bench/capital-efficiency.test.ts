import { afterEach, describe, expect, it } from "vitest";
import * as Effect from "effect/Effect";
import * as ManagedRuntime from "effect/ManagedRuntime";
import { mkdtempSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { fileURLToPath } from "url";
import { computeCapitalEfficiency, type CapitalEfficiency } from "../engine/capital-efficiency.js";
import { DbLive } from "../engine/db-service.js";
import { DbService } from "../engine/services.js";
import { defaultAppConfig, makePosition } from "./helpers.js";
import { readHarnessReadModel } from "../engine/harness-read-model.js";

const CLI = join(fileURLToPath(new URL("..", import.meta.url)), "cli", "index.ts");
let testDirectory: string | null = null;

afterEach(() => {
  if (testDirectory !== null) {
    rmSync(testDirectory, { recursive: true, force: true });
    testDirectory = null;
  }
});

function childEnvironment(overrides: Readonly<Record<string, string>>) {
  const environment: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value !== undefined) environment[key] = value;
  }
  return { ...environment, ...overrides };
}

function decode(output: Uint8Array): string {
  return new TextDecoder().decode(output);
}

describe("computeCapitalEfficiency", () => {
  it("computes deployment, idle cash, slot use and largest-position share", () => {
    const metrics = computeCapitalEfficiency({
      positions: [
        { currentValueUsd: 300, depositedUsd: 300 },
        { currentValueUsd: 500, depositedUsd: 400 },
      ],
      totalEquityUsd: 2_000,
      walletBalanceUsd: 1_200,
      walletKnown: true,
      slotsMax: 10,
    });
    expect(metrics.deployedUsd).toBe(800);
    expect(metrics.idleCashUsd).toBe(1_200);
    expect(metrics.deploymentPct).toBeCloseTo(40);
    expect(metrics.slotsUsed).toBe(2);
    expect(metrics.slotsMax).toBe(10);
    expect(metrics.slotUtilizationPct).toBeCloseTo(20);
    expect(metrics.largestPositionSharePct).toBeCloseTo(25);
  });

  it("returns null ratios when the wallet/equity is unknown (positions-only)", () => {
    const metrics = computeCapitalEfficiency({
      positions: [{ currentValueUsd: 800, depositedUsd: 800 }],
      totalEquityUsd: 800,
      walletBalanceUsd: null,
      walletKnown: false,
      slotsMax: 5,
    });
    expect(metrics.deployedUsd).toBe(800);
    expect(metrics.idleCashUsd).toBeNull();
    expect(metrics.deploymentPct).toBeNull();
    expect(metrics.largestPositionSharePct).toBeNull();
    expect(metrics.slotUtilizationPct).toBeCloseTo(20);
  });

  it("handles empty books and invalid slots without NaN", () => {
    const metrics = computeCapitalEfficiency({
      positions: [],
      totalEquityUsd: 1_000,
      walletBalanceUsd: 1_000,
      walletKnown: true,
      slotsMax: 0,
    });
    expect(metrics.deployedUsd).toBe(0);
    expect(metrics.deploymentPct).toBe(0);
    expect(metrics.slotsUsed).toBe(0);
    expect(metrics.slotsMax).toBe(0);
    expect(metrics.slotUtilizationPct).toBeNull();
    expect(metrics.largestPositionSharePct).toBe(0);
  });
});

describe("capitalEfficiency status integration", () => {
  it("surfaces deployed capital and slot utilization in status JSON and fails honestly without the Blood renderer", async () => {
    testDirectory = mkdtempSync(join(tmpdir(), "prism-status-capital-efficiency-"));
    const dbPath = join(testDirectory, "prism.db");
    await Effect.runPromise(
      Effect.gen(function* () {
        const db = yield* DbService;
        yield* db.savePosition(
          makePosition({
            poolAddress: "CapitalEffPoolA111111111111111111111111111",
            positionId: "capital-a",
            depositedUsd: 300,
            currentValueUsd: 300,
          }),
        );
        yield* db.savePosition(
          makePosition({
            poolAddress: "CapitalEffPoolB111111111111111111111111111",
            positionId: "capital-b",
            depositedUsd: 500,
            currentValueUsd: 500,
          }),
        );
      }).pipe(Effect.provide(DbLive(dbPath))),
    );
    const env = childEnvironment({
      SQLITE_DB_PATH: dbPath,
      PRISM_CONFIG_DIR: testDirectory,
      PAPER_TRADING: "true",
      MAX_OPEN_POSITIONS: "4",
      AUTO_UPDATE: "false",
      WALLET_PRIVATE_KEY: "",
      PRISM_BLOOD_BIN: join(testDirectory, "missing-prism-blood-kernels"),
    });

    const jsonRun = Bun.spawnSync([process.execPath, CLI, "status", "--json"], {
      env,
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(jsonRun.exitCode).toBe(0);
    // SAFETY: CLI status --json emits the CapitalEfficiency shape from cli/status.ts.
    const parsed = JSON.parse(decode(jsonRun.stdout)) as { capitalEfficiency: CapitalEfficiency };
    const { deploymentPlan, ...efficiencyRest } = parsed.capitalEfficiency;
    expect(efficiencyRest).toEqual({
      deployedUsd: 800,
      idleCashUsd: null,
      totalEquityUsd: 800,
      deploymentPct: null,
      slotsUsed: 2,
      slotsMax: 4,
      slotUtilizationPct: 50,
      largestPositionSharePct: null,
    });
    // PR-3 additive deployment plan: paper basis $10,000, minimum-TVL $50,000
    // reference caps tickets at 0.5% x TVL = $250 across 4 slots.
    expect(deploymentPlan).toMatchObject({
      known: true,
      equityUsd: 10_000,
      slotsMax: 4,
      slotsUsed: 2,
      perTicketCapUsd: 250,
      bindingConstraint: "tvl-fraction",
      structuralMaxDeployedUsd: 1_000,
      structuralDeploymentPct: 10,
    });

    const humanRun = Bun.spawnSync([process.execPath, CLI, "status"], {
      env,
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(humanRun.exitCode).toBe(1);
    const humanError = decode(humanRun.stderr);
    expect(humanError).toContain("prism status requires the Blood renderer binary");
    expect(humanError).toContain("prism status --json");
  }, 120_000);
});

describe("paper idle cash in the harness deployment plan", () => {
  it("uses the engine paper-cash ledger (seed + realized PnL) instead of seed minus deployed", async () => {
    testDirectory = mkdtempSync(join(tmpdir(), "prism-status-paper-cash-"));
    const NOW_MS = Date.now();
    const dbPath = join(testDirectory, "prism.db");
    const runtime = ManagedRuntime.make(DbLive(dbPath));
    try {
      const db = await runtime.runPromise(DbService);
      await Effect.runPromise(
        db.savePosition(
          makePosition({
            poolAddress: "PaperLossPool111111111111111111111111111111",
            positionId: "paper-loss-1",
            positionPubKey: null,
            depositedUsd: 100,
            realizedPnlUsd: -500,
            closedAt: NOW_MS - 1000,
            paperExitedAt: NOW_MS - 1000,
          }),
        ),
      );
      const config = defaultAppConfig({ paperTrading: true, paperPortfolioUsd: 10_000 });
      const model = await Effect.runPromise(
        readHarnessReadModel({ db, config, dbPath, now: NOW_MS }),
      );
      expect(model.capitalEfficiency.deploymentPlan?.equityUsd).toBe(10_000);
      expect(model.capitalEfficiency.deploymentPlan?.cashUsd).toBe(9_500);
    } finally {
      await runtime.dispose();
    }
  });
});
