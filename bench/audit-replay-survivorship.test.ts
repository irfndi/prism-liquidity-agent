/**
 * `prism audit-replay` survivorship regression: an unpriced close (collapsed /
 * rugged / unpriced-withdrawal pool) must be explicitly counted and bounded,
 * never silently dropped from win rate / profit factor.
 *
 * Failure modes enumerated before the code:
 * - `summarizeTradeOutcomes` filters null realized PnL, so a cohort can look
 *   healthy while its worst closes are invisible;
 * - the worst-case bound must subtract every known unpriced deposit exactly
 *   once and count unpriced-without-deposit rows separately;
 * - the note must name the disclosure so a human reading `--json` knows the
 *   measured figures exclude unpriced closes.
 *
 * Verifiable artifact: `bench/tmp-e2e/audit-replay-survivorship.json`.
 */
import { describe, expect, it } from "vitest";
import fs from "fs";
import os from "os";
import path from "path";
import { fileURLToPath } from "url";
import * as Effect from "effect/Effect";
import { createDatabase } from "../engine/db.js";
import { DbLive } from "../engine/db-service.js";
import { DbService } from "../engine/services.js";
import { makePosition } from "./helpers.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CLI = path.join(__dirname, "..", "cli", "index.ts");
const ARTIFACT_DIR = path.join(__dirname, "tmp-e2e");
const ARTIFACT_PATH = path.join(ARTIFACT_DIR, "audit-replay-survivorship.json");
const POOL = "AuditReplaySurvivorship11111111111111111111111";

interface AuditReplayJson {
  readonly report: {
    readonly live: {
      readonly count: number;
      readonly closedCount: number;
      readonly unpricedCount: number;
      readonly unpricedDepositedUsd: number;
      readonly wins: number;
      readonly losses: number;
      readonly netPnlUsd: number;
      readonly winRate: number | null;
      readonly profitFactor: number | null;
    };
    readonly paper: { readonly count: number };
    readonly survivorship: {
      readonly live: {
        readonly unpricedCount: number;
        readonly unpricedDepositedUsd: number;
        readonly unpricedWithoutDepositCount: number;
        readonly worstCaseNetPnlUsd: number;
        readonly worstCaseWinRate: number | null;
        readonly worstCaseProfitFactor: number | null;
      };
      readonly paper: { readonly unpricedCount: number };
      readonly note: string;
    };
    readonly notes: ReadonlyArray<string>;
  };
}

async function seedLedger(dbPath: string): Promise<void> {
  createDatabase(dbPath).close();
  const now = Date.now();
  const layer = DbLive(dbPath);
  const effect = Effect.gen(function* () {
    const db = yield* DbService;
    const seed = (overrides: Parameters<typeof makePosition>[0]) =>
      db.savePosition(
        makePosition({
          poolAddress: POOL,
          timestamp: now - 12 * 3_600_000,
          currentValueUsd: 100,
          entrySolPriceUsd: 100,
          ...overrides,
        }),
      );
    // One measured win and one measured loss…
    yield* seed({
      positionId: "ar-win",
      positionPubKey: "ar-win",
      depositedUsd: 100,
      closedAt: now - 3 * 3_600_000,
      realizedPnlUsd: 20,
      cumulativeFeesClaimedUsd: 3,
    });
    yield* seed({
      positionId: "ar-loss",
      positionPubKey: "ar-loss",
      depositedUsd: 100,
      closedAt: now - 2 * 3_600_000,
      realizedPnlUsd: -10,
      cumulativeFeesClaimedUsd: 2,
    });
    // …and a collapsed pool whose withdrawal could not be priced (NULL).
    yield* seed({
      positionId: "ar-unpriced",
      positionPubKey: "ar-unpriced",
      depositedUsd: 60,
      currentValueUsd: 0,
      closedAt: now - 3_600_000,
      realizedPnlUsd: null,
      cumulativeFeesClaimedUsd: 4,
    });
  });
  await Effect.runPromise(Effect.provide(effect, layer));
}

interface CliRunResult {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
}

function spawnAuditReplay(dbPath: string): CliRunResult {
  const isolatedHome = fs.mkdtempSync(path.join(os.tmpdir(), "prism-audit-replay-survivorship-"));
  const sandboxInstall = path.join(isolatedHome, "install");
  fs.mkdirSync(sandboxInstall, { recursive: true });
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries({
    ...process.env,
    NO_COLOR: "1",
    HOME: isolatedHome,
    PRISM_INSTALL_DIR: sandboxInstall,
    PRISM_CONFIG_DIR: path.join(isolatedHome, ".config", "prism"),
    PRISM_DATA_DIR: path.join(isolatedHome, ".local", "share", "prism"),
  })) {
    if (value !== undefined) env[key] = value;
  }
  const result = Bun.spawnSync([process.execPath, CLI, "audit-replay", "--db", dbPath, "--json"], {
    env,
    stdout: "pipe",
    stderr: "pipe",
    timeout: 60_000,
  });
  return {
    exitCode: result.exitCode ?? -1,
    stdout: new TextDecoder().decode(result.stdout),
    stderr: new TextDecoder().decode(result.stderr),
  };
}

describe("prism audit-replay survivorship disclosure", () => {
  it("counts unpriced closes and bounds win rate / PF as if each were a full loss", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "prism-audit-replay-survivorship-db-"));
    const dbPath = path.join(dir, "prism.db");
    try {
      await seedLedger(dbPath);
      fs.mkdirSync(ARTIFACT_DIR, { recursive: true });
      const run = spawnAuditReplay(dbPath);
      expect(run.exitCode, run.stderr).toBe(0);
      fs.writeFileSync(ARTIFACT_PATH, run.stdout);

      // SAFETY: audit-replay --json emits the calibration shape asserted below.
      const output = JSON.parse(run.stdout) as AuditReplayJson;
      const live = output.report.live;
      expect(live.count).toBe(3);
      expect(live.closedCount).toBe(2);
      expect(live.unpricedCount).toBe(1);
      expect(live.unpricedDepositedUsd).toBe(60);
      expect(live.wins).toBe(1);
      expect(live.losses).toBe(1);
      // Measured stats still exclude the unpriced close…
      expect(live.netPnlUsd).toBeCloseTo(10, 9);
      expect(live.winRate).toBeCloseTo(0.5, 12);
      expect(live.profitFactor).toBeCloseTo(2, 12);

      // …but the survivorship bound treats it as a full-deposit loss.
      expect(output.report.survivorship.live).toEqual({
        unpricedCount: 1,
        unpricedDepositedUsd: 60,
        unpricedWithoutDepositCount: 0,
        worstCaseNetPnlUsd: -50,
        worstCaseWinRate: 1 / 3,
        worstCaseProfitFactor: 20 / 70,
      });
      expect(output.report.survivorship.note).toContain("full-deposit loss");
      expect(output.report.notes.join(" ")).toContain("Unpriced closes are disclosed");
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);
});
