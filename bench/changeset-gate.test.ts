/**
 * Deterministic controls for scripts/check-changeset.ts: the PR gate logic
 * must pass real changesets, skip the documented exemptions, and FAIL a
 * code change with no changeset (a gate that stops failing would stay
 * green forever — the failure mode the repo's negative-control discipline
 * exists to prevent).
 */
import { describe, it, expect } from "vitest";
import {
  SKIP_LABEL,
  contextFromEvent,
  evaluateChangesetGate,
  isChangesetFile,
  isSkipPath,
  parseNameStatusZ,
  type ChangedFile,
  type GateInput,
} from "../scripts/check-changeset.js";

const file = (path: string, status = "M"): ChangedFile => ({ path, status });
const gate = (input: Partial<GateInput>): ReturnType<typeof evaluateChangesetGate> =>
  evaluateChangesetGate({ files: [], ...input });

describe("evaluateChangesetGate", () => {
  it("passes a code change that adds a changeset", () => {
    const result = gate({
      files: [file("engine/program.ts"), file(".changeset/tidy-foxes-jump.md", "A")],
    });
    expect(result.decision).toBe("pass");
    expect(result.reason).toContain(".changeset/tidy-foxes-jump.md");
  });

  it("fails a code change with no changeset, naming the offending files", () => {
    const result = gate({ files: [file("engine/program.ts"), file("docs/x.md")] });
    expect(result.decision).toBe("fail");
    expect(result.reason).toContain("engine/program.ts");
    expect(result.reason).toContain(SKIP_LABEL);
  });

  it("fails a package.json-only change (a human dependency bump still declares its impact)", () => {
    expect(gate({ files: [file("package.json"), file("bun.lock")] }).decision).toBe("fail");
  });

  it("does not count a deleted changeset", () => {
    const result = gate({
      files: [file("engine/program.ts"), file(".changeset/old-entry.md", "D")],
    });
    expect(result.decision).toBe("fail");
  });

  it("does not count the .changeset README or config as a changeset", () => {
    expect(
      gate({
        files: [file("engine/program.ts"), file(".changeset/README.md", "A")],
      }).decision,
    ).toBe("fail");
    expect(
      gate({
        files: [file("engine/program.ts"), file(".changeset/config.json", "A")],
      }).decision,
    ).toBe("fail");
  });

  it("does not count filenames the Changesets reader ignores", () => {
    for (const name of ["AGENTS.md", "CLAUDE.md", "GEMINI.md", "readme.md", ".hidden.md"]) {
      expect(
        gate({
          files: [file("engine/program.ts"), file(`.changeset/${name}`, "A")],
        }).decision,
      ).toBe("fail");
    }
  });

  it("fails when shipped code is renamed into a skip path (old path survives as a deletion)", () => {
    const result = gate({
      files: [file("engine/old-home.ts", "D"), file("docs/new-home.md", "R")],
    });
    expect(result.decision).toBe("fail");
    expect(result.reason).toContain("engine/old-home.ts");
  });

  it("fails when documentation is renamed into shipped code", () => {
    expect(gate({ files: [file("docs/x.md", "D"), file("engine/x.ts", "R")] }).decision).toBe(
      "fail",
    );
  });

  it("does not count a nested markdown file under .changeset/", () => {
    expect(
      gate({
        files: [file("engine/program.ts"), file(".changeset/nested/deep.md", "A")],
      }).decision,
    ).toBe("fail");
  });

  it("skips documentation/CI/test-only changes", () => {
    for (const files of [
      [file("README.md")],
      [file("llms.txt")],
      [file("docs/versioning.md"), file("docs/environment.md")],
      [file(".github/workflows/ci.yml")],
      [file("bench/program.test.ts")],
      [file("LICENSE")],
    ]) {
      expect(gate({ files }).decision).toBe("skip");
    }
  });

  it("still fails a mixed docs + code change without a changeset", () => {
    expect(
      gate({ files: [file("docs/environment.md"), file("engine/config-service.ts")] }).decision,
    ).toBe("fail");
  });

  it("skips the gate's own script and test", () => {
    expect(
      gate({
        files: [file("scripts/check-changeset.ts"), file("bench/changeset-gate.test.ts")],
      }).decision,
    ).toBe("skip");
  });

  it("skips version PRs by branch and by exact title", () => {
    expect(
      gate({ files: [file("package.json")], headRef: "changeset-release/main" }).decision,
    ).toBe("skip");
    expect(gate({ files: [file("package.json")], title: "Version Packages" }).decision).toBe(
      "skip",
    );
    // A merely similar title is not a version PR.
    expect(
      gate({ files: [file("engine/program.ts")], title: "Version Packages (beta)" }).decision,
    ).toBe("fail");
  });

  it("skips manual release/* branch PRs (e.g. release/v0.7.3)", () => {
    expect(
      gate({ files: [file("package.json"), file("CHANGELOG.md")], headRef: "release/v0.7.3" })
        .decision,
    ).toBe("skip");
    expect(gate({ files: [file("engine/program.ts")], headRef: "release/v0.7.3" }).decision).toBe(
      "skip",
    );
    // Not a release branch: near-miss names still require a changeset.
    expect(gate({ files: [file("engine/program.ts")], headRef: "releases/v0.7.3" }).decision).toBe(
      "fail",
    );
    expect(
      gate({ files: [file("engine/program.ts")], headRef: "my-release/v0.7.3" }).decision,
    ).toBe("fail");
  });

  it("skips bot authors", () => {
    for (const author of ["dependabot[bot]", "github-actions[bot]", "renovate[bot]"]) {
      expect(gate({ files: [file("package.json")], author }).decision).toBe("skip");
    }
    expect(gate({ files: [file("engine/program.ts")], author: "irfndi" }).decision).toBe("fail");
  });

  it("skips when the skip-changeset label is present", () => {
    expect(
      gate({ files: [file("engine/program.ts")], labels: ["enhancement", SKIP_LABEL] }).decision,
    ).toBe("skip");
  });

  it("skips an empty diff", () => {
    expect(gate({ files: [] }).decision).toBe("skip");
  });

  it("version/bot/label exemptions outrank a missing changeset even with only code files", () => {
    const code = [file("engine/program.ts")];
    expect(gate({ files: code, headRef: "changeset-release/main" }).decision).toBe("skip");
    expect(gate({ files: code, author: "dependabot[bot]" }).decision).toBe("skip");
    expect(gate({ files: code, labels: [SKIP_LABEL] }).decision).toBe("skip");
  });
});

describe("isChangesetFile / isSkipPath", () => {
  it("recognizes direct .changeset markdown only", () => {
    expect(isChangesetFile(".changeset/witty-otters-dance.md")).toBe(true);
    expect(isChangesetFile(".changeset/README.md")).toBe(false);
    expect(isChangesetFile(".changeset/readme.md")).toBe(false);
    expect(isChangesetFile(".changeset/AGENTS.md")).toBe(false);
    expect(isChangesetFile(".changeset/CLAUDE.md")).toBe(false);
    expect(isChangesetFile(".changeset/GEMINI.md")).toBe(false);
    expect(isChangesetFile(".changeset/.hidden.md")).toBe(false);
    expect(isChangesetFile(".changeset/pre.json")).toBe(false);
    expect(isChangesetFile(".changeset/config.json")).toBe(false);
    expect(isChangesetFile("docs/.changeset/x.md")).toBe(false);
    expect(isChangesetFile(".changeset/sub/x.md")).toBe(false);
  });

  it("classifies skip paths narrowly", () => {
    expect(isSkipPath("docs/environment.md")).toBe(true);
    expect(isSkipPath("CHANGELOG.md")).toBe(true);
    expect(isSkipPath("llms.txt")).toBe(true);
    expect(isSkipPath("notes.txt")).toBe(false);
    expect(isSkipPath(".github/workflows/version.yml")).toBe(true);
    expect(isSkipPath("bench/helpers.ts")).toBe(true);
    expect(isSkipPath("engine/program.ts")).toBe(false);
    expect(isSkipPath("scripts/verify.sh")).toBe(false);
    expect(isSkipPath("profiles/default.toml")).toBe(false);
    expect(isSkipPath("native/lean/PrismFormal/Kernels.lean")).toBe(false);
  });
});

describe("parseNameStatusZ", () => {
  it("parses added/modified/deleted entries", () => {
    expect(parseNameStatusZ("A\0.changeset/x.md\0M\0engine/a.ts\0D\0old.ts\0")).toEqual([
      { path: ".changeset/x.md", status: "A" },
      { path: "engine/a.ts", status: "M" },
      { path: "old.ts", status: "D" },
    ]);
  });

  it("keeps the old path of a rename as a deletion and ignores similarity scores", () => {
    expect(parseNameStatusZ("R100\0old/name.ts\0new/name.ts\0")).toEqual([
      { path: "old/name.ts", status: "D" },
      { path: "new/name.ts", status: "R" },
    ]);
  });

  it("keeps only the destination of a copy (the source was not deleted)", () => {
    expect(parseNameStatusZ("C75\0engine/a.ts\0engine/b.ts\0")).toEqual([
      { path: "engine/b.ts", status: "C" },
    ]);
  });

  it("tolerates empty output", () => {
    expect(parseNameStatusZ("")).toEqual([]);
  });
});

describe("contextFromEvent", () => {
  it("extracts author, labels, head ref and title from a PR payload", () => {
    const payload = {
      pull_request: {
        user: { login: "dependabot[bot]" },
        labels: [{ name: "dependencies" }, { name: SKIP_LABEL }, { bad: true }, "junk"],
        head: { ref: "changeset-release/main" },
        title: "Version Packages",
      },
    };
    expect(contextFromEvent(JSON.stringify(payload))).toEqual({
      author: "dependabot[bot]",
      labels: ["dependencies", SKIP_LABEL],
      headRef: "changeset-release/main",
      title: "Version Packages",
    });
  });

  it("tolerates missing, misshapen, or unparseable payloads", () => {
    expect(contextFromEvent("null").labels).toEqual([]);
    expect(contextFromEvent("{}").labels).toEqual([]);
    expect(contextFromEvent("not json {").labels).toEqual([]);
    expect(contextFromEvent(JSON.stringify({ pull_request: "nope" })).author).toBeUndefined();
    expect(contextFromEvent(JSON.stringify({ pull_request: { labels: "nope" } })).labels).toEqual(
      [],
    );
    // Null label entries must degrade to "no label", not throw.
    const withNulls = {
      pull_request: { labels: [null, { name: "kept" }, 42] },
    };
    expect(contextFromEvent(JSON.stringify(withNulls)).labels).toEqual(["kept"]);
  });
});
