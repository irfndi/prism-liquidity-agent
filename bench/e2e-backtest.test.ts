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
  // sandbox too. PRISM_BLOOD_BIN names a missing path so binary resolution
  // fails closed deterministically regardless of the developer's machine.
  const isolatedHome = fs.mkdtempSync(path.join(os.tmpdir(), "prism-e2e-home-"));
  const sandboxInstall = path.join(isolatedHome, "install");
  fs.mkdirSync(sandboxInstall, { recursive: true });
  const childEnv: Record<string, string> = {};
  for (const [key, value] of Object.entries({
    ...process.env,
    NO_COLOR: "1",
    HOME: isolatedHome,
    PRISM_INSTALL_DIR: sandboxInstall,
    PRISM_BLOOD_BIN: path.join(isolatedHome, "missing-prism-blood-kernels"),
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
    // config at a loss on this synthetic strip. (Pre-accounting-fix replay reported
    // $-40 here by never debiting non-IL exit losses; honest settling at
    // exit value gives $-197. The ENTER-range re-centering fix — re-entries
    // used to inherit the tick-0 range and bleed instant-OOR IL — improves
    // this strip to $-127. Same-tick exit→drift-reenter guard then moved it
    // to $-129, modeled paper close costs as the CLI default debit the
    // round trips to $-170, and the replay ENTER quality chain (drift /
    // fee-IL / candidate / score / provenance confidence parity; synthetic
    // ticks now datapi-tagged) gates out the worst synthetic admissions
    // → $-47. The equity trailing stop with 2-cycle confirmation (PR3) then
    // delays one synthetic exit by a tick → $-46. TA-exhaustion parity
    // (BR8) exits one synthetic position at exhaustion instead of bleeding
    // to the trailing stop → $-44. W3-FIDELITY then added execution-reality
    // entry overhead / exit costs + capped replay fee share (B2) and
    // AppConfig-derived risk/range defaults (B4) → $-46. AX-CAP stage 2 makes
    // the ticket ceiling a fraction of equity (MAX_ENTRY_SIZE_PCT 0.05,
    // MAX_ENTRY_SIZE_USD the absolute clamp); on this synthetic strip that
    // reproduces the flat-$500 result exactly, at $-46. (At a 0.1 ceiling the
    // same strip reported $-45, which is one of the reasons 0.05 ships.)
    expect(firstRows[0]?.["Net PnL"]).toBeCloseTo(-45.78, 2);
    expect(firstRows[0]?.Admits).toBe("4/119");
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
