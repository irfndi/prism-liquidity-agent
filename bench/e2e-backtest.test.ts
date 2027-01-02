/**
 * End-to-end golden test: spawn the real CLI (`prism backtest` synthetic,
 * fixed seed) as a subprocess and verify the full path — CLI parsing →
 * ops/backtest synthetic generation → replay kernel → report — produces a
 * repeatable, structurally equal result.
 *
 * The text summary requires the Blood renderer binary, so the compute check
 * reads the `--json` report; the renderer contract itself is covered by
 * bench/blood-command-render.test.ts against the committed goldens.
 */
import { describe, it, expect } from "vitest";
import fs from "fs";
import os from "os";
import path from "path";
import { fileURLToPath } from "url";
import { bloodBinaryPath } from "../engine/blood-binary-path.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CLI = path.join(__dirname, "..", "cli", "index.ts");
const POOL = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v"; // USDC mint (stable id only)
const ARTIFACT_DIR = path.join(__dirname, "tmp-e2e");

interface BacktestConfigJson {
  readonly name: string;
  readonly result: {
    readonly netPnlUsd: number;
    readonly totalRebalances: number;
    readonly admitted?: number;
    readonly enterAttempts?: number;
    readonly openPositionAtEnd?: boolean;
    readonly openPositionMarkDeltaUsd?: number | null;
  };
}

interface BacktestJson {
  readonly pools: ReadonlyArray<{ readonly configs: ReadonlyArray<BacktestConfigJson> }>;
}

interface BacktestRow {
  readonly Config: string;
  readonly "Net PnL": number;
  readonly Rebal: number;
  readonly Admits: string;
}

function parseRows(stdout: string): BacktestRow[] {
  // SAFETY: backtest --json emits the structured report shape asserted below.
  const report = JSON.parse(stdout) as BacktestJson;
  const configs = report.pools[0]?.configs ?? [];
  return configs.map((config) => ({
    Config: config.name,
    "Net PnL": config.result.netPnlUsd,
    Rebal: config.result.totalRebalances,
    Admits: `${config.result.admitted ?? 0}/${config.result.enterAttempts ?? 0}`,
  }));
}

function decode(buffer: Uint8Array): string {
  return new TextDecoder().decode(buffer);
}

function stripAnsi(text: string): string {
  // oxlint-disable-next-line no-control-regex -- ANSI CSI sequences start with ESC (0x1b); stripping color codes is the point.
  return text.replace(/\u001b\[[0-9;]*m/g, "");
}

function spawnSeededBacktest(jsonMode: boolean) {
  // Hermetic: the CLI loads the prism config dir + .env and appends to the
  // audit log at startup. HOME isolation alone is NOT enough: when running
  // from a source checkout that contains `.env`, paths.ts resolves config/
  // data dirs to the checkout regardless of HOME. So also pin
  // PRISM_INSTALL_DIR to an empty sandbox dir (not a source install, so the
  // resolver falls back to the env config/data dirs) and point those at the
  // sandbox too.
  const isolatedHome = fs.mkdtempSync(path.join(os.tmpdir(), "prism-e2e-home-"));
  const sandboxInstall = path.join(isolatedHome, "install");
  fs.mkdirSync(sandboxInstall, { recursive: true });
  const childEnv: Record<string, string> = {};
  for (const [key, value] of Object.entries({
    ...process.env,
    NO_COLOR: "1",
    HOME: isolatedHome,
    PRISM_INSTALL_DIR: sandboxInstall,
    // Replay is Blood-primary in --json mode: the spawned CLI needs the
    // resolved binary (real toolchain or test shim). The text renderer path
    // keeps the intentionally missing binary to assert its error contract.
    PRISM_BLOOD_BIN: jsonMode
      ? (bloodBinaryPath(process.env) ?? path.join(isolatedHome, "missing-prism-blood-kernels"))
      : path.join(isolatedHome, "missing-prism-blood-kernels"),
    PRISM_CONFIG_DIR: path.join(isolatedHome, ".config", "prism"),
    PRISM_DATA_DIR: path.join(isolatedHome, ".local", "share", "prism"),
  })) {
    if (value !== undefined) childEnv[key] = value;
  }
  const args = [
    process.execPath,
    CLI,
    "backtest",
    "--source",
    "synthetic",
    "--seed",
    "42",
    "--days",
    "3",
    "--pools",
    POOL,
  ];
  if (jsonMode) args.push("--json");
  const result = Bun.spawnSync(args, {
    env: childEnv,
    stdout: "pipe",
    stderr: "pipe",
    timeout: 100_000,
  });
  return {
    exitCode: result.exitCode ?? -1,
    stdout: stripAnsi(decode(result.stdout)),
    stderr: stripAnsi(decode(result.stderr)),
  };
}

describe("prism backtest (synthetic, seeded) end-to-end", () => {
  it("produces the seeded result, repeatably", async () => {
    const first = spawnSeededBacktest(true);
    expect(first.exitCode, first.stderr).toBe(0);
    const firstRows = parseRows(first.stdout);
    expect(firstRows.map((r) => r.Config)).toEqual([
      "C1-conservative",
      "C2-balanced",
      "C3-aggressive",
      "C4-wide-patient",
    ]);
    // Independent expectations from the reference run (not snapshot-derived):
    // seed 42 / 3 days admits a handful of entries under the conservative
    // config. The expected-profit gate now uses the capped active-bin share
    // (≤ 5× concentration) instead of the old uncapped 25×–50× model, and the
    // TA-exhaustion relative profit floor (1% of deposit) lets winners run
    // past micro-wins, so the conservative config admits 3 of 98 attempts.
    //
    // Survivorship fix: this strip ends with a position still open. The old
    // +$13.7416 net valued that position at its BOOKED size, silently omitting
    // its mark-down; the replay now marks it to the final tick (disclosed as
    // openPositionAtEnd/openPositionMarkDeltaUsd, not added to the realized
    // win-rate census), so net is +$13.7416 − $7.5367 = +$6.2050.
    expect(firstRows[0]?.["Net PnL"]).toBeCloseTo(6.2049, 2);
    // SAFETY: backtest --json emits the structured report shape asserted below.
    const json = JSON.parse(first.stdout) as BacktestJson;
    const firstResult = json.pools[0]?.configs[0]?.result;
    expect(firstResult?.openPositionAtEnd).toBe(true);
    expect(firstResult?.openPositionMarkDeltaUsd).toBeCloseTo(-7.5367, 2);
    expect(firstRows[0]?.Admits).toBe("3/98");
    expect(firstRows[0]?.Rebal).toBe(0);

    // The verifiable artifact: the exact seeded rows the CLI computed.
    fs.mkdirSync(ARTIFACT_DIR, { recursive: true });
    const artifact = `${JSON.stringify(firstRows, null, 2)}\n`;
    fs.writeFileSync(path.join(ARTIFACT_DIR, "backtest-seed42.json"), artifact);

    // Repeatability: a second seeded run produces structurally equal results.
    const second = spawnSeededBacktest(true);
    expect(second.exitCode, second.stderr).toBe(0);
    expect(parseRows(second.stdout)).toEqual(firstRows);
  }, 120_000);

  it("exits with an actionable error when the Blood binary is unavailable", () => {
    const run = spawnSeededBacktest(false);
    expect(run.exitCode).toBe(1);
    expect(run.stderr).toContain("prism backtest requires the Blood renderer binary");
    expect(run.stderr).toContain("reinstall Prism");
    expect(run.stderr).toContain("bun run scripts/blood/parity.ts --build");
    expect(run.stderr).not.toContain("    at ");
  }, 120_000);
});
