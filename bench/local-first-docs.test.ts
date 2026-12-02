import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const files = [
  "README.md",
  "scripts/install.sh",
  "docs/install.md",
  "docs/cli.md",
  "docs/agent-harness.md",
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
});
