// Golden-frame capture for the `prism tui` dashboard.
//
// The TUI is a SolidJS component tree over `@opentui/core`. This harness renders that
// same tree headlessly — a real renderer writing into an in-memory stream at a fixed
// viewport, with the poll pinned to a fixture payload — and reads the rendered cell grid
// back as plain text. The result is a deterministic frame a second renderer can be
// compared against frame for frame (the Blood leg in `native/blood/` is the reason this
// exists; see docs/blood-migration.md, "Next stage").
//
// The frame is the text of the cell grid with trailing padding trimmed per line, so a
// change in wording, ordering, alignment or a dropped row is a diff, while colour and
// terminal style are not part of the contract.
//
// Regenerate the goldens:  bun run scripts/blood/tui-frame.ts --write
// Print a frame to stdout:  bun run scripts/blood/tui-frame.ts <fixture.json> [width] [height]

import { Writable } from "node:stream";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { createCliRenderer } from "@opentui/core";
import { render } from "@opentui/solid";
import { App } from "../../cli/tui.js";
import type { WatchStatus } from "../../cli/watch.js";

export const GOLDEN_DIR = join(
  fileURLToPath(new URL(".", import.meta.url)),
  "../../native/blood/golden/tui",
);

/** The pinned viewport. Fixed on purpose: the frame is compared cell for cell. */
export const FRAME_COLUMNS = 100;
export const FRAME_ROWS = 30;

/** The fixture shape: a name plus the `prism status --json` payload the dashboard reads. */
const frameFixtureSchema = z.object({
  name: z.string(),
  status: z.object({
    running: z.boolean(),
    dbPath: z.string(),
    instanceId: z.string(),
    paperTrading: z.boolean(),
    totalUnrealizedPnlUsd: z.number(),
    totalUnrealizedPnlPct: z.number(),
    realizedPnlUsd: z.number(),
    netIfClosedUsd: z.number(),
    safetyPaused: z.boolean(),
    safetyPauseReason: z.string(),
    pendingProposals: z.number(),
    approvedProposals: z.number(),
    pendingSettlements: z.number(),
    lastCycleAt: z.string().nullable(),
    stale: z.boolean(),
    positions: z.array(
      z.object({
        poolName: z.string(),
        currentValueUsd: z.number(),
        unrealizedPnlUsd: z.number(),
        unrealizedPnlPct: z.number(),
        age: z.string(),
        outOfRange: z.boolean(),
        pendingClose: z.boolean(),
      }),
    ),
    recentDecisions: z.array(
      z.object({
        action: z.string(),
        pool: z.string(),
        confidence: z.number(),
        executed: z.boolean(),
      }),
    ),
  }),
});

export type FrameFixture = z.infer<typeof frameFixtureSchema>;

/** Joins the renderer's span lines into the plain-text frame. */
export function frameText(
  lines: ReadonlyArray<{ readonly spans: ReadonlyArray<{ readonly text: string }> }>,
): string {
  return `${lines
    .map((line) =>
      line.spans
        .map((span) => span.text)
        .join("")
        .replace(/\s+$/, ""),
    )
    .join("\n")}\n`;
}

/**
 * Renders the dashboard for one pinned status at the given viewport and returns the frame.
 * Nothing here touches the engine DB: `App` gets the payload directly, so no clock, poll or
 * filesystem read can leak into the frame.
 */
export async function captureTuiFrame(
  status: WatchStatus,
  columns: number = FRAME_COLUMNS,
  rows: number = FRAME_ROWS,
): Promise<string> {
  const sink = new Writable({
    write(_chunk, _encoding, callback) {
      callback();
    },
  });
  const stream = Object.assign(sink, { isTTY: true, columns, rows });
  // SAFETY: the renderer needs only a writable stream carrying terminal dimensions; the
  // in-memory sink has isTTY/columns/rows and discards every byte written to it.
  const config: Parameters<typeof createCliRenderer>[0] = {
    stdout: stream as NodeJS.WriteStream,
    width: columns,
    height: rows,
    exitOnCtrlC: false,
    useKittyKeyboard: null,
  };
  const renderer = await createCliRenderer(config);
  try {
    await render(() => <App status={status} />, renderer);
    await renderer.idle();
    const buffer = renderer.currentRenderBuffer;
    const lines = buffer.getSpanLines();
    return frameText(lines);
  } finally {
    renderer.destroy();
    // the renderer releases its stdin claim on the microtask after destroy()
    await renderer.idle();
  }
}

export function loadFixture(path: string): { readonly name: string; readonly status: WatchStatus } {
  const parsed = frameFixtureSchema.safeParse(JSON.parse(readFileSync(path, "utf8")));
  if (!parsed.success)
    throw new Error(`TUI fixture is malformed (${path}): ${parsed.error.message}`);
  return parsed.data;
}

export function goldenPath(name: string): string {
  return join(GOLDEN_DIR, `frame-${name}-${FRAME_COLUMNS}x${FRAME_ROWS}.txt`);
}

const FIXTURE_NAMES = ["full", "empty"] as const;

if (import.meta.main) {
  const args = process.argv.slice(2);
  if (args.includes("--write")) {
    for (const name of FIXTURE_NAMES) {
      const fixture = loadFixture(join(GOLDEN_DIR, `${name}.json`));
      const frame = await captureTuiFrame(fixture.status);
      writeFileSync(goldenPath(name), frame);
      process.stdout.write(`wrote ${goldenPath(name)} (${frame.split("\n").length - 1} lines)\n`);
    }
    process.exit(0);
  }
  const fixturePath = args.find((a) => !a.startsWith("--"));
  if (fixturePath === undefined) {
    process.stderr.write(
      "usage: bun run scripts/blood/tui-frame.ts --write | <fixture.json> [cols] [rows]\n",
    );
    process.exit(2);
  }
  const fixture = loadFixture(fixturePath);
  const cols = Number(args[1] ?? FRAME_COLUMNS);
  const rows = Number(args[2] ?? FRAME_ROWS);
  process.stdout.write(await captureTuiFrame(fixture.status, cols, rows));
  process.exit(0);
}
