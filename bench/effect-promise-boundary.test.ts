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

function isQuoteChar(char: string): boolean {
  return char === '"' || char === "'" || char === "`";
}

function bracketDelta(char: string): number {
  if (char === "(" || char === "[" || char === "{") return 1;
  if (char === ")" || char === "]" || char === "}") return -1;
  return 0;
}

/** Index just past the closing quote of a literal starting at `start`. */
function skipQuoted(source: string, start: number, quote: string): number {
  let index = start + 1;
  while (index < source.length) {
    const char = source.charAt(index);
    if (char === "\\") {
      index += 2;
      continue;
    }
    index += 1;
    if (char === quote) break;
  }
  return index;
}

/**
 * Quote-aware paren matching. A `)` inside a string or template literal is data,
 * not a call boundary: `Effect.promise(() => readValue(")"))` closes at the
 * argument list, not at the quote character.
 */
function closeParen(source: string, openIndex: number): number {
  let depth = 0;
  let index = openIndex;
  while (index < source.length) {
    const char = source.charAt(index);
    if (isQuoteChar(char)) {
      index = skipQuoted(source, index, char);
      continue;
    }
    depth += bracketDelta(char);
    if (depth === 0 && char === ")") return index;
    index += 1;
  }
  return -1;
}

/**
 * Split a call's argument list at top-level commas, ignoring separators inside
 * nested calls, strings and template literals.
 */
function splitTopLevelArguments(inner: string): ReadonlyArray<string> {
  const args: string[] = [];
  let depth = 0;
  let current = "";
  let index = 0;
  while (index < inner.length) {
    const char = inner.charAt(index);
    if (isQuoteChar(char)) {
      const stop = skipQuoted(inner, index, char);
      current += inner.slice(index, stop);
      index = stop;
      continue;
    }
    depth += bracketDelta(char);
    if (char === "," && depth === 0) {
      args.push(current.trim());
      current = "";
      index += 1;
      continue;
    }
    current += char;
    index += 1;
  }
  if (current.trim().length > 0) args.push(current.trim());
  return args;
}

/** The combinators a `.pipe(...)` chain applies, at the pipe's own top level. */
function pipeCombinators(chain: string): ReadonlyArray<string> {
  const open = chain.indexOf("(");
  if (open < 0) return [];
  const close = closeParen(chain, open);
  if (close < 0) return [];
  return splitTopLevelArguments(chain.slice(open + 1, close));
}

/**
 * Offending call sites: `Effect.promise(...)` whose immediate `.pipe(...)`
 * chain tries to recover with `Effect.catch`/`Effect.catchAll`. Those
 * combinators cannot observe a defect; `Effect.catchCause` can.
 */
function promiseCatchOffenders(source: string): ReadonlyArray<number> {
  const offenders: number[] = [];
  const marker = "Effect.promise(";
  let cursor = 0;
  for (;;) {
    const start = source.indexOf(marker, cursor);
    if (start < 0) return offenders;
    cursor = start + marker.length;
    const openIndex = start + marker.length - 1;
    const closeIndex = closeParen(source, openIndex);
    if (closeIndex < 0) continue;
    const tail = source.slice(closeIndex + 1).trimStart();
    if (!tail.startsWith(".pipe(")) continue;
    const pipeClose = closeParen(tail, 5);
    if (pipeClose < 0) continue;
    const chain = tail.slice(0, pipeClose + 1);
    // Judge the combinators the PIPE itself applies. A `catchCause` nested inside
    // a `catch` callback never sees the outer defect, so it cannot be counted as
    // recovery — that was the hole this guard existed to close.
    const combinators = pipeCombinators(chain);
    const recoversWithCatch = combinators.some((entry) =>
      /^Effect\.catch(All)?\s*[(<]/.test(entry),
    );
    const recoversWithCause = combinators.some((entry) => /^Effect\.catchCause\s*[(<]/.test(entry));
    if (recoversWithCatch && !recoversWithCause) {
      offenders.push(source.slice(0, start).split("\n").length);
    }
  }
}

/**
 * Drop comment-only lines so a doc block that names the forbidden idiom does
 * not trip the scan. A real code line never starts with a comment opener or a
 * block-comment continuation marker, so this cannot hide a call site the way a
 * naive "strip everything after a double slash" would (that truncates any line
 * holding a URL literal).
 */
function codeLines(source: string): string {
  return source
    .split("\n")
    .filter((line) => {
      const trimmed = line.trimStart();
      return !(
        trimmed.startsWith("//") ||
        trimmed.startsWith("/*") ||
        trimmed.startsWith("*") ||
        trimmed.startsWith("*/")
      );
    })
    .join("\n");
}

/**
 * Offending call sites: ANY `Effect.promise(...)` in shipped engine/CLI code.
 *
 * There is no correct use of it in this repo: its error type is `never`, so
 * every rejection is a defect, and a defect on a per-cycle seam exits the
 * process instead of failing one pool. `Effect.tryPromise` with a handler (or
 * `failOpenPromise`) is the replacement.
 */
function effectPromiseOffenders(source: string): ReadonlyArray<number> {
  const offenders: number[] = [];
  const lines = codeLines(source).split("\n");
  lines.forEach((line, index) => {
    if (/Effect\s*\.\s*promise\s*\(/.test(line)) offenders.push(index + 1);
  });
  return offenders;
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

describe("promiseCatchOffenders (scanner, with negative controls)", () => {
  it("flags a catch-pipe that can never run", () => {
    const broken = [
      "return Effect.promise(() => fetchStats(pool)).pipe(",
      "  Effect.catch(() => Effect.succeed(null)),",
      ");",
    ].join("\n");
    expect(promiseCatchOffenders(broken)).toEqual([1]);
  });

  it("flags a multi-line thunk body (balanced parens inside the call)", () => {
    const broken = [
      "const gate = Effect.promise(() =>",
      "  consult({ tokenX: pool.tokenX, tokenY: pool.tokenY }),",
      ").pipe(Effect.catch((err) => Effect.succeed(null)));",
    ].join("\n");
    expect(promiseCatchOffenders(broken)).toEqual([1]);
  });

  it("does not flag catchCause (it observes defects)", () => {
    const fixed = [
      "const sweep = Effect.promise(() => runSweep()).pipe(",
      "  Effect.asVoid,",
      "  Effect.catchCause(() => Effect.void),",
      ");",
    ].join("\n");
    expect(promiseCatchOffenders(fixed)).toEqual([]);
  });

  it("does not flag tryPromise or a handler-free promise", () => {
    const fixed = [
      "const a = Effect.tryPromise(() => fetchStats(pool)).pipe(",
      "  Effect.catch(() => Effect.succeed(null)),",
      ");",
      "const b = Effect.promise(() => countBytes());",
    ].join("\n");
    expect(promiseCatchOffenders(fixed)).toEqual([]);
  });

  it("still flags a call whose argument contains a closing paren inside a string", () => {
    const broken = [
      'return Effect.promise(() => readValue(")")).pipe(',
      "  Effect.catch(() => Effect.succeed(null)),",
      ");",
    ].join("\n");
    expect(promiseCatchOffenders(broken)).toEqual([1]);
  });

  it("still flags a catch whose callback nests a catchCause", () => {
    const broken = [
      "const gate = Effect.promise(rejectAlways).pipe(",
      "  Effect.catch(() => Effect.void.pipe(Effect.catchCause(() => Effect.void))),",
      ");",
    ].join("\n");
    expect(promiseCatchOffenders(broken)).toEqual([1]);
  });

  it("does not treat a comma inside a nested call or string as a pipe argument break", () => {
    const fixed = [
      'const gate = Effect.promise(() => consult("a,b", { x: 1 })).pipe(',
      "  Effect.tap((value) => Effect.log(`got ${value}`)),",
      "  Effect.catchCause(() => Effect.void),",
      ");",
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
    expect(effectPromiseOffenders("const a = Effect.promise(() => f());")).toEqual([1]);
  });

  it("flags Effect.promise behind a pipe and with odd spacing", () => {
    const broken = ["const a = x.pipe(", "  Effect . promise(() => f()),", ");"].join("\n");
    expect(effectPromiseOffenders(broken)).toEqual([2]);
  });

  it("ignores the idiom named in comments and doc blocks", () => {
    const documented = [
      "// Effect.promise turns a rejection into a defect",
      "/*",
      " * never wrap things in Effect.promise(...)",
      " */",
      "const a = Effect.tryPromise(() => f());",
    ].join("\n");
    expect(effectPromiseOffenders(documented)).toEqual([]);
  });

  it("does not flag tryPromise", () => {
    expect(effectPromiseOffenders("Effect.tryPromise(() => f());")).toEqual([]);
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
