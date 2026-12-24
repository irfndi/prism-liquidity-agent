// Blood-default render branches for `prism scan-diag` and `prism backtest` summary.
//
// Both commands resolve the Blood binary the same way `prism tui` does and keep the
// TypeScript formatter as the fallback (one line on stderr). The committed goldens
// stay the contract: Blood output must match them, and the TS fallback must too.

import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { formatScanDiagText, renderScanDiagReport } from "../cli/scan-diag.js";
import {
  GOLDEN_DIR as SCAN_DIAG_GOLDEN_DIR,
  loadReport,
} from "../scripts/blood/scan-diag-frame.js";
import { formatBacktestSummary, renderBacktestSummary } from "../ops/backtest/summary.js";
import {
  GOLDEN_DIR as SUMMARY_GOLDEN_DIR,
  loadSummary,
} from "../scripts/blood/backtest-summary-frame.js";

function tempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

/** A stand-in Blood binary: records its subcommand and writes a fixed frame. */
function fakeBinary(dir: string, goldenPath: string, subcommandLog: string): string {
  const path = join(dir, "prism-blood-kernels");
  writeFileSync(
    path,
    `#!/bin/sh\nprintf '%s' "$1" > '${subcommandLog}'\ncat '${goldenPath}' > "$3"\n`,
  );
  chmodSync(path, 0o755);
  return path;
}

describe("scan-diag Blood default", () => {
  const fixture = join(SCAN_DIAG_GOLDEN_DIR, "full.json");
  const golden = readFileSync(join(SCAN_DIAG_GOLDEN_DIR, "frame-full.txt"), "utf8");

  it("renders through the Blood binary when it resolves", () => {
    const dir = tempDir("scan-diag-blood-");
    const log = join(dir, "subcommand.txt");
    const binary = fakeBinary(dir, join(SCAN_DIAG_GOLDEN_DIR, "frame-full.txt"), log);
    const rendered = renderScanDiagReport(loadReport(fixture), { PRISM_BLOOD_BIN: binary });
    expect(rendered.renderer).toBe("blood");
    expect(rendered.notice).toBeNull();
    expect(rendered.text).toBe(golden.replace(/\n$/, ""));
    expect(`${rendered.text}\n`).toBe(golden);
    expect(readFileSync(log, "utf8")).toBe("scan-diag");
  });

  it("falls back to the TypeScript formatter with one line on stderr", () => {
    const rendered = renderScanDiagReport(loadReport(fixture), {
      PRISM_BLOOD_BIN: "/nonexistent/prism-blood-kernels",
    });
    expect(rendered.renderer).toBe("typescript");
    expect(rendered.notice).toBe("Blood renderer unavailable — using the TypeScript formatter.");
    expect(rendered.text).toBe(formatScanDiagText(loadReport(fixture)));
    expect(`${rendered.text}\n`).toBe(golden);
  });

  it("falls back when the Blood binary fails to render", () => {
    const dir = tempDir("scan-diag-blood-fail-");
    const binary = join(dir, "prism-blood-kernels");
    writeFileSync(binary, "#!/bin/sh\nexit 1\n");
    chmodSync(binary, 0o755);
    const rendered = renderScanDiagReport(loadReport(fixture), { PRISM_BLOOD_BIN: binary });
    expect(rendered.renderer).toBe("typescript");
    expect(rendered.notice).toBe("Blood renderer failed — using the TypeScript formatter.");
    expect(`${rendered.text}\n`).toBe(golden);
  });
});

describe("backtest summary Blood default", () => {
  const fixture = join(SUMMARY_GOLDEN_DIR, "full.json");
  const golden = readFileSync(join(SUMMARY_GOLDEN_DIR, "frame-full.txt"), "utf8");

  it("renders through the Blood binary when it resolves", () => {
    const dir = tempDir("backtest-summary-blood-");
    const log = join(dir, "subcommand.txt");
    const binary = fakeBinary(dir, join(SUMMARY_GOLDEN_DIR, "frame-full.txt"), log);
    const rendered = renderBacktestSummary(loadSummary(fixture), { PRISM_BLOOD_BIN: binary });
    expect(rendered.renderer).toBe("blood");
    expect(rendered.notice).toBeNull();
    expect(rendered.text).toBe(golden.replace(/\n$/, ""));
    expect(`${rendered.text}\n`).toBe(golden);
    expect(readFileSync(log, "utf8")).toBe("backtest-summary");
  });

  it("falls back to the TypeScript formatter with one line on stderr", () => {
    const rendered = renderBacktestSummary(loadSummary(fixture), {
      PRISM_BLOOD_BIN: "/nonexistent/prism-blood-kernels",
    });
    expect(rendered.renderer).toBe("typescript");
    expect(rendered.notice).toBe("Blood renderer unavailable — using the TypeScript formatter.");
    expect(rendered.text).toBe(formatBacktestSummary(loadSummary(fixture)));
    expect(`${rendered.text}\n`).toBe(golden);
  });

  it("falls back when the Blood binary fails to render", () => {
    const dir = tempDir("backtest-summary-blood-fail-");
    const binary = join(dir, "prism-blood-kernels");
    writeFileSync(binary, "#!/bin/sh\nexit 1\n");
    chmodSync(binary, 0o755);
    const rendered = renderBacktestSummary(loadSummary(fixture), { PRISM_BLOOD_BIN: binary });
    expect(rendered.renderer).toBe("typescript");
    expect(rendered.notice).toBe("Blood renderer failed — using the TypeScript formatter.");
    expect(`${rendered.text}\n`).toBe(golden);
  });
});
