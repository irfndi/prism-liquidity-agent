// Text-frame golden contracts for the Blood CLI renderers.
//
// These are not kernels: the Blood renderers emit the whole output as text and
// are diffed against the committed goldens (the goldens are the contracts; the
// TypeScript formatters and their golden harnesses were deleted in Stage 5).

import type { Diff } from "./parity-types.js";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("../..", import.meta.url));
const PACKAGE_DIR = join(ROOT, "native/blood");

export interface FrameFamily {
  readonly id: string;
  readonly subcommand: string;
  readonly dir: string;
  readonly golden: (name: string) => string;
  readonly fixtures: ReadonlyArray<string>;
}

export const FRAME_FAMILIES: ReadonlyArray<FrameFamily> = [
  {
    id: "tui",
    subcommand: "tui",
    dir: join(PACKAGE_DIR, "golden/tui"),
    golden: (name) => `frame-${name}-100x30.txt`,
    fixtures: ["full", "empty"],
  },
  {
    id: "scan-diag",
    subcommand: "scan-diag",
    dir: join(PACKAGE_DIR, "golden/scan-diag"),
    golden: (name) => `frame-${name}.txt`,
    fixtures: ["full", "empty"],
  },
  {
    id: "backtest-summary",
    subcommand: "backtest-summary",
    dir: join(PACKAGE_DIR, "golden/backtest-summary"),
    golden: (name) => `frame-${name}.txt`,
    fixtures: ["full", "minimal"],
  },
  {
    id: "forensics",
    subcommand: "forensics",
    dir: join(PACKAGE_DIR, "golden/forensics"),
    golden: (name) => `frame-${name}.txt`,
    fixtures: ["full", "empty"],
  },
  {
    id: "strategy-scorecard",
    subcommand: "strategy-scorecard",
    dir: join(PACKAGE_DIR, "golden/strategy-scorecard"),
    golden: (name) => `frame-${name}.txt`,
    fixtures: ["full", "empty"],
  },
  {
    id: "venue-scorecard",
    subcommand: "venue-scorecard",
    dir: join(PACKAGE_DIR, "golden/venue-scorecard"),
    golden: (name) => `frame-${name}.txt`,
    fixtures: ["full", "empty"],
  },
  {
    id: "epoch-attribution",
    subcommand: "epoch-attribution",
    dir: join(PACKAGE_DIR, "golden/epoch-attribution"),
    golden: (name) => `frame-${name}.txt`,
    fixtures: ["full", "empty"],
  },
  {
    id: "audit-replay",
    subcommand: "audit-replay",
    dir: join(PACKAGE_DIR, "golden/audit-replay"),
    golden: (name) => `frame-${name}.txt`,
    fixtures: ["full", "empty"],
  },
  {
    id: "venue-paper",
    subcommand: "venue-paper",
    dir: join(PACKAGE_DIR, "golden/venue-paper"),
    golden: (name) => `frame-${name}.txt`,
    fixtures: [
      "full",
      "empty",
      "dlmm-pro-list",
      "dlmm-pro-history",
      "orca-summary",
      "raydium-summary",
    ],
  },
  {
    id: "report",
    subcommand: "report",
    dir: join(PACKAGE_DIR, "golden/report"),
    golden: (name) => `frame-${name}.txt`,
    fixtures: ["full", "minimal"],
  },
  {
    id: "doctor",
    subcommand: "doctor",
    dir: join(PACKAGE_DIR, "golden/doctor"),
    golden: (name) => `frame-${name}.txt`,
    fixtures: ["full", "minimal"],
  },
  {
    id: "proposals",
    subcommand: "proposals",
    dir: join(PACKAGE_DIR, "golden/proposals"),
    golden: (name) => `frame-${name}.txt`,
    fixtures: ["full", "empty", "negative"],
  },
  {
    id: "watch",
    subcommand: "watch",
    dir: join(PACKAGE_DIR, "golden/watch"),
    golden: (name) => `frame-${name}.txt`,
    fixtures: ["full", "empty", "color", "quiet"],
  },
  {
    id: "status",
    subcommand: "status",
    dir: join(PACKAGE_DIR, "golden/status"),
    golden: (name) => `frame-${name}.txt`,
    fixtures: ["full", "minimal", "message-full", "message-minimal"],
  },
  {
    id: "pnl-audit",
    subcommand: "pnl-audit",
    dir: join(PACKAGE_DIR, "golden/pnl-audit"),
    golden: (name) => `frame-${name}.txt`,
    fixtures: ["full", "minimal"],
  },
  {
    id: "portfolio",
    subcommand: "portfolio",
    dir: join(PACKAGE_DIR, "golden/portfolio"),
    golden: (name) => `frame-${name}.txt`,
    fixtures: [
      "positions",
      "positions-empty",
      "summary",
      "history",
      "history-minimal",
      "history-empty",
    ],
  },
];

export function frameDiffs(bin: string, family: FrameFamily): Diff[] {
  const diffs: Diff[] = [];
  for (const name of family.fixtures) {
    const fixture = join(family.dir, `${name}.json`);
    const dir = mkdtempSync(join(tmpdir(), `blood-${family.id}-${name}-`));
    const out = join(dir, "frame.txt");
    const started = Date.now();
    execFileSync(bin, [family.subcommand, fixture, out], {
      encoding: "utf8",
      timeout: 120_000,
      stdio: "pipe",
    });
    const frame = readFileSync(out, "utf8");
    const golden = readFileSync(join(family.dir, family.golden(name)), "utf8");
    process.stdout.write(
      `${family.id}:${name}: ${frame.split("\n").length - 1} lines in ${Date.now() - started}ms\n`,
    );
    if (frame === golden) continue;
    const got = frame.replace(/\n$/, "").split("\n");
    const want = golden.replace(/\n$/, "").split("\n");
    if (got.length !== want.length) {
      diffs.push(`${family.id}:${name}: ${got.length} lines vs golden ${want.length}`);
    }
    for (let i = 0; i < Math.max(got.length, want.length); i += 1) {
      if (got[i] !== want[i]) {
        diffs.push(
          `${family.id}:${name} line ${i + 1}: blood ${JSON.stringify(got[i] ?? null)} golden ${JSON.stringify(want[i] ?? null)}`,
        );
      }
    }
  }
  return diffs;
}
