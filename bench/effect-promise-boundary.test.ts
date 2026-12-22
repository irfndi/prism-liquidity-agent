/**
 * Promise boundaries must report rejection through the TYPED error channel.
 *
 * `Effect.promise` types its error as `never`, so a rejection becomes a fiber
 * DEFECT. `Effect.catch` only sees typed failures, which makes every fail-open
 * handler written around `Effect.promise` dead code — and a defect that
 * escapes the scan cycle reaches `run-engine.ts`'s top-level `catchCause` and
 * exits the engine process.
 *
 * The first block pins the Effect semantics this invariant rests on (in both
 * directions, so a library change cannot silently make the guard meaningless).
 * The second block is the repo-wide scanner with its own negative controls,
 * matching the negative-control discipline in `bench/import-boundaries.test.ts`.
 *
 * The third block bans the constructor outright in `engine/` and `cli/`. The
 * catch-shaped scan cannot see the other half of the same bug: a promise seam
 * that is simply awaited inside an effect declared `Effect<_, never>` — about
 * ten of those sat on the ENTER-gate and secondary-source paths, where no
 * handler existed to be dead in the first place, so a rejection was an
 * unreportable defect by construction. Both shapes are gone; the ban is what
 * keeps them from coming back (`failOpenPromise` in `engine/promise-seam.ts`
 * is the replacement for the second shape). Comments and doc blocks legitimately
 * name the idiom they forbid, so comment-only lines are excluded from the scan.
 */
import { describe, it, expect } from "vitest";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { Cause, Effect, Exit } from "effect";
import { failOpenPromise } from "../engine/promise-seam.js";

const rejectAlways = () => Promise.reject(new Error("transport failure"));

function closeParen(source: string, openIndex: number): number {
  let depth = 0;
  for (let index = openIndex; index < source.length; index += 1) {
    const char = source[index];
    if (char === "(") depth += 1;
    else if (char === ")") {
      depth -= 1;
      if (depth === 0) return index;
    }
  }
  return -1;
}

const REGEX_PRECEDING_CHARS = "(,=:[!&|?{};+-*%~^<>";
const QUOTES = new Set(['"', "'", "`"]);

function blankSpan(out: string[], from: number, to: number): void {
  for (let index = from; index < to; index += 1) {
    if (out[index] !== "\n") out[index] = " ";
  }
}

function skipLineComment(source: string, out: string[], index: number): number {
  const newline = source.indexOf("\n", index);
  const stop = newline < 0 ? source.length : newline;
  blankSpan(out, index, stop);
  return stop;
}

function skipBlockComment(source: string, out: string[], index: number): number {
  const close = source.indexOf("*/", index + 2);
  const stop = close < 0 ? source.length : close + 2;
  blankSpan(out, index, stop);
  return stop;
}

/**
 * Blank a quoted literal's body (keeping the quotes and any newlines) and return
 * the index of the character after the closing quote. A body is blanked so a
 * call-looking string is not scanned as a call; the import view keeps bodies
 * (`blankBody = false`) so a `from "effect"` specifier survives alias resolution.
 *
 * Limitation, stated rather than hidden: a template literal is skipped whole, so
 * a call written inside a `${…}` interpolation is not scanned. None exist in
 * this repo; the repo-wide ban is a regression tripwire for the shipped trees,
 * not a proof system.
 */
function skipLiteral(source: string, out: string[], index: number, blankBody: boolean): number {
  const quote = source[index];
  const bodyStart = index + 1;
  let cursor = bodyStart;
  while (cursor < source.length) {
    if (source[cursor] === "\\") {
      cursor += 2;
      continue;
    }
    if (source[cursor] === quote) break;
    cursor += 1;
  }
  if (blankBody) blankSpan(out, bodyStart, Math.min(cursor, source.length));
  return cursor + 1;
}

function skipRegexLiteral(source: string, index: number): number {
  let cursor = index + 1;
  let inClass = false;
  while (cursor < source.length) {
    const char = source[cursor];
    if (char === "\\") {
      cursor += 2;
      continue;
    }
    if (char === "[") inClass = true;
    else if (char === "]") inClass = false;
    else if (char === "/" && !inClass) return cursor + 1;
    cursor += 1;
  }
  return cursor;
}

/**
 * Blank out comments and literal bodies so a doc block naming the forbidden
 * idiom — or a string that merely looks like the call — does not trip the scan,
 * while leaving every other character at its original offset (newlines
 * included) so an offset still maps back to a line.
 *
 * A line-prefix filter is NOT enough: a line that opens with a comment but
 * carries a real call after it (`/* note *\/ const a = Effect.promise(…)`) was
 * dropped whole by the previous filter, so the call vanished from the scan. This
 * walks the source and blanks only the comment span. Regex literals are told
 * apart from division by the preceding significant character, the standard
 * heuristic.
 */
interface Skip {
  readonly next: number;
  readonly significant: string;
}

function skipNonCodeToken(
  source: string,
  out: string[],
  index: number,
  blankLiterals: boolean,
  previousSignificant: string,
): Skip | null {
  const char = source[index] ?? "";
  if (char === "/" && source[index + 1] === "/") {
    return { next: skipLineComment(source, out, index), significant: previousSignificant };
  }
  if (char === "/" && source[index + 1] === "*") {
    return { next: skipBlockComment(source, out, index), significant: previousSignificant };
  }
  if (QUOTES.has(char)) {
    return { next: skipLiteral(source, out, index, blankLiterals), significant: char };
  }
  if (char === "/" && REGEX_PRECEDING_CHARS.includes(previousSignificant)) {
    return { next: skipRegexLiteral(source, index), significant: "/" };
  }
  return null;
}

function stripNonCode(source: string, blankLiterals = true): string {
  const out = source.split("");
  let previousSignificant = "(";
  let index = 0;
  while (index < source.length) {
    const skipped = skipNonCodeToken(source, out, index, blankLiterals, previousSignificant);
    if (skipped !== null) {
      previousSignificant = skipped.significant;
      index = skipped.next;
      continue;
    }
    const char = source[index] ?? "";
    if (char !== "" && !/\s/.test(char)) previousSignificant = char;
    index += 1;
  }
  return out.join("");
}

const IDENTIFIER = "[A-Za-z_$][\\w$]*";

function namesInNamedImport(clause: string): ReadonlyArray<string> {
  const named = /\{([\s\S]*?)\}/.exec(clause);
  if (named?.[1] === undefined) return [];
  const locals: string[] = [];
  for (const specifier of named[1].split(",")) {
    const parts = specifier.split(/\s+as\s+/);
    if (parts[0]?.trim() !== "Effect") continue;
    const local = (parts[1] ?? parts[0])?.trim();
    if (local !== undefined && local !== "") locals.push(local);
  }
  return locals;
}

function namesInImportClause(clause: string): ReadonlyArray<string> {
  const locals: string[] = [];
  const namespace = new RegExp(`\\*\\s*as\\s+(${IDENTIFIER})`).exec(clause);
  if (namespace?.[1] !== undefined) locals.push(namespace[1]);
  const defaultImport = new RegExp(`^\\s*(${IDENTIFIER})\\s*,`).exec(clause);
  if (defaultImport?.[1] !== undefined) locals.push(defaultImport[1]);
  return [...locals, ...namesInNamedImport(clause)];
}

/**
 * Local names bound to the `effect` module's `Effect` value, read from the
 * import statements. Without this an `import { Effect as E }` makes
 * `E.promise(…)` invisible to any name-based scan.
 */
function effectBindingNames(strippedSource: string): ReadonlySet<string> {
  const names = new Set<string>();
  for (const match of strippedSource.matchAll(/\bfrom\s+["']effect["']/g)) {
    const at = match.index ?? 0;
    // Bound the clause to ONE statement. A lazy group over `import … from` can
    // cross statement boundaries, and in a file whose first import is a braced
    // import from another module the captured group then starts there and the
    // first `{…}` belongs to that import — so `Effect` never resolved and the
    // file went unscanned. Slicing from the last `;` and then the last `import`
    // inside it keeps the clause to the statement that owns this `from`.
    const statementStart = strippedSource.lastIndexOf(";", at) + 1;
    const statement = strippedSource.slice(statementStart, at);
    const importAt = statement.lastIndexOf("import");
    if (importAt < 0) continue;
    for (const local of namesInImportClause(statement.slice(importAt))) names.add(local);
  }
  return names;
}

function escapeForRegex(name: string): string {
  return name.replace(/[$]/g, "\\$");
}

function callSitesOf(stripped: string, names: ReadonlySet<string>): ReadonlyArray<number> {
  const alternatives = [...names].map(escapeForRegex).join("|");
  const callPattern = new RegExp(`\\b(?:${alternatives})\\s*\\.\\s*promise\\s*\\(`, "g");
  return [...stripped.matchAll(callPattern)].map(
    (match) => stripped.slice(0, match.index ?? 0).split("\n").length,
  );
}

function recoversWithDeadCatch(chain: string, names: ReadonlySet<string>): boolean {
  const catchPattern = (suffix: string): RegExp =>
    new RegExp(`\\b(?:${[...names].map(escapeForRegex).join("|")})\\.${suffix}\\s*\\(`);
  return catchPattern("catch(All)?").test(chain) && !catchPattern("catchCause").test(chain);
}

/**
 * Offending call sites: `Effect.promise(...)` whose immediate `.pipe(...)`
 * chain tries to recover with `.catch`/`.catchAll`. Those combinators cannot
 * observe a defect; `.catchCause` can.
 *
 * Runs over the comment-stripped source and over every local `Effect` binding,
 * so a leading comment or an aliased import cannot hide the dead handler. Kept
 * alongside the outright ban below as the semantic pin for the shape itself.
 */
function promiseCatchOffenders(source: string): ReadonlyArray<number> {
  const names = effectBindingNames(stripNonCode(source, false));
  if (names.size === 0) return [];
  const stripped = stripNonCode(source);
  const marker = new RegExp(
    `\\b(?:${[...names].map(escapeForRegex).join("|")})\\s*\\.\\s*promise\\s*\\(`,
    "g",
  );
  const offenders: number[] = [];
  for (const match of stripped.matchAll(marker)) {
    const openIndex = (match.index ?? 0) + match[0].length - 1;
    const closeIndex = closeParen(stripped, openIndex);
    if (closeIndex < 0) continue;
    const tail = stripped.slice(closeIndex + 1).trimStart();
    if (!tail.startsWith(".pipe(")) continue;
    const pipeClose = closeParen(tail, 5);
    if (pipeClose < 0) continue;
    if (recoversWithDeadCatch(tail.slice(0, pipeClose + 1), names)) {
      offenders.push(stripped.slice(0, match.index ?? 0).split("\n").length);
    }
  }
  return offenders.sort((left, right) => left - right);
}

/**
 * Offending call sites: ANY `Effect.promise(...)` — or the same call through an
 * aliased `effect` import — located by offset over the comment-stripped source
 * rather than line by line.
 *
 * There is no correct use of it in this repo: its error type is `never`, so
 * every rejection is a defect, and a defect on a per-cycle seam exits the
 * process instead of failing one pool. `Effect.tryPromise` with a handler (or
 * `failOpenPromise`) is the replacement.
 *
 * A line-by-line scan is foolable three ways, each a real bypass before this
 * rewrite: a leading block comment on the call's line, a member access split
 * across lines (`Effect` then `.promise(…)`), and an aliased import. `\s` spans
 * newlines here, the stripper keeps the code on a commented line, and the names
 * come from the imports, so none of the three survive.
 */
function effectPromiseOffenders(source: string): ReadonlyArray<number> {
  const names = effectBindingNames(stripNonCode(source, false));
  if (names.size === 0) return [];
  return callSitesOf(stripNonCode(source), names);
}

function engineSources(directory: string): ReadonlyArray<{ file: string; source: string }> {
  const collected: Array<{ file: string; source: string }> = [];
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const entryPath = path.join(directory, entry.name);
    if (entry.isDirectory()) {
      collected.push(...engineSources(entryPath));
      continue;
    }
    if (!entry.name.endsWith(".ts")) continue;
    collected.push({ file: entryPath, source: readFileSync(entryPath, "utf8") });
  }
  return collected;
}

describe("promise boundary semantics (the premise of the scanner)", () => {
  it("Effect.promise turns a rejection into a defect that Effect.catch cannot recover", async () => {
    const exit = await Effect.runPromiseExit(
      Effect.promise(rejectAlways).pipe(Effect.catch(() => Effect.succeed("recovered"))),
    );
    expect(Exit.isFailure(exit)).toBe(true);
    expect(Exit.isFailure(exit) && Cause.hasDies(exit.cause)).toBe(true);
    expect(Exit.isFailure(exit) && Cause.hasFails(exit.cause)).toBe(false);
  });

  it("Effect.tryPromise puts the rejection in the error channel so fail-open recovers", async () => {
    const exit = await Effect.runPromiseExit(
      Effect.tryPromise(rejectAlways).pipe(Effect.catch(() => Effect.succeed("recovered"))),
    );
    expect(exit).toEqual(Exit.succeed("recovered"));
  });
});

const EFFECT_IMPORT = 'import { Effect } from "effect";\n';

describe("promiseCatchOffenders (scanner, with negative controls)", () => {
  it("flags a catch-pipe that can never run", () => {
    const broken =
      EFFECT_IMPORT +
      [
        "return Effect.promise(() => fetchStats(pool)).pipe(",
        "  Effect.catch(() => Effect.succeed(null)),",
        ");",
      ].join("\n");
    expect(promiseCatchOffenders(broken)).toEqual([2]);
  });

  it("flags a multi-line thunk body (balanced parens inside the call)", () => {
    const broken =
      EFFECT_IMPORT +
      [
        "const gate = Effect.promise(() =>",
        "  consult({ tokenX: pool.tokenX, tokenY: pool.tokenY }),",
        ").pipe(Effect.catch((err) => Effect.succeed(null)));",
      ].join("\n");
    expect(promiseCatchOffenders(broken)).toEqual([2]);
  });

  it("flags the dead handler when a leading block comment precedes the call", () => {
    const broken =
      EFFECT_IMPORT +
      [
        "/* note */ const gate = Effect.promise(() => runGate()).pipe(",
        "  Effect.catch(() => Effect.succeed(null)),",
        ");",
      ].join("\n");
    expect(promiseCatchOffenders(broken)).toEqual([2]);
  });

  it("flags the dead handler when the member access is split across lines", () => {
    const broken =
      EFFECT_IMPORT +
      [
        "const gate = Effect",
        "  .promise(() => runGate())",
        "  .pipe(Effect.catch(() => Effect.succeed(null)));",
      ].join("\n");
    expect(promiseCatchOffenders(broken)).toEqual([2]);
  });

  it("does not flag catchCause (it observes defects)", () => {
    const fixed =
      EFFECT_IMPORT +
      [
        "const sweep = Effect.promise(() => runSweep()).pipe(",
        "  Effect.asVoid,",
        "  Effect.catchCause(() => Effect.void),",
        ");",
      ].join("\n");
    expect(promiseCatchOffenders(fixed)).toEqual([]);
  });

  it("does not flag tryPromise or a handler-free promise", () => {
    const fixed =
      EFFECT_IMPORT +
      [
        "const a = Effect.tryPromise(() => fetchStats(pool)).pipe(",
        "  Effect.catch(() => Effect.succeed(null)),",
        ");",
        "const b = Effect.promise(() => countBytes());",
      ].join("\n");
    expect(promiseCatchOffenders(fixed)).toEqual([]);
  });
});

describe("failOpenPromise (the replacement seam)", () => {
  it("turns a rejection into the documented fail-open value instead of a defect", async () => {
    const exit = await Effect.runPromiseExit(
      failOpenPromise("test.seam", rejectAlways, () => "fallback"),
    );
    expect(exit).toEqual(Exit.succeed("fallback"));
  });

  it("passes a resolved value through untouched", async () => {
    const exit = await Effect.runPromiseExit(
      failOpenPromise(
        "test.seam",
        () => Promise.resolve("value"),
        () => "fallback",
      ),
    );
    expect(exit).toEqual(Exit.succeed("value"));
  });

  it("catches a synchronous throw in the thunk, which Effect.promise would only defect", async () => {
    const exit = await Effect.runPromiseExit(
      failOpenPromise(
        "test.seam",
        () => {
          throw new Error("sync throw");
        },
        () => "fallback",
      ),
    );
    expect(exit).toEqual(Exit.succeed("fallback"));
  });
});

describe("effectPromiseOffenders (scanner, with negative controls)", () => {
  it("flags a bare Effect.promise call", () => {
    expect(effectPromiseOffenders(EFFECT_IMPORT + "const a = Effect.promise(() => f());")).toEqual([
      2,
    ]);
  });

  it("flags Effect.promise behind a pipe and with odd spacing", () => {
    const broken =
      EFFECT_IMPORT + ["const a = x.pipe(", "  Effect . promise(() => f()),", ");"].join("\n");
    expect(effectPromiseOffenders(broken)).toEqual([3]);
  });

  it("flags a call preceded by a block comment on the same line (the old line filter lost it)", () => {
    const broken = EFFECT_IMPORT + "/* note */ const a = Effect.promise(() => f());";
    expect(effectPromiseOffenders(broken)).toEqual([2]);
  });

  it("flags a member access split across lines (the old per-line scan could not see it)", () => {
    const broken = EFFECT_IMPORT + ["const a = Effect", "  .promise(() => f());"].join("\n");
    expect(effectPromiseOffenders(broken)).toEqual([2]);
  });

  it("resolves an aliased Effect import instead of trusting the literal name", () => {
    const broken = [
      'import { Effect as E } from "effect";',
      "const a = E.promise(() => f());",
    ].join("\n");
    expect(effectPromiseOffenders(broken)).toEqual([2]);
  });

  it("resolves the Effect binding when another braced import precedes it", () => {
    const broken = [
      'import { safetyPauseBlockReason } from "./autonomous-runtime.js";',
      'import { Effect } from "effect";',
      "const a = Effect.promise(() => f());",
    ].join("\n");
    expect(effectPromiseOffenders(broken)).toEqual([3]);
  });

  it("resolves the Effect binding when the import is declared after other imports", () => {
    const broken = [
      'import { first } from "./first.js";',
      'import { second } from "./second.js";',
      'import { Effect as E } from "effect";',
      "const a = E.promise(() => f());",
    ].join("\n");
    expect(effectPromiseOffenders(broken)).toEqual([4]);
  });

  it("resolves a namespace Effect import", () => {
    const broken = ['import * as Eff from "effect";', "const a = Eff.promise(() => f());"].join(
      "\n",
    );
    expect(effectPromiseOffenders(broken)).toEqual([2]);
  });

  it("ignores the idiom named in comments and doc blocks", () => {
    const documented =
      EFFECT_IMPORT +
      [
        "// Effect.promise turns a rejection into a defect",
        "/*",
        " * never wrap things in Effect.promise(...)",
        " */",
        "const a = Effect.tryPromise(() => f());",
      ].join("\n");
    expect(effectPromiseOffenders(documented)).toEqual([]);
  });

  it("ignores the idiom inside a string literal (a lexer scan, not a text grep)", () => {
    const documented = EFFECT_IMPORT + 'const note = "Effect.promise(() => f())";';
    expect(effectPromiseOffenders(documented)).toEqual([]);
  });

  it("does not flag tryPromise", () => {
    expect(effectPromiseOffenders(EFFECT_IMPORT + "Effect.tryPromise(() => f());")).toEqual([]);
  });

  it("does not flag a promise member on something that is not the Effect module", () => {
    const other = ['import { Effect } from "effect";', "const a = queue.promise();"].join("\n");
    expect(effectPromiseOffenders(other)).toEqual([]);
  });
});

describe("engine sources", () => {
  it("never wrap Effect.promise in an Effect.catch fail-open", () => {
    const offenders = engineSources(path.resolve("engine"))
      .map(({ file, source }) => promiseCatchOffenders(source).map((line) => `${file}:${line}`))
      .flat();
    expect(offenders).toEqual([]);
  });

  it("never construct an Effect.promise at all", () => {
    const offenders = engineSources(path.resolve("engine"))
      .map(({ file, source }) => effectPromiseOffenders(source).map((line) => `${file}:${line}`))
      .flat();
    expect(offenders).toEqual([]);
  });
});

describe("cli sources", () => {
  it("never construct an Effect.promise at all", () => {
    const offenders = engineSources(path.resolve("cli"))
      .map(({ file, source }) => effectPromiseOffenders(source).map((line) => `${file}:${line}`))
      .flat();
    expect(offenders).toEqual([]);
  });
});
