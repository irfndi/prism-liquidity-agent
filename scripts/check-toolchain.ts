/**
 * Toolchain compatibility gate.
 *
 * Three dependency clusters in this repo break each other silently when one
 * side is bumped alone, and every failure mode is quiet:
 *
 *  - `@effect/tsgo` type-aware lint needs an Oxlint/tsgolint/TypeScript pin it
 *    publishes support for. Out of band and `effect-tsgo patch` fails; the
 *    `prepare` script warns and installs with type-aware rules off.
 *  - The anti-slop Oxlint plugins inline `@oxlint/plugins` at bundle time. A
 *    plugin upgrade without a bundle rebuild leaves a stale compat shim that
 *    oxlint loads without complaint.
 *  - `@meteora-ag/dlmm` peers exact `@coral-xyz/anchor` and `^1` web3.js. A
 *    "latest" bump of either compiles against a different SDK than the one the
 *    adapter runs.
 *
 * Each check names the requirement and the fix. Exit 1 on any mismatch.
 */
import { closeSync, openSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createLogger } from "../engine/logger.js";
import { coerceVersion, satisfiesRange } from "../engine/semver-utils.js";

const logger = createLogger("toolchain");

interface Manifest {
  readonly version: string;
  readonly dependencies: Record<string, string>;
  readonly devDependencies: Record<string, string>;
  readonly peerDependencies?: Record<string, string>;
  readonly packageManager?: string;
}

const root = join(import.meta.dir, "..");

function readJson(relativePath: string): Manifest {
  // SAFETY: package.json files are machine-written by the install tooling and
  // the checks below read only the fields declared on Manifest; a missing
  // field makes the corresponding check fail loudly instead of passing.
  return JSON.parse(readFileSync(join(root, relativePath), "utf8")) as Manifest;
}

function pin(manifest: Manifest, name: string): string {
  const version = manifest.devDependencies[name] ?? manifest.dependencies[name];
  if (version === undefined) throw new Error(`${name} is not a direct dependency`);
  return version;
}

function bare(range: string): string {
  const cleaned = coerceVersion(range);
  if (cleaned === null) throw new Error(`cannot read a version out of "${range}"`);
  return cleaned;
}

const failures: Array<string> = [];

function check(name: string, detail: string, ok: boolean): void {
  if (!ok) failures.push(`${name}: ${detail}`);
}

const pkg = readJson("package.json");

// ─── @effect/tsgo ↔ effect ───────────────────────────────────────────────────
const tsgo = readJson("node_modules/@effect/tsgo/package.json");
const tsgoEffectRange = tsgo.devDependencies["effect"];
const effectVersion = bare(pin(pkg, "effect"));
check(
  "@effect/tsgo",
  `tsgo ${tsgo.version} is built against effect ${tsgoEffectRange}, installed effect is ${effectVersion}. ` +
    `Move both pins together: effect and @effect/tsgo ship as a matched pair.`,
  tsgoEffectRange !== undefined && satisfiesRange(effectVersion, tsgoEffectRange),
);

// ─── @effect/tsgo ↔ Typescript / Oxlint / tsgolint ───────────────────────────
function supportedVersions(readme: string, component: string): ReadonlyArray<string> {
  const row = readme
    .split("\n")
    .find((line) => line.startsWith(`| ${component} |`) || line.startsWith(`| \`${component}\` |`));
  if (row === undefined) return [];
  return [...row.matchAll(/`([^`]+)`/g)].map((match) => match[1] ?? "").filter(Boolean);
}

const tsgoReadme = readFileSync(join(root, "node_modules/@effect/tsgo/README.md"), "utf8");
for (const [component, name] of [
  ["TypeScript", "typescript"],
  ["Oxlint", "oxlint"],
  ["oxlint-tsgolint", "oxlint-tsgolint"],
] as const) {
  const supported = supportedVersions(tsgoReadme, component);
  const installed = pin(pkg, name);
  check(
    `@effect/tsgo ↔ ${name}`,
    `tsgo ${tsgo.version} supports ${component} ${supported.join(", ") || "(table not found)"}; ` +
      `package.json pins ${installed}. Pin the newest supported one — an unsupported ` +
      `pair makes \`effect-tsgo patch\` fail and disables type-aware Effect lint.`,
    supported.includes(installed),
  );
}

// ─── effect-tsgo patch is actually applied to the installed Oxlint ──────────
// `prepare` swallows a patch failure with a warning (unsupported platform or
// version drift), which silently turns every type-aware Effect rule off while
// the manifest pins still look correct. Ask the installed CLI which rules it
// actually exposes: a stock Oxlint rejects the plugin or lists none of its
// rules, so this is the difference between "pinned" and "active". The JSON
// form is stable across platforms/TTYs; the human table is not.
interface OxlintRuleRecord {
  readonly scope?: string;
  readonly value?: string;
}
// The rules JSON is ~300 KB. Capture it through a file descriptor instead of
// spawnSync's stdout pipe: Bun's pipe capture can truncate the tail (~200 KB)
// on the first invocation in a process, which silently makes every rule
// vanish and fails this gate locally. A stock Oxlint still yields no
// effecttsgo rules.
const oxlintRulesPath = join(tmpdir(), `prism-oxlint-rules-${process.pid}-${Date.now()}.json`);
const oxlintRulesFd = openSync(oxlintRulesPath, "w");
const oxlintRules = spawnSync(
  process.execPath,
  [join(root, "node_modules/oxlint/dist/cli.js"), "--rules", "--format", "json"],
  {
    cwd: root,
    stdio: ["ignore", oxlintRulesFd, "pipe"],
    encoding: "utf8",
    timeout: 60_000,
  },
);
closeSync(oxlintRulesFd);
let oxlintRuleRecords: ReadonlyArray<OxlintRuleRecord> | null = null;
try {
  // SAFETY: oxlint --rules --format json emits a flat array of rule records;
  // only the optional scope/value strings are read below.
  oxlintRuleRecords = JSON.parse(
    readFileSync(oxlintRulesPath, "utf8"),
  ) as ReadonlyArray<OxlintRuleRecord>;
} catch {
  oxlintRuleRecords = null;
} finally {
  rmSync(oxlintRulesPath, { force: true });
}
const effectRules = (oxlintRuleRecords ?? []).filter((rule) => rule.scope === "effecttsgo");
const hasConfiguredEffectRule = effectRules.some(
  (rule) => rule.value === "any-unknown-in-error-context",
);
check(
  "@effect/tsgo patch (oxlint)",
  `oxlint --rules --format json exited ${String(oxlintRules.status)} and exposed ` +
    `${effectRules.length} effecttsgo rules (expected the patched set incl. ` +
    `any-unknown-in-error-context). Re-run \`bun run prepare\`/reinstall: a swallowed ` +
    `\`effect-tsgo patch\` failure disables type-aware Effect lint. ` +
    `stderr: ${(oxlintRules.stderr ?? "").slice(0, 300)}`,
  oxlintRules.status === 0 && effectRules.length > 0 && hasConfiguredEffectRule,
);

// ─── anti-slop bundles inline @oxlint/plugins ────────────────────────────────
const pluginsVersion = readJson("node_modules/@oxlint/plugins/package.json").version;
for (const bundle of [
  "tools/oxlint/anti-slop/index.mjs",
  "tools/oxlint/anti-slop/effect/index.mjs",
]) {
  const head = readFileSync(join(root, bundle), "utf8").split("\n", 1)[0] ?? "";
  const inlined = /@oxlint\+plugins@([\d.]+)/.exec(head)?.[1];
  check(
    bundle,
    `bundle inlines @oxlint/plugins ${inlined ?? "(unknown)"} but ${pluginsVersion} is installed. ` +
      `Rebuild: bun build ${bundle.replace(/index\.mjs$/, "index.ts")} --outfile ${bundle}`,
    inlined === pluginsVersion,
  );
}

// ─── @meteora-ag/dlmm's Solana SDK pins ─────────────────────────────────────
// These are declared as `dependencies` (exact for anchor/borsh, `^1` for
// web3.js). Bun's isolated linker can nest a second copy, which would make the
// adapter and the SDK disagree on classes; pinning the root to the same range
// keeps one copy in every graph.
const dlmm = readJson("node_modules/@meteora-ag/dlmm/package.json");
for (const name of ["@solana/web3.js", "@coral-xyz/anchor"]) {
  const dlmmRange = dlmm.dependencies[name] ?? dlmm.peerDependencies?.[name];
  const installed = bare(pin(pkg, name));
  check(
    `@meteora-ag/dlmm ↔ ${name}`,
    `dlmm ${dlmm.version} requires ${name} ${dlmmRange ?? "(none)"}; package.json pins ${installed}. ` +
      `The DLMM SDK and the adapter are written against that API — do not chase "latest" here.`,
    dlmmRange !== undefined && satisfiesRange(installed, dlmmRange),
  );
}

// ─── solid-js ↔ @opentui/solid ───────────────────────────────────────────────
// The TUI renders through @opentui/solid, which peers a Solid 1.x range and
// bundles the 1.x compiler (babel-preset-solid). A bare "latest" bump to
// solid-js 2.x type-checks but breaks the TUI at runtime.
const openTuiSolid = readJson("node_modules/@opentui/solid/package.json");
const solidJsRange = openTuiSolid.peerDependencies?.["solid-js"];
const solidJsInstalled = bare(pin(pkg, "solid-js"));
check(
  "@opentui/solid ↔ solid-js",
  `@opentui/solid ${openTuiSolid.version} requires solid-js ${solidJsRange ?? "(none)"}; package.json pins ${solidJsInstalled}. ` +
    `Solid 2.x needs an OpenTUI release that supports it — do not chase "latest" here.`,
  solidJsRange !== undefined && satisfiesRange(solidJsInstalled, solidJsRange),
);

// ─── Bun runtime ↔ bun-types ↔ Docker base image ─────────────────────────────
const managerVersion = /^bun@(.+)$/.exec(pkg.packageManager ?? "")?.[1];
check(
  "bun-types",
  `bun-types ${pin(pkg, "bun-types")} does not match packageManager bun@${managerVersion ?? "(unset)"}. ` +
    `Bump packageManager, bun-types, the Dockerfile FROM tag and CI BUN_VERSION together.`,
  managerVersion !== undefined && pin(pkg, "bun-types") === managerVersion,
);
const dockerfile = readFileSync(join(root, "Dockerfile"), "utf8");
for (const tag of new Set([...dockerfile.matchAll(/FROM oven\/bun:([\w.-]+)/g)].map((m) => m[1]))) {
  const tagVersion = (tag ?? "").replace(/-slim$/, "");
  check(
    "Dockerfile",
    `Dockerfile runs oven/bun:${tag ?? "(unset)"} but packageManager pins bun@${managerVersion ?? "(unset)"}.`,
    tagVersion === managerVersion,
  );
}

// ─── Bun pins in the workflows ──────────────────────────────────────────────
// Every workflow installs Bun from its own `BUN_VERSION` env line. A CI-only
// drift is invisible to the manifest and Dockerfile checks above, so read the
// files themselves rather than trusting the diagnostic to be followed.
//
// The value may be quoted and may carry a trailing YAML comment
// (`BUN_VERSION: "1.4.4" # pinned for CI`); both are valid YAML and both would
// otherwise slip past an unquoted, end-of-line-anchored pattern.
const workflowDir = join(root, ".github/workflows");
for (const file of readdirSync(workflowDir).filter((entry) => entry.endsWith(".yml"))) {
  const text = readFileSync(join(workflowDir, file), "utf8");
  for (const match of text.matchAll(/^\s*BUN_VERSION:\s*["']?([\w.]+)["']?\s*(?:#.*)?$/gm)) {
    check(
      `.github/workflows/${file}`,
      `workflow pins BUN_VERSION ${match[1] ?? "(empty)"} but packageManager pins bun@${managerVersion ?? "(unset)"}.`,
      match[1] === managerVersion,
    );
  }
}

if (failures.length > 0) {
  logger.error("toolchain check failed", { failures });
  for (const failure of failures) logger.error(`  ✗ ${failure}`);
  process.exit(1);
}
logger.info(
  `toolchain ok: effect ${effectVersion} ↔ tsgo ${tsgo.version}, oxlint ${pin(pkg, "oxlint")}, ` +
    `dlmm peers satisfied, anti-slop bundles current, bun ${managerVersion} in the manifest, ` +
    `Dockerfile and every workflow`,
);
