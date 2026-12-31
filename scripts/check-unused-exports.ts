#!/usr/bin/env bun
/**
 * Static unused-export audit for `engine/` and `cli/`.
 *
 * A dead export is a second API nobody asked for: it survives refactors,
 * misleads readers, and grows the contract surface the move-only split has to
 * preserve. This gate finds exported symbols with no production importer.
 *
 * Rules (deliberately conservative — a false "used" costs one dead export, a
 * false "unused" would fail the build):
 *
 *   - imports count from `engine/`, `cli/`, `ops/`, and `scripts/`; tests
 *     (`*.test.ts`, `*.spec.ts`, `bench/`) never count as consumers
 *   - named imports, default imports (`import Foo from "x"` reads `default`),
 *     namespace imports (`import * as ns`), side-effect module imports, and
 *     re-exports (`export { X } from`, `export * from`) are all import edges
 *   - `export default …` is tracked as the exported name `default` (the local
 *     declaration name is not importable), so a dead default export cannot
 *     slip past the audit
 *   - a namespace import or `export *` marks every export of the target as
 *     used (the static checker cannot see property access)
 *   - entry points and barrels are excluded from the report and listed in
 *     `SURFACE_EXCLUSIONS` with a reason; barrels still contribute import edges
 *   - dead exports present on origin/main are recorded in `BASELINE`; a NEW
 *     unlisted dead export fails, and a baseline entry that becomes used (or
 *     disappears) is stale and also fails — the ledger only shrinks, so
 *     `--write-baseline` intersects the checked-in ledger with the currently
 *     dead keys instead of admitting new debt. The read-only audit also
 *     compares both key sets with the PR base (`GITHUB_BASE_REF`, else
 *     `origin/main`): a PR that adds a dead export AND its seed fails, while a
 *     subset of the base ledger passes. A PR merge checkout pins the comparison
 *     to its immutable first parent (`HEAD^1`) instead of a branch tip that can
 *     move mid-run. A base that has no ledger yet is the explicit first seeding
 *     (confirmed by a successful tree lookup); a base that cannot be resolved at
 *     all is a hard failure whenever CI supplied `GITHUB_BASE_REF`, so a
 *     missing fetch cannot silently disable the growth guard, and a ledger that
 *     exists but cannot be read fails instead of seeding.
 *
 * The parser is a small lexer plus statement scanner, not a TypeScript program:
 * the repo pins the native TS 7 preview, which ships no compiler API to import.
 * The lexer is token-context aware where spelling alone is not enough:
 *
 *   - `codeOnly` blanks comments and the interiors of strings, template text,
 *     regex literals, and JSX text while keeping byte offsets and newlines.
 *     Code inside `${...}` and JSX `{...}` stays visible: an import there is a
 *     real import. Comments are trivia: they never replace the previous
 *     significant token, so `/` classification can see through them
 *   - a `/` is a regex only where an expression may start: after a control-flow
 *     header's `)` or a block's `}`, never after a value. `of` is a separator
 *     only inside a `for` header (comments included) and `in` only as an
 *     operator (not after a `.`), so `void (of / (await import("./a.js")).value)`
 *     keeps its import while `x in /re/`, `obj. <comment> in /re/` and
 *     `for (const c of /re/)` are regexes
 *   - `.tsx` JSX text is masked, while attribute and child expressions stay
 *     code, so an apostrophe in `<text>Don't</text>` cannot open a string
 *   - top-level `export` is recognized by brace depth, not column position, so
 *     an indented statement export is still audited (and `export` inside a
 *     block, class body, or object literal is not)
 *   - import/re-export statements are parsed one at a time against their own
 *     grammar (comments are trivia, not a character limit), so a clause can
 *     never consume a later statement's `from` and a long comment cannot drop
 *     a valid edge
 *
 * It handles the declaration forms this codebase uses and documents the limits
 * here.
 *
 * Usage:
 *   bun run scripts/check-unused-exports.ts                   # human report
 *   bun run scripts/check-unused-exports.ts --quiet           # failures only
 *   bun run scripts/check-unused-exports.ts --json            # machine-readable
 *   bun run scripts/check-unused-exports.ts --include-types   # types too
 *   bun run scripts/check-unused-exports.ts --write-baseline  # shrink ledger
 *
 * Exit code 1 on a new dead export, a stale baseline entry, or an unused
 * surface exclusion.
 */
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, normalize } from "node:path";
import { fileURLToPath } from "node:url";
import * as Schema from "effect/Schema";

const SOURCE_EXTENSIONS = [".ts", ".tsx"] as const;
const REPORT_ROOTS = ["engine/", "cli/"] as const;
const IMPORT_ROOTS = ["engine/", "cli/", "ops/", "scripts/"] as const;
const TEST_FILE_RE = /\.(?:test|spec)\.tsx?$/;

/**
 * Modules whose exports are a deliberate public surface rather than internal
 * wiring. Each entry needs a reason; an exclusion with no matching file fails
 * as stale.
 */
export const SURFACE_EXCLUSIONS: ReadonlyMap<string, string> = new Map([
  ["engine/index.ts", "process bootstrap entry point"],
  [
    "engine/early-token-gates.ts",
    "pure fail-closed 8-gate early-token discovery filter + default config/summary formatter (Issue #554 Slice 1); wired into the launch/runner ENTER lane via engine/cycle/early-token-8gate-adapter.ts behind EARLY_TOKEN_8GATE_ENABLED, with the pure surface kept exported for parity/tests",
  ],
  ["engine/run-engine.ts", "engine entry point (loads config + runs the loop)"],
  ["engine/services.ts", "service/type barrel — the Effect Context hub"],
  ["engine/types.ts", "shared type barrel"],
  ["engine/errors.ts", "tagged-error barrel"],
  [
    "engine/downtrend-entry-guard.ts",
    "pure integer-exact guard kernel + threshold constants (Lean/Blood parity surface)",
  ],
  [
    "engine/tremor-exit.ts",
    "pure integer-bps tremor step kernel + window/threshold constants (Lean/Blood parity surface)",
  ],
  [
    "engine/hot-window.ts",
    "hot-window entry/exit predicates: the live exit code dispatches Blood decide-guards, and the pure TS exit oracle stays as a parity surface",
  ],
  [
    "engine/blood-trailing-tp-kernels.ts",
    "Blood-primary positive-PnL-floored trailing take-profit kernel dispatch + hard profit-floor constant (wired by the exit evaluation and risk watchdog; parity/telemetry surface)",
  ],
  [
    "engine/hold-policy-replay.ts",
    "frozen synchronous hold-policy replay oracle for the retired exit-ta-guards maturity twins (offline backtest + parity/test surface)",
  ],
  [
    "engine/position-loss-cap-replay.ts",
    "frozen synchronous position-loss-cap replay oracle for the retired exit-ta-guards loss-magnitude twin (ordering tests + parity surface)",
  ],
  [
    "engine/maker-unwind.ts",
    "normal-lane maker-unwind config and verdict types (Blood primary; Lean/Blood parity surface)",
  ],
  [
    "engine/whale-impact-gate.ts",
    "pure single-block whale-to-pool dump-impact kernel; the wired verdict composer is imported by the holder-cluster gate, while the raw metrics function stays a direct test/telemetry surface",
  ],
  [
    "engine/companion-guard.ts",
    "pure fail-closed companion chat command-guard kernel (Lean/Blood parity surface)",
  ],
  [
    "engine/companion-cards.ts",
    "pure integer-cents companion chat card reference renderer (Blood frame parity surface)",
  ],
  [
    "engine/venues/dlmm-pro-limit-orders.ts",
    "opt-in DLMM Pro native limit-order unwind planner/executor awaiting scan-loop wiring (TLA+ surface)",
  ],
  [
    "engine/venues/damm-v2-paper.ts",
    "pure DAMM v2 paper simulator + cohort evaluator: public LP valuation/IL math helpers and report types consumed by ops/damm-v2-eval.ts and calibration/parity tests",
  ],
  [
    "engine/blood-kernels-worker.ts",
    "opt-in Blood NDJSON kernel worker client (default-off behind PRISM_BLOOD_KERNEL_WORKER; wired into the [ta-gate] ENTER damper for the canary soak)",
  ],
  [
    "engine/blood-sidecar-supervisor.ts",
    "opt-in Blood DI sidecar supervisor (default-off behind PRISM_BLOOD_SIDECAR_SUPERVISOR; config validation, capability selection, lifecycle, restart/backoff, structured logs — test/soak surface)",
  ],
  ["cli/index.ts", "CLI entry point (command registry)"],
  [
    "engine/venue.ts",
    "single venue descriptor registry — deliberate protocol-constant / capability surface kept for fail-closed readers and parity tests",
  ],
  [
    "engine/chains/robinhood.ts",
    "read-only Robinhood Chain EVM chain descriptor/context awaiting engine wiring (test/parity surface)",
  ],
  [
    "engine/venues/robinhood-evm-readonly.ts",
    "read-only Robinhood Chain EVM pool adapter behind the read-only VenueAdapter subset awaiting engine wiring (test/parity surface)",
  ],
  [
    "engine/venues/evm-clmm-paper-eval.ts",
    "pure read-only BSC/Base EVM CLMM 3-rung ladder paper evaluator awaiting engine wiring (test/parity surface)",
  ],
  [
    "engine/venues/evm-clmm-live.ts",
    "Base/BSC viem-signed CLMM micro-canary executor: the dry-run plan is wired into `prism evm dry-run`, while live open/close await lane config wiring (test/parity + CLI surface)",
  ],
  [
    "engine/venues/evm-clmm-math.ts",
    "pure BigInt TickMath / liquidity-amount surface behind the executor's exact single-sided minimums (consumed via evmSingleSidedQuoteMinimums; canonical constants pinned by tests)",
  ],
  [
    "engine/capital-policy-integer.ts",
    "pure integer micro-USD derived capital policy kernel — additive Lean/Blood parity oracle (`deriveCapitalPolicyInteger`) pinned by Lean parity tests",
  ],
  [
    "engine/wave-riding-exit-integer.ts",
    "pure integer bps/ms wave-riding exit kernel — additive Lean parity oracle (`stepWaveRidingExitInteger`) pinned by Lean parity tests",
  ],
  [
    "engine/net-ev-entry-integer.ts",
    "pure integer micro-USD Net-EV verdict kernel — additive Lean parity oracle (`evaluateNetEvInteger`) pinned by Lean parity tests",
  ],
  [
    "engine/rwa-registry.ts",
    "pure RWA provenance classifier + registry + narrow-Spot paper eligibility helper (Issue #576 Slice 1; awaiting lane wiring, test surface)",
  ],
]);

/**
 * Dead exports measured on origin/main at fffa185d (2026-12-19) live in
 * `scripts/unused-exports-baseline.json`; each entry is debt to delete during
 * the modularization phases. Regenerate with `--write-baseline` after deleting
 * symbols — never to hide a newly added one.
 *
 * The in-memory baseline is empty so unit tests are hermetic; `main()` loads
 * the checked-in file.
 */
export const BASELINE: ReadonlyMap<string, string> = new Map();

export interface BaselineFile {
  readonly values: ReadonlyArray<string>;
  readonly types: ReadonlyArray<string>;
}

export interface ExportedSymbol {
  readonly module: string;
  readonly name: string;
  readonly line: number;
  readonly kind: "value" | "type";
}

export interface ExportReport {
  readonly ok: boolean;
  readonly unused: ReadonlyArray<ExportedSymbol>;
  readonly newUnused: ReadonlyArray<ExportedSymbol>;
  readonly staleBaseline: ReadonlyArray<string>;
  readonly staleExclusions: ReadonlyArray<string>;
  readonly scanned: number;
  readonly exported: number;
  readonly includeTypes: boolean;
}

/** True when `path` participates in the production import graph. */
export function isProductionModule(path: string): boolean {
  if (!SOURCE_EXTENSIONS.some((ext) => path.endsWith(ext))) return false;
  if (TEST_FILE_RE.test(path)) return false;
  return IMPORT_ROOTS.some((root) => path.startsWith(root));
}

/** True when `path` is reported (engine + cli only). */
export function isReportedModule(path: string): boolean {
  return REPORT_ROOTS.some((root) => path.startsWith(root)) && isProductionModule(path);
}

/**
 * Resolve a relative specifier against a known module set, mirroring the
 * NodeNext `.js`-specifier convention used by the import-boundary checker.
 *
 * An extensionless specifier resolves to a FILE before a directory index: the
 * toolchain picks `part.tsx` over `part/index.ts`, so the resolver must too or
 * the audit would credit the wrong module and report the real one unused.
 */
export function resolveSpecifier(
  fromFile: string,
  specifier: string,
  known: ReadonlySet<string>,
): string | null {
  if (!specifier.startsWith(".")) return null;
  const base = normalize(join(dirname(fromFile), specifier));
  const candidates: string[] = [base];
  const jsSuffix = /\.(?:js|jsx|mjs|cjs)$/.exec(base);
  if (jsSuffix !== null) {
    const stem = base.slice(0, -jsSuffix[0].length);
    for (const ext of SOURCE_EXTENSIONS) candidates.push(`${stem}${ext}`);
  }
  for (const ext of SOURCE_EXTENSIONS) candidates.push(`${base}${ext}`);
  for (const ext of SOURCE_EXTENSIONS) candidates.push(join(base, `index${ext}`));
  return candidates.find((candidate) => known.has(candidate)) ?? null;
}

function lineAt(content: string, index: number): number {
  return content.slice(0, index).split("\n").length;
}

function isIdentStart(char: string | undefined): char is string {
  return char !== undefined && /[A-Za-z_$]/.test(char);
}

function isIdentPart(char: string | undefined): char is string {
  return char !== undefined && /[\w$]/.test(char);
}

function isQuote(char: string | undefined): char is string {
  return char === '"' || char === "'";
}

/**
 * Keywords after which a `/` starts a regex literal, not a division. `of` and
 * `in` are handled separately: they are ordinary identifiers far more often
 * (`const of = ...`, `x.in`), and reading the spelling as a keyword masked the
 * real import in `void (of / (await import("./a.js")).value)`.
 */
const REGEX_KEYWORDS = new Set([
  "await",
  "case",
  "delete",
  "do",
  "else",
  "instanceof",
  "new",
  "return",
  "throw",
  "typeof",
  "void",
  "yield",
]);

/** Punctuation after which a `/` starts a regex literal, not a division. */
const REGEX_PUNCTUATION = "(,=:[!&|?{;+-*%~^<>";

/** Control-flow keywords whose closing `)` may precede a regex or JSX. */
const CONTROL_KEYWORDS = new Set(["catch", "for", "if", "switch", "while", "with"]);

/** End index (exclusive) of a string literal starting at `start`. */
function skipString(source: string, start: number): number {
  const quote = source.charAt(start);
  let index = start + 1;
  while (index < source.length) {
    if (source.charAt(index) === "\\") {
      index += 2;
      continue;
    }
    if (source.charAt(index) === quote) return index + 1;
    index += 1;
  }
  return source.length;
}

/** Index just past a `//` comment (its newline is not consumed). */
function skipLineComment(source: string, start: number): number {
  const end = source.indexOf("\n", start);
  return end === -1 ? source.length : end;
}

/** Index just past a slash-star block comment, or the end of the file. */
function skipBlockComment(source: string, start: number): number {
  const end = source.indexOf("*/", start + 2);
  return end === -1 ? source.length : end + 2;
}

/** End index of a slash-prefixed comment starting at `index`, if there is one. */
function skipCommentAt(source: string, index: number): number | undefined {
  if (source.charAt(index) !== "/") return undefined;
  if (source.charAt(index + 1) === "/") return skipLineComment(source, index);
  if (source.charAt(index + 1) === "*") return skipBlockComment(source, index);
  return undefined;
}

/** Index just past the flags of the regex whose closing slash is at `slashIndex`. */
function regexEnd(source: string, slashIndex: number): number {
  let end = slashIndex + 1;
  while (end < source.length && /[a-z]/i.test(source.charAt(end))) end += 1;
  return end;
}

/** End index (exclusive) of a regex literal, or `start + 1` for a division. */
function skipRegex(source: string, start: number): number {
  let index = start + 1;
  let inClass = false;
  while (index < source.length) {
    const char = source.charAt(index);
    if (char === "\\") {
      index += 2;
      continue;
    }
    if (char === "\n") return start + 1;
    if (char === "[") inClass = true;
    else if (char === "]") inClass = false;
    else if (char === "/" && !inClass) return regexEnd(source, index);
    index += 1;
  }
  return start + 1;
}

/** Skip whitespace, which is all a blanked comment leaves behind. */
function skipSpace(text: string, index: number): number {
  let cursor = index;
  while (cursor < text.length && /\s/.test(text.charAt(cursor))) cursor += 1;
  return cursor;
}

/** Previous significant token, plus whether a `/` may start a regex here. */
interface TokenContext {
  readonly regexAllowed: boolean;
}

/** Context around an identifier token that spelling alone cannot decide. */
interface TokenSpecial {
  /** The token follows a `.`, so it is a property name (`obj.in`). */
  readonly property: boolean;
  /** The token sits inside a `for (...)` header, where `of` is a separator. */
  readonly inForHeader: boolean;
}

const DEFAULT_SPECIAL: TokenSpecial = { property: false, inForHeader: false };

const EXPRESSION_START: TokenContext = { regexAllowed: true };
const VALUE_END: TokenContext = { regexAllowed: false };

/**
 * Context after `previous`. A `/` is a regex only where an expression may
 * start: after a control-flow header's `)` or a block's `}`, never after a
 * value (identifier, number, string, regex, `]`, or a call's `)`).
 *
 * `in` is an operator/separator wherever it is not a property name, and `of`
 * is the `for…of` separator only inside a `for` header; both are ordinary
 * identifiers elsewhere (`void (of / …)`, `obj.in / 2`), where a `/` divides.
 */
function contextAfter(
  previous: string,
  afterControlParen: boolean,
  special: TokenSpecial = DEFAULT_SPECIAL,
): TokenContext {
  if (previous.length === 0) return EXPRESSION_START;
  if (previous === ")") return afterControlParen ? EXPRESSION_START : VALUE_END;
  if (previous === "}") return EXPRESSION_START;
  if (isIdentStart(previous.charAt(0))) {
    return regexAfterIdentifier(previous, special) ? EXPRESSION_START : VALUE_END;
  }
  return REGEX_PUNCTUATION.includes(previous) && previous.length === 1
    ? EXPRESSION_START
    : VALUE_END;
}

/** True when this identifier token leaves an expression open for a regex. */
function regexAfterIdentifier(previous: string, special: TokenSpecial): boolean {
  if (REGEX_KEYWORDS.has(previous)) return true;
  if (special.property) return false;
  return previous === "in" || (previous === "of" && special.inForHeader);
}

/** True when `<` here starts JSX rather than a comparison or a generic list. */
function jsxAllowed(context: TokenContext, next: string | undefined): boolean {
  return context.regexAllowed && (next === ">" || isIdentStart(next));
}

/**
 * Mutable scan state. `chars` is the masked copy of `source`; `journal` records
 * every blanked span so a JSX parse that turns out not to be JSX can roll back
 * exactly what it masked.
 */
interface Scanner {
  readonly source: string;
  readonly chars: string[];
  readonly jsx: boolean;
  readonly journal: Array<readonly [number, number]>;
}

/** Replace a span with spaces, keeping newlines so line numbers stay valid. */
function maskSpan(scanner: Scanner, from: number, to: number): void {
  const stop = Math.min(to, scanner.chars.length);
  for (let index = from; index < stop; index += 1) {
    if (scanner.chars[index] !== "\n") scanner.chars[index] = " ";
  }
  scanner.journal.push([from, stop]);
}

function journalMark(scanner: Scanner): number {
  return scanner.journal.length;
}

/** Undo every mask after `mark` (a failed JSX attempt blanked code that is code). */
function rollback(scanner: Scanner, mark: number): void {
  for (const [from, to] of scanner.journal.splice(mark)) {
    for (let index = from; index < to; index += 1) {
      scanner.chars[index] = scanner.source.charAt(index);
    }
  }
}

/** Blank a template literal's text; `${...}` bodies stay code. */
function maskTemplate(scanner: Scanner, start: number): number {
  const { source } = scanner;
  let index = start + 1;
  while (index < source.length) {
    const char = source.charAt(index);
    if (char === "\\") {
      maskSpan(scanner, index, index + 2);
      index += 2;
      continue;
    }
    if (char === "`") return index + 1;
    if (char === "$" && source.charAt(index + 1) === "{") {
      // The delimiters are not code, but the expression between them is.
      maskSpan(scanner, index, index + 2);
      const end = scanCode(scanner, index + 2, true);
      if (end >= source.length) return source.length;
      maskSpan(scanner, end, end + 1);
      index = end + 1;
      continue;
    }
    maskSpan(scanner, index, index + 1);
    index += 1;
  }
  return source.length;
}

interface JsxTag {
  readonly end: number;
  readonly closing: boolean;
  readonly selfClosing: boolean;
}

/** Blank a JSX tag's name (`Box`, `svg:path`, `My.Component`); return its end. */
function scanJsxName(scanner: Scanner, start: number): number {
  const { source } = scanner;
  let cursor = start;
  while (cursor < source.length && /[\w$.:-]/.test(source.charAt(cursor))) {
    maskSpan(scanner, cursor, cursor + 1);
    cursor += 1;
  }
  return cursor;
}

/**
 * Fine the closing `>` of a tag, blanking attribute scaffolding and attribute
 * strings while keeping `{...}` attribute expressions as code.
 */
function scanJsxAttributes(scanner: Scanner, start: number): JsxTag | undefined {
  const { source } = scanner;
  let cursor = start;
  while (cursor < source.length) {
    const char = source.charAt(cursor);
    if (char === ">") {
      maskSpan(scanner, cursor, cursor + 1);
      return { end: cursor + 1, closing: false, selfClosing: false };
    }
    if (char === "/" && source.charAt(cursor + 1) === ">") {
      maskSpan(scanner, cursor, cursor + 2);
      return { end: cursor + 2, closing: false, selfClosing: true };
    }
    if (char === "{") {
      maskSpan(scanner, cursor, cursor + 1);
      const end = scanCode(scanner, cursor + 1, true);
      if (end >= source.length) return undefined;
      maskSpan(scanner, end, end + 1);
      cursor = end + 1;
      continue;
    }
    if (isQuote(char)) {
      const end = skipString(source, cursor);
      maskSpan(scanner, cursor + 1, end - 1);
      cursor = end;
      continue;
    }
    maskSpan(scanner, cursor, cursor + 1);
    cursor += 1;
  }
  return undefined;
}

/**
 * Mask one `<tag ...>` starting at `start`. Attribute values and scaffolding
 * are blanked; `{...}` attribute expressions stay code. Returns undefined (with
 * the masks rolled back) when this `<` is not JSX after all.
 */
function readJsxTag(scanner: Scanner, start: number): JsxTag | undefined {
  const { source } = scanner;
  const mark = journalMark(scanner);
  let cursor = start + 1; // past `<`
  maskSpan(scanner, start, cursor);
  const closing = source.charAt(cursor) === "/";
  if (closing) {
    maskSpan(scanner, cursor, cursor + 1);
    cursor += 1;
  }
  if (source.charAt(cursor) === ">") {
    // Fragment: `<>` or `</>`.
    maskSpan(scanner, cursor, cursor + 1);
    return { end: cursor + 1, closing, selfClosing: false };
  }
  if (!isIdentStart(source.charAt(cursor))) {
    rollback(scanner, mark);
    return undefined;
  }
  cursor = scanJsxName(scanner, cursor);
  if (closing) {
    const after = skipSpace(source, cursor);
    if (source.charAt(after) !== ">") {
      rollback(scanner, mark);
      return undefined;
    }
    maskSpan(scanner, cursor, after + 1);
    return { end: after + 1, closing: true, selfClosing: false };
  }
  const tag = scanJsxAttributes(scanner, cursor);
  if (tag === undefined) rollback(scanner, mark);
  return tag;
}

/**
 * Blank JSX children from `start` until the element closes, keeping `{...}`
 * child expressions as code. Returns the index after the closing tag.
 */
function scanJsxChildren(scanner: Scanner, start: number): number | undefined {
  const { source } = scanner;
  let open = 1;
  let index = start;
  while (index < source.length) {
    const char = source.charAt(index);
    if (char === "<") {
      const tag = readJsxTag(scanner, index);
      if (tag === undefined) {
        // A bare `<` in text (`1 < 2`): text, not markup.
        maskSpan(scanner, index, index + 1);
        index += 1;
        continue;
      }
      index = tag.end;
      if (tag.closing) {
        open -= 1;
        if (open === 0) return index;
      } else if (!tag.selfClosing) {
        open += 1;
      }
      continue;
    }
    if (char === "{") {
      maskSpan(scanner, index, index + 1);
      const end = scanCode(scanner, index + 1, true);
      if (end >= source.length) return undefined;
      maskSpan(scanner, end, end + 1);
      index = end + 1;
      continue;
    }
    maskSpan(scanner, index, index + 1);
    index += 1;
  }
  return undefined;
}

/**
 * Mask one JSX element starting at `start` (a `<`). Returns the end index, or
 * undefined when this `<` is not JSX — in which case nothing stays masked and
 * the caller treats `<` as punctuation.
 */
function maskJsxElement(scanner: Scanner, start: number): number | undefined {
  const mark = journalMark(scanner);
  const first = readJsxTag(scanner, start);
  if (first === undefined || first.closing) {
    rollback(scanner, mark);
    return undefined;
  }
  if (first.selfClosing) return first.end;
  const end = scanJsxChildren(scanner, first.end);
  if (end === undefined) rollback(scanner, mark);
  return end;
}

/** One masked atom of code: where it ends and the context/token it leaves. */
interface Atom {
  readonly end: number;
  readonly context: TokenContext;
  /**
   * Token to append to the significant-token history, or `undefined` for
   * trivia (a comment), which must leave the history untouched: a comment
   * between `await` and `(` must still leave `for` before `await`, so the
   * header is recognized as `for`.
   */
  readonly token: string | undefined;
}

/** A string literal at `index`. */
function maskStringAt(scanner: Scanner, index: number): Atom {
  const end = skipString(scanner.source, index);
  maskSpan(scanner, index + 1, end - 1);
  const token = scanner.source.charAt(index);
  return { end, context: contextAfter(token, false), token };
}

/** A template literal at `index`. */
function maskTemplateAt(scanner: Scanner, index: number): Atom {
  const end = maskTemplate(scanner, index);
  return { end, context: contextAfter("`", false), token: "`" };
}

/** A regex literal at `index`, when the context allows one. */
function maskRegexAt(scanner: Scanner, index: number): Atom | undefined {
  const end = skipRegex(scanner.source, index);
  if (end <= index + 1) return undefined;
  maskSpan(scanner, index + 1, end - 1);
  return { end, context: contextAfter("/", false), token: "/" };
}

/** A JSX element at `index`, when the context allows one. */
function maskJsxAt(scanner: Scanner, index: number): Atom | undefined {
  const end = maskJsxElement(scanner, index);
  return end === undefined ? undefined : { end, context: contextAfter(">", false), token: ">" };
}

/**
 * Blank the comment or literal starting at `index`, if any.
 *
 * A comment is trivia: it leaves the token history and the slash context
 * untouched, so a comment between `await` and `(` still leaves a recognizable
 * `for await` header and a following `/["]/` stays a regex.
 */
function maskAtom(scanner: Scanner, index: number, context: TokenContext): Atom | undefined {
  const { source, jsx } = scanner;
  const commentEnd = skipCommentAt(source, index);
  if (commentEnd !== undefined) {
    maskSpan(scanner, index, commentEnd);
    return { end: commentEnd, context, token: undefined };
  }
  const char = source.charAt(index);
  if (isQuote(char)) return maskStringAt(scanner, index);
  if (char === "`") return maskTemplateAt(scanner, index);
  if (char === "/" && context.regexAllowed) return maskRegexAt(scanner, index);
  if (jsx && char === "<" && jsxAllowed(context, source.charAt(index + 1))) {
    return maskJsxAt(scanner, index);
  }
  return undefined;
}

/** Control-flow header whose `(` this is, or `""` for a plain paren. */
function controlHeader(lastToken: string, previousToken: string): string {
  // `for await (...)` is still a for header.
  if (lastToken === "await" && previousToken === "for") return "for";
  return CONTROL_KEYWORDS.has(lastToken) ? lastToken : "";
}

/** One structural step over `{`, `}`, `(`, or `)`. */
interface BraceStep {
  readonly stop: boolean;
  readonly index: number;
  readonly depth: number;
  readonly context: TokenContext;
  readonly token: string;
}

/** Step over a brace/paren at `index`, or undefined for any other character. */
function stepBrace(
  char: string,
  index: number,
  braceDepth: number,
  stopAtBrace: boolean,
  parens: string[],
  lastToken: string,
  previousToken: string,
): BraceStep | undefined {
  if (char === "{") {
    return {
      stop: false,
      index: index + 1,
      depth: braceDepth + 1,
      context: contextAfter(char, false),
      token: char,
    };
  }
  if (char === "}") {
    if (stopAtBrace && braceDepth === 0) {
      return { stop: true, index, depth: braceDepth, context: EXPRESSION_START, token: char };
    }
    return {
      stop: false,
      index: index + 1,
      depth: Math.max(0, braceDepth - 1),
      context: contextAfter(char, false),
      token: char,
    };
  }
  if (char === "(") {
    // Remember which control-flow header opened this paren: `of` is a
    // separator only inside `for (...)`, not inside `if (...)`.
    parens.push(controlHeader(lastToken, previousToken));
    return {
      stop: false,
      index: index + 1,
      depth: braceDepth,
      context: contextAfter(char, false),
      token: char,
    };
  }
  if (char === ")") {
    return {
      stop: false,
      index: index + 1,
      depth: braceDepth,
      context: contextAfter(char, (parens.pop() ?? "") !== ""),
      token: char,
    };
  }
  return undefined;
}

/**
 * Blank comments, strings, template text, regex literals, and JSX text, keeping
 * newlines so line numbers stay valid. Code inside `${...}` and JSX `{...}`
 * stays visible. With `stopAtBrace`, returns the index of the `}` that closes
 * the enclosing expression; otherwise returns the end of the source.
 */
function scanCode(scanner: Scanner, start: number, stopAtBrace: boolean): number {
  const { source } = scanner;
  let index = start;
  let braceDepth = 0;
  let context: TokenContext = EXPRESSION_START;
  let lastToken = "";
  let previousToken = "";
  const parens: string[] = [];
  while (index < source.length) {
    index = skipSpace(source, index);
    if (index >= source.length) break;
    const atom = maskAtom(scanner, index, context);
    if (atom !== undefined) {
      index = atom.end;
      context = atom.context;
      // Trivia (a comment) never enters the significant-token history.
      if (atom.token !== undefined) {
        previousToken = lastToken;
        lastToken = atom.token;
      }
      continue;
    }
    const brace = stepBrace(
      source.charAt(index),
      index,
      braceDepth,
      stopAtBrace,
      parens,
      lastToken,
      previousToken,
    );
    if (brace === undefined) {
      const token = nextToken(source, index);
      const special: TokenSpecial = {
        // The token history, not the raw source: a comment between the dot and
        // the name is trivia, so `obj. /* note */ in / (…)` is member access.
        property: lastToken === ".",
        inForHeader: parens[parens.length - 1] === "for",
      };
      index = token.end;
      context = contextAfter(token.value, false, special);
      previousToken = lastToken;
      lastToken = token.value;
      continue;
    }
    if (brace.stop) return brace.index;
    index = brace.index;
    braceDepth = brace.depth;
    context = brace.context;
    previousToken = lastToken;
    lastToken = brace.token;
  }
  return source.length;
}

/** A lexed token: its text and the index just past it. */
interface Token {
  readonly value: string;
  readonly end: number;
}

/** Next identifier, number, or punctuation character of the unblanked source. */
function nextToken(source: string, index: number): Token {
  const char = source.charAt(index);
  if (isIdentStart(char)) {
    let end = index + 1;
    while (end < source.length && isIdentPart(source.charAt(end))) end += 1;
    return { value: source.slice(index, end), end };
  }
  if (/[0-9]/.test(char)) {
    let end = index + 1;
    while (end < source.length && /[\w.]/.test(source.charAt(end))) end += 1;
    return { value: source.slice(index, end), end };
  }
  return { value: char, end: index + 1 };
}

/**
 * Blank comments, strings, template text, regex literals and JSX text
 * (newlines are kept) so the statement scanners only ever see code. Offsets are
 * preserved, so line numbers and quoted module specifiers can still be read
 * from `source` at the same index. Pass `jsx` for `.tsx` input.
 */
export function codeOnly(source: string, options: { readonly jsx?: boolean } = {}): string {
  const scanner: Scanner = {
    source,
    chars: source.split(""),
    jsx: options.jsx ?? false,
    journal: [],
  };
  scanCode(scanner, 0, false);
  return scanner.chars.join("");
}

function readIdentifier(text: string, index: number): Token | undefined {
  if (!isIdentStart(text.charAt(index))) return undefined;
  let end = index + 1;
  while (end < text.length && isIdentPart(text.charAt(end))) end += 1;
  return { value: text.slice(index, end), end };
}

/** Read a quoted literal from `text`, taking its value from the raw `source`. */
function readQuoted(
  text: string,
  source: string,
  index: number,
): { readonly value: string; readonly end: number } | undefined {
  const quote = text.charAt(index);
  if (!isQuote(quote)) return undefined;
  let end = index + 1;
  while (end < text.length && text.charAt(end) !== quote) end += 1;
  if (end >= text.length) return undefined;
  return { value: source.slice(index + 1, end), end: end + 1 };
}

interface Specifier {
  /** Name in the source module (`import { a as b }`, `export { a as b } from`). */
  readonly source: string;
  /** Exported name of a local `export { ... }` block. */
  readonly alias: string | undefined;
  readonly isType: boolean;
}

/**
 * One specifier at `start`. `type` is the type modifier only when a real name
 * follows it (`{ type Shape }`); in `{ type }` and `{ type as renamed }` it is
 * the binding itself, so the name (and alias) survive parsing instead of
 * collapsing to an empty edge.
 */
function readSpecifier(
  text: string,
  start: number,
): { readonly specifier: Specifier; readonly end: number } | undefined {
  const first = readIdentifier(text, skipSpace(text, start));
  if (first === undefined) return undefined;
  let isType = false;
  let name = first;
  if (first.value === "type") {
    const next = readIdentifier(text, skipSpace(text, first.end));
    if (next !== undefined && next.value !== "as") {
      isType = true;
      name = next;
    }
  }
  let cursor = skipSpace(text, name.end);
  const as = readIdentifier(text, cursor);
  let alias: string | undefined;
  if (as?.value === "as") {
    const renamed = readIdentifier(text, skipSpace(text, as.end));
    if (renamed === undefined) return undefined;
    alias = renamed.value;
    cursor = renamed.end;
  }
  return { specifier: { source: name.value, alias, isType }, end: cursor };
}

/** Specifiers inside a `{ ... }` block; comments are already blanked. */
function readSpecifierBlock(
  text: string,
  open: number,
): { readonly specifiers: readonly Specifier[]; readonly end: number } | undefined {
  const close = text.indexOf("}", open + 1);
  if (close === -1) return undefined;
  const specifiers: Specifier[] = [];
  let cursor = open + 1;
  while (cursor < close) {
    cursor = skipSpace(text, cursor);
    while (text.charAt(cursor) === ",") cursor = skipSpace(text, cursor + 1);
    if (cursor >= close) break;
    const parsed = readSpecifier(text, cursor);
    if (parsed === undefined) break;
    specifiers.push(parsed.specifier);
    cursor = parsed.end;
  }
  return { specifiers, end: close + 1 };
}

/**
 * Brace depth before every index of already-masked `code`. The masker blanks
 * `${`/`}` and JSX scaffolding, so the visible braces balance exactly.
 */
function braceDepths(code: string): Int32Array {
  const depths = new Int32Array(code.length + 1);
  let depth = 0;
  for (let index = 0; index < code.length; index += 1) {
    depths[index] = depth;
    const char = code.charAt(index);
    if (char === "{") depth += 1;
    else if (char === "}") depth = Math.max(0, depth - 1);
  }
  depths[code.length] = depth;
  return depths;
}

/**
 * Indices of `export` keywords that start a top-level statement. Depth, not
 * column position, decides: an indented `export const` at file scope counts,
 * while one inside a block, class body, or object literal does not.
 */
function topLevelExportIndices(code: string): number[] {
  const depths = braceDepths(code);
  const indices: number[] = [];
  for (const match of code.matchAll(/\bexport\b/g)) {
    const index = match.index;
    if ((depths[index] ?? 0) !== 0) continue;
    // `obj.export` is a property name, not a statement.
    if (isMemberAccessDot(code, index)) continue;
    indices.push(index);
  }
  return indices;
}

const DECLARATION =
  /\s*(?:declare\s+)?(?:abstract\s+)?(?:async\s+)?(const|let|var|function\*?|class|interface|type|enum|namespace|module)\s+([A-Za-z_$][\w$]*)/y;

/** `export const/function/class/interface/type` declarations. */
function declarationSymbols(path: string, code: string): ExportedSymbol[] {
  const symbols: ExportedSymbol[] = [];
  for (const index of topLevelExportIndices(code)) {
    DECLARATION.lastIndex = index + "export".length;
    const match = DECLARATION.exec(code);
    if (match === null) continue;
    const keyword = match[1] ?? "";
    const name = match[2];
    if (name === undefined) continue;
    const kind = keyword === "interface" || keyword === "type" ? "type" : "value";
    symbols.push({ module: path, name, line: lineAt(code, index), kind });
  }
  return symbols;
}

interface ExportBlock {
  /** Index of the `export` keyword, for line numbers. */
  readonly index: number;
  /** Position of the `{` that opens the specifier block. */
  readonly start: number;
  readonly isType: boolean;
}

/** The `export { ... }` block opened at `index`, if this statement is one. */
function exportBlockAt(code: string, index: number): ExportBlock | undefined {
  const base = skipSpace(code, index + "export".length);
  const modifier = readIdentifier(code, base);
  if (modifier?.value === "type") {
    const start = skipSpace(code, modifier.end);
    return code.charAt(start) === "{" ? { index, start, isType: true } : undefined;
  }
  return code.charAt(base) === "{" ? { index, start: base, isType: false } : undefined;
}

/** Every top-level `export { ... }` block in a module. */
function exportBlocks(code: string): ExportBlock[] {
  const blocks: ExportBlock[] = [];
  for (const index of topLevelExportIndices(code)) {
    const block = exportBlockAt(code, index);
    if (block !== undefined) blocks.push(block);
  }
  return blocks;
}

/** The `from` keyword after a specifier block, when the statement is a re-export. */
function fromKeyword(code: string, start: number): Token | undefined {
  const from = readIdentifier(code, skipSpace(code, start));
  return from?.value === "from" ? from : undefined;
}

/** `export { a, b as c }` blocks that are not re-exports. */
function namedExportSymbols(path: string, code: string): ExportedSymbol[] {
  const symbols: ExportedSymbol[] = [];
  for (const block of exportBlocks(code)) {
    const parsed = readSpecifierBlock(code, block.start);
    if (parsed === undefined) continue;
    if (fromKeyword(code, parsed.end) !== undefined) continue;
    const line = lineAt(code, block.index);
    for (const specifier of parsed.specifiers) {
      symbols.push({
        module: path,
        name: specifier.alias ?? specifier.source,
        line,
        kind: block.isType || specifier.isType ? "type" : "value",
      });
    }
  }
  return symbols;
}

/**
 * `export default function name`, `export default class Name`, and any other
 * top-level `export default <expression>`.
 *
 * The exported NAME is `default` — the local declaration name is not exported
 * (a default import binds its own name), so keying on it would both miss the
 * real contract and invent a symbol nobody can import. Without this, an
 * unreferenced default export was invisible to the audit entirely.
 */
function defaultExportSymbols(path: string, code: string): ExportedSymbol[] {
  const symbols: ExportedSymbol[] = [];
  for (const index of topLevelExportIndices(code)) {
    const after = skipSpace(code, index + "export".length);
    const keyword = readIdentifier(code, after);
    if (keyword?.value !== "default") continue;
    symbols.push({ module: path, name: "default", line: lineAt(code, index), kind: "value" });
  }
  return symbols;
}

/** Exported symbols declared by a module (re-exports excluded — they are edges). */
export function exportedSymbols(path: string, content: string): ExportedSymbol[] {
  const code = codeOnly(content, { jsx: path.endsWith(".tsx") });
  return [
    ...declarationSymbols(path, code),
    ...namedExportSymbols(path, code),
    ...defaultExportSymbols(path, code),
  ];
}

interface ImportEdge {
  readonly from: string;
  readonly to: string;
  readonly names: ReadonlySet<string>;
  readonly all: boolean;
}

function targetOf(from: string, specifier: string, known: ReadonlySet<string>): string | undefined {
  return resolveSpecifier(from, specifier, known) ?? undefined;
}

function edge(
  from: string,
  to: string | undefined,
  names: Iterable<string>,
  all: boolean,
): ImportEdge | undefined {
  return to === undefined ? undefined : { from, to, names: new Set(names), all };
}

function compact(edges: ReadonlyArray<ImportEdge | undefined>): ImportEdge[] {
  return edges.filter((candidate): candidate is ImportEdge => candidate !== undefined);
}

interface ImportStatement {
  readonly specifier: string;
  readonly names: readonly string[];
  readonly all: boolean;
  readonly end: number;
}

/** One piece of an import clause. */
type ClausePart =
  | { readonly kind: "space"; readonly end: number }
  | { readonly kind: "comma"; readonly end: number }
  | { readonly kind: "star"; readonly end: number }
  | { readonly kind: "block"; readonly names: readonly string[]; readonly end: number }
  | { readonly kind: "from"; readonly end: number }
  | { readonly kind: "type"; readonly end: number }
  | { readonly kind: "binding"; readonly end: number }
  | { readonly kind: "end" };

const CLAUSE_END: ClausePart = { kind: "end" };

/** The next piece of an import clause at `index`. */
function readClausePart(text: string, index: number): ClausePart {
  const char = text.charAt(index);
  if (/\s/.test(char)) return { kind: "space", end: index + 1 };
  if (char === ",") return { kind: "comma", end: index + 1 };
  if (char === "*") return { kind: "star", end: index + 1 };
  if (char === ";") return CLAUSE_END;
  if (char === "{") {
    const block = readSpecifierBlock(text, index);
    if (block === undefined) return CLAUSE_END;
    return { kind: "block", names: block.specifiers.map((spec) => spec.source), end: block.end };
  }
  const token = readIdentifier(text, index);
  if (token === undefined) return CLAUSE_END;
  if (token.value === "from") return { kind: "from", end: token.end };
  if (token.value === "type") return { kind: "type", end: token.end };
  return { kind: "binding", end: token.end };
}

/** Accumulated import-clause state while scanning up to `from`. */
interface ClauseState {
  readonly names: string[];
  all: boolean;
  sawBlock: boolean;
  first: boolean;
}

/** Fold one clause piece into the state; `from`/`end` are handled by the caller. */
function applyClausePart(state: ClauseState, part: ClausePart): void {
  if (part.kind === "space") return;
  // A leading `type` is the type-only modifier (`import type { X }`), not a
  // binding: the named block after it still narrows the edge.
  if (part.kind === "type" && state.first) {
    state.first = false;
    return;
  }
  if (part.kind === "comma") {
    state.first = false;
    return;
  }
  if (part.kind === "block") {
    state.sawBlock = true;
    state.first = false;
    state.names.push(...part.names);
    return;
  }
  if (part.kind === "binding") {
    // `import Foo from "x"` reads exactly the `default` export; it does not
    // reach the module's other exports, so the edge stays named.
    state.names.push("default");
    state.first = false;
    return;
  }
  // `star` and a non-leading `type` make the module opaque: a namespace is a
  // value the checker cannot see through.
  state.all = true;
  state.first = false;
}

/**
 * Read the `from "...".` tail. The edge is opaque only when the clause named
 * nothing: a default import reads exactly `default`, and a named block reads
 * exactly its specifiers. (A side-effect import is opaque on its own path.)
 */
function finishImportClause(
  text: string,
  source: string,
  index: number,
  state: ClauseState,
): ImportStatement | undefined {
  const quoted = readQuoted(text, source, skipSpace(text, index));
  if (quoted === undefined) return undefined;
  return {
    specifier: quoted.value,
    names: state.names,
    all: state.all || (!state.sawBlock && state.names.length === 0),
    end: quoted.end,
  };
}

/**
 * Parse the clause after `import` up to and including its `from "..."`.
 *
 * The walk is grammar-driven, not length-limited: a comment full of spaces is
 * trivia, so a valid clause keeps its edge however far `from` sits. A `from`
 * that is the clause's FIRST token is the default binding (`import from, { x }
 * from "./a.js"`), not the delimiter. Anything outside the clause grammar ends
 * the parse without an edge, so a clause can never reach into a later
 * statement.
 */
function parseImportClause(
  text: string,
  source: string,
  start: number,
): ImportStatement | undefined {
  const state: ClauseState = { names: [], all: false, sawBlock: false, first: true };
  let index = start;
  while (index < text.length) {
    const part = readClausePart(text, index);
    if (part.kind === "end") return undefined;
    if (part.kind === "from" && !state.first) {
      return finishImportClause(text, source, part.end, state);
    }
    if (part.kind === "star") {
      // `import * as <binding> from "…"` is one clause form. Consume `as` and
      // its binding together so a binding spelled `from`
      // (`import * as from from "./a.js"`) is not mistaken for the delimiter.
      const as = readIdentifier(text, skipSpace(text, part.end));
      if (as?.value === "as") {
        const binding = readIdentifier(text, skipSpace(text, as.end));
        applyClausePart(state, part);
        index = binding?.end ?? as.end;
        continue;
      }
    }
    // A leading `from` is the default binding's name, so it falls through to
    // `applyClausePart` exactly like any other opaque binding.
    applyClausePart(state, part);
    index = part.end;
  }
  return undefined;
}

/** `import "./x.js"` — a side-effect module load. */
function parseSideEffectImport(
  text: string,
  source: string,
  index: number,
): ImportStatement | undefined {
  const quoted = readQuoted(text, source, index);
  return quoted === undefined
    ? undefined
    : { specifier: quoted.value, names: [], all: true, end: quoted.end };
}

/**
 * `import("./x.js")` and `import("./x.js", { with: … })` — the checker cannot
 * see which members are read. A non-literal first argument stays unresolved.
 */
function parseDynamicImport(
  text: string,
  source: string,
  open: number,
): ImportStatement | undefined {
  const quoted = readQuoted(text, source, skipSpace(text, open + 1));
  if (quoted === undefined) return undefined;
  const next = text.charAt(skipSpace(text, quoted.end));
  if (next !== ")" && next !== ",") return undefined;
  return { specifier: quoted.value, names: [], all: true, end: quoted.end };
}

/**
 * Parse one `import ...` statement starting at `start`. Returns undefined for
 * `import.meta` and for anything that is not a module import. The scan stops
 * at this statement's own `from "..."`, so a side-effect import can never
 * consume a later statement's specifier across intervening code.
 */
function parseImportStatement(
  text: string,
  source: string,
  start: number,
): ImportStatement | undefined {
  const after = skipSpace(text, start + "import".length);
  const char = text.charAt(after);
  if (char === ".") return undefined;
  if (isQuote(char)) return parseSideEffectImport(text, source, after);
  if (char === "(") return parseDynamicImport(text, source, after);
  return parseImportClause(text, source, after);
}

/** Index of the previous significant character of `code`, if any. */
function previousSignificantIndex(code: string, index: number): number | undefined {
  let previous = index - 1;
  while (previous >= 0 && /\s/.test(code.charAt(previous))) previous -= 1;
  return previous >= 0 ? previous : undefined;
}

/**
 * True when the `.` before `index` is member access (`obj.export`) rather than
 * the decimal point of a trailing-dot number (`const n = 1.` followed by a
 * statement). A digit before the dot is a numeric literal, so the statement
 * after it is still code; `1..export` remains member access on the number.
 */
function isMemberAccessDot(code: string, index: number): boolean {
  const dot = previousSignificantIndex(code, index);
  if (dot === undefined || code.charAt(dot) !== ".") return false;
  const beforeDot = previousSignificantIndex(code, dot);
  return beforeDot === undefined || !/[0-9]/.test(code.charAt(beforeDot));
}

/** Every `import` statement: named, namespace, default, side-effect, and dynamic. */
function importStatementEdges(
  path: string,
  content: string,
  code: string,
  known: ReadonlySet<string>,
): ImportEdge[] {
  const edges: Array<ImportEdge | undefined> = [];
  for (const match of code.matchAll(/\bimport\b/g)) {
    // `$import` / `import$foo` are identifiers, not the keyword; `obj.import`
    // is a property name (but `1.` is a decimal point). All three would
    // otherwise credit a module that was never imported.
    if (isIdentPart(code.charAt(match.index - 1))) continue;
    if (isIdentPart(code.charAt(match.index + "import".length))) continue;
    if (isMemberAccessDot(code, match.index)) continue;
    const statement = parseImportStatement(code, content, match.index);
    if (statement === undefined) continue;
    edges.push(
      edge(path, targetOf(path, statement.specifier, known), statement.names, statement.all),
    );
  }
  return compact(edges);
}

/** `export { a as b } from "x"` — an edge, not a local symbol. */
function namedReExportEdge(
  path: string,
  content: string,
  code: string,
  block: ExportBlock,
  known: ReadonlySet<string>,
): ImportEdge | undefined {
  const parsed = readSpecifierBlock(code, block.start);
  if (parsed === undefined) return undefined;
  const from = fromKeyword(code, parsed.end);
  if (from === undefined) return undefined;
  const quoted = readQuoted(code, content, skipSpace(code, from.end));
  if (quoted === undefined) return undefined;
  return edge(
    path,
    targetOf(path, quoted.value, known),
    parsed.specifiers.map((specifier) => specifier.source),
    false,
  );
}

/** The module of `export * from "x"` / `export * as ns from "x"`. */
function starSpecifier(code: string, content: string, index: number): string | undefined {
  let cursor = skipSpace(code, index + 1);
  const as = readIdentifier(code, cursor);
  if (as?.value === "as") {
    const namespace = readIdentifier(code, skipSpace(code, as.end));
    if (namespace === undefined) return undefined;
    cursor = namespace.end;
  }
  const from = fromKeyword(code, cursor);
  if (from === undefined) return undefined;
  return readQuoted(code, content, skipSpace(code, from.end))?.value;
}

/** `export type * from "x"` and `export * from "x"`. */
function starReExportEdges(
  path: string,
  content: string,
  code: string,
  known: ReadonlySet<string>,
): ImportEdge[] {
  const edges: Array<ImportEdge | undefined> = [];
  for (const index of topLevelExportIndices(code)) {
    let after = skipSpace(code, index + "export".length);
    const modifier = readIdentifier(code, after);
    if (modifier?.value === "type") after = skipSpace(code, modifier.end);
    if (code.charAt(after) !== "*") continue;
    const specifier = starSpecifier(code, content, after);
    if (specifier === undefined) continue;
    edges.push(edge(path, targetOf(path, specifier, known), [], true));
  }
  return compact(edges);
}

/** `export { a } from "x"` / `export type { T } from "x"` / `export * from "x"`. */
function reExportEdges(
  path: string,
  content: string,
  code: string,
  known: ReadonlySet<string>,
): ImportEdge[] {
  const named = exportBlocks(code).map((block) =>
    namedReExportEdge(path, content, code, block, known),
  );
  return [...compact(named), ...starReExportEdges(path, content, code, known)];
}

/**
 * Every production import/re-export edge in `content`. `all` is true for
 * namespace imports, side-effect imports, `export *`, and dynamic imports:
 * the checker cannot statically see which members are read.
 */
export function importEdges(
  path: string,
  content: string,
  known: ReadonlySet<string>,
): ImportEdge[] {
  const code = codeOnly(content, { jsx: path.endsWith(".tsx") });
  return [
    ...importStatementEdges(path, content, code, known),
    ...reExportEdges(path, content, code, known),
  ];
}

function collectEdges(
  modules: ReadonlyMap<string, string>,
  known: ReadonlySet<string>,
): ImportEdge[] {
  return [...modules]
    .filter(([path]) => isProductionModule(path))
    .flatMap(([path, content]) => importEdges(path, content, known));
}

function collectExports(modules: ReadonlyMap<string, string>): Map<string, ExportedSymbol[]> {
  const byModule = new Map<string, ExportedSymbol[]>();
  for (const [path, content] of modules) {
    if (isProductionModule(path)) byModule.set(path, exportedSymbols(path, content));
  }
  return byModule;
}

function usedKeys(
  edges: ReadonlyArray<ImportEdge>,
  exportsByModule: ReadonlyMap<string, ExportedSymbol[]>,
): Set<string> {
  const used = new Set<string>();
  for (const importEdge of edges) {
    for (const symbol of exportsByModule.get(importEdge.to) ?? []) {
      if (importEdge.all || importEdge.names.has(symbol.name)) {
        used.add(`${importEdge.to}::${symbol.name}`);
      }
    }
  }
  return used;
}

function unusedExports(
  exportsByModule: ReadonlyMap<string, ExportedSymbol[]>,
  used: ReadonlySet<string>,
  exclusions: ReadonlyMap<string, string>,
): ExportedSymbol[] {
  const unused: ExportedSymbol[] = [];
  for (const [path, symbols] of exportsByModule) {
    if (!isReportedModule(path) || exclusions.has(path)) continue;
    for (const symbol of symbols) {
      if (!used.has(`${path}::${symbol.name}`)) unused.push(symbol);
    }
  }
  return unused.sort((a, b) => a.module.localeCompare(b.module) || a.name.localeCompare(b.name));
}

/**
 * Ledger key. Category is part of the identity: `engine/a.ts::Thing` seeded as
 * a type must not be satisfied by a value export that now holds the name, or a
 * deleted interface whose name became a dead constant would pass the opt-in
 * type audit.
 */
function ledgerKey(kind: ExportedSymbol["kind"], module: string, name: string): string {
  return `${kind}\u0000${module}::${name}`;
}

function displayKey(key: string): string {
  const [kind, rest] = key.split("\u0000");
  return kind === "type" ? `${rest} [type]` : (rest ?? key);
}

/** Seed set keyed by category + module + name. */
function baselineLedger(
  values: ReadonlyMap<string, string>,
  types: ReadonlyMap<string, string>,
  includeTypes: boolean,
): Set<string> {
  const ledger = new Set<string>();
  for (const key of values.keys()) ledger.add(`value\u0000${key}`);
  if (includeTypes) {
    for (const key of types.keys()) ledger.add(`type\u0000${key}`);
  }
  return ledger;
}

function auditedLedger(symbols: ReadonlyArray<ExportedSymbol>): Set<string> {
  return new Set(symbols.map((symbol) => ledgerKey(symbol.kind, symbol.module, symbol.name)));
}

/** Pure audit: same inputs, same report. */
export function evaluateExports(
  modules: ReadonlyMap<string, string>,
  options: {
    readonly baseline?: ReadonlyMap<string, string>;
    readonly baselineTypes?: ReadonlyMap<string, string>;
    readonly exclusions?: ReadonlyMap<string, string>;
    readonly includeTypes?: boolean;
  } = {},
): ExportReport {
  const exclusions = options.exclusions ?? SURFACE_EXCLUSIONS;
  const includeTypes = options.includeTypes ?? false;
  const baseline = baselineLedger(
    options.baseline ?? BASELINE,
    options.baselineTypes ?? BASELINE,
    includeTypes,
  );

  const known = new Set(modules.keys());
  const exportsByModule = collectExports(modules);
  const used = usedKeys(collectEdges(modules, known), exportsByModule);
  const unused = unusedExports(exportsByModule, used, exclusions);
  const audited = includeTypes ? unused : unused.filter((symbol) => symbol.kind === "value");
  const auditedKeys = auditedLedger(audited);
  const newUnused = audited.filter(
    (symbol) => !baseline.has(ledgerKey(symbol.kind, symbol.module, symbol.name)),
  );
  const staleBaseline = [...baseline]
    .filter((key) => !auditedKeys.has(key))
    .map(displayKey)
    .sort();
  const staleExclusions = [...exclusions.keys()].filter((path) => !known.has(path)).sort();

  return {
    ok: newUnused.length === 0 && staleBaseline.length === 0 && staleExclusions.length === 0,
    unused,
    newUnused,
    staleBaseline,
    staleExclusions,
    scanned: [...modules.keys()].filter(isProductionModule).length,
    exported: [...exportsByModule.values()].reduce((sum, list) => sum + list.length, 0),
    includeTypes,
  };
}

const BASELINE_PATH = join(dirname(fileURLToPath(import.meta.url)), "unused-exports-baseline.json");
const BASELINE_FILE = "scripts/unused-exports-baseline.json";
const BASELINE_SEED = "measured dead export (origin/main)";

export interface LoadedBaseline {
  readonly values: ReadonlyMap<string, string>;
  readonly types: ReadonlyMap<string, string>;
}

/** Ledger keys the checkout added relative to its base; must be empty. */
export interface LedgerGrowth {
  readonly values: ReadonlyArray<string>;
  readonly types: ReadonlyArray<string>;
}

const BaselineSchema = Schema.Struct({
  values: Schema.Array(Schema.String),
  types: Schema.Array(Schema.String),
});

/** Decode a ledger, failing loudly on a corrupt or hand-edited shape. */
function decodeBaseline(raw: string, path: string): LoadedBaseline {
  try {
    const file = Schema.decodeUnknownSync(BaselineSchema)(JSON.parse(raw));
    const toMap = (keys: ReadonlyArray<string>) => new Map(keys.map((key) => [key, BASELINE_SEED]));
    return { values: toMap(file.values), types: toMap(file.types) };
  } catch (error) {
    throw new Error(`invalid unused-export ledger ${path}: ${String(error)}`);
  }
}

/** Load the checked-in debt ledger; a missing file means an empty baseline. */
export function loadBaseline(path: string = BASELINE_PATH): LoadedBaseline {
  if (!existsSync(path)) return { values: new Map(), types: new Map() };
  return decodeBaseline(readFileSync(path, "utf8"), path);
}

/**
 * Ledger keys added relative to the PR base. Comparing the checkout against its
 * own ledger is not a guard: a PR can add a dead export and its seed together.
 * A base that has no ledger yet is the explicit first seeding, not growth.
 */
export function ledgerGrowth(current: LoadedBaseline, base: LoadedBaseline): LedgerGrowth {
  const added = (now: ReadonlyMap<string, string>, before: ReadonlyMap<string, string>) =>
    [...now.keys()].filter((key) => !before.has(key)).sort();
  return { values: added(current.values, base.values), types: added(current.types, base.types) };
}

/** True when CI announced the PR's base branch, which makes the guard mandatory. */
function requiresBaseRef(env: Readonly<Record<string, string | undefined>>): boolean {
  return (env.GITHUB_BASE_REF?.trim() ?? "").length > 0;
}

/** Run one git command; undefined when git exits non-zero (missing ref or path). */
type GitRunner = (args: ReadonlyArray<string>) => string | undefined;

const runGit: GitRunner = (args) => {
  try {
    return execFileSync("git", args, {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    });
  } catch {
    return undefined;
  }
};

/**
 * The immutable base commit of a GitHub PR merge checkout.
 *
 * The lint job checks out `refs/pull/<n>/merge`, whose FIRST parent is the base
 * commit the PR was built on. `HEAD^1` therefore pins the comparison even when
 * the base branch advances between the checkout and the audit, while
 * `origin/<branch>` would silently move to a newer ledger (a seed removed from
 * the newer base would be reported as growth the PR never introduced).
 */
function pinnedPullRequestBase(
  env: Readonly<Record<string, string | undefined>>,
  run: GitRunner,
): string | undefined {
  if ((env.GITHUB_EVENT_NAME?.trim() ?? "") !== "pull_request") return undefined;
  const sha = run(["rev-parse", "--verify", "--quiet", "HEAD^1^{commit}"])?.trim();
  return sha !== undefined && sha.length > 0 ? sha : undefined;
}

/**
 * Base ref for the ledger comparison: the PR merge checkout's base commit when
 * GitHub says this is a pull request, else CI's PR target branch, else main.
 */
function baseLedgerRef(env: Readonly<Record<string, string | undefined>>, run: GitRunner): string {
  const pinned = pinnedPullRequestBase(env, run);
  if (pinned !== undefined) return pinned;
  const baseBranch = env.GITHUB_BASE_REF?.trim();
  return baseBranch !== undefined && baseBranch.length > 0 ? `origin/${baseBranch}` : "origin/main";
}

interface BaseLedger {
  readonly ref: string;
  /** `undefined` when the base predates the ledger (explicit first seeding). */
  readonly ledger: LoadedBaseline | undefined;
  /** Set when the ledger path exists at `ref` but could not be read. */
  readonly unreadable?: string;
}

/**
 * Read the base revision's ledger. `undefined` means the ref itself is absent
 * from this checkout, which is different from a ref that resolves but has no
 * ledger file: the latter is the first PR introducing the ledger.
 *
 * `git show` fails both when the path is absent and when its blob cannot be
 * read (corruption, a partial clone), so absence must be confirmed by a
 * successful tree listing. A present-but-unreadable ledger fails closed instead
 * of masquerading as "first seeding" and skipping the growth comparison.
 */
function loadBaseBaseline(ref: string, run: GitRunner): BaseLedger | undefined {
  const commit = run(["rev-parse", "--verify", "--quiet", `${ref}^{commit}`])?.trim();
  if (commit === undefined || commit.length === 0) return undefined;
  const at = `${commit}:${BASELINE_FILE}`;
  const raw = run(["show", at]);
  if (raw !== undefined) return { ref: commit, ledger: decodeBaseline(raw, at) };
  const listed = run(["ls-tree", "--name-only", commit, "--", BASELINE_FILE]);
  if ((listed ?? "").trim().length > 0) {
    return {
      ref: commit,
      ledger: undefined,
      unreadable: `cannot read ${at}: git show failed for a path that exists at ${commit}`,
    };
  }
  return { ref: commit, ledger: undefined };
}

/** Current-vs-base growth, or an explicit reason no comparison happened. */
export type BaseGrowth =
  | { readonly kind: "guarded"; readonly ref: string; readonly growth: LedgerGrowth }
  | { readonly kind: "seeded"; readonly ref: string }
  | { readonly kind: "missing"; readonly ref: string }
  | { readonly kind: "unreadable"; readonly ref: string; readonly reason: string };

/** Resolve the base ledger and compare its key sets with the checkout's. */
export function resolveBaseGrowth(
  baseline: LoadedBaseline,
  env: Readonly<Record<string, string | undefined>>,
  run: GitRunner,
): BaseGrowth {
  const ref = baseLedgerRef(env, run);
  const base = loadBaseBaseline(ref, run);
  if (base === undefined) return { kind: "missing", ref };
  if (base.unreadable !== undefined) {
    return { kind: "unreadable", ref: base.ref, reason: base.unreadable };
  }
  if (base.ledger === undefined) return { kind: "seeded", ref: base.ref };
  return { kind: "guarded", ref: base.ref, growth: ledgerGrowth(baseline, base.ledger) };
}

/**
 * A PR run must compare against its base. Treating an unresolved ref like a
 * base that predates the ledger would let a PR add a dead export and its seed
 * together and still pass; only local runs (no `GITHUB_BASE_REF`) may proceed
 * without an `origin/main`. An unreadable ledger never seeds.
 */
export function baseGuardError(
  growth: BaseGrowth,
  env: Readonly<Record<string, string | undefined>>,
): string | undefined {
  if (growth.kind === "unreadable") return growth.reason;
  if (growth.kind !== "missing" || !requiresBaseRef(env)) return undefined;
  const branch = growth.ref.replace(/^origin\//, "");
  const fetch = growth.ref.startsWith("origin/")
    ? `git fetch --no-tags --depth=1 origin "+refs/heads/${branch}:refs/remotes/origin/${branch}"`
    : `git fetch --no-tags --depth=1 origin ${growth.ref}`;
  return (
    `cannot resolve base ref ${growth.ref}: the unused-export ledger guard compares ` +
    `against the PR base. Fetch it first (\`${fetch}\`); CI does this in the lint job.`
  );
}

interface BaselineWrite {
  readonly file: BaselineFile;
  readonly dropped: number;
  readonly ignored: ReadonlyArray<string>;
  readonly seeded: boolean;
}

/** Category → the current dead keys of that category. */
function currentDeadKeys(report: ExportReport): BaselineFile {
  const keys = (kind: ExportedSymbol["kind"]): string[] =>
    report.unused
      .filter((symbol) => symbol.kind === kind)
      .map((symbol) => `${symbol.module}::${symbol.name}`);
  return { values: keys("value"), types: keys("type") };
}

interface Intersection {
  readonly kept: string[];
  readonly dropped: string[];
  readonly ignored: string[];
}

/** Keep seeded keys still dead, drop seeded keys now alive, ignore unseeded debt. */
function intersectLedger(seeded: ReadonlyArray<string>, dead: ReadonlyArray<string>): Intersection {
  const deadKeys = new Set(dead);
  const seededKeys = new Set(seeded);
  return {
    kept: seeded.filter((key) => deadKeys.has(key)),
    dropped: seeded.filter((key) => !deadKeys.has(key)),
    ignored: dead.filter((key) => !seededKeys.has(key)),
  };
}

/**
 * Compute the next ledger. Initial seeding (no checked-in file) writes every
 * current dead export; routine regeneration is SHRINK-ONLY — each category is
 * intersected with the currently dead keys of that category, so deleting one
 * seeded export and adding a different dead one can never quietly bless the new
 * name. Delete the file to re-seed deliberately.
 */
export function nextBaseline(report: ExportReport, existing?: LoadedBaseline): BaselineWrite {
  const current = currentDeadKeys(report);
  if (existing === undefined) {
    return { file: current, dropped: 0, ignored: [], seeded: true };
  }
  const values = intersectLedger([...existing.values.keys()], current.values);
  const types = intersectLedger([...existing.types.keys()], current.types);
  return {
    file: { values: values.kept, types: types.kept },
    dropped: values.dropped.length + types.dropped.length,
    ignored: [...values.ignored, ...types.ignored].sort(),
    seeded: false,
  };
}

function writeBaseline(report: ExportReport, existing?: LoadedBaseline): void {
  const next = nextBaseline(report, existing);
  writeFileSync(BASELINE_PATH, `${JSON.stringify(next.file, null, 2)}\n`);
  const mode = next.seeded ? "seeded" : "regenerated (shrink-only)";
  console.log(
    `wrote ${BASELINE_PATH} ${mode}: ${next.file.values.length} value seeds, ` +
      `${next.file.types.length} type seeds (${next.dropped} stale removed)`,
  );
  if (next.ignored.length > 0) {
    console.error(
      `${next.ignored.length} newly dead export(s) NOT added to the ledger ` +
        `(regeneration is shrink-only; delete the export instead):\n  ` +
        `${next.ignored.join("\n  ")}`,
    );
  }
}

function trackedModules(): Map<string, string> {
  const out = execFileSync("git", ["ls-files", "-z", ...IMPORT_ROOTS], { encoding: "utf8" });
  const modules = new Map<string, string>();
  for (const path of out.split("\0")) {
    if (path.length === 0 || !isProductionModule(path) || !existsSync(path)) continue;
    modules.set(path, readFileSync(path, "utf8"));
  }
  return modules;
}

function reportFailures(report: ExportReport): void {
  for (const symbol of report.newUnused) {
    console.error(
      `${symbol.module}:${symbol.line}  exported ${symbol.kind} "${symbol.name}" has no production importer. ` +
        `Delete it (or make it module-private); adding it to the baseline needs a review of this gate.`,
    );
  }
  for (const key of report.staleBaseline) {
    console.error(`stale baseline entry (${key}): now used or deleted — drop the entry.`);
  }
  for (const path of report.staleExclusions) {
    console.error(`stale surface exclusion (${path}): file no longer exists — drop the exclusion.`);
  }
}

/** Print ledger additions against the base; true when the ledger grew. */
function reportLedgerGrowth(growth: LedgerGrowth, ref: string): boolean {
  for (const key of growth.values) {
    console.error(
      `unused-export ledger grew (value seed ${key}): the ledger may only shrink ` +
        `from ${ref}; delete the dead export instead.`,
    );
  }
  for (const key of growth.types) {
    console.error(
      `unused-export ledger grew (type seed ${key}): the ledger may only shrink ` +
        `from ${ref}; delete the dead export instead.`,
    );
  }
  return growth.values.length + growth.types.length > 0;
}

function failureSummary(report: ExportReport): string {
  return (
    `\n${report.newUnused.length} new dead export(s), ${report.staleBaseline.length} stale ` +
    `baseline entr${report.staleBaseline.length === 1 ? "y" : "ies"}, ` +
    `${report.staleExclusions.length} stale exclusion(s).`
  );
}

function reportSuccess(report: ExportReport): void {
  const audited = report.includeTypes
    ? report.unused.length
    : report.unused.filter((symbol) => symbol.kind === "value").length;
  console.log(
    `unused-export audit ok (${report.scanned} modules, ${report.exported} exports, ` +
      `${audited} baseline dead ${report.includeTypes ? "exports" : "value exports"})`,
  );
}

/** Current-vs-base growth, or undefined when no base comparison applies. */
interface LedgerGuard {
  readonly growth: LedgerGrowth;
  readonly ref: string;
}

interface GuardResolution {
  readonly guard: LedgerGuard | undefined;
  readonly error: string | undefined;
}

/** Resolve the guard, failing closed when CI's PR base ref cannot be loaded. */
function resolveGuard(baseline: LoadedBaseline, args: ReadonlySet<string>): GuardResolution {
  if (args.has("--write-baseline")) return { guard: undefined, error: undefined };
  const base = resolveBaseGrowth(baseline, process.env, runGit);
  const error = baseGuardError(base, process.env);
  if (error !== undefined) return { guard: undefined, error };
  return {
    guard: base.kind === "guarded" ? { growth: base.growth, ref: base.ref } : undefined,
    error: undefined,
  };
}

/**
 * Combined success flag shared by the JSON payload and the exit status: ledger
 * growth fails the run even when the source audit itself is clean.
 */
export function auditOk(report: Pick<ExportReport, "ok">, growthFailed: boolean): boolean {
  return report.ok && !growthFailed;
}

function emitJson(
  report: ExportReport,
  guard: LedgerGuard | undefined,
  growthFailed: boolean,
): void {
  const ledgerGrowth = guard?.growth ?? { values: [], types: [] };
  // The JSON `ok` must agree with the exit status, or a CI consumer reading the
  // payload would treat a failed audit as passing.
  const ok = auditOk(report, growthFailed);
  console.log(JSON.stringify({ ...report, ok, ledgerGrowth }, null, 2));
  if (!ok) process.exitCode = 1;
}

function main(): void {
  const args = new Set(process.argv.slice(2));
  const includeTypes = args.has("--include-types");
  const baseline = loadBaseline();
  const resolved = resolveGuard(baseline, args);
  if (resolved.error !== undefined) {
    console.error(resolved.error);
    process.exitCode = 1;
    return;
  }
  const guard = resolved.guard;
  const growthFailed = guard !== undefined && reportLedgerGrowth(guard.growth, guard.ref);
  const report = evaluateExports(trackedModules(), {
    baseline: baseline.values,
    baselineTypes: baseline.types,
    includeTypes,
  });
  if (args.has("--write-baseline")) {
    writeBaseline(report, existsSync(BASELINE_PATH) ? baseline : undefined);
    return;
  }
  if (args.has("--json")) {
    emitJson(report, guard, growthFailed);
    return;
  }
  reportFailures(report);
  if (!auditOk(report, growthFailed)) {
    console.error(failureSummary(report));
    process.exitCode = 1;
    return;
  }
  if (!args.has("--quiet")) reportSuccess(report);
}

if (import.meta.main) main();
