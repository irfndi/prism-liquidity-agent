/**
 * Agent surface contract evals: the documented CLI/MCP/safety promises must
 * match the shipped code and deterministic fixtures.
 *
 * The failure modes this suite exists for:
 *   - a documented MCP tool or CLI command that silently disappeared (the
 *     harness then calls a dead surface)
 *   - an approve tool slipping into MCP (self-approval loop)
 *   - a blacklisted token being admitted (fail-open safety regression)
 *   - secrets/wallet addresses/balances leaking through the feedback path
 *   - the paper-only default quietly flipping
 *
 * Zero network access; the only filesystem writes are a temporary blacklist
 * fixture removed in the same check.
 */
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Effect } from "effect";
import { BlacklistLive } from "../engine/blacklist-service.js";
import { sanitizeFeedbackText } from "../engine/github-feedback.js";
import { BlacklistService } from "../engine/services.js";
import { type EvalCheck, assert, assertEqual, assertMatch, assertNoMatch } from "./lib/harness.js";

// `fileURLToPath` decodes percent-escapes (a checkout under a path with spaces
// arrives as `%20` from `.pathname`, and every directory read then misses).
const ROOT = fileURLToPath(new URL("..", import.meta.url));

function read(relativePath: string): string {
  return readFileSync(join(ROOT, relativePath), "utf8");
}

function cliSources(): string[] {
  const dir = join(ROOT, "cli");
  return readdirSync(dir)
    .filter((name) => name.endsWith(".ts") && !name.endsWith(".test.ts"))
    .map((name) => readFileSync(join(dir, name), "utf8"));
}

/**
 * Every command the CLI registers at the ROOT (`prism <cmd>`), derived from
 * root-level registrations only:
 *
 *   - `program.command("name ...")` — registrars that receive the root program
 *   - `export const nameCommand = new Command("name")` — the module convention
 *     for a root command added with `program.addCommand(...)`
 *   - `tokens: [...]` — the lazy-dispatch group table in `cli/index.ts`
 *
 * Subcommands are deliberately excluded. `config show`, `wallet show`,
 * `telemetry status`, and friends are registered on a named parent command
 * (`configCommand.addCommand(showCommand)`, `const showCommand = new Command(…)`),
 * so an agent doc advertising `prism show` must fail this check instead of
 * passing on `config`'s child registration.
 */
export function registeredCommands(sources: ReadonlyArray<string>): Set<string> {
  const commands = new Set<string>();
  for (const source of sources) {
    for (const match of source.matchAll(/\bprogram\s*\.command\(\s*"([a-z][a-z0-9-]*)/g)) {
      commands.add(match[1] ?? "");
    }
    for (const match of source.matchAll(
      /export\s+const\s+[A-Za-z_$][\w$]*Command\s*=\s*new Command\(\s*"([a-z][a-z0-9-]*)"\)/g,
    )) {
      commands.add(match[1] ?? "");
    }
    for (const match of source.matchAll(/tokens:\s*\[([^\]]*)\]/g)) {
      for (const token of (match[1] ?? "").matchAll(/"([a-z][a-z0-9-]*)"/g)) {
        commands.add(token[1] ?? "");
      }
    }
  }
  commands.delete("");
  return commands;
}

/** Whitespace or comments between a call's syntax tokens. */
const TOKEN_GAP = String.raw`(?:\s|/\*[\s\S]*?\*/|//[^\n]*(?:\n|$))*`;

/** `server.registerTool(<first argument>`, across whitespace and comments. */
const MCP_TOOL_REGISTRATION = new RegExp(
  `\\bserver${TOKEN_GAP}\\.${TOKEN_GAP}registerTool${TOKEN_GAP}\\(${TOKEN_GAP}([^,\\n]+)`,
  "g",
);

/** Every `registerTool` mention, whether or not it is a direct call site. */
const REGISTER_TOOL_REFERENCE = /\bregisterTool\b/g;

/** The SDK's `server.tool(...)` registration alias (dot or bracket access). */
const SERVER_TOOL_ALIAS = /\bserver\s*\.\s*tool\s*\(|\bserver\s*\[\s*["'`]tool["'`]\s*\]\s*\(/g;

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
 * `server.registerTool.bind(server)`, `const { registerTool } = server`, and
 * `server["registerTool"](...)` (also `['registerTool']` / `` [`registerTool`] ``)
 * all register a tool without the literal receiver this audit looks for. Such
 * a tool — say a self-approval path — would escape both the
 * registered/documented set comparison and the no-approval rule, so any
 * unrecognized reference fails the eval closed. `server.tool(...)` is the
 * SDK's older registration alias and is refused for the same reason.
 */
function failOnUnrecognizedRegistrations(
  source: string,
  directCallNames: ReadonlySet<number>,
): void {
  for (const match of source.matchAll(REGISTER_TOOL_REFERENCE)) {
    const index = match.index ?? 0;
    if (directCallNames.has(index)) continue;
    throw new Error(
      `unrecognized MCP tool registration (${locate(source, index)}): "registerTool" ` +
        "must be invoked directly as `server.registerTool(name, config, handler)`; an " +
        "aliased, bound, destructured, or bracket reference would slip past the surface " +
        "audit, so the eval fails closed",
    );
  }
  const alias = source.search(SERVER_TOOL_ALIAS);
  if (alias !== -1) {
    throw new Error(
      `unrecognized MCP tool registration (${locate(source, alias)}): ` +
        "`server.tool(...)` is an alias this audit cannot resolve; register with " +
        "`server.registerTool(name, config, handler)`",
    );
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
 * or the `server.tool(...)` alias — also fails closed (see
 * `failOnUnrecognizedRegistrations`): the audit can only reason about call
 * sites it can see.
 */
export function registeredMcpTools(source: string): Set<string> {
  const code = withoutComments(source);
  const constants = toolConstants(code);
  const tools = new Set<string>();
  const directCallNames = new Set<number>();
  for (const match of code.matchAll(MCP_TOOL_REGISTRATION)) {
    tools.add(resolveToolName((match[1] ?? "").trim(), constants));
    directCallNames.add((match.index ?? 0) + match[0].indexOf("registerTool"));
  }
  failOnUnrecognizedRegistrations(code, directCallNames);
  return tools;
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
      // agent doc advertising `prism show` must not pass on `config show`.
      const sources = [
        'program.command("dev");',
        'const showCommand = new Command("show");',
        'configCommand.addCommand(showCommand).command("set");',
        'export const statusCommand = new Command("status");',
        'const groups = [{ tokens: ["config", "status"] }];',
      ];
      const registered = registeredCommands(sources);
      assert(registered.has("dev"), "a `program.command(...)` registration is root-level");
      assert(registered.has("status"), "an exported `new Command(...)` is a root command");
      assert(registered.has("config"), "group tokens are root commands");
      assert(!registered.has("show"), "`show` is a subcommand of `config`, not a root command");
      assert(!registered.has("set"), "chained `.command()` on a parent is a subcommand");
    },
  },
  {
    name: "MCP tool extraction resolves constants and fails closed on the unknown",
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

      // A registration routed around a direct `server.registerTool(...)` call
      // site is invisible to the audit, so it must fail closed instead of
      // letting an aliased tool (e.g. `prism_approve`) escape both the
      // registered/documented comparison and the no-approval rule.
      const aliasedRegistrations = [
        'const add = server.registerTool;\nadd("prism_approve", {}, async () => ({}));',
        'const { registerTool } = server;\nregisterTool("prism_approve", {}, async () => ({}));',
        'const add = server.registerTool.bind(server);\nadd("prism_approve", {}, async () => ({}));',
        'server["registerTool"]("prism_approve", {}, async () => ({}));',
        "server['registerTool']('prism_approve', {}, async () => ({}));",
        "server[`registerTool`](`prism_approve`, {}, async () => ({}));",
        'server.tool("prism_approve", {}, async () => ({}));',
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
    name: "blacklist positive hit fails closed (deterministic fixture)",
    async run() {
      const dir = mkdtempSync(join(tmpdir(), "prism-eval-blacklist-"));
      const tokenPath = join(dir, "tokens.json");
      const deployerPath = join(dir, "deployers.json");
      try {
        // Both writes live inside the try so a failed setup still runs the
        // cleanup below instead of leaking the temp directory.
        writeFileSync(tokenPath, JSON.stringify(["TokenBlocked111"]));
        writeFileSync(deployerPath, JSON.stringify([]));
        const layer = BlacklistLive({
          deployerBlacklistPath: deployerPath,
          tokenBlacklistPath: tokenPath,
        });
        const outcome = await Effect.runPromise(
          Effect.provide(
            Effect.gen(function* () {
              const blacklist = yield* BlacklistService;
              const blocked = yield* blacklist
                .checkPool("Pool111", "TokenBlocked111", "TokenAllowed111")
                .pipe(
                  Effect.match({
                    onFailure: () => "rejected" as const,
                    onSuccess: () => "allowed" as const,
                  }),
                );
              const allowed = yield* blacklist
                .checkPool("Pool222", "TokenAllowed111", "TokenAllowed222")
                .pipe(
                  Effect.match({
                    onFailure: () => "rejected" as const,
                    onSuccess: () => "allowed" as const,
                  }),
                );
              return { blocked, allowed };
            }),
            layer,
          ),
        );
        assertEqual(outcome.blocked, "rejected", "blacklisted token must be rejected");
        assertEqual(outcome.allowed, "allowed", "unlisted tokens must pass the blacklist gate");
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
