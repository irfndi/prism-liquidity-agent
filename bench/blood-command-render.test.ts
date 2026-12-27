// Blood-default render branches for `prism scan-diag`, `prism backtest` summary,
// `prism forensics`, `prism audit-replay`, the venue paper reports, `prism report`,
// `prism doctor`, the proposal preview card and `prism watch`.
//
// All commands render through the Blood binary using the same resolution order as
// `prism tui`, and fail honestly with an actionable message when no binary resolves or
// it cannot render. The committed goldens under native/blood/golden/ are the contracts.

import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { renderAuditReplayReport, type AuditReplayOutput } from "../cli/audit-replay.js";
import { renderForensicsReport, type ForensicsDocument } from "../cli/forensics.js";
import { renderVenuePaperReport } from "../cli/lib/venue-paper-render.js";
import { renderPortfolioReport, type PortfolioDocument } from "../cli/portfolio.js";
import { renderDoctorReport, type DoctorReport } from "../cli/doctor.js";
import { renderProposalPreviewCard } from "../cli/proposals.js";
import { renderReportText } from "../cli/report.js";
import { renderPnlAuditReport, type PnlAuditFrameDocument } from "../cli/pnl-audit.js";
import { renderStatusFrame, type StatusFrameDocument } from "../cli/status.js";
import { renderScanDiagReport, type ScanDiagReport } from "../cli/scan-diag.js";
import { renderWatchDashboard, type WatchStatus } from "../cli/watch.js";
import type { ReportAnalytics } from "../engine/report-analytics.js";
import { renderBacktestSummary, type BacktestSummary } from "../ops/backtest/summary.js";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const SCAN_DIAG_GOLDEN_DIR = join(ROOT, "native/blood/golden/scan-diag");
const SUMMARY_GOLDEN_DIR = join(ROOT, "native/blood/golden/backtest-summary");
const FORENSICS_GOLDEN_DIR = join(ROOT, "native/blood/golden/forensics");
const AUDIT_REPLAY_GOLDEN_DIR = join(ROOT, "native/blood/golden/audit-replay");
const VENUE_PAPER_GOLDEN_DIR = join(ROOT, "native/blood/golden/venue-paper");
const REPORT_GOLDEN_DIR = join(ROOT, "native/blood/golden/report");
const PORTFOLIO_GOLDEN_DIR = join(ROOT, "native/blood/golden/portfolio");
const STATUS_GOLDEN_DIR = join(ROOT, "native/blood/golden/status");
const PNL_AUDIT_GOLDEN_DIR = join(ROOT, "native/blood/golden/pnl-audit");
const DOCTOR_GOLDEN_DIR = join(ROOT, "native/blood/golden/doctor");
const PROPOSALS_GOLDEN_DIR = join(ROOT, "native/blood/golden/proposals");
const WATCH_GOLDEN_DIR = join(ROOT, "native/blood/golden/watch");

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

function failingBinary(dir: string): string {
  const path = join(dir, "prism-blood-kernels");
  writeFileSync(path, "#!/bin/sh\nexit 1\n");
  chmodSync(path, 0o755);
  return path;
}

function scanDiagReport(): ScanDiagReport {
  // SAFETY: full.json is the committed `prism scan-diag --json` fixture.
  return JSON.parse(
    readFileSync(join(SCAN_DIAG_GOLDEN_DIR, "full.json"), "utf8"),
  ) as ScanDiagReport;
}

function backtestSummary(): BacktestSummary {
  // SAFETY: full.json is the committed BacktestSummary fixture.
  return JSON.parse(readFileSync(join(SUMMARY_GOLDEN_DIR, "full.json"), "utf8")) as BacktestSummary;
}

function forensicsDocument(): ForensicsDocument {
  // SAFETY: full.json is the committed forensics document fixture.
  return JSON.parse(
    readFileSync(join(FORENSICS_GOLDEN_DIR, "full.json"), "utf8"),
  ) as ForensicsDocument;
}

function auditReplayOutput(): AuditReplayOutput {
  // SAFETY: full.json is the committed audit-replay document fixture.
  return JSON.parse(
    readFileSync(join(AUDIT_REPLAY_GOLDEN_DIR, "full.json"), "utf8"),
  ) as AuditReplayOutput;
}

type VenuePaperDocument = Parameters<typeof renderVenuePaperReport>[1];

function venuePaperDocument(name: string): VenuePaperDocument {
  // SAFETY: <name>.json is a committed venue-paper renderer document fixture.
  return JSON.parse(
    readFileSync(join(VENUE_PAPER_GOLDEN_DIR, `${name}.json`), "utf8"),
  ) as VenuePaperDocument;
}

interface ReportWrapper {
  readonly report: ReportAnalytics;
  readonly charts: boolean;
}

function reportWrapper(name: string): ReportWrapper {
  // SAFETY: <name>.json is a committed report renderer wrapper fixture (`{ report, charts }`).
  return JSON.parse(readFileSync(join(REPORT_GOLDEN_DIR, `${name}.json`), "utf8")) as ReportWrapper;
}

function statusDocument(name: string): StatusFrameDocument {
  // SAFETY: <name>.json is a committed status renderer document fixture.
  return JSON.parse(
    readFileSync(join(STATUS_GOLDEN_DIR, `${name}.json`), "utf8"),
  ) as StatusFrameDocument;
}

function pnlAuditDocument(name: string): PnlAuditFrameDocument {
  // SAFETY: <name>.json is a committed pnl-audit renderer document fixture.
  return JSON.parse(
    readFileSync(join(PNL_AUDIT_GOLDEN_DIR, `${name}.json`), "utf8"),
  ) as PnlAuditFrameDocument;
}

function portfolioDocument(name: string): PortfolioDocument {
  // SAFETY: <name>.json is a committed portfolio renderer document fixture.
  return JSON.parse(
    readFileSync(join(PORTFOLIO_GOLDEN_DIR, `${name}.json`), "utf8"),
  ) as PortfolioDocument;
}

describe("scan-diag Blood render", () => {
  const golden = readFileSync(join(SCAN_DIAG_GOLDEN_DIR, "frame-full.txt"), "utf8");

  it("renders through the Blood binary when it resolves", () => {
    const dir = tempDir("scan-diag-blood-");
    const log = join(dir, "subcommand.txt");
    const binary = fakeBinary(dir, join(SCAN_DIAG_GOLDEN_DIR, "frame-full.txt"), log);
    const text = renderScanDiagReport(scanDiagReport(), { PRISM_BLOOD_BIN: binary });
    expect(text).toBe(golden.replace(/\n$/, ""));
    expect(readFileSync(log, "utf8")).toBe("scan-diag");
  });

  it("fails with an actionable message when no Blood binary resolves", () => {
    expect(() =>
      renderScanDiagReport(scanDiagReport(), {
        PRISM_BLOOD_BIN: "/nonexistent/prism-blood-kernels",
      }),
    ).toThrow(
      /prism scan-diag requires the Blood renderer binary.*reinstall Prism.*lib\/prism-blood-kernels.*PRISM_BLOOD_BIN.*bun run scripts\/blood\/parity\.ts --build.*prism scan-diag --json/s,
    );
  });

  it("fails with an actionable message when the Blood binary cannot render", () => {
    const binary = failingBinary(tempDir("scan-diag-blood-fail-"));
    expect(() => renderScanDiagReport(scanDiagReport(), { PRISM_BLOOD_BIN: binary })).toThrow(
      /prism scan-diag failed to render with the Blood binary.*reinstall Prism.*bun run scripts\/blood\/parity\.ts --build.*prism scan-diag --json/s,
    );
  });
});

describe("backtest summary Blood render", () => {
  const golden = readFileSync(join(SUMMARY_GOLDEN_DIR, "frame-full.txt"), "utf8");

  it("renders through the Blood binary when it resolves", () => {
    const dir = tempDir("backtest-summary-blood-");
    const log = join(dir, "subcommand.txt");
    const binary = fakeBinary(dir, join(SUMMARY_GOLDEN_DIR, "frame-full.txt"), log);
    const text = renderBacktestSummary(backtestSummary(), { PRISM_BLOOD_BIN: binary });
    expect(text).toBe(golden.replace(/\n$/, ""));
    expect(readFileSync(log, "utf8")).toBe("backtest-summary");
  });

  it("fails with an actionable message when no Blood binary resolves", () => {
    expect(() =>
      renderBacktestSummary(backtestSummary(), {
        PRISM_BLOOD_BIN: "/nonexistent/prism-blood-kernels",
      }),
    ).toThrow(
      /prism backtest requires the Blood renderer binary.*reinstall Prism.*lib\/prism-blood-kernels.*PRISM_BLOOD_BIN.*bun run scripts\/blood\/parity\.ts --build.*prism backtest --json/s,
    );
  });

  it("fails with an actionable message when the Blood binary cannot render", () => {
    const binary = failingBinary(tempDir("backtest-summary-blood-fail-"));
    expect(() => renderBacktestSummary(backtestSummary(), { PRISM_BLOOD_BIN: binary })).toThrow(
      /prism backtest failed to render with the Blood binary.*reinstall Prism.*bun run scripts\/blood\/parity\.ts --build.*prism backtest --json/s,
    );
  });
});

describe("forensics Blood render", () => {
  const golden = readFileSync(join(FORENSICS_GOLDEN_DIR, "frame-full.txt"), "utf8");

  it("renders through the Blood binary when it resolves", () => {
    const dir = tempDir("forensics-blood-");
    const log = join(dir, "subcommand.txt");
    const binary = fakeBinary(dir, join(FORENSICS_GOLDEN_DIR, "frame-full.txt"), log);
    const text = renderForensicsReport(forensicsDocument(), { PRISM_BLOOD_BIN: binary });
    expect(text).toBe(golden.replace(/\n$/, ""));
    expect(readFileSync(log, "utf8")).toBe("forensics");
  });

  it("fails with an actionable message when no Blood binary resolves", () => {
    expect(() =>
      renderForensicsReport(forensicsDocument(), {
        PRISM_BLOOD_BIN: "/nonexistent/prism-blood-kernels",
      }),
    ).toThrow(
      /prism forensics requires the Blood renderer binary.*reinstall Prism.*lib\/prism-blood-kernels.*PRISM_BLOOD_BIN.*bun run scripts\/blood\/parity\.ts --build.*prism forensics --json/s,
    );
  });

  it("fails with an actionable message when the Blood binary cannot render", () => {
    const binary = failingBinary(tempDir("forensics-blood-fail-"));
    expect(() => renderForensicsReport(forensicsDocument(), { PRISM_BLOOD_BIN: binary })).toThrow(
      /prism forensics failed to render with the Blood binary.*reinstall Prism.*bun run scripts\/blood\/parity\.ts --build.*prism forensics --json/s,
    );
  });
});

describe("audit-replay Blood render", () => {
  const golden = readFileSync(join(AUDIT_REPLAY_GOLDEN_DIR, "frame-full.txt"), "utf8");

  it("renders through the Blood binary when it resolves", () => {
    const dir = tempDir("audit-replay-blood-");
    const log = join(dir, "subcommand.txt");
    const binary = fakeBinary(dir, join(AUDIT_REPLAY_GOLDEN_DIR, "frame-full.txt"), log);
    const text = renderAuditReplayReport(auditReplayOutput(), { PRISM_BLOOD_BIN: binary });
    expect(text).toBe(golden.replace(/\n$/, ""));
    expect(readFileSync(log, "utf8")).toBe("audit-replay");
  });

  it("fails with an actionable message when no Blood binary resolves", () => {
    expect(() =>
      renderAuditReplayReport(auditReplayOutput(), {
        PRISM_BLOOD_BIN: "/nonexistent/prism-blood-kernels",
      }),
    ).toThrow(
      /prism audit-replay requires the Blood renderer binary.*reinstall Prism.*lib\/prism-blood-kernels.*PRISM_BLOOD_BIN.*bun run scripts\/blood\/parity\.ts --build.*prism audit-replay --json/s,
    );
  });

  it("fails with an actionable message when the Blood binary cannot render", () => {
    const binary = failingBinary(tempDir("audit-replay-blood-fail-"));
    expect(() => renderAuditReplayReport(auditReplayOutput(), { PRISM_BLOOD_BIN: binary })).toThrow(
      /prism audit-replay failed to render with the Blood binary.*reinstall Prism.*bun run scripts\/blood\/parity\.ts --build.*prism audit-replay --json/s,
    );
  });
});

describe("venue-paper Blood render", () => {
  const golden = readFileSync(join(VENUE_PAPER_GOLDEN_DIR, "frame-full.txt"), "utf8");

  it("renders through the Blood binary when it resolves", () => {
    const dir = tempDir("venue-paper-blood-");
    const log = join(dir, "subcommand.txt");
    const binary = fakeBinary(dir, join(VENUE_PAPER_GOLDEN_DIR, "frame-full.txt"), log);
    const text = renderVenuePaperReport("prism dlmm-pro-paper status", venuePaperDocument("full"), {
      PRISM_BLOOD_BIN: binary,
    });
    expect(text).toBe(golden.replace(/\n$/, ""));
    expect(readFileSync(log, "utf8")).toBe("venue-paper");
  });

  it("routes list, history and every venue through the one venue-paper subcommand", () => {
    const cases: ReadonlyArray<readonly [string, string]> = [
      ["empty", "prism orca-paper"],
      ["dlmm-pro-list", "prism dlmm-pro-paper list"],
      ["dlmm-pro-history", "prism dlmm-pro-paper history"],
      ["orca-summary", "prism orca-paper"],
      ["raydium-summary", "prism raydium-paper"],
    ];
    for (const [name, command] of cases) {
      const dir = tempDir(`venue-paper-${name}-`);
      const log = join(dir, "subcommand.txt");
      const goldenPath = join(VENUE_PAPER_GOLDEN_DIR, `frame-${name}.txt`);
      const binary = fakeBinary(dir, goldenPath, log);
      const text = renderVenuePaperReport(command, venuePaperDocument(name), {
        PRISM_BLOOD_BIN: binary,
      });
      expect(`${text}\n`).toBe(readFileSync(goldenPath, "utf8"));
      expect(readFileSync(log, "utf8")).toBe("venue-paper");
    }
  });

  it("fails with an actionable message when no Blood binary resolves", () => {
    expect(() =>
      renderVenuePaperReport("prism dlmm-pro-paper status", venuePaperDocument("full"), {
        PRISM_BLOOD_BIN: "/nonexistent/prism-blood-kernels",
      }),
    ).toThrow(
      /prism dlmm-pro-paper status requires the Blood renderer binary.*reinstall Prism.*lib\/prism-blood-kernels.*PRISM_BLOOD_BIN.*bun run scripts\/blood\/parity\.ts --build.*prism dlmm-pro-paper status --json/s,
    );
  });

  it("fails with an actionable message when the Blood binary cannot render", () => {
    const binary = failingBinary(tempDir("venue-paper-blood-fail-"));
    expect(() =>
      renderVenuePaperReport("prism orca-paper", venuePaperDocument("orca-summary"), {
        PRISM_BLOOD_BIN: binary,
      }),
    ).toThrow(
      /prism orca-paper failed to render with the Blood binary.*reinstall Prism.*bun run scripts\/blood\/parity\.ts --build.*prism orca-paper --json/s,
    );
  });
});

describe("report Blood render", () => {
  function reportBinary(
    dir: string,
    goldenPath: string,
    subcommandLog: string,
    payloadLog: string,
  ): string {
    const path = join(dir, "prism-blood-kernels");
    writeFileSync(
      path,
      `#!/bin/sh\nprintf '%s' "$1" > '${subcommandLog}'\ncat "$2" > '${payloadLog}'\ncat '${goldenPath}' > "$3"\n`,
    );
    chmodSync(path, 0o755);
    return path;
  }

  it("renders the full and minimal goldens and forwards the charts flag", () => {
    const full = reportWrapper("full");
    const fullGolden = readFileSync(join(REPORT_GOLDEN_DIR, "frame-full.txt"), "utf8");
    const dir = tempDir("report-blood-");
    const log = join(dir, "subcommand.txt");
    const payloadLog = join(dir, "payload.json");
    const binary = reportBinary(dir, join(REPORT_GOLDEN_DIR, "frame-full.txt"), log, payloadLog);
    const text = renderReportText(full.report, { charts: true }, { PRISM_BLOOD_BIN: binary });
    expect(text).toBe(fullGolden.replace(/\n$/, ""));
    expect(readFileSync(log, "utf8")).toBe("report");
    // SAFETY: our own renderer wrapper JSON; a parse failure is a test failure.
    const payload = JSON.parse(readFileSync(payloadLog, "utf8")) as {
      readonly report: ReportAnalytics;
      readonly charts: boolean;
    };
    expect(payload.charts).toBe(true);
    expect(Object.keys(payload.report.performance.quarantinedByReason)).toEqual([
      "tx_history_backfill",
      "empty_reap",
      "zero_fill_unverified",
      "zero_deposit",
    ]);

    const minimal = reportWrapper("minimal");
    const minimalGolden = readFileSync(join(REPORT_GOLDEN_DIR, "frame-minimal.txt"), "utf8");
    const minimalDir = tempDir("report-blood-minimal-");
    const minimalLog = join(minimalDir, "subcommand.txt");
    const minimalPayloadLog = join(minimalDir, "payload.json");
    const minimalBinary = reportBinary(
      minimalDir,
      join(REPORT_GOLDEN_DIR, "frame-minimal.txt"),
      minimalLog,
      minimalPayloadLog,
    );
    const minimalText = renderReportText(minimal.report, {}, { PRISM_BLOOD_BIN: minimalBinary });
    expect(minimalText).toBe(minimalGolden.replace(/\n$/, ""));
    expect(`${minimalText}\n`).toBe(minimalGolden);
    expect(readFileSync(minimalLog, "utf8")).toBe("report");
    // SAFETY: our own renderer wrapper JSON; a parse failure is a test failure.
    const minimalPayload = JSON.parse(readFileSync(minimalPayloadLog, "utf8")) as {
      readonly charts: boolean;
    };
    expect(minimalPayload.charts).toBe(false);
  });

  it("fails with an actionable message when no Blood binary resolves", () => {
    expect(() =>
      renderReportText(
        reportWrapper("full").report,
        { charts: true },
        {
          PRISM_BLOOD_BIN: "/nonexistent/prism-blood-kernels",
        },
      ),
    ).toThrow(
      /prism report requires the Blood renderer binary.*reinstall Prism.*lib\/prism-blood-kernels.*PRISM_BLOOD_BIN.*bun run scripts\/blood\/parity\.ts --build.*prism report --json/s,
    );
  });

  it("fails with an actionable message when the Blood binary cannot render", () => {
    const binary = failingBinary(tempDir("report-blood-fail-"));
    expect(() =>
      renderReportText(reportWrapper("full").report, { charts: true }, { PRISM_BLOOD_BIN: binary }),
    ).toThrow(
      /prism report failed to render with the Blood binary.*reinstall Prism.*bun run scripts\/blood\/parity\.ts --build.*prism report --json/s,
    );
  });
});

describe("scan-diag Blood render", () => {
  const golden = readFileSync(join(SCAN_DIAG_GOLDEN_DIR, "frame-full.txt"), "utf8");

  it("renders through the Blood binary when it resolves", () => {
    const dir = tempDir("scan-diag-blood-");
    const log = join(dir, "subcommand.txt");
    const binary = fakeBinary(dir, join(SCAN_DIAG_GOLDEN_DIR, "frame-full.txt"), log);
    const text = renderScanDiagReport(scanDiagReport(), { PRISM_BLOOD_BIN: binary });
    expect(text).toBe(golden.replace(/\n$/, ""));
    expect(readFileSync(log, "utf8")).toBe("scan-diag");
  });

  it("fails with an actionable message when no Blood binary resolves", () => {
    expect(() =>
      renderScanDiagReport(scanDiagReport(), {
        PRISM_BLOOD_BIN: "/nonexistent/prism-blood-kernels",
      }),
    ).toThrow(
      /prism scan-diag requires the Blood renderer binary.*reinstall Prism.*lib\/prism-blood-kernels.*PRISM_BLOOD_BIN.*bun run scripts\/blood\/parity\.ts --build.*prism scan-diag --json/s,
    );
  });

  it("fails with an actionable message when the Blood binary cannot render", () => {
    const binary = failingBinary(tempDir("scan-diag-blood-fail-"));
    expect(() => renderScanDiagReport(scanDiagReport(), { PRISM_BLOOD_BIN: binary })).toThrow(
      /prism scan-diag failed to render with the Blood binary.*reinstall Prism.*bun run scripts\/blood\/parity\.ts --build.*prism scan-diag --json/s,
    );
  });
});

describe("backtest summary Blood render", () => {
  const golden = readFileSync(join(SUMMARY_GOLDEN_DIR, "frame-full.txt"), "utf8");

  it("renders through the Blood binary when it resolves", () => {
    const dir = tempDir("backtest-summary-blood-");
    const log = join(dir, "subcommand.txt");
    const binary = fakeBinary(dir, join(SUMMARY_GOLDEN_DIR, "frame-full.txt"), log);
    const text = renderBacktestSummary(backtestSummary(), { PRISM_BLOOD_BIN: binary });
    expect(text).toBe(golden.replace(/\n$/, ""));
    expect(readFileSync(log, "utf8")).toBe("backtest-summary");
  });

  it("fails with an actionable message when no Blood binary resolves", () => {
    expect(() =>
      renderBacktestSummary(backtestSummary(), {
        PRISM_BLOOD_BIN: "/nonexistent/prism-blood-kernels",
      }),
    ).toThrow(
      /prism backtest requires the Blood renderer binary.*reinstall Prism.*lib\/prism-blood-kernels.*PRISM_BLOOD_BIN.*bun run scripts\/blood\/parity\.ts --build.*prism backtest --json/s,
    );
  });

  it("fails with an actionable message when the Blood binary cannot render", () => {
    const binary = failingBinary(tempDir("backtest-summary-blood-fail-"));
    expect(() => renderBacktestSummary(backtestSummary(), { PRISM_BLOOD_BIN: binary })).toThrow(
      /prism backtest failed to render with the Blood binary.*reinstall Prism.*bun run scripts\/blood\/parity\.ts --build.*prism backtest --json/s,
    );
  });
});

describe("forensics Blood render", () => {
  const golden = readFileSync(join(FORENSICS_GOLDEN_DIR, "frame-full.txt"), "utf8");

  it("renders through the Blood binary when it resolves", () => {
    const dir = tempDir("forensics-blood-");
    const log = join(dir, "subcommand.txt");
    const binary = fakeBinary(dir, join(FORENSICS_GOLDEN_DIR, "frame-full.txt"), log);
    const text = renderForensicsReport(forensicsDocument(), { PRISM_BLOOD_BIN: binary });
    expect(text).toBe(golden.replace(/\n$/, ""));
    expect(readFileSync(log, "utf8")).toBe("forensics");
  });

  it("fails with an actionable message when no Blood binary resolves", () => {
    expect(() =>
      renderForensicsReport(forensicsDocument(), {
        PRISM_BLOOD_BIN: "/nonexistent/prism-blood-kernels",
      }),
    ).toThrow(
      /prism forensics requires the Blood renderer binary.*reinstall Prism.*lib\/prism-blood-kernels.*PRISM_BLOOD_BIN.*bun run scripts\/blood\/parity\.ts --build.*prism forensics --json/s,
    );
  });

  it("fails with an actionable message when the Blood binary cannot render", () => {
    const binary = failingBinary(tempDir("forensics-blood-fail-"));
    expect(() => renderForensicsReport(forensicsDocument(), { PRISM_BLOOD_BIN: binary })).toThrow(
      /prism forensics failed to render with the Blood binary.*reinstall Prism.*bun run scripts\/blood\/parity\.ts --build.*prism forensics --json/s,
    );
  });
});

describe("audit-replay Blood render", () => {
  const golden = readFileSync(join(AUDIT_REPLAY_GOLDEN_DIR, "frame-full.txt"), "utf8");

  it("renders through the Blood binary when it resolves", () => {
    const dir = tempDir("audit-replay-blood-");
    const log = join(dir, "subcommand.txt");
    const binary = fakeBinary(dir, join(AUDIT_REPLAY_GOLDEN_DIR, "frame-full.txt"), log);
    const text = renderAuditReplayReport(auditReplayOutput(), { PRISM_BLOOD_BIN: binary });
    expect(text).toBe(golden.replace(/\n$/, ""));
    expect(readFileSync(log, "utf8")).toBe("audit-replay");
  });

  it("fails with an actionable message when no Blood binary resolves", () => {
    expect(() =>
      renderAuditReplayReport(auditReplayOutput(), {
        PRISM_BLOOD_BIN: "/nonexistent/prism-blood-kernels",
      }),
    ).toThrow(
      /prism audit-replay requires the Blood renderer binary.*reinstall Prism.*lib\/prism-blood-kernels.*PRISM_BLOOD_BIN.*bun run scripts\/blood\/parity\.ts --build.*prism audit-replay --json/s,
    );
  });

  it("fails with an actionable message when the Blood binary cannot render", () => {
    const binary = failingBinary(tempDir("audit-replay-blood-fail-"));
    expect(() => renderAuditReplayReport(auditReplayOutput(), { PRISM_BLOOD_BIN: binary })).toThrow(
      /prism audit-replay failed to render with the Blood binary.*reinstall Prism.*bun run scripts\/blood\/parity\.ts --build.*prism audit-replay --json/s,
    );
  });
});

describe("venue-paper Blood render", () => {
  const golden = readFileSync(join(VENUE_PAPER_GOLDEN_DIR, "frame-full.txt"), "utf8");

  it("renders through the Blood binary when it resolves", () => {
    const dir = tempDir("venue-paper-blood-");
    const log = join(dir, "subcommand.txt");
    const binary = fakeBinary(dir, join(VENUE_PAPER_GOLDEN_DIR, "frame-full.txt"), log);
    const text = renderVenuePaperReport("prism dlmm-pro-paper status", venuePaperDocument("full"), {
      PRISM_BLOOD_BIN: binary,
    });
    expect(text).toBe(golden.replace(/\n$/, ""));
    expect(readFileSync(log, "utf8")).toBe("venue-paper");
  });

  it("routes list, history and every venue through the one venue-paper subcommand", () => {
    const cases: ReadonlyArray<readonly [string, string]> = [
      ["empty", "prism orca-paper"],
      ["dlmm-pro-list", "prism dlmm-pro-paper list"],
      ["dlmm-pro-history", "prism dlmm-pro-paper history"],
      ["orca-summary", "prism orca-paper"],
      ["raydium-summary", "prism raydium-paper"],
    ];
    for (const [name, command] of cases) {
      const dir = tempDir(`venue-paper-${name}-`);
      const log = join(dir, "subcommand.txt");
      const goldenPath = join(VENUE_PAPER_GOLDEN_DIR, `frame-${name}.txt`);
      const binary = fakeBinary(dir, goldenPath, log);
      const text = renderVenuePaperReport(command, venuePaperDocument(name), {
        PRISM_BLOOD_BIN: binary,
      });
      expect(`${text}\n`).toBe(readFileSync(goldenPath, "utf8"));
      expect(readFileSync(log, "utf8")).toBe("venue-paper");
    }
  });

  it("fails with an actionable message when no Blood binary resolves", () => {
    expect(() =>
      renderVenuePaperReport("prism dlmm-pro-paper status", venuePaperDocument("full"), {
        PRISM_BLOOD_BIN: "/nonexistent/prism-blood-kernels",
      }),
    ).toThrow(
      /prism dlmm-pro-paper status requires the Blood renderer binary.*reinstall Prism.*lib\/prism-blood-kernels.*PRISM_BLOOD_BIN.*bun run scripts\/blood\/parity\.ts --build.*prism dlmm-pro-paper status --json/s,
    );
  });

  it("fails with an actionable message when the Blood binary cannot render", () => {
    const binary = failingBinary(tempDir("venue-paper-blood-fail-"));
    expect(() =>
      renderVenuePaperReport("prism orca-paper", venuePaperDocument("orca-summary"), {
        PRISM_BLOOD_BIN: binary,
      }),
    ).toThrow(
      /prism orca-paper failed to render with the Blood binary.*reinstall Prism.*bun run scripts\/blood\/parity\.ts --build.*prism orca-paper --json/s,
    );
  });
});

describe("report Blood render", () => {
  function reportBinary(
    dir: string,
    goldenPath: string,
    subcommandLog: string,
    payloadLog: string,
  ): string {
    const path = join(dir, "prism-blood-kernels");
    writeFileSync(
      path,
      `#!/bin/sh\nprintf '%s' "$1" > '${subcommandLog}'\ncat "$2" > '${payloadLog}'\ncat '${goldenPath}' > "$3"\n`,
    );
    chmodSync(path, 0o755);
    return path;
  }

  it("renders the full and minimal goldens and forwards the charts flag", () => {
    const full = reportWrapper("full");
    const fullGolden = readFileSync(join(REPORT_GOLDEN_DIR, "frame-full.txt"), "utf8");
    const dir = tempDir("report-blood-");
    const log = join(dir, "subcommand.txt");
    const payloadLog = join(dir, "payload.json");
    const binary = reportBinary(dir, join(REPORT_GOLDEN_DIR, "frame-full.txt"), log, payloadLog);
    const text = renderReportText(full.report, { charts: true }, { PRISM_BLOOD_BIN: binary });
    expect(text).toBe(fullGolden.replace(/\n$/, ""));
    expect(readFileSync(log, "utf8")).toBe("report");
    // SAFETY: our own renderer wrapper JSON; a parse failure is a test failure.
    const payload = JSON.parse(readFileSync(payloadLog, "utf8")) as {
      readonly report: ReportAnalytics;
      readonly charts: boolean;
    };
    expect(payload.charts).toBe(true);
    expect(Object.keys(payload.report.performance.quarantinedByReason)).toEqual([
      "tx_history_backfill",
      "empty_reap",
      "zero_fill_unverified",
      "zero_deposit",
    ]);

    const minimal = reportWrapper("minimal");
    const minimalGolden = readFileSync(join(REPORT_GOLDEN_DIR, "frame-minimal.txt"), "utf8");
    const minimalDir = tempDir("report-blood-minimal-");
    const minimalLog = join(minimalDir, "subcommand.txt");
    const minimalPayloadLog = join(minimalDir, "payload.json");
    const minimalBinary = reportBinary(
      minimalDir,
      join(REPORT_GOLDEN_DIR, "frame-minimal.txt"),
      minimalLog,
      minimalPayloadLog,
    );
    const minimalText = renderReportText(minimal.report, {}, { PRISM_BLOOD_BIN: minimalBinary });
    expect(minimalText).toBe(minimalGolden.replace(/\n$/, ""));
    expect(`${minimalText}\n`).toBe(minimalGolden);
    expect(readFileSync(minimalLog, "utf8")).toBe("report");
    // SAFETY: our own renderer wrapper JSON; a parse failure is a test failure.
    const minimalPayload = JSON.parse(readFileSync(minimalPayloadLog, "utf8")) as {
      readonly charts: boolean;
    };
    expect(minimalPayload.charts).toBe(false);
  });

  it("fails with an actionable message when no Blood binary resolves", () => {
    expect(() =>
      renderReportText(
        reportWrapper("full").report,
        { charts: true },
        {
          PRISM_BLOOD_BIN: "/nonexistent/prism-blood-kernels",
        },
      ),
    ).toThrow(
      /prism report requires the Blood renderer binary.*reinstall Prism.*lib\/prism-blood-kernels.*PRISM_BLOOD_BIN.*bun run scripts\/blood\/parity\.ts --build.*prism report --json/s,
    );
  });

  it("fails with an actionable message when the Blood binary cannot render", () => {
    const binary = failingBinary(tempDir("report-blood-fail-"));
    expect(() =>
      renderReportText(reportWrapper("full").report, { charts: true }, { PRISM_BLOOD_BIN: binary }),
    ).toThrow(
      /prism report failed to render with the Blood binary.*reinstall Prism.*bun run scripts\/blood\/parity\.ts --build.*prism report --json/s,
    );
  });
});

function doctorReport(name: string): DoctorReport {
  // SAFETY: <name>.json is a committed doctor renderer document fixture (`DoctorReport`).
  return JSON.parse(readFileSync(join(DOCTOR_GOLDEN_DIR, `${name}.json`), "utf8")) as DoctorReport;
}

interface ProposalsWrapper {
  readonly instanceId: string;
  readonly preview: Parameters<typeof renderProposalPreviewCard>[0];
}

function proposalsWrapper(name: string): ProposalsWrapper {
  // SAFETY: <name>.json is a committed proposals renderer document fixture.
  return JSON.parse(
    readFileSync(join(PROPOSALS_GOLDEN_DIR, `${name}.json`), "utf8"),
  ) as ProposalsWrapper;
}

interface WatchWrapper {
  readonly status: WatchStatus | null;
  readonly opts: {
    readonly color: boolean;
    readonly intervalSec: number;
    readonly nowMs: number;
    readonly stale: boolean;
    readonly errorAgeSec: number | null;
  };
}

function watchWrapper(name: string): WatchWrapper {
  // SAFETY: <name>.json is a committed watch renderer document fixture.
  return JSON.parse(readFileSync(join(WATCH_GOLDEN_DIR, `${name}.json`), "utf8")) as WatchWrapper;
}

describe("doctor Blood render", () => {
  it("renders the full and minimal goldens through the Blood binary", () => {
    for (const name of ["full", "minimal"]) {
      const dir = tempDir(`doctor-${name}-`);
      const log = join(dir, "subcommand.txt");
      const goldenPath = join(DOCTOR_GOLDEN_DIR, `frame-${name}.txt`);
      const binary = fakeBinary(dir, goldenPath, log);
      const text = renderDoctorReport(doctorReport(name), { PRISM_BLOOD_BIN: binary });
      expect(`${text}\n`).toBe(readFileSync(goldenPath, "utf8"));
      expect(readFileSync(log, "utf8")).toBe("doctor");
    }
  });

  it("fails with an actionable message when no Blood binary resolves", () => {
    expect(() =>
      renderDoctorReport(doctorReport("full"), {
        PRISM_BLOOD_BIN: "/nonexistent/prism-blood-kernels",
      }),
    ).toThrow(
      /prism doctor requires the Blood renderer binary.*reinstall Prism.*lib\/prism-blood-kernels.*PRISM_BLOOD_BIN.*bun run scripts\/blood\/parity\.ts --build.*prism doctor --json/s,
    );
  });

  it("fails with an actionable message when the Blood binary cannot render", () => {
    const binary = failingBinary(tempDir("doctor-blood-fail-"));
    expect(() => renderDoctorReport(doctorReport("full"), { PRISM_BLOOD_BIN: binary })).toThrow(
      /prism doctor failed to render with the Blood binary.*reinstall Prism.*bun run scripts\/blood\/parity\.ts --build.*prism doctor --json/s,
    );
  });
});

describe("proposals preview Blood render", () => {
  it("renders the full, empty and negative goldens through the Blood binary", () => {
    for (const name of ["full", "empty", "negative"]) {
      const dir = tempDir(`proposals-${name}-`);
      const log = join(dir, "subcommand.txt");
      const goldenPath = join(PROPOSALS_GOLDEN_DIR, `frame-${name}.txt`);
      const binary = fakeBinary(dir, goldenPath, log);
      const doc = proposalsWrapper(name);
      const text = renderProposalPreviewCard(
        doc.preview,
        { instanceId: doc.instanceId, paperTrading: true },
        { PRISM_BLOOD_BIN: binary },
      );
      expect(`${text}\n`).toBe(readFileSync(goldenPath, "utf8"));
      expect(readFileSync(log, "utf8")).toBe("proposals");
    }
  });

  it("fails with an actionable message when no Blood binary resolves", () => {
    const doc = proposalsWrapper("full");
    expect(() =>
      renderProposalPreviewCard(
        doc.preview,
        { instanceId: doc.instanceId, paperTrading: true },
        { PRISM_BLOOD_BIN: "/nonexistent/prism-blood-kernels" },
      ),
    ).toThrow(
      /prism propose requires the Blood renderer binary.*reinstall Prism.*lib\/prism-blood-kernels.*PRISM_BLOOD_BIN.*bun run scripts\/blood\/parity\.ts --build.*prism propose --preview --json/s,
    );
  });

  it("fails with an actionable message when the Blood binary cannot render", () => {
    const doc = proposalsWrapper("full");
    const binary = failingBinary(tempDir("proposals-blood-fail-"));
    expect(() =>
      renderProposalPreviewCard(
        doc.preview,
        { instanceId: doc.instanceId, paperTrading: true },
        { PRISM_BLOOD_BIN: binary },
      ),
    ).toThrow(
      /prism propose failed to render with the Blood binary.*reinstall Prism.*bun run scripts\/blood\/parity\.ts --build.*prism propose --preview --json/s,
    );
  });
});

describe("watch Blood render", () => {
  function watchOpts(wrapper: WatchWrapper) {
    return {
      color: wrapper.opts.color,
      intervalSec: wrapper.opts.intervalSec,
      now: new Date(wrapper.opts.nowMs),
      stale: wrapper.opts.stale,
      errorAgeSec: wrapper.opts.errorAgeSec,
    };
  }

  it("renders the full, empty, color and quiet goldens through the Blood binary", () => {
    for (const name of ["full", "empty", "color", "quiet"]) {
      const dir = tempDir(`watch-${name}-`);
      const log = join(dir, "subcommand.txt");
      const goldenPath = join(WATCH_GOLDEN_DIR, `frame-${name}.txt`);
      const binary = fakeBinary(dir, goldenPath, log);
      const wrapper = watchWrapper(name);
      const text = renderWatchDashboard(wrapper.status, watchOpts(wrapper), {
        PRISM_BLOOD_BIN: binary,
      });
      expect(`${text}\n`).toBe(readFileSync(goldenPath, "utf8"));
      expect(readFileSync(log, "utf8")).toBe("watch");
    }
  });

  it("fails with an actionable message when no Blood binary resolves", () => {
    const wrapper = watchWrapper("full");
    expect(() =>
      renderWatchDashboard(wrapper.status, watchOpts(wrapper), {
        PRISM_BLOOD_BIN: "/nonexistent/prism-blood-kernels",
      }),
    ).toThrow(
      /prism watch requires the Blood renderer binary.*reinstall Prism.*lib\/prism-blood-kernels.*PRISM_BLOOD_BIN.*bun run scripts\/blood\/parity\.ts --build.*prism status --json --offline/s,
    );
  });

  it("fails with an actionable message when the Blood binary cannot render", () => {
    const wrapper = watchWrapper("full");
    const binary = failingBinary(tempDir("watch-blood-fail-"));
    expect(() =>
      renderWatchDashboard(wrapper.status, watchOpts(wrapper), { PRISM_BLOOD_BIN: binary }),
    ).toThrow(
      /prism watch failed to render with the Blood binary.*reinstall Prism.*bun run scripts\/blood\/parity\.ts --build.*prism status --json --offline/s,
    );
  });
});

describe("status Blood render", () => {
  for (const name of ["full", "minimal", "message-full", "message-minimal"]) {
    it(`renders ${name} through the Blood binary when it resolves`, () => {
      const dir = tempDir("status-blood-");
      const log = join(dir, "subcommand.txt");
      const goldenPath = join(STATUS_GOLDEN_DIR, `frame-${name}.txt`);
      const binary = fakeBinary(dir, goldenPath, log);
      const text = renderStatusFrame(statusDocument(name), { PRISM_BLOOD_BIN: binary });
      expect(text).toBe(readFileSync(goldenPath, "utf8").replace(/\n$/, ""));
      expect(readFileSync(log, "utf8")).toBe("status");
    });
  }

  it("fails with an actionable message when no Blood binary resolves", () => {
    expect(() =>
      renderStatusFrame(statusDocument("full"), {
        PRISM_BLOOD_BIN: "/nonexistent/prism-blood-kernels",
      }),
    ).toThrow(
      /prism status requires the Blood renderer binary.*reinstall Prism.*lib\/prism-blood-kernels.*PRISM_BLOOD_BIN.*bun run scripts\/blood\/parity\.ts --build.*prism status --json/s,
    );
  });

  it("fails with an actionable message when the Blood binary cannot render", () => {
    const binary = failingBinary(tempDir("status-blood-fail-"));
    expect(() => renderStatusFrame(statusDocument("full"), { PRISM_BLOOD_BIN: binary })).toThrow(
      /prism status failed to render with the Blood binary.*reinstall Prism.*bun run scripts\/blood\/parity\.ts --build.*prism status --json/s,
    );
  });
});

describe("pnl-audit Blood render", () => {
  for (const name of ["full", "minimal"]) {
    it(`renders ${name} through the Blood binary when it resolves`, () => {
      const dir = tempDir("pnl-audit-blood-");
      const log = join(dir, "subcommand.txt");
      const goldenPath = join(PNL_AUDIT_GOLDEN_DIR, `frame-${name}.txt`);
      const binary = fakeBinary(dir, goldenPath, log);
      const text = renderPnlAuditReport(pnlAuditDocument(name), { PRISM_BLOOD_BIN: binary });
      expect(text).toBe(readFileSync(goldenPath, "utf8").replace(/\n$/, ""));
      expect(readFileSync(log, "utf8")).toBe("pnl-audit");
    });
  }

  it("fails with an actionable message when no Blood binary resolves", () => {
    expect(() =>
      renderPnlAuditReport(pnlAuditDocument("full"), {
        PRISM_BLOOD_BIN: "/nonexistent/prism-blood-kernels",
      }),
    ).toThrow(
      /prism audit-pnl requires the Blood renderer binary.*reinstall Prism.*lib\/prism-blood-kernels.*PRISM_BLOOD_BIN.*bun run scripts\/blood\/parity\.ts --build.*prism audit-pnl --json/s,
    );
  });

  it("fails with an actionable message when the Blood binary cannot render", () => {
    const binary = failingBinary(tempDir("pnl-audit-blood-fail-"));
    expect(() =>
      renderPnlAuditReport(pnlAuditDocument("full"), { PRISM_BLOOD_BIN: binary }),
    ).toThrow(
      /prism audit-pnl failed to render with the Blood binary.*reinstall Prism.*bun run scripts\/blood\/parity\.ts --build.*prism audit-pnl --json/s,
    );
  });
});

describe("portfolio Blood render", () => {
  const cases: ReadonlyArray<readonly [string, string]> = [
    ["positions", "prism portfolio"],
    ["positions-empty", "prism portfolio"],
    ["summary", "prism portfolio summary"],
    ["history", "prism portfolio history"],
    ["history-minimal", "prism portfolio history"],
    ["history-empty", "prism portfolio history"],
  ];

  it("renders every view through the Blood binary when it resolves", () => {
    for (const [name, command] of cases) {
      const dir = tempDir(`portfolio-${name}-`);
      const log = join(dir, "subcommand.txt");
      const goldenPath = join(PORTFOLIO_GOLDEN_DIR, `frame-${name}.txt`);
      const binary = fakeBinary(dir, goldenPath, log);
      const text = renderPortfolioReport(command, portfolioDocument(name), {
        PRISM_BLOOD_BIN: binary,
      });
      expect(`${text}\n`).toBe(readFileSync(goldenPath, "utf8"));
      expect(readFileSync(log, "utf8")).toBe("portfolio");
    }
  });

  it("fails with an actionable message when no Blood binary resolves", () => {
    expect(() =>
      renderPortfolioReport("prism portfolio history", portfolioDocument("history"), {
        PRISM_BLOOD_BIN: "/nonexistent/prism-blood-kernels",
      }),
    ).toThrow(
      /prism portfolio history requires the Blood renderer binary.*reinstall Prism.*lib\/prism-blood-kernels.*PRISM_BLOOD_BIN.*bun run scripts\/blood\/parity\.ts --build.*prism portfolio history --json/s,
    );
  });

  it("fails with an actionable message when the Blood binary cannot render", () => {
    const binary = failingBinary(tempDir("portfolio-blood-fail-"));
    expect(() =>
      renderPortfolioReport("prism portfolio", portfolioDocument("positions"), {
        PRISM_BLOOD_BIN: binary,
      }),
    ).toThrow(
      /prism portfolio failed to render with the Blood binary.*reinstall Prism.*bun run scripts\/blood\/parity\.ts --build.*prism portfolio --json/s,
    );
  });
});
