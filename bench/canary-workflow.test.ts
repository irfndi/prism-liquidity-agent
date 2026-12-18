import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const workflow = readFileSync(
  fileURLToPath(new URL("../.github/workflows/canary.yml", import.meta.url)),
  "utf8",
);

function jobBlock(name: string): string {
  const marker = `\n  ${name}:\n`;
  const start = workflow.indexOf(marker);
  if (start === -1) throw new Error(`missing workflow job ${name}`);
  const rest = workflow.slice(start + marker.length);
  const next = rest.search(/\n  [a-zA-Z0-9_-]+:\n/);
  return next === -1 ? rest : rest.slice(0, next);
}

describe("canary workflow publishing safeguards", () => {
  it("serializes publish runs without cancelling an in-flight canary release", () => {
    const publish = jobBlock("canary-publish");
    expect(publish).toMatch(/concurrency:\n\s+group: canary-publish\n\s+cancel-in-progress: false/);
    expect(publish).not.toMatch(
      /concurrency:\n\s+group: canary-publish\n\s+cancel-in-progress: true/,
    );
  });

  it("rejects stale candidates before deleting the published canary release", () => {
    const publish = jobBlock("canary-publish");
    const freshnessIndex = publish.indexOf("id: freshness");
    const deleteIndex = publish.indexOf("gh release delete canary");
    expect(freshnessIndex).toBeGreaterThan(-1);
    expect(deleteIndex).toBeGreaterThan(freshnessIndex);
    expect(publish).toContain("commits/main");
    expect(publish).toContain("CANDIDATE_SHA: ${{ github.event.workflow_run.head_sha }}");
    const freshnessStep = publish.slice(
      publish.lastIndexOf("- name:", freshnessIndex),
      deleteIndex,
    );
    expect(freshnessStep).toMatch(/CANDIDATE_SHA.*!=\s*.*MAIN_SHA|MAIN_SHA.*!=\s*.*CANDIDATE_SHA/);
    expect(freshnessStep).toContain('echo "current=false"');
    expect(freshnessStep).toContain('echo "current=true"');
    const guarded = publish.match(/if: steps\.freshness\.outputs\.current == 'true'/g) ?? [];
    expect(guarded.length).toBeGreaterThanOrEqual(3);
  });
});
