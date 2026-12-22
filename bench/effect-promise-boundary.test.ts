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
 */
import { describe, it, expect } from "vitest";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { Cause, Effect, Exit } from "effect";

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
    const recoversWithCatch = /\bEffect\.catch(All)?\s*\(/.test(chain);
    const recoversWithCause = /\bEffect\.catchCause\s*\(/.test(chain);
    if (recoversWithCatch && !recoversWithCause) {
      offenders.push(source.slice(0, start).split("\n").length);
    }
  }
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
});

describe("engine sources", () => {
  it("never wrap Effect.promise in an Effect.catch fail-open", () => {
    const offenders = engineSources(path.resolve("engine"))
      .map(({ file, source }) => promiseCatchOffenders(source).map((line) => `${file}:${line}`))
      .flat();
    expect(offenders).toEqual([]);
  });
});
