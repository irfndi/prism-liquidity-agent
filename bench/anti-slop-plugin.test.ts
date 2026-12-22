/**
 * Focused tests for the in-repo Oxlint plugins under tools/oxlint/anti-slop.
 *
 * `bun run lint` loads the built bundles from `.oxlintrc.json`, but nothing
 * else executes the rule logic: a rule that silently stops reporting (or
 * disappears from the plugin registry) would leave the lint gate green.
 *
 * Two layers, both hermetic:
 *  - registry assertions against the TypeScript plugin sources, pinning the
 *    rule surface `.oxlintrc.json` enables;
 *  - CLI negative controls against the BUILT `.mjs` bundles, proving each
 *    sample violation is still reported by the artifact lint actually loads.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const OXLINT_CLI = path.join(ROOT, "node_modules", "oxlint", "dist", "cli.js");
const ANTI_SLOP_BUNDLE = path.join(ROOT, "tools", "oxlint", "anti-slop", "index.mjs");
const ANTI_SLOP_EFFECT_BUNDLE = path.join(
  ROOT,
  "tools",
  "oxlint",
  "anti-slop",
  "effect",
  "index.mjs",
);

const EXPECTED_CODES = [
  "anti-slop(no-chained-type-assertions)",
  "anti-slop(no-console)",
  "anti-slop(no-explicit-any)",
  "anti-slop(no-module-mocking)",
  "anti-slop(no-object-parameters)",
  "anti-slop(no-unknown-returns)",
  "anti-slop-effect(no-service-constructor-imports)",
] as const;

const VALID_SOURCE = `
function parseOwner(input: { readonly id: string }): string {
  return input.id;
}
const single = value as string;
function okay(): string {
  return single;
}
export { parseOwner, okay };
`;

const INVALID_SOURCE = `
vi.mock("./user-store");
function badParam(input: object) {
  return input;
}
function badReturn(): unknown {
  return 1;
}
const chained = (value as unknown) as string;
function trustAnything(input: any): string {
  return String(input);
}
function shout(message: string): void {
  console.warn(message);
}
import { makeIssueService } from "./issue-service.ts";
export { badParam, badReturn, chained, trustAnything, shout, makeIssueService };
`;

let fixtureDir: string;
let configPath: string;

beforeAll(() => {
  fixtureDir = mkdtempSync(path.join(tmpdir(), "prism-anti-slop-"));
  configPath = path.join(fixtureDir, "oxlint.json");
  writeFileSync(
    configPath,
    JSON.stringify(
      {
        jsPlugins: [
          { name: "anti-slop", specifier: ANTI_SLOP_BUNDLE },
          { name: "anti-slop-effect", specifier: ANTI_SLOP_EFFECT_BUNDLE },
        ],
        rules: {
          "anti-slop/no-chained-type-assertions": "error",
          "anti-slop/no-console": "error",
          "anti-slop/no-explicit-any": "error",
          "anti-slop/no-module-mocking": "error",
          "anti-slop/no-object-parameters": "error",
          "anti-slop/no-unknown-returns": "error",
          "anti-slop-effect/no-service-constructor-imports": "error",
        },
      },
      null,
      2,
    ),
  );
  writeFileSync(path.join(fixtureDir, "valid.ts"), VALID_SOURCE);
  writeFileSync(path.join(fixtureDir, "invalid.ts"), INVALID_SOURCE);
});

afterAll(() => {
  rmSync(fixtureDir, { recursive: true, force: true });
});

interface OxlintRun {
  readonly status: number | null;
  readonly stdout: string;
  readonly stderr: string;
}

function runOxlint(fileName: string): OxlintRun {
  const result = spawnSync(
    process.execPath,
    [
      OXLINT_CLI,
      "--config",
      configPath,
      "--no-ignore",
      path.join(fixtureDir, fileName),
      "--format",
      "json",
    ],
    { cwd: ROOT, encoding: "utf8", timeout: 60_000 },
  );
  return { status: result.status, stdout: result.stdout, stderr: result.stderr };
}

const DiagnosticsSchema = z.object({
  diagnostics: z.array(z.object({ code: z.string().optional() })),
});

function diagnosticCodes(stdout: string): string[] {
  const payload = DiagnosticsSchema.parse(JSON.parse(stdout));
  return payload.diagnostics.flatMap((entry) => (entry.code === undefined ? [] : [entry.code]));
}

/** Rule names registered by a built plugin bundle's default export. */
const PluginModuleSchema = z.object({
  default: z.object({
    rules: z.record(z.string(), z.unknown()),
  }),
});

function registeredRuleNames(module: z.infer<typeof PluginModuleSchema>): string[] {
  return Object.keys(module.default.rules).sort();
}

describe("anti-slop built bundle registry", () => {
  it("registers every rule that .oxlintrc.json enables", async () => {
    const antiSlop = PluginModuleSchema.parse(await import(ANTI_SLOP_BUNDLE));
    const antiSlopEffect = PluginModuleSchema.parse(await import(ANTI_SLOP_EFFECT_BUNDLE));
    expect(registeredRuleNames(antiSlop)).toEqual([
      "no-chained-type-assertions",
      "no-conditional-empty-object-spread",
      "no-console",
      "no-explicit-any",
      "no-known-value-widening",
      "no-module-mocking",
      "no-object-parameters",
      "no-reflect-apply",
      "no-reflect-get",
      "no-runtime-typeof",
      "no-shape-in-symbol-names",
      "no-unknown-parameters",
      "no-unknown-returns",
      "no-unknown-type-aliases",
      "no-unsafe-dictionary-type",
      "no-widen-then-assert",
      "require-safety-comment-for-type-assertion",
    ]);
    expect(registeredRuleNames(antiSlopEffect)).toEqual(["no-service-constructor-imports"]);
  });
});

describe("anti-slop built bundles (oxlint CLI negative controls)", () => {
  it("leaves the valid fixture clean", () => {
    const run = runOxlint("valid.ts");
    expect(run.stderr).toBe("");
    expect(run.status, run.stderr || run.stdout).toBe(0);
    expect(diagnosticCodes(run.stdout)).toEqual([]);
  });

  it("reports every forbidden pattern through the built plugins", () => {
    const run = runOxlint("invalid.ts");
    expect(run.status, run.stdout).toBe(1);
    expect(diagnosticCodes(run.stdout).sort()).toEqual([...EXPECTED_CODES]);
  });
});
