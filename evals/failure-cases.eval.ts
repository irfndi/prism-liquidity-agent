/**
 * Fleet-failure evals: one check per recurring failure mode observed in the
 * real history of the agent fleet on this repository (2026-12-24..26).
 *
 * Each check is a guardrail that was missing when the failure happened. The
 * citations name the concrete CI run / PR / crew thread:
 *
 *   - format:check failures (CI 51818672246 PR #922, 51814942409 PR #916):
 *     agents ran `bun run lint` + targeted tests locally, CI caught oxfmt.
 *   - file-size ratchet (CI 51814532499 PR #915): engine/db.ts hit 2,042 of
 *     the 2,000-line cap; the cap was not mentioned in AGENTS.md.
 *   - unused-export audit (CI 51817871698 PR #921, 51728803470; knip in
 *     51818949226 PR #927): a new export had no production importer; tests do
 *     not count.
 *   - changeset gate (CI 51642610239 PR #863, 51640913938 PR #862): shipped
 *     code pushed without a changeset; the rule was documented but there was
 *     no local command to check it.
 *   - fresh-worktree evals (PRIS-45, 2026-12-26): `bun run test:evals` died
 *     with `Cannot find module './sqlite-vec-embedded.js'` before the embed
 *     step was generated; there was no `bun run evals` entry point.
 *   - parallel DB-migration collision (PRIS-44 merge-order note: #915 and
 *     #921 both added schema migration v56; #915 stayed CONFLICTING against
 *     main in the PRIS-48 snapshot).
 *
 * At baseline none of these guardrails exist, so every check here fails.
 * Zero network access; reads tracked files and (for the migration guard) the
 * existing scripts/check-migrations.ts module.
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { type EvalCheck, assert, assertMatch } from "./lib/harness.js";

const ROOT = fileURLToPath(new URL("..", import.meta.url));

function read(relativePath: string): string {
  return readFileSync(join(ROOT, relativePath), "utf8");
}

function packageScripts(): Record<string, string> {
  // SAFETY: package.json is a checked-in manifest whose scripts map is a plain object of strings.
  const manifest = JSON.parse(read("package.json")) as {
    scripts?: Record<string, string>;
  };
  return manifest.scripts ?? {};
}

function stripComments(source: string): string {
  return source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
}

/**
 * Scheduled step names of the local pre-push gate: the package script plus
 * any scripts/ file it delegates to. A delegated script that exports
 * GATE_STEP_NAMES is read through that export, so the check asserts the
 * scheduled steps rather than text that may only appear in a comment.
 */
async function gateStepsSource(): Promise<string> {
  const entry = packageScripts()["check:pr"];
  assert(
    entry !== undefined,
    "package.json must define a local pre-push gate (`check:pr`) that mirrors the fast CI checks",
  );
  const parts = [stripComments(entry)];
  for (const match of entry.matchAll(/scripts\/[\w./-]+\.(?:ts|js|sh)/g)) {
    const path = match[0];
    if (!existsSync(join(ROOT, path))) continue;
    if (!/\.(?:ts|js)$/.test(path)) {
      parts.push(stripComments(read(path)));
      continue;
    }
    // SAFETY: the delegated module's exported step list is checked before use.
    const mod = (await import(new URL(`../${path}`, import.meta.url).href)) as {
      GATE_STEP_NAMES?: readonly string[];
    };
    parts.push(
      mod.GATE_STEP_NAMES !== undefined
        ? mod.GATE_STEP_NAMES.join("\n")
        : stripComments(read(path)),
    );
  }
  return parts.join("\n");
}

async function assertGateRuns(pattern: RegExp, label: string): Promise<void> {
  assertMatch(await gateStepsSource(), pattern, `local pre-push gate must run ${label}`);
}

const CLAIMED_CASES: ReadonlyArray<{ readonly check: EvalCheck; readonly incident: string }> = [
  {
    incident: "CI 51818672246 (PR #922), CI 51814942409 (PR #916)",
    check: {
      name: "pre-push gate: check:pr runs the format check (CI #922/#916)",
      async run() {
        await assertGateRuns(/format:check/, "format:check");
      },
    },
  },
  {
    incident: "CI 51814532499 (PR #915): engine/db.ts 2042 > 2000 lines",
    check: {
      name: "pre-push gate: check:pr runs the file-size ratchet (CI #915)",
      async run() {
        await assertGateRuns(/check:file-size/, "check:file-size");
      },
    },
  },
  {
    incident: "CI 51817871698 (PR #921), 51728803470; knip in 51818949226 (PR #927)",
    check: {
      name: "pre-push gate: check:pr runs the unused-export audit (CI #921/#927)",
      async run() {
        await assertGateRuns(/check:unused-exports/, "check:unused-exports");
      },
    },
  },
  {
    incident: "CI 51642610239 (PR #863), CI 51640913938 (PR #862)",
    check: {
      name: "pre-push gate: check:pr runs the changeset gate (CI #863/#862)",
      async run() {
        await assertGateRuns(/check:changeset|check-changeset\.ts/, "check:changeset");
      },
    },
  },
  {
    incident:
      "stale docs / agent-contract drift class guarded by the docs:audit and agent-evals CI steps",
    check: {
      name: "pre-push gate: check:pr runs docs:audit and the agent evals",
      async run() {
        const source = await gateStepsSource();
        assertMatch(source, /docs:audit/, "local pre-push gate must run docs:audit");
        assertMatch(
          source,
          /test:evals|evals\/runner\.ts/,
          "local pre-push gate must run the agent evals",
        );
      },
    },
  },
  {
    incident: "Blood parity drift risk while TypeScript production code keeps moving",
    check: {
      name: "pre-push gate: check:pr runs the Blood fixture staleness gate",
      async run() {
        await assertGateRuns(/check:blood-fixtures/, "check:blood-fixtures");
        assertMatch(
          packageScripts()["check:blood-fixtures"] ?? "",
          /parity\.ts --fixture-only/,
          "check:blood-fixtures must run the Blood parity fixture-only mode",
        );
        const ci = read(".github/workflows/ci.yml");
        assertMatch(
          ci,
          /bun run check:blood-fixtures/,
          "the required CI lint job must run check:blood-fixtures",
        );
        assertMatch(
          ci,
          /BLOOD_PARITY_REQUIRED:[\s\S]*?bun run scripts\/blood\/parity\.ts/,
          "the required CI lint job must run full TS <-> Blood parity with BLOOD_PARITY_REQUIRED",
        );
      },
    },
  },
  {
    incident:
      "CI 51814532499 / 51817871698 / 51642610239 (agents did not know the local gate existed)",
    check: {
      name: "pre-push gate: check:pr is documented in AGENTS.md",
      run() {
        assertMatch(
          read("AGENTS.md"),
          /bun run check:pr/,
          "AGENTS.md must tell agents to run `bun run check:pr` before pushing",
        );
      },
    },
  },
  {
    incident: "CI 51814532499 (PR #915) and 51817871698 (PR #921)",
    check: {
      name: "AGENTS.md documents the file-size cap and the unused-export ledger",
      run() {
        const agents = read("AGENTS.md");
        assertMatch(agents, /check:file-size/, "AGENTS.md must name the file-size ratchet command");
        assertMatch(agents, /2,?000[- ]line/, "AGENTS.md must state the 2,000-line module cap");
        assertMatch(
          agents,
          /check:unused-exports/,
          "AGENTS.md must name the unused-export audit command",
        );
        assertMatch(
          agents,
          /test(?:s)?\b[^.\n]*(?:do not|don't|never) count[^.\n]*importer|production importer/i,
          "AGENTS.md must warn that tests do not count as production importers",
        );
      },
    },
  },
  {
    incident: "PRIS-44 merge-order note: #915 and #921 both added schema migration v56",
    check: {
      name: "AGENTS.md documents DB migration version collisions and check:migrations",
      run() {
        const agents = read("AGENTS.md");
        assertMatch(
          agents,
          /bun run check:migrations/,
          "AGENTS.md must name the migration-version guard command",
        );
        assertMatch(
          agents,
          /migration versions?[\s\S]{0,300}(?:renumber|already taken|collision)/i,
          "AGENTS.md must state the migration-version collision rule (fetch origin/main, renumber)",
        );
      },
    },
  },
  {
    incident: "PR #915 CONFLICTING in the PRIS-48 snapshot; PRIS-44 merge-order note",
    check: {
      name: "PR template asks for the local gate and a changeset",
      run() {
        const template = read(".github/PULL_REQUEST_TEMPLATE.md");
        assertMatch(template, /check:pr/, "PR template must ask for `bun run check:pr`");
        assertMatch(template, /changeset/i, "PR template must ask for a changeset");
      },
    },
  },
  {
    incident: "CI 51794913338 (PR #886): rust-host clippy -D warnings failed on a new neg_cmp_op",
    check: {
      name: "retired Rust host leaves no unguarded cargo gate (CI #886)",
      run() {
        const verifyRust = packageScripts()["verify:rust"];
        assert(
          verifyRust === undefined,
          "native/rust is retired; package.json must not expose `verify:rust`",
        );
      },
    },
  },
  {
    incident: "PRIS-45: `bun run evals` had no package script entry point",
    check: {
      name: "bun run evals resolves to the offline eval runner",
      run() {
        const scripts = packageScripts();
        assert(
          scripts.evals !== undefined,
          "package.json must expose an `evals` script (the supported invocation is `bun run evals`)",
        );
        assertMatch(
          scripts.evals,
          /evals\/runner\.ts/,
          "the `evals` script must run evals/runner.ts",
        );
      },
    },
  },
  {
    incident: "PRIS-45 fresh worktree: `Cannot find module './sqlite-vec-embedded.js'`",
    check: {
      name: "agent evals bootstrap the embedded sqlite-vec module on a fresh worktree",
      run() {
        const scripts = packageScripts();
        assertMatch(
          scripts["test:evals"] ?? "",
          /evals\/runner\.ts/,
          "test:evals must run evals/runner.ts",
        );
        assertMatch(scripts.evals ?? "", /evals\/runner\.ts/, "evals must run evals/runner.ts");
        const runner = stripComments(read("evals/runner.ts"));
        assertMatch(
          runner,
          /function ensureVecEmbed\(/,
          "runner must define ensureVecEmbed for a fresh worktree",
        );
        assertMatch(
          runner,
          /if \(!ensureVecEmbed\(\)\)/,
          "runner must call ensureVecEmbed() before loading suites",
        );
        assertMatch(
          runner,
          /spawnSync\([^;]*scripts\/generate-vec-embed\.ts/,
          "ensureVecEmbed must spawn scripts/generate-vec-embed.ts",
        );
      },
    },
  },
  {
    incident: "PRIS-44 merge-order note (#915/#921 v56); PR #915 CONFLICTING",
    check: {
      name: "migration version guard detects duplicates and base collisions",
      async run() {
        const path = join(ROOT, "scripts/check-migrations.ts");
        assert(existsSync(path), "scripts/check-migrations.ts must exist");
        assert(
          packageScripts()["check:migrations"] !== undefined,
          "package.json must expose `check:migrations`",
        );
        // SAFETY: the module's exported contract is asserted immediately below before any call.
        const mod = (await import(path)) as {
          validateMigrationVersions?: (versions: readonly number[]) => string[];
          findAddedVersionCollisions?: (baseMax: number, added: readonly number[]) => number[];
        };
        const validate = mod.validateMigrationVersions;
        assert(validate !== undefined, "check-migrations.ts must export validateMigrationVersions");
        assert(validate([1, 2, 3]).length === 0, "a contiguous migration list [1,2,3] must pass");
        assert(validate([1, 2, 2]).length > 0, "a duplicate migration version must fail");
        assert(validate([1, 3]).length > 0, "a gap in migration versions must fail");
        const collide = mod.findAddedVersionCollisions;
        assert(collide !== undefined, "check-migrations.ts must export findAddedVersionCollisions");
        assert(collide(56, [56]).includes(56), "a branch migration reusing base v56 must collide");
        assert(collide(56, [57]).length === 0, "a branch migration past base max must not collide");
      },
    },
  },
  {
    incident: "PRIS-44 merge-order note: #915 and #921 both added schema migration v56",
    check: {
      name: "current DB migration list is unique, contiguous, and matches the schema contract",
      run() {
        const path = join(ROOT, "scripts/check-migrations.ts");
        assert(existsSync(path), "scripts/check-migrations.ts must exist");
        const result = Bun.spawnSync({
          cmd: ["bun", "run", path],
          cwd: ROOT,
          stdout: "pipe",
          stderr: "pipe",
        });
        assert(
          result.exitCode === 0,
          `check:migrations failed on the current tree: ${result.stderr.toString() || result.stdout.toString()}`,
        );
      },
    },
  },
];

export const failureCaseChecks: readonly EvalCheck[] = CLAIMED_CASES.map(({ check }) => check);

/** The incident behind each check, for the report and score breakdown. */
export const failureCaseIncidents: Readonly<Record<string, string>> = Object.fromEntries(
  CLAIMED_CASES.map(({ check, incident }) => [check.name, incident]),
);
