// Golden-frame gate for the `prism tui` dashboard (scripts/blood/tui-frame.tsx).
//
// The frame is the TypeScript reference a second renderer is compared against — the Blood
// leg in native/blood/ is why the harness exists (docs/blood-migration.md). Each fixture
// under native/blood/golden/tui/ is rendered through the real component tree at a pinned
// viewport and must equal its committed golden frame, so any change in wording, ordering,
// alignment or a dropped row is a diff that has to be deliberate.

import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const DIR = join(ROOT, "native/blood/golden/tui");

/** Renders one fixture through the harness CLI (browser conditions: Solid's client build). */
function renderFixture(path: string): string {
  return execFileSync("bun", ["--conditions=browser", "run", "scripts/blood/tui-frame.tsx", path], {
    cwd: ROOT,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
}

describe("tui golden frames", () => {
  for (const name of ["full", "empty"] as const) {
    it(`matches the committed ${name} frame at 100x30`, () => {
      const frame = renderFixture(join(DIR, `${name}.json`));
      const golden = readFileSync(join(DIR, `frame-${name}-100x30.txt`), "utf8");
      expect(frame).toBe(golden);
    });
  }

  it("is sensitive to the payload, not a static blob", () => {
    const fixture = JSON.parse(readFileSync(join(DIR, "full.json"), "utf8"));
    fixture.status.positions = [];
    const dir = mkdtempSync(join(tmpdir(), "tui-golden-"));
    const path = join(dir, "no-positions.json");
    writeFileSync(path, JSON.stringify(fixture));
    const frame = renderFixture(path);
    const golden = readFileSync(join(DIR, "frame-full-100x30.txt"), "utf8");
    expect(frame).not.toBe(golden);
    expect(frame).toContain("No open positions.");
    expect(golden).toContain("SOL/USDC");
  });

  it("keeps the viewport fixed at 100x30", () => {
    const golden = readFileSync(join(DIR, "frame-full-100x30.txt"), "utf8");
    const lines = golden.replace(/\n$/, "").split("\n");
    expect(lines).toHaveLength(30);
    expect(Math.max(...lines.map((line) => line.length))).toBeLessThanOrEqual(100);
  });
});
