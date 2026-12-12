import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const files = [
  "README.md",
  "scripts/install.sh",
  "docs/install.md",
  "docs/cli.md",
  "docs/agent-harness.md",
  // This is the independently maintained acpx install skill, not marketplace output.
  ".agents/skills/prism-install.md",
  "marketplaces/opencode/SKILL.md",
  "marketplaces/hermes/SKILL.md",
  "marketplaces/openclaw/SKILL.md",
];

const forbidden = [
  /registration is required before setup/i,
  /required before setup\/dev/i,
  /required for setup and agent operation/i,
  /create the required cloud account/i,
  /\*\*Yes for agents\*\*/i,
  /setup deferred until registration/i,
];

describe("local-first onboarding docs", () => {
  it("never makes cloud registration a setup or dev prerequisite", () => {
    for (const file of files) {
      const text = readFileSync(new URL(`../${file}`, import.meta.url), "utf8");
      for (const pattern of forbidden) {
        expect(text, `${file} contains ${pattern}`).not.toMatch(pattern);
      }
    }
  });

  it("documents hash-only embeddings without promising the retired ONNX backend", () => {
    for (const file of ["docs/install.md", "docs/environment.md"]) {
      const text = readFileSync(new URL(`../${file}`, import.meta.url), "utf8");
      expect(text, `${file} still promises ONNX model embeddings`).not.toMatch(
        /(?:to opt into the real model|`onnx`\s*=\s*xenova|onnx.{0,60}(?:miniLM|weights))/i,
      );
      expect(text, `${file} should explain deterministic hash vectors`).toMatch(/hash vectors/i);
    }
  });

  it("marks the acpx install skill as an independent source", () => {
    const text = readFileSync(new URL("../docs/agent-harness.md", import.meta.url), "utf8");
    expect(text).toMatch(/acpx install guide is maintained independently/i);
    expect(text).toMatch(/update that file directly/i);
    expect(text).toContain(".agents/skills/prism-install.md");
  });
});
