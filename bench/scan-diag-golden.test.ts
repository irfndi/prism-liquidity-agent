// Golden-frame gate for the `prism scan-diag` text report (cli/scan-diag.ts).
//
// The report is a pure function of the `--json` document, so the fixture IS the document a
// harness reads from `prism scan-diag --json`. Each fixture must format to its committed
// golden byte for byte: wording, ordering, alignment or a dropped row is a diff that has to
// be deliberate. The Blood leg (native/blood/scan_diag_frame.blood) is diffed against the
// same goldens by the parity gate.

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { formatScanDiagText } from "../cli/scan-diag.js";
import { GOLDEN_DIR, loadReport, reportText } from "../scripts/blood/scan-diag-frame.js";

const FIXTURES = ["full", "empty"] as const;

describe("scan-diag golden reports", () => {
  for (const name of FIXTURES) {
    it(`matches the committed ${name} report`, () => {
      const golden = readFileSync(join(GOLDEN_DIR, `frame-${name}.txt`), "utf8");
      expect(reportText(join(GOLDEN_DIR, `${name}.json`))).toBe(golden);
    });
  }

  it("is sensitive to the payload, not a static blob", () => {
    const report = { ...loadReport(join(GOLDEN_DIR, "full.json")) };
    const text = formatScanDiagText({ ...report, admitted: report.admitted + 1 });
    expect(text).not.toBe(formatScanDiagText(report));
    expect(text).toContain(`admitted   ${report.admitted + 1}`);
  });

  it("prints TVL as a plain integer, never a locale-grouped number", () => {
    const text = formatScanDiagText(loadReport(join(GOLDEN_DIR, "full.json")));
    expect(text).toContain("$   1234567");
    expect(text).not.toContain("1,234,567");
  });

  it("rounds half-up at the printed digit", () => {
    const report = loadReport(join(GOLDEN_DIR, "full.json"));
    const withHalf = {
      ...report,
      top: report.top.map((row) => ({ ...row, feeAprPct: 9.95, turnover: 1.005 })),
    };
    const text = formatScanDiagText(withHalf);
    expect(text).toContain("10.0% APR");
    expect(text).toContain("turn 1.01");
  });
});
