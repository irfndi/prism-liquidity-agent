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
 *   - named imports, namespace imports (`import * as ns`), side-effect module
 *     imports, and re-exports (`export { X } from`, `export * from`) are all
 *     import edges
 *   - a namespace import or `export *` marks every export of the target as
 *     used (the static checker cannot see property access)
 *   - entry points and barrels are excluded from the report and listed in
 *     `SURFACE_EXCLUSIONS` with a reason; barrels still contribute import edges
 *   - dead exports present on origin/main are recorded in `BASELINE`; a NEW
 *     unlisted dead export fails, and a baseline entry that becomes used (or
 *     disappears) is stale and also fails — the ledger only shrinks
 *
 * The parser is a small lexer plus statement scanner, not a TypeScript program:
 * the repo pins the native TS 7 preview, which ships no compiler API to import.
 * `codeOnly` blanks comments and string/template/regex literals while keeping
 * byte offsets, so declaration-like text inside them can never invent an
 * export; import/re-export statements are parsed one at a time, so a clause
 * never consumes a later statement's `from`. It handles the declaration forms
 * this codebase uses and documents the limits here.
 *
 * Usage:
 *   bun run scripts/check-unused-exports.ts          # human report
 *   bun run scripts/check-unused-exports.ts --quiet  # failures only
 *   bun run scripts/check-unused-exports.ts --json   # machine-readable report
 *
 * Exit code 1 on a new dead export, a stale baseline entry, or an unused
 * surface exclusion.
 */
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, normalize } from "node:path";
import { fileURLToPath } from "node:url";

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
  ["engine/run-engine.ts", "engine entry point (loads config + runs the loop)"],
  ["engine/services.ts", "service/type barrel — the Effect Context hub"],
  ["engine/types.ts", "shared type barrel"],
  ["engine/errors.ts", "tagged-error barrel"],
  ["cli/index.ts", "CLI entry point (command registry)"],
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
  for (const ext of SOURCE_EXTENSIONS) {
    candidates.push(`${base}${ext}`, join(base, `index${ext}`));
  }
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

/** Keywords after which a `/` starts a regex literal, not a division. */
const REGEX_KEYWORDS = new Set([
  "await",
  "case",
  "delete",
  "do",
  "else",
  "in",
  "instanceof",
  "new",
  "of",
  "return",
  "throw",
  "typeof",
  "void",
  "yield",
]);

/** Punctuation after which a `/` starts a regex literal, not a division. */
const REGEX_PUNCTUATION = "(,=:[!&|?{};+-*%~^<>";

function regexAllowed(previous: string): boolean {
  if (previous.length === 0) return true;
  if (isIdentStart(previous[0])) return REGEX_KEYWORDS.has(previous);
  return previous.length === 1 && REGEX_PUNCTUATION.includes(previous);
}

/** End index (exclusive) of a string literal starting at `start`. */
function skipString(source: string, start: number): number {
  const quote = source[start];
  let index = start + 1;
  while (index < source.length) {
    if (source[index] === "\\") {
      index += 2;
      continue;
    }
    if (source[index] === quote) return index + 1;
    index += 1;
  }
  return source.length;
}

/** End index (exclusive) of a template literal starting at `start`. */
function skipTemplate(source: string, start: number): number {
  let index = start + 1;
  while (index < source.length) {
    const char = source[index];
    if (char === "\\") {
      index += 2;
      continue;
    }
    if (char === "`") return index + 1;
    if (char === "$" && source[index + 1] === "{") {
      index = skipTemplateExpression(source, index + 2);
      continue;
    }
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
  if (source[index] !== "/") return undefined;
  if (source[index + 1] === "/") return skipLineComment(source, index);
  if (source[index + 1] === "*") return skipBlockComment(source, index);
  return undefined;
}

/** End index (exclusive) of a `${ ... }` template expression body. */
function skipTemplateExpression(source: string, start: number): number {
  let depth = 1;
  let index = start;
  while (index < source.length) {
    const char = source[index];
    if (char === "\\") {
      index += 2;
      continue;
    }
    if (isQuote(char)) {
      index = skipString(source, index);
      continue;
    }
    if (char === "`") {
      index = skipTemplate(source, index);
      continue;
    }
    const commentEnd = skipCommentAt(source, index);
    if (commentEnd !== undefined) {
      index = commentEnd;
      continue;
    }
    if (char === "{") depth += 1;
    if (char === "}") {
      depth -= 1;
      if (depth === 0) return index + 1;
    }
    index += 1;
  }
  return source.length;
}

/** Index just past the flags of the regex whose closing slash is at `slashIndex`. */
function regexEnd(source: string, slashIndex: number): number {
  let end = slashIndex + 1;
  while (end < source.length && /[a-z]/i.test(source[end] ?? "")) end += 1;
  return end;
}

/** End index (exclusive) of a regex literal, or `start + 1` for a division. */
function skipRegex(source: string, start: number): number {
  let index = start + 1;
  let inClass = false;
  while (index < source.length) {
    const char = source[index];
    if (char === "\\") {
      index += 2;
      continue;
    }
    if (char === "\n") return start + 1;
    if (char === "[") {
      inClass = true;
      index += 1;
      continue;
    }
    if (char === "]") {
      inClass = false;
      index += 1;
      continue;
    }
    if (char === "/" && !inClass) return regexEnd(source, index);
    index += 1;
  }
  return start + 1;
}

/** A lexer region that gets blanked: comments and literal interiors. */
interface MaskSpan {
  readonly end: number;
  readonly blankFrom: number;
  readonly blankTo: number;
  /** Token the lexer should remember, or undefined to keep the current one. */
  readonly previous: string | undefined;
}

/** A `//` or slash-star comment starting at `index`, if there is one. */
function maskComment(source: string, index: number): MaskSpan | undefined {
  const char = source[index];
  const next = source[index + 1];
  if (char !== "/" || (next !== "/" && next !== "*")) return undefined;
  const end = next === "/" ? skipLineComment(source, index) : skipBlockComment(source, index);
  return { end, blankFrom: index, blankTo: end, previous: undefined };
}

/** A string, template literal, or regex literal starting at `index`. */
function maskLiteral(source: string, index: number, previous: string): MaskSpan | undefined {
  const char = source[index];
  if (isQuote(char)) {
    const end = skipString(source, index);
    return { end, blankFrom: index + 1, blankTo: end - 1, previous: char };
  }
  if (char === "`") {
    const end = skipTemplate(source, index);
    return { end, blankFrom: index + 1, blankTo: end - 1, previous: char };
  }
  if (char !== "/" || !regexAllowed(previous)) return undefined;
  const end = skipRegex(source, index);
  return end > index + 1
    ? { end, blankFrom: index + 1, blankTo: end - 1, previous: "/" }
    : undefined;
}

/** The comment or literal starting at `index`, if any. */
function maskSpan(source: string, index: number, previous: string): MaskSpan | undefined {
  return maskComment(source, index) ?? maskLiteral(source, index, previous);
}

/** Next identifier, number, or punctuation character of the unblanked source. */
function nextToken(source: string, index: number): Token {
  const char = source[index] ?? "";
  if (isIdentStart(char)) {
    let end = index + 1;
    while (isIdentPart(source[end])) end += 1;
    return { value: source.slice(index, end), end };
  }
  if (/[0-9]/.test(char)) {
    let end = index + 1;
    while (/[\w.]/.test(source[end] ?? "")) end += 1;
    return { value: source.slice(index, end), end };
  }
  return { value: char, end: index + 1 };
}

function blankRange(chars: string[], from: number, to: number): void {
  const stop = Math.min(to, chars.length);
  for (let index = from; index < stop; index += 1) {
    if (chars[index] !== "\n") chars[index] = " ";
  }
}

/**
 * Blank comments, strings, template literals and regex literals (newlines are
 * kept) so the statement scanners only ever see code. Offsets are preserved,
 * so line numbers and quoted module specifiers can still be read from
 * `source` at the same index.
 */
export function codeOnly(source: string): string {
  const chars = source.split("");
  let previous = "";
  let index = 0;
  while (index < source.length) {
    index = skipSpace(source, index);
    if (index >= source.length) break;
    const span = maskSpan(source, index, previous);
    if (span === undefined) {
      const token = nextToken(source, index);
      previous = token.value;
      index = token.end;
      continue;
    }
    blankRange(chars, span.blankFrom, span.blankTo);
    previous = span.previous ?? previous;
    index = span.end;
  }
  return chars.join("");
}

interface Token {
  readonly value: string;
  readonly end: number;
}

function readIdentifier(text: string, index: number): Token | undefined {
  if (!isIdentStart(text[index])) return undefined;
  let end = index + 1;
  while (isIdentPart(text[end])) end += 1;
  return { value: text.slice(index, end), end };
}

function skipSpace(text: string, index: number): number {
  let cursor = index;
  while (cursor < text.length && /\s/.test(text[cursor] ?? "")) cursor += 1;
  return cursor;
}

/** Read a quoted literal from `text`, taking its value from the raw `source`. */
function readQuoted(
  text: string,
  source: string,
  index: number,
): { readonly value: string; readonly end: number } | undefined {
  const quote = text[index];
  if (!isQuote(quote)) return undefined;
  let end = index + 1;
  while (end < text.length && text[end] !== quote) end += 1;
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

/** Specifiers inside a `{ ... }` block; comments are already blanked. */
function readSpecifierBlock(
  text: string,
  open: number,
): { readonly specifiers: readonly Specifier[]; readonly end: number } | undefined {
  const close = text.indexOf("}", open + 1);
  if (close === -1) return undefined;
  const specifiers: Specifier[] = [];
  for (const part of text.slice(open + 1, close).split(",")) {
    const words = part
      .trim()
      .split(/\s+/)
      .filter((word) => word.length > 0);
    if (words.length === 0) continue;
    const isType = words[0] === "type";
    const names = isType ? words.slice(1) : words;
    const source = names[0];
    if (source === undefined || !/^[A-Za-z_$][\w$]*$/.test(source)) continue;
    const alias = names[1] === "as" && names[2] !== undefined ? names[2] : undefined;
    specifiers.push({ source, alias, isType });
  }
  return { specifiers, end: close + 1 };
}

/** `export const/function/class/interface/type` declarations. */
function declarationSymbols(path: string, code: string): ExportedSymbol[] {
  const declaration =
    /^export\s+(?:declare\s+)?(?:abstract\s+)?(?:async\s+)?(const|let|var|function\*?|class|interface|type|enum|namespace|module)\s+([A-Za-z_$][\w$]*)/gm;
  const symbols: ExportedSymbol[] = [];
  for (const match of code.matchAll(declaration)) {
    const keyword = match[1] ?? "";
    const name = match[2];
    if (name === undefined) continue;
    const kind = keyword === "interface" || keyword === "type" ? "type" : "value";
    symbols.push({ module: path, name, line: lineAt(code, match.index), kind });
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
    return code[start] === "{" ? { index, start, isType: true } : undefined;
  }
  return code[base] === "{" ? { index, start: base, isType: false } : undefined;
}

/** Every `export { ... }` block in a module. */
function exportBlocks(code: string): ExportBlock[] {
  const blocks: ExportBlock[] = [];
  for (const match of code.matchAll(/^export\b/gm)) {
    const block = exportBlockAt(code, match.index);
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

/** Exported symbols declared by a module (re-exports excluded — they are edges). */
export function exportedSymbols(path: string, content: string): ExportedSymbol[] {
  const code = codeOnly(content);
  return [...declarationSymbols(path, code), ...namedExportSymbols(path, code)];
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

/** Accumulated import-clause state while scanning up to `from`. */
interface ClauseState {
  readonly names: string[];
  all: boolean;
  sawBlock: boolean;
}

type ClauseStep =
  | { readonly kind: "block"; readonly names: readonly string[]; readonly end: number }
  | { readonly kind: "from"; readonly end: number }
  | { readonly kind: "skip"; readonly end: number }
  | { readonly kind: "all"; readonly end: number };

function readBlockStep(text: string, index: number): ClauseStep | undefined {
  const block = readSpecifierBlock(text, index);
  if (block === undefined) return undefined;
  return {
    kind: "block",
    names: block.specifiers.map((specifier) => specifier.source),
    end: block.end,
  };
}

function readWordStep(text: string, index: number): ClauseStep | undefined {
  const token = readIdentifier(text, index);
  if (token === undefined) return undefined;
  if (token.value === "from") return { kind: "from", end: token.end };
  if (token.value === "type") return { kind: "skip", end: token.end };
  // A default-import binding is opaque to the checker: mark the module used.
  return { kind: "all", end: token.end };
}

/**
 * The next token of an import clause. Comments and strings are already blanked;
 * anything outside the clause grammar (`;`, `=`, `(`, …) ends the parse.
 */
function readClauseStep(text: string, index: number): ClauseStep | undefined {
  const char = text[index];
  if (char === undefined) return undefined;
  if (/\s/.test(char)) return { kind: "skip", end: index + 1 };
  if (char === "{") return readBlockStep(text, index);
  if (char === "*") return { kind: "all", end: index + 1 };
  if (char === ",") return { kind: "skip", end: index + 1 };
  return readWordStep(text, index);
}

function applyClauseStep(state: ClauseState, step: ClauseStep): void {
  if (step.kind === "block") {
    state.sawBlock = true;
    for (const name of step.names) state.names.push(name);
    return;
  }
  if (step.kind === "all") state.all = true;
}

/** Parse the clause after `import` up to and including its `from "..."`. */
function parseImportClause(
  text: string,
  source: string,
  start: number,
): ImportStatement | undefined {
  const state: ClauseState = { names: [], all: false, sawBlock: false };
  let index = start;
  const limit = Math.min(text.length, start + 4000);
  while (index < limit) {
    const step = readClauseStep(text, index);
    if (step === undefined) return undefined;
    if (step.kind === "from") {
      const quoted = readQuoted(text, source, skipSpace(text, step.end));
      if (quoted === undefined) return undefined;
      return {
        specifier: quoted.value,
        names: state.names,
        all: state.all || !state.sawBlock,
        end: quoted.end,
      };
    }
    applyClauseStep(state, step);
    index = step.end;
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

/** `import("./x.js")` — the checker cannot see which members are read. */
function parseDynamicImport(
  text: string,
  source: string,
  open: number,
): ImportStatement | undefined {
  const quoted = readQuoted(text, source, skipSpace(text, open + 1));
  if (quoted === undefined) return undefined;
  const close = skipSpace(text, quoted.end);
  return text[close] === ")"
    ? { specifier: quoted.value, names: [], all: true, end: close + 1 }
    : undefined;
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
  const char = text[after];
  if (char === ".") return undefined;
  if (isQuote(char)) return parseSideEffectImport(text, source, after);
  if (char === "(") return parseDynamicImport(text, source, after);
  return parseImportClause(text, source, after);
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

function starReExportEdges(
  path: string,
  content: string,
  code: string,
  known: ReadonlySet<string>,
): ImportEdge[] {
  const edges: Array<ImportEdge | undefined> = [];
  for (const match of code.matchAll(/^export\b/gm)) {
    const after = skipSpace(code, match.index + "export".length);
    if (code[after] !== "*") continue;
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
  const code = codeOnly(content);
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

function mergedBaseline(
  values: ReadonlyMap<string, string>,
  types: ReadonlyMap<string, string>,
  includeTypes: boolean,
): ReadonlyMap<string, string> {
  if (!includeTypes) return values;
  const merged = new Map(values);
  for (const [key, reason] of types) merged.set(key, reason);
  return merged;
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
  const baseline = mergedBaseline(
    options.baseline ?? BASELINE,
    options.baselineTypes ?? BASELINE,
    includeTypes,
  );

  const known = new Set(modules.keys());
  const exportsByModule = collectExports(modules);
  const used = usedKeys(collectEdges(modules, known), exportsByModule);
  const unused = unusedExports(exportsByModule, used, exclusions);
  const audited = includeTypes ? unused : unused.filter((symbol) => symbol.kind === "value");
  const newUnused = audited.filter((symbol) => !baseline.has(`${symbol.module}::${symbol.name}`));
  const unusedKeys = new Set(audited.map((symbol) => `${symbol.module}::${symbol.name}`));
  const staleBaseline = [...baseline.keys()].filter((key) => !unusedKeys.has(key)).sort();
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

interface LoadedBaseline {
  readonly values: ReadonlyMap<string, string>;
  readonly types: ReadonlyMap<string, string>;
}

/** Load the checked-in debt ledger; a missing file means an empty baseline. */
export function loadBaseline(path: string = BASELINE_PATH): LoadedBaseline {
  if (!existsSync(path)) return { values: new Map(), types: new Map() };
  // SAFETY: the baseline is a generated, checked-in JSON file with two string
  // arrays; anything else is a corrupt ledger and should fail loudly below.
  const raw = JSON.parse(readFileSync(path, "utf8")) as Partial<BaselineFile>;
  const toMap = (keys: ReadonlyArray<string> | undefined) =>
    new Map((keys ?? []).map((key) => [key, "measured dead export (origin/main)"]));
  return { values: toMap(raw.values), types: toMap(raw.types) };
}

function writeBaseline(report: ExportReport): void {
  const values = report.unused.filter((symbol) => symbol.kind === "value");
  const types = report.unused.filter((symbol) => symbol.kind === "type");
  const file: BaselineFile = {
    values: values.map((symbol) => `${symbol.module}::${symbol.name}`),
    types: types.map((symbol) => `${symbol.module}::${symbol.name}`),
  };
  writeFileSync(BASELINE_PATH, `${JSON.stringify(file, null, 2)}\n`);
  console.log(
    `wrote ${BASELINE_PATH} (${file.values.length} value seeds, ${file.types.length} type seeds)`,
  );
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

function main(): void {
  const args = new Set(process.argv.slice(2));
  const includeTypes = args.has("--include-types");
  const baseline = loadBaseline();
  const report = evaluateExports(trackedModules(), {
    baseline: baseline.values,
    baselineTypes: baseline.types,
    includeTypes,
  });
  if (args.has("--write-baseline")) {
    writeBaseline(report);
    return;
  }
  if (args.has("--json")) {
    console.log(JSON.stringify(report, null, 2));
    if (!report.ok) process.exitCode = 1;
    return;
  }
  reportFailures(report);
  if (!report.ok) {
    console.error(failureSummary(report));
    process.exitCode = 1;
    return;
  }
  if (!args.has("--quiet")) reportSuccess(report);
}

if (import.meta.main) main();
