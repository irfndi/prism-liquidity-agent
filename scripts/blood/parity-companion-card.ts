// Parity driver: W16 companion chat card frames.
//
// Two legs per case:
//   1. The TypeScript reference renderer (`renderCompanionCard`) must still
//      equal the committed golden — a layout change without a golden refresh
//      is a stale fixture, not a pass.
//   2. The Blood binary (`companion-card`) must render the same fixture to the
//      same golden, line for line.
//
// Fixtures and goldens live in `native/blood/fixtures/companion-card-*`
// (regenerate with `scripts/blood/gen-companion-card-fixtures.ts`).
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { renderCompanionCard } from "../../engine/companion-cards.js";
import { hydrateCompanionCard } from "./companion-card-projection.js";

type Diff = string;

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
  | { readonly ok: true; readonly ts: string; readonly golden: string }
  | { readonly ok: false; readonly diff: Diff };

function renderFixture(name: string): FixtureRender {
  const parsed = flatSchema.safeParse(JSON.parse(readFileSync(fixturePath(name), "utf8")));
  if (!parsed.success) {
    return { ok: false, diff: `${name}: fixture malformed: ${parsed.error.message}` };
  }
  return {
    ok: true,
    ts: renderCompanionCard(hydrateCompanionCard(parsed.data)),
    golden: readGolden(name),
  };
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

/** Leg 1: the TS reference renderer still matches the committed goldens. */
export function companionCardGoldenDiffs(): Diff[] {
  const diffs: Diff[] = [];
  for (const name of COMPANION_CARD_CASES) {
    const rendered = renderFixture(name);
    if (!rendered.ok) {
      diffs.push(rendered.diff);
      continue;
    }
    diffs.push(...lineDiffs(`companion-card:${name} ts`, rendered.ts, rendered.golden));
  }
  return diffs;
}

/** Leg 2: the Blood binary renders every fixture to the same golden. */
export function companionCardFrameDiffs(bin: string): Diff[] {
  const diffs: Diff[] = [];
  for (const name of COMPANION_CARD_CASES) {
    const rendered = renderFixture(name);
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
    diffs.push(...lineDiffs(`companion-card:${name} ts-vs-blood`, rendered.ts, frame));
  }
  return diffs;
}
