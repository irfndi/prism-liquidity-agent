/**
 * End-to-end golden test: spawn the real CLI (`prism backtest` synthetic,
 * fixed seed) as a subprocess and verify the full path — CLI parsing →
 * ops/backtest synthetic generation → replay kernel → report — produces a
 * repeatable, byte-stable result.
 *
 * The verifiable artifact is twofold: the committed golden snapshot
 * (`__snapshots__/e2e-backtest-seed42.json`, checked by toMatchFileSnapshot)
 * and the runtime copy written to `bench/tmp-e2e/backtest-seed42.json`.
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

interface BacktestRow {
  readonly Config: string;
  readonly "Net PnL": string;
  readonly Fees: string;
  readonly IL: string;
  readonly Rebal: number;
  readonly "Win %": string;
  readonly Sharpe: string;
  readonly Admits: string;
  readonly Rejects: string;
  readonly "Exit WR": string;
  readonly "Hold(h)": string;
}

function decode(buffer: Uint8Array): string {
  return new TextDecoder().decode(buffer);
}

function stripAnsi(text: string): string {
  // oxlint-disable-next-line no-control-regex -- ANSI CSI sequences start with ESC (0x1b); stripping color codes is the point.
  return text.replace(/\u001b\[[0-9;]*m/g, "");
}

function runSeededBacktest() {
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
    PRISM_CONFIG_DIR: path.join(isolatedHome, ".config", "prism"),
    PRISM_DATA_DIR: path.join(isolatedHome, ".local", "share", "prism"),
  })) {
    if (value !== undefined) childEnv[key] = value;
  }
  const result = Bun.spawnSync(
    [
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
    ],
    { env: childEnv, stdout: "pipe", stderr: "pipe", timeout: 100_000 },
  );
  const stdout = stripAnsi(decode(result.stdout) + decode(result.stderr));
  const line = stdout.split("\n").find((l) => l.includes("Results table: "));
  if (!line) throw new Error(`backtest produced no Results table:\n${stdout.slice(-2000)}`);
  const json = line.slice(line.indexOf("Results table: ") + "Results table: ".length).trim();
  // SAFETY: the CLI logs `Results table: ${JSON.stringify(table)}` where every
  // row carries exactly the BacktestRow fields (ops/backtest.ts); the shape is
  // asserted by the explicit expectations below before any field is read.
  const rows = JSON.parse(json) as BacktestRow[];
  return { exitCode: result.exitCode ?? -1, rows };
}

describe("prism backtest (synthetic, seeded) end-to-end", () => {
  it("produces the golden seeded result, repeatably", async () => {
    const first = runSeededBacktest();
    expect(first.exitCode).toBe(0);
    expect(first.rows.map((r) => r.Config)).toEqual([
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
    // to the trailing stop → $-44.)
    expect(first.rows[0]?.["Net PnL"]).toBe("$-44");
    expect(first.rows[0]?.Admits).toBe("4/119");
    expect(first.rows[0]?.Rebal).toBe(0);

    // The verifiable artifact: the exact summary the CLI reported.
    fs.mkdirSync(ARTIFACT_DIR, { recursive: true });
    const artifact = `${JSON.stringify(first.rows, null, 2)}\n`;
    fs.writeFileSync(path.join(ARTIFACT_DIR, "backtest-seed42.json"), artifact);

    // Golden check against the committed snapshot. The existence assertion
    // matters: without --ci, vitest self-creates a missing snapshot and
    // would pass vacuously in CI if the golden file were ever lost.
    const goldenPath = path.join(__dirname, "__snapshots__", "e2e-backtest-seed42.json");
    expect(fs.existsSync(goldenPath), `golden snapshot missing: ${goldenPath}`).toBe(true);
    await expect(artifact).toMatchFileSnapshot("__snapshots__/e2e-backtest-seed42.json");

    // Repeatability: a second seeded run is byte-identical.
    const second = runSeededBacktest();
    expect(second.exitCode).toBe(0);
    expect(second.rows).toEqual(first.rows);
  }, 120_000);
});
