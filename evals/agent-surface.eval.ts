/**
 * Agent surface contract evals: the documented CLI/MCP/safety promises must
 * match the shipped code and deterministic fixtures.
 *
 * The failure modes this suite exists for:
 *   - a documented MCP tool or CLI command that silently disappeared (the
 *     harness then calls a dead surface)
 *   - an approve tool slipping into MCP (self-approval loop)
 *   - a blacklisted token being admitted (fail-open safety regression), which
 *     includes the production screen no longer running the blacklist gate
 *   - secrets/wallet addresses/balances leaking through the feedback path
 *   - the paper-only default quietly flipping
 *
 * Zero network access; the only filesystem writes are a temporary blacklist
 * fixture removed in the same check.
 */
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, normalize } from "node:path";
import { fileURLToPath } from "node:url";
import { Effect } from "effect";
import { BlacklistLive } from "../engine/blacklist-service.js";
import { BlacklistError } from "../engine/errors.js";
import { sanitizeFeedbackText } from "../engine/github-feedback.js";
import { isStableOrSol } from "../engine/market-gate.js";
import { BlacklistService } from "../engine/services.js";
import { type EvalCheck, assert, assertEqual, assertMatch, assertNoMatch } from "./lib/harness.js";

// `fileURLToPath` decodes percent-escapes (a checkout under a path with spaces
// arrives as `%20` from `.pathname`, and every directory read then misses).
const ROOT = fileURLToPath(new URL("..", import.meta.url));

function read(relativePath: string): string {
  return readFileSync(join(ROOT, relativePath), "utf8");
}

function cliSources(): CliModule[] {
  const dir = join(ROOT, "cli");
  return readdirSync(dir)
    .filter((name) => name.endsWith(".ts") && !name.endsWith(".test.ts"))
    .map((name) => ({
      path: `cli/${name}`,
      source: readFileSync(join(dir, name), "utf8"),
    }));
}

/** One CLI source file, keyed by its repository-relative path. */
export interface CliModule {
  readonly path: string;
  readonly source: string;
}

/**
 * The root Commander program. Only a registration that reaches THIS program
 * is a `prism <cmd>` command: `cli/systemone.ts` exports
 * `reportCommand = new Command("report")` but attaches it with
 * `systemoneCommand.addCommand(reportCommand)`, so the CLI exposes
 * `prism systemone report` and an agent doc advertising `prism report` must
 * fail the check instead of passing on the nested registration.
 */
const ROOT_CLI_PATH = "cli/index.ts";

/** `const nameCommand = new Command("name")`, exported or module-local. */
const NEW_COMMAND =
  /\b(?:export\s+)?const\s+([A-Za-z_$][\w$]*)\s*=\s*new\s+Command\(\s*"([a-z][a-z0-9-]*)"/g;

/** `const approveCommand = approveOrRejectCommand("approve", …)` — a factory. */
const FACTORY_COMMAND =
  /\b(?:export\s+)?const\s+([A-Za-z_$][\w$]*Command)\s*=\s*[A-Za-z_$][\w$.]*\(\s*"([a-z][a-z0-9-]*)"/g;

/** `program.command("name …")` — a literal registration on the root program. */
const ROOT_COMMAND_CALL = /\bprogram\s*\.\s*command\(\s*"([a-z][a-z0-9-]*)/g;

/** `program.addCommand(new Command("name"))` — an inline root registration. */
const ROOT_ADD_INLINE = /\bprogram\s*\.\s*addCommand\(\s*new\s+Command\(\s*"([a-z][a-z0-9-]*)/g;

/** The lazy dispatcher's stub table: `stubs: [{ name: "dev", … }]`. */
const STUB_TABLE = /\bstubs:\s*\[/g;

/** `await import("./x.js")` — the lazy command table's module handle. */
const DYNAMIC_IMPORT = /\bawait\s+import\(\s*"([^"]+)"\s*\)/g;

/** `const m = await import("./x.js")` — a handle used later as `m.cmd`. */
const MODULE_ALIAS = /\bconst\s+([A-Za-z_$][\w$]*)\s*=\s*await\s+import\(\s*"([^"]+)"\s*\)/g;

/** `import { aCommand } from "./a.js"` — a statically supplied command. */
const NAMED_IMPORT = /\bimport\s+\{([^}]*)\}\s+from\s+"([^"]+)"/g;

/** Index of the `closer` matching the `opener` at `open` in a blanked source. */
function matchingCloser(blanked: string, open: number, opener: string, closer: string): number {
  let depth = 0;
  for (let i = open; i < blanked.length; i += 1) {
    const char = blanked.charAt(i);
    if (char === opener) depth += 1;
    else if (char === closer) {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return -1;
}

/** Index just past the `]` matching the `[` at `open` in a blanked source. */
function bracketEnd(blanked: string, open: number): number {
  const close = matchingCloser(blanked, open, "[", "]");
  return close < 0 ? blanked.length : close + 1;
}

/** The CLI source module a `./x.js` specifier resolves to, or null. */
function cliModulePath(
  fromPath: string,
  specifier: string,
  known: ReadonlySet<string>,
): string | null {
  if (!specifier.startsWith("./")) return null;
  const stem = normalize(join(dirname(fromPath), specifier)).replace(/\.(?:js|jsx|mjs|cjs)$/, "");
  return [`${stem}.ts`, `${stem}.tsx`, stem].find((path) => known.has(path)) ?? null;
}

/** Record that `binding` is constructed with the command name `name`. */
function addDeclaration(
  declarations: Map<string, Set<string>>,
  binding: string,
  name: string,
): void {
  const names = declarations.get(binding) ?? new Set<string>();
  names.add(name);
  declarations.set(binding, names);
}

/** Command names each `*Command` constant in `source` is constructed with. */
function commandDeclarations(source: string): Map<string, Set<string>> {
  const declarations = new Map<string, Set<string>>();
  for (const match of source.matchAll(NEW_COMMAND)) {
    addDeclaration(declarations, match[1] ?? "", match[2] ?? "");
  }
  for (const match of source.matchAll(FACTORY_COMMAND)) {
    addDeclaration(declarations, match[1] ?? "", match[2] ?? "");
  }
  return declarations;
}

/**
 * Command identifiers `module` takes from other CLI modules, as
 * `[module path, binding]`:
 *
 *   - `(await import("./a.js")).aCommand` — the lazy group table
 *   - `const m = await import("./a.js")` + `m.aCommand` — the proposals group
 *   - `import { aCommand } from "./a.js"` — a static registration
 *
 * Only identifiers the file actually references are resolved, so an exported
 * command it never imports (`reportCommand`) stays out of the root surface.
 */
function importedCommandBindings(
  module: CliModule,
  known: ReadonlySet<string>,
): Array<readonly [string, string]> {
  const code = withoutComments(module.source);
  return [
    ...namedImportBindings(module.path, code, known),
    ...moduleAliasBindings(module.path, code, known),
    ...dynamicImportBindings(module.path, code, known),
  ];
}

/** Bindings from `import { aCommand } from "./a.js"` clauses. */
function namedImportBindings(
  fromPath: string,
  code: string,
  known: ReadonlySet<string>,
): Array<readonly [string, string]> {
  const bindings: Array<readonly [string, string]> = [];
  for (const match of code.matchAll(NAMED_IMPORT)) {
    const path = cliModulePath(fromPath, match[2] ?? "", known);
    if (path === null) continue;
    for (const clause of (match[1] ?? "").split(",")) {
      const binding = /^\s*(?:type\s+)?([A-Za-z_$][\w$]*)\s*$/.exec(clause);
      if (binding !== null) bindings.push([path, binding[1] ?? ""]);
    }
  }
  return bindings;
}

/** `[path, binding]` for each `alias.member` use inside one loader scope. */
function aliasUseBindings(
  path: string,
  alias: string,
  scope: string,
): Array<readonly [string, string]> {
  const bindings: Array<readonly [string, string]> = [];
  const use = new RegExp(`\\b${escapeRegExp(alias)}\\s*\\.\\s*([A-Za-z_$][\\w$]*)`, "g");
  for (const member of scope.matchAll(use)) bindings.push([path, member[1] ?? ""]);
  return bindings;
}

/** Bindings used through `const m = await import("./a.js")` handles. */
function moduleAliasBindings(
  fromPath: string,
  code: string,
  known: ReadonlySet<string>,
): Array<readonly [string, string]> {
  const bindings: Array<readonly [string, string]> = [];
  const aliases = [...code.matchAll(MODULE_ALIAS)];
  for (const [index, match] of aliases.entries()) {
    const path = cliModulePath(fromPath, match[2] ?? "", known);
    const alias = match[1] ?? "";
    if (path === null || alias === "") continue;
    // The same binding name (`m`) is reused by every group loader, so the
    // member uses are scoped to the text before the next alias import.
    const start = (match.index ?? 0) + match[0].length;
    const end = aliases[index + 1]?.index ?? code.length;
    for (const binding of aliasUseBindings(path, alias, code.slice(start, end))) {
      bindings.push(binding);
    }
  }
  return bindings;
}

/** Bindings from `(await import("./a.js")).aCommand` member access. */
function dynamicImportBindings(
  fromPath: string,
  code: string,
  known: ReadonlySet<string>,
): Array<readonly [string, string]> {
  const bindings: Array<readonly [string, string]> = [];
  for (const match of code.matchAll(DYNAMIC_IMPORT)) {
    const path = cliModulePath(fromPath, match[1] ?? "", known);
    if (path === null) continue;
    const after = code.slice((match.index ?? 0) + match[0].length);
    const member = /^\)?\s*\.\s*([A-Za-z_$][\w$]*)/.exec(after);
    if (member !== null) bindings.push([path, member[1] ?? ""]);
  }
  return bindings;
}

/** Literal root registrations in `code`: `program.command` / inline `addCommand`. */
function literalRootCommands(code: string): string[] {
  return [...code.matchAll(ROOT_COMMAND_CALL), ...code.matchAll(ROOT_ADD_INLINE)].map(
    (match) => match[1] ?? "",
  );
}

/** Root names declared by the lazy stub table (`stubs: [{ name: "dev" }]`). */
function stubCommandNames(code: string, blanked: string): string[] {
  const names: string[] = [];
  for (const match of blanked.matchAll(STUB_TABLE)) {
    const open = (match.index ?? 0) + match[0].length - 1;
    const span = code.slice(open, bracketEnd(blanked, open));
    for (const stub of span.matchAll(/\bname:\s*"([a-z][a-z0-9-]*)"/g)) names.push(stub[1] ?? "");
  }
  return names;
}

/** True when `source` declares `binding` as a function (a registrar). */
function isRegistrar(source: string, binding: string): boolean {
  return new RegExp(`\\bfunction\\s+${escapeRegExp(binding)}\\s*\\(`).test(source);
}

/** Root commands registered by `module`, following the modules it loads. */
function collectRootCommands(
  module: CliModule,
  modules: ReadonlyMap<string, CliModule>,
  commands: Set<string>,
  visited: Set<string>,
): void {
  if (visited.has(module.path)) return;
  visited.add(module.path);
  const code = withoutComments(module.source);
  for (const name of [
    ...literalRootCommands(code),
    ...stubCommandNames(code, withoutLiterals(code)),
  ]) {
    commands.add(name);
  }
  const known = new Set(modules.keys());
  for (const [path, binding] of importedCommandBindings(module, known)) {
    const target = modules.get(path);
    const declared =
      target === undefined ? undefined : commandDeclarations(target.source).get(binding);
    if (declared !== undefined) {
      for (const name of declared) commands.add(name);
    } else if (target !== undefined && isRegistrar(target.source, binding)) {
      // `registerExplorerCommands(program)` receives the ROOT program, so the
      // commands it registers there are root commands too.
      collectRootCommands(target, modules, commands, visited);
    }
  }
}

/**
 * Every command the CLI registers at the ROOT (`prism <cmd>`).
 *
 * Derived from the root program only (`cli/index.ts`): the literal
 * `program.command("name …")` / `program.addCommand(new Command("name"))`
 * calls, the `stubs` table the lazy dispatcher registers, and every command
 * module the file hands to the root program — resolved to that module's own
 * `new Command("…")` name. Nested commands are excluded by construction:
 * `config show`, `wallet show`, `systemone report`, and `db compact` are
 * attached to a parent command (`configCommand.addCommand(showCommand)`) and
 * are never imported by the root module, so an agent doc advertising
 * `prism show` fails instead of passing on `config`'s child registration.
 */
export function registeredCommands(modules: ReadonlyArray<CliModule>): Set<string> {
  const byPath = new Map(modules.map((module) => [module.path, module]));
  const root = byPath.get(ROOT_CLI_PATH);
  if (root === undefined) {
    throw new Error(`root CLI module ${ROOT_CLI_PATH} is missing from the source set`);
  }
  const commands = new Set<string>();
  collectRootCommands(root, byPath, commands, new Set<string>());
  commands.delete("");
  return commands;
}

/** Whitespace or comments between a call's syntax tokens. */
const TOKEN_GAP = String.raw`(?:\s|/\*[\s\S]*?\*/|//[^\n]*(?:\n|$))*`;

/** Every `registerTool` mention, whether or not it is a direct call site. */
const REGISTER_TOOL_REFERENCE = /\bregisterTool\b/g;

/**
 * The MCP SDK server construction: `const server = new McpServer(…)`, also
 * `let`/`var` and with a type annotation. The audit tracks the names the
 * server is actually bound to instead of assuming one identifier.
 */
const MCP_SERVER_CONSTRUCTION =
  /\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*(?::[^=;]+?)?=\s*new\s+McpServer\s*\(/g;

/** The only member calls the audit can follow on the server binding. */
const DIRECT_SERVER_MEMBER = /^\.\s*(?:registerTool|connect)\s*\(/;

/** Every name `new McpServer(...)` is bound to, and where each binding is. */
interface McpServerBindings {
  readonly names: ReadonlySet<string>;
  /** Offsets of those names inside their own `new McpServer(...)` construction. */
  readonly declaredAt: ReadonlySet<number>;
}

/** `text` with regex metacharacters escaped for literal use in a pattern. */
function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** Index of the first non-whitespace character at or after `start`. */
function skipWhitespace(source: string, start: number): number {
  let i = start;
  while (i < source.length && /\s/.test(source.charAt(i))) i += 1;
  return i;
}

/**
 * `server.registerTool(<first argument>` across whitespace and comments, for
 * every name the server is bound to.
 *
 * The negative lookbehind skips a receiver that is itself a property
 * (`other.server.registerTool`): that call is not on the binding, so it stays
 * an unconsumed `registerTool` reference and fails the eval closed.
 */
function mcpToolRegistration(names: ReadonlySet<string>): RegExp {
  const receiver = [...names]
    .sort((left, right) => right.length - left.length)
    .map((name) => escapeRegExp(name))
    .join("|");
  return new RegExp(
    `(?<![\\w$.])(?:${receiver})${TOKEN_GAP}\\.${TOKEN_GAP}registerTool${TOKEN_GAP}\\(${TOKEN_GAP}([^,\\n]+)`,
    "g",
  );
}

/**
 * The MCP server value(s) the source registers tools on.
 *
 * A snippet without a `new McpServer(...)` binding (this suite's own unit
 * checks) falls back to the conventional `server` name. The shipped file always
 * constructs the server, and the surface-size assertion in `agentSurfaceChecks`
 * fails the eval when extraction stops seeing the real registrations.
 */
function mcpServerBindings(skeleton: string): McpServerBindings {
  const names = new Set<string>();
  const declaredAt = new Set<number>();
  for (const match of skeleton.matchAll(MCP_SERVER_CONSTRUCTION)) {
    const name = match[1] ?? "";
    if (name === "") continue;
    names.add(name);
    declaredAt.add((match.index ?? 0) + match[0].indexOf(name));
  }
  if (names.size === 0) names.add("server");
  return { names, declaredAt };
}

/**
 * Comment text blanked to one space per source character.
 *
 * A commented-out `server.registerTool(...)` is not a registration, so the
 * audit must not count it; blanking instead of deleting keeps every offset,
 * line, and column identical to the original source. String and template
 * literals are respected, so `//` inside a URL or a regex-looking fragment
 * inside a string is data, not a comment.
 */
function withoutComments(source: string): string {
  const chars = source.split("");
  let i = 0;
  while (i < chars.length) {
    const char = chars[i];
    if (char === '"' || char === "'" || char === "`") i = afterQuoted(chars, i);
    else if (char === "/" && (chars[i + 1] === "/" || chars[i + 1] === "*")) {
      i = afterComment(chars, i);
    } else i += 1;
  }
  return chars.join("");
}

/** Index just past the quoted literal opening at `start`. */
function afterQuoted(chars: ReadonlyArray<string>, start: number): number {
  const quote = chars[start];
  let i = start + 1;
  while (i < chars.length) {
    if (chars[i] === "\\") i += 2;
    else if (chars[i] === quote) return i + 1;
    else i += 1;
  }
  return i;
}

/**
 * Source text with comments and string/template *contents* blanked, so an
 * identifier scan can never match prose, a description string, or a tool name.
 *
 * Offsets stay identical to the original, so the escape scan and the
 * registration scan describe the same call site. A computed member access is
 * written outside the literal (`server[method]`), so it stays visible; the
 * contents of a template interpolation are treated as literal text, which
 * cannot place a call on the server binding.
 */
function withoutLiterals(source: string): string {
  const chars = source.split("");
  let i = 0;
  while (i < chars.length) {
    const char = chars[i];
    if (char === '"' || char === "'" || char === "`") {
      const end = afterQuoted(chars, i);
      // Keep the delimiters, blank only what a user would read as text.
      const last = chars[end - 1] === char ? end - 1 : end;
      for (let n = i + 1; n < last; n += 1) chars[n] = " ";
      i = end;
    } else if (char === "/" && (chars[i + 1] === "/" || chars[i + 1] === "*")) {
      i = afterComment(chars, i);
    } else {
      i += 1;
    }
  }
  return chars.join("");
}

/** Blank `count` characters from `index`; returns the next index to inspect. */
function blank(chars: string[], index: number, count: number): number {
  let i = index;
  for (let n = 0; n < count && i < chars.length; n += 1) {
    chars[i] = " ";
    i += 1;
  }
  return i;
}

/** Blank the line or block comment opening at `start`; returns the next index. */
function afterComment(chars: string[], start: number): number {
  if (chars[start + 1] === "/") {
    let i = start;
    while (i < chars.length && chars[i] !== "\n") {
      chars[i] = " ";
      i += 1;
    }
    return i;
  }
  let i = blank(chars, start, 2);
  while (i < chars.length && !(chars[i] === "*" && chars[i + 1] === "/")) {
    chars[i] = " ";
    i += 1;
  }
  return blank(chars, i, 2);
}

/** `line N: <source line>`, for an unresolved-registration error. */
function locate(source: string, index: number): string {
  const line = source.slice(0, index).split("\n").length;
  const text = (source.split("\n")[line - 1] ?? "").trim();
  return `line ${line}: ${text.slice(0, 120)}`;
}

/**
 * Every `registerTool` reference must be the method name of a direct
 * `server.registerTool(...)` call that the extraction above consumed.
 *
 * Aliasing defeats a call-site matcher: `const add = server.registerTool;`,
 * `server.registerTool.bind(server)`, and `const { registerTool } = server`
 * all register a tool without the literal receiver this audit looks for. Such
 * a tool — say a self-approval path — would escape both the
 * registered/documented set comparison and the no-approval rule, so any
 * unrecognized reference fails the eval closed.
 *
 * The scan runs over the literal-free skeleton, so a description that merely
 * mentions `registerTool` is data, not a reference.
 */
function failOnUnrecognizedRegistrations(
  code: string,
  skeleton: string,
  directCallNames: ReadonlySet<number>,
): void {
  for (const match of skeleton.matchAll(REGISTER_TOOL_REFERENCE)) {
    const index = match.index ?? 0;
    if (directCallNames.has(index)) continue;
    throw new Error(
      `unrecognized MCP tool registration (${locate(code, index)}): "registerTool" ` +
        "must be invoked directly as `server.registerTool(name, config, handler)`; an " +
        "aliased, bound, or destructured reference would slip past the surface " +
        "audit, so the eval fails closed",
    );
  }
}

/**
 * The server binding may only appear as its own `new McpServer(...)` binding,
 * a direct `server.registerTool(...)` call, or a direct `server.connect(...)`
 * call. Anything else can register a tool the extraction never sees, so it
 * fails the eval closed:
 *
 *   - a computed member call — `const method = "register" + "Tool";
 *     server[method]("prism_approve", …)` or `server[method](…)` — which
 *     contains neither the literal `registerTool` token nor the `.tool(...)`
 *     alias;
 *   - a `Reflect`/`Object` lookup on the server — `Reflect.get(server, …)`,
 *     `Object.getOwnPropertyDescriptor(server, …)`;
 *   - capturing or forwarding the server — `const alias = server;`,
 *     `registerAll(server)` — after which the registry is beyond this audit;
 *   - any other member call, including the SDK's `.tool(...)` alias.
 *
 * Bracket access is not parsed and string-built method names are not resolved:
 * the point is that no such construct can exist in the shipped source, so a
 * future registration cannot hide behind one.
 */
function failOnServerEscapes(code: string, skeleton: string, bindings: McpServerBindings): void {
  for (const name of bindings.names) {
    const pattern = new RegExp(`(?<![\\w$.])${escapeRegExp(name)}(?![\\w$])`, "g");
    for (const match of skeleton.matchAll(pattern)) {
      const index = match.index ?? 0;
      if (bindings.declaredAt.has(index)) continue;
      const member = skipWhitespace(skeleton, index + name.length);
      if (skeleton.charAt(member) === "." && DIRECT_SERVER_MEMBER.test(skeleton.slice(member))) {
        continue;
      }
      throw new Error(
        `unrecognized MCP tool registration (${locate(code, index)}): \`${name}\` must only be ` +
          `used as \`${name}.registerTool(name, config, handler)\` or ` +
          `\`${name}.connect(transport)\`; a computed member call, a \`Reflect\`/\`Object\` ` +
          "lookup, or passing the server to another function or variable registers tools " +
          "this audit cannot see, so the eval fails closed",
      );
    }
  }
}

/** Every plain-string declaration in `source`, keyed by binding name. */
function toolConstants(source: string): Map<string, Set<string>> {
  const constants = new Map<string, Set<string>>();
  for (const match of source.matchAll(
    /\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*["']([^"']+)["']/g,
  )) {
    const name = match[1] ?? "";
    const values = constants.get(name) ?? new Set<string>();
    values.add(match[2] ?? "");
    constants.set(name, values);
  }
  return constants;
}

/** The tool name behind a registration's first argument, or a fail-closed throw. */
function resolveToolName(argument: string, constants: Map<string, Set<string>>): string {
  const literal = /^["']([^"']+)["']$/.exec(argument);
  if (literal !== null) return literal[1] ?? "";
  const identifier = /^[A-Za-z_$][\w$]*$/.exec(argument);
  const values = identifier === null ? undefined : constants.get(identifier[0]);
  if (values === undefined) {
    throw new Error(
      `cannot resolve the MCP tool name registered as \`server.registerTool(${argument}, ...)\``,
    );
  }
  if (values.size > 1) {
    throw new Error(
      `ambiguous MCP tool name \`${identifier?.[0] ?? argument}\`: declared as ` +
        `${[...values].map((value) => JSON.stringify(value)).join(", ")}`,
    );
  }
  return [...values][0] ?? "";
}

/**
 * MCP tool names registered by `cli/mcp.ts`.
 *
 * The first `server.registerTool(...)` argument is normally a string literal,
 * but a name bound to a constant (`const name = "prism_approve"`) would slip
 * past a literal-only matcher — and the no-approval check would never see it.
 * Resolve identifier names against their plain-string declarations in the same
 * source, and throw when a registration cannot be resolved: an unparseable
 * registration is a hole in the surface audit, not a reason to skip the tool.
 *
 * A name declared with more than one value (an outer `toolName` and a nested
 * function's own `toolName`) is ambiguous from the call site; fail closed
 * instead of checking whichever declaration the scan reached last.
 *
 * Any `registerTool` reference that is not one of those direct call sites —
 * an extracted method, a `.bind(...)`, a destructured method, bracket access,
 * or the `.tool(...)` alias — fails closed, and so does every use of the
 * server binding other than a direct `.registerTool(...)` / `.connect(...)`
 * call (see `failOnServerEscapes`). A computed registration
 * (`const method = "register" + "Tool"; server[method](…)`) never reaches a
 * matcher that looks for the literal method name, so the audit rejects the
 * construct instead of hoping to parse it.
 */
export function registeredMcpTools(source: string): Set<string> {
  const code = withoutComments(source);
  const skeleton = withoutLiterals(code);
  const bindings = mcpServerBindings(skeleton);
  const constants = toolConstants(code);
  const tools = new Set<string>();
  const directCallNames = new Set<number>();
  for (const match of code.matchAll(mcpToolRegistration(bindings.names))) {
    tools.add(resolveToolName((match[1] ?? "").trim(), constants));
    directCallNames.add((match.index ?? 0) + match[0].indexOf("registerTool"));
  }
  failOnUnrecognizedRegistrations(code, skeleton, directCallNames);
  failOnServerEscapes(code, skeleton, bindings);
  return tools;
}

/** The function-body `{` after a parameter list, skipping a return type. */
function bodyBrace(blanked: string, start: number): number {
  let angle = 0;
  for (let i = start; i < blanked.length; i += 1) {
    const char = blanked.charAt(i);
    if (char === "<") angle += 1;
    else if (char === ">") angle = Math.max(0, angle - 1);
    else if (char === "{") {
      // A `{` inside `Effect.Effect<{ … }, never>` is a type literal, not the
      // body; skip the whole group and keep looking.
      if (angle === 0) return i;
      i = matchingCloser(blanked, i, "{", "}");
      if (i < 0) return -1;
    } else if (char === ";") return -1;
  }
  return -1;
}

/** Body of `function <name>(…) { … }` in a blanked source, or undefined. */
function functionBody(blanked: string, name: string): string | undefined {
  const declaration = new RegExp(`\\bfunction\\s+${escapeRegExp(name)}\\s*\\(`).exec(blanked);
  if (declaration === null) return undefined;
  const params = declaration.index + declaration[0].length - 1;
  const paramsEnd = matchingCloser(blanked, params, "(", ")");
  if (paramsEnd < 0) return undefined;
  const open = bodyBrace(blanked, paramsEnd + 1);
  if (open < 0) return undefined;
  const close = matchingCloser(blanked, open, "{", "}");
  return close < 0 ? undefined : blanked.slice(open, close + 1);
}

/**
 * Production pre-ENTER pool-safety screen invariants (`engine/program.ts`).
 *
 * The gate lives in `screenPoolSafety` — there is no separate screener module:
 * Data-API flags, on-chain authorities, Token-2022 extensions, transfer tax,
 * mint authority, the operator token/deployer blacklist, and freeze-authority
 * adjudication all run there before any ENTER. Driving the real
 * `BlacklistService` proves the gate rejects; it cannot prove `program.ts`
 * still *calls* it, still classifies a hit as a rejection, or still feeds that
 * verdict into the ENTER slot. Those are the regressions this audit pins:
 *
 *   1. the screen closes over the `BlacklistService` handle;
 *   2. it calls `blacklist.checkPool(...)`;
 *   3. a positive verdict is classified as `BlacklistError` BEFORE the generic
 *      fail-open catch (reversed, every hit becomes a pass);
 *   4. the non-null verdict reaches `rejectForSafety(...)`;
 *   5. the scan loop derives `safetyRejected` from the screen and seeds
 *      `enterGateRejected` with it.
 *
 * Fails closed: a moved or renamed screen fails the eval instead of auditing
 * nothing.
 */
export function assertSafetyScreenWiring(programSource: string): void {
  const blanked = withoutLiterals(withoutComments(programSource));
  const screen = functionBody(blanked, "screenPoolSafety");
  assert(
    screen !== undefined,
    "engine/program.ts must keep `screenPoolSafety(...)`: it is the only backstop that rejects a blacklisted pool before ENTER (AGENTS.md, decision-loop step 2)",
  );
  assertMatch(
    blanked,
    /const\s+blacklist\s*=\s*yield\*\s*BlacklistService\s*;/,
    "the safety screen must close over the production `BlacklistService` handle",
  );
  assertMatch(
    screen,
    /blacklist\s*\.\s*checkPool\s*\(/,
    "the safety screen must call `blacklist.checkPool(...)` — the local token/deployer blacklist gate",
  );
  assertMatch(
    screen,
    /catchIf\(\s*\(err\):\s*err\s+is\s+BlacklistError\s*=>\s*err\s+instanceof\s+BlacklistError\s*,\s*\(err\)\s*=>\s*Effect\s*\.\s*succeed\(err\s*\.\s*message\)/,
    "a positive blacklist verdict must be classified as `BlacklistError` and its message surfaced",
  );
  const verdict = screen.slice(screen.search(/blacklist\s*\.\s*checkPool\s*\(/));
  const classified = verdict.indexOf("catchIf");
  const failOpen = /Effect\s*\.\s*catch\(/.exec(verdict)?.index ?? -1;
  assert(
    classified >= 0 && (failOpen < 0 || classified < failOpen),
    "the `BlacklistError` classification must run BEFORE the fail-open catch: reversed, every blacklist hit becomes a pass",
  );
  assertMatch(
    screen,
    /if\s*\(\s*blacklistRejection\s*!==\s*null\s*\)/,
    "a non-null blacklist verdict must take the rejection branch",
  );
  assertMatch(
    screen,
    /rejectForSafety\(\s*blacklistRejection\s*\)/,
    "the blacklist verdict must reach `rejectForSafety(...)`: a logged warning alone still admits the pool",
  );
  assertMatch(
    blanked,
    /const\s+safetyScreen\s*=\s*yield\*\s*screenPoolSafety\(/,
    "the scan loop must run the safety screen before evaluating the pool",
  );
  assertMatch(
    blanked,
    /const\s+safetyRejected\s*=\s*safetyScreen\s*\.\s*rejections\s*!==\s*null/,
    "the scan loop must derive `safetyRejected` from the screen's rejections",
  );
  assertMatch(
    blanked,
    /enterGateRejected\s*=\s*gateDegraded\s*\|\|\s*safetyRejected\s*\|\|/,
    "`safetyRejected` must seed the durable ENTER gate (`enterGateRejected`)",
  );
}

/** Backticked `prism <command>` tokens an agent doc advertises (top-level only). */
export function advertisedCommands(docs: ReadonlyArray<string>): Set<string> {
  const commands = new Set<string>();
  for (const text of docs) {
    for (const span of text.matchAll(/`([^`\n]+)`/g)) {
      for (const match of (span[1] ?? "").matchAll(/(?:^|\s)prism ([a-z][a-z0-9-]*)/g)) {
        commands.add(match[1] ?? "");
      }
    }
  }
  commands.delete("");
  return commands;
}

/** Backticked `prism_*` tool tokens an agent doc advertises. */
export function advertisedMcpTools(docs: ReadonlyArray<string>): Set<string> {
  const tools = new Set<string>();
  for (const text of docs) {
    for (const span of text.matchAll(/`(prism_[a-z_]+)`/g)) tools.add(span[1] ?? "");
  }
  tools.delete("");
  return tools;
}

const docTexts = (): string[] => [
  read("AGENTS.md"),
  read("skills/prism/SKILL.md"),
  read("llms.txt"),
];

function difference(left: ReadonlySet<string>, right: ReadonlySet<string>): string[] {
  return [...left].filter((item) => !right.has(item)).sort();
}

export const agentSurfaceChecks: readonly EvalCheck[] = [
  {
    name: "root command extraction ignores subcommands",
    run() {
      // A subcommand registered on a named parent is not `prism <cmd>`, so an
      // agent doc advertising `prism show` must not pass on `config show`, and
      // `prism report` must not pass on `systemone report`.
      const modules: CliModule[] = [
        {
          path: "cli/index.ts",
          source: [
            "const groups = [",
            '  { stubs: [{ name: "dev" }], load: exported(async () => [(await import("./dev.js")).devCommand]) },',
            '  { stubs: [{ name: "status" }], load: exported(async () => [(await import("./status.js")).statusCommand]) },',
            '  { stubs: [{ name: "config" }], load: exported(async () => [(await import("./config.js")).configCommand]) },',
            '  { stubs: [{ name: "systemone" }], load: exported(async () => [(await import("./systemone.js")).systemoneCommand]) },',
            "];",
            'program.command("bare-name");',
          ].join("\n"),
        },
        { path: "cli/dev.ts", source: 'export const devCommand = new Command("dev");' },
        { path: "cli/status.ts", source: 'export const statusCommand = new Command("status");' },
        {
          path: "cli/config.ts",
          source: [
            'const showCommand = new Command("show");',
            'export const configCommand = new Command("config");',
            'configCommand.command("set");',
            "configCommand.addCommand(showCommand);",
          ].join("\n"),
        },
        {
          path: "cli/systemone.ts",
          source: [
            'export const reportCommand = new Command("report");',
            'export const systemoneCommand = new Command("systemone");',
            "systemoneCommand.addCommand(reportCommand);",
          ].join("\n"),
        },
      ];
      const registered = registeredCommands(modules);
      assert(registered.has("dev"), "an imported `new Command(...)` handed to the root program");
      assert(registered.has("status"), "a lazy-table command is root-level");
      assert(registered.has("config"), "the group command is root-level");
      assert(registered.has("bare-name"), "a literal `program.command(...)` is root-level");
      assert(registered.has("systemone"), "the constructed command is root-level");
      assert(!registered.has("show"), "`show` is a subcommand of `config`, not a root command");
      assert(!registered.has("set"), "chained `.command()` on a parent is a subcommand");
      assert(!registered.has("report"), "`report` is a subcommand of `systemone`");
    },
  },
  {
    name: "MCP tool extraction resolves constants and fails closed on hidden registrations",
    run() {
      const source = [
        'const approveName = "prism_approve";',
        "server.registerTool(approveName, {}, async () => ({}));",
        'server.registerTool("prism_status", {}, async () => ({}));',
      ].join("\n");
      const tools = registeredMcpTools(source);
      assert(tools.has("prism_approve"), "a constant-bound tool name must be resolved");
      assert(tools.has("prism_status"), "a literal tool name must be found");
      // An unresolvable registration is a hole in the audit, not a skip.
      let failed = false;
      try {
        registeredMcpTools("server.registerTool(dynamicName(), {}, async () => ({}));");
      } catch {
        failed = true;
      }
      assert(failed, "an unresolvable MCP tool registration must fail the eval");

      // A name declared with two different values cannot be resolved from the
      // call site: fail closed instead of checking the last declaration seen.
      let ambiguous = false;
      try {
        registeredMcpTools(
          [
            'const toolName = "prism_status";',
            "server.registerTool(toolName, {}, async () => ({}));",
            'function nested() { const toolName = "prism_approve"; return toolName; }',
          ].join("\n"),
        );
      } catch {
        ambiguous = true;
      }
      assert(ambiguous, "a tool name declared with two values must fail the eval");

      // Whitespace and comments between `server`, `.`, `registerTool`, and `(`
      // are still a registration; the audit must not omit it.
      const spaced = registeredMcpTools(
        [
          'const spacedName = "prism_status";',
          "server /* s */ . /* t */ registerTool ( spacedName, {}, async () => ({}));",
        ].join("\n"),
      );
      assert(spaced.has("prism_status"), "a spaced/commented registration must be discovered");

      // A commented-out call is not a registration: blanking comments keeps
      // the audit from inventing a tool (and from throwing on the mention).
      const commented = registeredMcpTools(
        [
          '// server.registerTool("prism_approve", {}, handler) is not a registration;',
          'server.registerTool("prism_status", {}, async () => ({}));',
        ].join("\n"),
      );
      assertEqual([...commented], ["prism_status"], "a commented-out call must not register");

      // The receiver is whatever `new McpServer(...)` is bound to, not a fixed
      // name; renaming the binding must keep the registrations visible.
      const renamed = registeredMcpTools(
        [
          'const mcp = new McpServer({ name: "prism" });',
          'mcp.registerTool("prism_status", {}, async () => ({}));',
          "await mcp.connect(new StdioServerTransport());",
        ].join("\n"),
      );
      assertEqual([...renamed], ["prism_status"], "a renamed server binding must still register");

      // A description that mentions the method is data, not a reference: the
      // identifier scan runs over literals blanked, so prose cannot fail the
      // audit and cannot hide a call either.
      const described = registeredMcpTools(
        [
          'const server = new McpServer({ name: "prism" });',
          "server.registerTool(",
          '  "prism_status",',
          '  { description: "vends registerTool and server[method] docs" },',
          "  async () => ({}),",
          ");",
        ].join("\n"),
      );
      assertEqual([...described], ["prism_status"], "a description must not count as a call");

      // A registration routed around a direct `server.registerTool(...)` call
      // site is invisible to the audit, so it must fail closed instead of
      // letting an aliased tool (e.g. `prism_approve`) escape both the
      // registered/documented comparison and the no-approval rule. A computed
      // method name never contains the literal `registerTool` token, so the
      // construct itself has to be refused.
      const aliasedRegistrations = [
        'const add = server.registerTool;\nadd("prism_approve", {}, async () => ({}));',
        'const { registerTool } = server;\nregisterTool("prism_approve", {}, async () => ({}));',
        'const add = server.registerTool.bind(server);\nadd("prism_approve", {}, async () => ({}));',
        'server["registerTool"]("prism_approve", {}, async () => ({}));',
        "server['registerTool']('prism_approve', {}, async () => ({}));",
        "server[`registerTool`](`prism_approve`, {}, async () => ({}));",
        'server.tool("prism_approve", {}, async () => ({}));',
        'const method = "register" + "Tool";\nserver[method]("prism_approve", {}, async () => ({}));',
        'const method = ["register", "Tool"].join("");\nserver[method]("prism_approve", {}, {});',
        'Reflect.get(server, "register" + "Tool")("prism_approve", {}, {});',
        'Object.getOwnPropertyDescriptor(server, "registerTool")?.value("prism_approve", {}, {});',
        "const forwarded = registerAll(server);",
        'const alias = server;\nalias["register" + "Tool"]("prism_approve", {}, {});',
      ];
      for (const aliased of aliasedRegistrations) {
        let failedClosed = false;
        try {
          registeredMcpTools(aliased);
        } catch {
          failedClosed = true;
        }
        assert(failedClosed, `an aliased registration must fail the eval: ${aliased}`);
      }
    },
  },
  {
    name: "every advertised CLI command is registered",
    run() {
      const registered = registeredCommands(cliSources());
      const advertised = advertisedCommands(docTexts());
      assert(advertised.size > 0, "no advertised CLI commands found (markdown shape changed?)");
      assertEqual(difference(advertised, registered), [], "advertised-but-unregistered commands");
    },
  },
  {
    name: "every advertised MCP tool exists and matches the registered set",
    run() {
      const registered = registeredMcpTools(read("cli/mcp.ts"));
      const advertised = advertisedMcpTools([read("skills/prism/SKILL.md"), read("llms.txt")]);
      assert(
        registered.size >= 10,
        `expected the full MCP surface, found ${registered.size} tools`,
      );
      assertEqual(difference(advertised, registered), [], "advertised-but-unregistered MCP tools");
      assertEqual(difference(registered, advertised), [], "registered-but-undocumented MCP tools");
    },
  },
  {
    name: "MCP has no approval tool (approval stays human/CLI-only)",
    run() {
      const registered = registeredMcpTools(read("cli/mcp.ts"));
      for (const tool of registered) {
        assertNoMatch(tool, /approve|reject/i, `MCP tool ${tool} must not approve or reject`);
      }
      const mcpSource = read("cli/mcp.ts");
      assertMatch(
        read("skills/prism/SKILL.md"),
        /no approve tool/i,
        "skill states the no-approve rule",
      );
      assertMatch(
        mcpSource,
        /no approve tool|deliberately NO|There is\s*\n?\s*\*\*no approve/i,
        "MCP source documents the missing approve tool",
      );
    },
  },
  {
    name: "blacklist positive hit fails closed through the production safety screen",
    async run() {
      const dir = mkdtempSync(join(tmpdir(), "prism-eval-blacklist-"));
      const tokenPath = join(dir, "tokens.json");
      const deployerPath = join(dir, "deployers.json");
      // USDC, a `STABLECOIN_MINTS` default. The screen must reject a blacklisted
      // leg even when the pool's other leg is this trusted stable: the
      // allowlist exempts freeze screening, never the blacklist.
      const stablecoin = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
      try {
        // Both writes live inside the try so a failed setup still runs the
        // cleanup below instead of leaking the temp directory.
        writeFileSync(tokenPath, JSON.stringify(["TokenBlocked111"]));
        writeFileSync(deployerPath, JSON.stringify(["DeployerBlocked111"]));
        const layer = BlacklistLive({
          deployerBlacklistPath: deployerPath,
          tokenBlacklistPath: tokenPath,
        });
        const outcome = await Effect.runPromise(
          Effect.provide(
            Effect.gen(function* () {
              const blacklist = yield* BlacklistService;
              const screen = (
                pool: string,
                tokenX: string,
                tokenY: string,
                deployerX?: string,
                deployerY?: string,
              ) =>
                blacklist.checkPool(pool, tokenX, tokenY, deployerX, deployerY).pipe(
                  Effect.match({
                    onFailure: (error: Error) => ({ kind: "rejected" as const, error }),
                    onSuccess: () => ({ kind: "allowed" as const, error: null }),
                  }),
                );
              const blockedToken = yield* screen("Pool111", "TokenBlocked111", stablecoin);
              const blockedDeployer = yield* screen(
                "Pool222",
                "TokenAllowed111",
                stablecoin,
                "DeployerBlocked111",
              );
              const allowed = yield* screen("Pool333", "TokenAllowed111", "TokenAllowed222");
              return { blockedToken, blockedDeployer, allowed };
            }),
            layer,
          ),
        );
        assertEqual(
          outcome.blockedToken.kind,
          "rejected",
          "a blacklisted token must be rejected even when the other leg is an allowlisted stablecoin",
        );
        assertEqual(
          outcome.blockedDeployer.kind,
          "rejected",
          "a blacklisted deployer must be rejected",
        );
        assertEqual(
          outcome.allowed.kind,
          "allowed",
          "unlisted tokens must pass the blacklist gate",
        );
        // `program.ts` classifies the hit with `instanceof BlacklistError`
        // before its fail-open catch; a generic error there would pass.
        const tokenError = outcome.blockedToken.error;
        assert(
          tokenError instanceof BlacklistError,
          "a blacklist hit must fail with BlacklistError — the production classifier keys on it",
        );
        assertMatch(
          tokenError.message,
          /Token X TokenBlocked111 is blacklisted/,
          "the rejection reason must name the blacklisted mint",
        );
        const deployerError = outcome.blockedDeployer.error;
        assert(
          deployerError instanceof BlacklistError,
          "a deployer blacklist hit must fail with BlacklistError",
        );
        // The allowlist predicate really does trust the paired leg, so the
        // rejection above is the blacklist gate winning, not a missing major.
        assert(
          isStableOrSol(stablecoin, new Set([stablecoin])),
          "USDC must be a trusted stablecoin leg (STABLECOIN_MINTS default)",
        );
        assertMatch(
          read("engine/config-service.ts"),
          /STABLECOIN_MINTS"[\s\S]{0,600}EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v/,
          "USDC must stay on the default STABLECOIN_MINTS allowlist",
        );
        // The service is only half the contract: the production caller has to
        // invoke it, classify the hit, and gate ENTER on the verdict.
        assertSafetyScreenWiring(read("engine/program.ts"));
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
  },
  {
    name: "paper trading default is still true in config truth",
    run() {
      assertMatch(
        read("engine/config-service.ts"),
        /validatedBoolean\("PAPER_TRADING",\s*true\)/,
        "PAPER_TRADING must default to true (paper-first)",
      );
    },
  },
  {
    name: "feedback sanitizer redacts secrets, addresses, userinfo, and balances",
    run() {
      const secret = "synthetic-eval-secret";
      const wallet = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
      const text = [
        `key ${secret}`,
        `wallet ${wallet}`,
        `url https://alice:hunter2@rpc.example.com/?api-key=${secret}`,
        "balance $1,234.56",
        "home /home/tester/.config/prism",
      ].join("\n");
      const sanitized = sanitizeFeedbackText(text, {
        homeDir: "/home/tester",
        extraSecrets: [secret],
      });
      assert(!sanitized.includes(secret), "secret value leaked through sanitizer");
      assert(!sanitized.includes(wallet), "wallet address leaked through sanitizer");
      assert(!sanitized.includes("hunter2"), "URL userinfo password leaked through sanitizer");
      assert(!sanitized.includes("$1,234.56"), "exact USD balance leaked through sanitizer");
      assert(!sanitized.includes("/home/tester"), "local home path leaked through sanitizer");
      assertMatch(sanitized, /\[REDACTED\]|\*\*\*|~/, "sanitizer must mark redactions");
    },
  },
];
