// Parity driver: W16 companion chat card frames.
//
// The Blood binary (`companion-card`) must render every committed fixture to
// the committed golden, line for line. The TypeScript text formatter was
// deleted with the Blood-only takeover, so the goldens are the contract.
//
// Fixtures and goldens live in `native/blood/fixtures/companion-card-*`.
import type { Diff } from "./parity-types.js";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";

const FIXTURES_DIR = join(dirname(fileURLToPath(import.meta.url)), "../../native/blood/fixtures");

export const COMPANION_CARD_CASES: ReadonlyArray<string> = [
  "open-full",
  "open-empty",
  "open-unknown-range",
  "open-single",
  "pnl-full",
  "pnl-percent",
  "pnl-no-tip",
  "pnl-empty",
  "pnl-zero-sign",
];

const positionSchema = z.object({
  pair: z.string(),
  lane: z.enum(["normal", "hot-window", "launch", "fallen-angel"]),
  rangeStatus: z.enum(["in-range", "below-range", "above-range", "unknown"]),
  entryUsdCents: z.number().int().nonnegative(),
  currentUsdCents: z.number().int().nonnegative(),
  feesUsdCents: z.number().int().nonnegative(),
  unrealizedPnlUsdCents: z.number().int(),
  unrealizedPnlBps: z.number().int(),
  ageMinutes: z.number().int().nonnegative(),
});

const totalsSchema = z.object({
  entryUsdCents: z.number().int().nonnegative(),
  currentUsdCents: z.number().int().nonnegative(),
  feesUsdCents: z.number().int().nonnegative(),
  unrealizedPnlUsdCents: z.number().int(),
  unrealizedPnlBps: z.number().int(),
});

const flatSchema = z.object({
  card: z.enum(["open", "pnl"]),
  period: z.enum(["all-time", "7d", "30d", "90d"]),
  privacy: z.enum(["usd", "percent"]),
  hide_tip_hint: z.boolean(),
  positions: z.array(positionSchema),
  totals: totalsSchema,
  closed_positions: z.number().int().nonnegative(),
  win_rate_bps: z.number().int().min(0).max(10_000),
  realized_pnl_cents: z.number().int(),
  realized_pnl_bps: z.number().int(),
  capital_cents: z.number().int().nonnegative(),
  fees_earned_cents: z.number().int().nonnegative(),
  best_trade_cents: z.number().int(),
  worst_trade_cents: z.number().int(),
});

function fixturePath(name: string): string {
  return join(FIXTURES_DIR, `companion-card-${name}.json`);
}

function goldenPath(name: string): string {
  return join(FIXTURES_DIR, `companion-card-${name}.golden.txt`);
}

function stripTrailingNewline(text: string): string {
  return text.replace(/\n$/, "");
}

function readGolden(name: string): string {
  return stripTrailingNewline(readFileSync(goldenPath(name), "utf8"));
}

type FixtureRender =
  | { readonly ok: true; readonly golden: string }
  | { readonly ok: false; readonly diff: Diff };

function readFixture(name: string): FixtureRender {
  const parsed = flatSchema.safeParse(JSON.parse(readFileSync(fixturePath(name), "utf8")));
  if (!parsed.success) {
    return { ok: false, diff: `${name}: fixture malformed: ${parsed.error.message}` };
  }
  return { ok: true, golden: readGolden(name) };
}

function lineDiffs(label: string, got: string, want: string): Diff[] {
  const diffs: Diff[] = [];
  if (got === want) return diffs;
  const gotLines = got.split("\n");
  const wantLines = want.split("\n");
  if (gotLines.length !== wantLines.length) {
    diffs.push(`${label}: ${gotLines.length} lines vs golden ${wantLines.length}`);
  }
  for (let i = 0; i < Math.max(gotLines.length, wantLines.length); i += 1) {
    if (gotLines[i] !== wantLines[i]) {
      diffs.push(
        `${label} line ${i + 1}: got ${JSON.stringify(gotLines[i] ?? null)} golden ${JSON.stringify(wantLines[i] ?? null)}`,
      );
    }
  }
  return diffs;
}

/** The Blood binary renders every fixture to its committed golden. */
export function companionCardFrameDiffs(bin: string): Diff[] {
  const diffs: Diff[] = [];
  for (const name of COMPANION_CARD_CASES) {
    const rendered = readFixture(name);
    if (!rendered.ok) {
      diffs.push(rendered.diff);
      continue;
    }
    const dir = mkdtempSync(join(tmpdir(), `blood-companion-card-${name}-`));
    const out = join(dir, "frame.txt");
    const started = Date.now();
    execFileSync(bin, ["companion-card", fixturePath(name), out], {
      encoding: "utf8",
      timeout: 120_000,
      stdio: "pipe",
    });
    const frame = stripTrailingNewline(readFileSync(out, "utf8"));
    process.stdout.write(
      `companion-card:${name}: ${frame.split("\n").length} lines in ${Date.now() - started}ms\n`,
    );
    diffs.push(...lineDiffs(`companion-card:${name} blood`, frame, rendered.golden));
  }
  return diffs;
}
