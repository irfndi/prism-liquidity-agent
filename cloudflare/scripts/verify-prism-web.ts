#!/usr/bin/env bun
/**
 * Post-deploy verification for the public prism web worker (cloudflare/workers/web).
 *
 * Zero dependencies beyond the runtime: built-in fetch + WebCrypto + TextDecoder.
 * Verifies the public install/quickstart assets (HTTP 200, exact SHA-256 parity
 * with the `main` branch source, strict UTF-8, required headers), HEAD support,
 * and the negative paths (404 for an unknown route, 405 + Allow for a POST).
 *
 * Exit codes: 0 = all checks pass, 1 = a check failed, 2 = usage/argument error.
 *
 * Usage:
 *   bun run scripts/verify-prism-web.ts
 *   bun run scripts/verify-prism-web.ts --base https://prism.irfndi.workers.dev
 *   bun run scripts/verify-prism-web.ts --json
 */

export const DEFAULT_BASE_URL = "https://prism.irfndi.workers.dev";
export const DEFAULT_UPSTREAM_BASE =
  "https://raw.githubusercontent.com/irfndi/prism-liquidity-agent/main";
export const EXPECTED_CACHE_CONTROL = "public, max-age=300";

const REQUEST_TIMEOUT_MS = 10_000;

export interface VerifyCheck {
  readonly id: string;
  readonly name: string;
  readonly ok: boolean;
  readonly detail: string;
}

export interface VerifyReport {
  readonly ok: boolean;
  readonly baseUrl: string;
  readonly checks: readonly VerifyCheck[];
}

export interface VerifyOptions {
  readonly baseUrl?: string;
  readonly upstreamBase?: string;
  readonly installSha256?: string;
  readonly startSha256?: string;
  readonly fetchImpl?: typeof fetch;
  readonly timeoutMs?: number;
}

interface HttpResult {
  readonly status: number;
  readonly headers: Headers;
  readonly bytes: Uint8Array;
}

interface AssetSpec {
  readonly slug: string;
  readonly path: string;
  readonly upstreamPath: string;
  readonly contentType: string;
  readonly requireShebang: boolean;
}

const ASSETS: readonly AssetSpec[] = [
  {
    slug: "install",
    path: "/install.sh",
    upstreamPath: "/scripts/install.sh",
    contentType: "text/plain; charset=utf-8",
    requireShebang: true,
  },
  {
    slug: "start",
    path: "/START.md",
    upstreamPath: "/START.md",
    contentType: "text/markdown; charset=utf-8",
    requireShebang: false,
  },
];

const SECURITY_HEADER_EXPECTATIONS: readonly (readonly [string, string, string])[] = [
  ["X-Content-Type-Options", "nosniff", "x-content-type-options"],
  ["Referrer-Policy", "strict-origin-when-cross-origin", "referrer-policy"],
  ["X-Frame-Options", "DENY", "x-frame-options"],
];

const CSP_REQUIRED_DIRECTIVES = ["default-src 'none'", "frame-ancestors 'none'", "base-uri 'none'"];

function check(id: string, name: string, ok: boolean, detail: string): VerifyCheck {
  return { id, name, ok, detail };
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export function decodeUtf8Strict(bytes: Uint8Array): string | null {
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return null;
  }
}

export async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const buffer = bytes.buffer.slice(
    bytes.byteOffset,
    bytes.byteOffset + bytes.byteLength,
  ) as ArrayBuffer;
  const digest = await crypto.subtle.digest("SHA-256", buffer);
  return Array.from(new Uint8Array(digest))
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");
}

async function requestBytes(
  fetchImpl: typeof fetch,
  url: string,
  init: RequestInit,
  timeoutMs: number,
): Promise<HttpResult> {
  const response = await fetchImpl(url, { ...init, signal: AbortSignal.timeout(timeoutMs) });
  const bytes = new Uint8Array(await response.arrayBuffer());
  return { status: response.status, headers: response.headers, bytes };
}

async function expectedSha256(
  fetchImpl: typeof fetch,
  url: string,
  timeoutMs: number,
): Promise<{ sha256: string | null; detail: string }> {
  try {
    const result = await requestBytes(
      fetchImpl,
      url,
      { method: "GET", redirect: "follow" },
      timeoutMs,
    );
    if (result.status !== 200) {
      return { sha256: null, detail: `upstream ${url} returned ${result.status}` };
    }
    return { sha256: await sha256Hex(result.bytes), detail: url };
  } catch (err) {
    return { sha256: null, detail: `upstream ${url} fetch failed: ${errorMessage(err)}` };
  }
}

function verifyCommonHeaders(checks: VerifyCheck[], spec: AssetSpec, headers: Headers): void {
  const actualContentType = headers.get("Content-Type") ?? "";
  checks.push(
    check(
      `${spec.slug}.header.content-type`,
      `${spec.path} Content-Type`,
      actualContentType.toLowerCase() === spec.contentType.toLowerCase(),
      `actual=${JSON.stringify(actualContentType)} expected=${JSON.stringify(spec.contentType)}`,
    ),
  );
  for (const [name, expected, idSuffix] of SECURITY_HEADER_EXPECTATIONS) {
    const actual = headers.get(name) ?? "";
    checks.push(
      check(
        `${spec.slug}.header.${idSuffix}`,
        `${spec.path} ${name}`,
        actual === expected,
        `actual=${JSON.stringify(actual)} expected=${JSON.stringify(expected)}`,
      ),
    );
  }
  const csp = headers.get("Content-Security-Policy") ?? "";
  const missingDirectives = CSP_REQUIRED_DIRECTIVES.filter((directive) => !csp.includes(directive));
  checks.push(
    check(
      `${spec.slug}.header.csp`,
      `${spec.path} Content-Security-Policy`,
      missingDirectives.length === 0,
      missingDirectives.length === 0 ? csp : `missing=${missingDirectives.join(", ")}`,
    ),
  );
}

async function verifyAsset(
  spec: AssetSpec,
  options: {
    readonly fetchImpl: typeof fetch;
    readonly baseUrl: string;
    readonly upstreamBase: string;
    readonly timeoutMs: number;
    readonly sha256Override: string | undefined;
    readonly checks: VerifyCheck[];
  },
): Promise<void> {
  const { fetchImpl, baseUrl, upstreamBase, timeoutMs, checks } = options;
  const label = `GET ${spec.path}`;
  const url = `${baseUrl}${spec.path}`;

  let expected = options.sha256Override?.toLowerCase() ?? null;
  if (expected === null) {
    const upstream = await expectedSha256(
      fetchImpl,
      `${upstreamBase}${spec.upstreamPath}`,
      timeoutMs,
    );
    expected = upstream.sha256;
    if (expected === null) {
      checks.push(
        check(
          `${spec.slug}.expected-sha256`,
          `${spec.path} expected SHA-256`,
          false,
          upstream.detail,
        ),
      );
    }
  }

  let result: HttpResult;
  try {
    result = await requestBytes(fetchImpl, url, { method: "GET", redirect: "follow" }, timeoutMs);
  } catch (err) {
    checks.push(check(`${spec.slug}.status`, label, false, `request failed: ${errorMessage(err)}`));
    return;
  }

  checks.push(
    check(
      `${spec.slug}.status`,
      `${label} status`,
      result.status === 200,
      `status=${result.status} expected=200`,
    ),
  );
  verifyCommonHeaders(checks, spec, result.headers);
  const cacheControl = result.headers.get("Cache-Control") ?? "";
  checks.push(
    check(
      `${spec.slug}.header.cache-control`,
      `${spec.path} Cache-Control`,
      cacheControl === EXPECTED_CACHE_CONTROL,
      `actual=${JSON.stringify(cacheControl)} expected=${JSON.stringify(EXPECTED_CACHE_CONTROL)}`,
    ),
  );

  const text = decodeUtf8Strict(result.bytes);
  checks.push(
    check(
      `${spec.slug}.utf8`,
      `${spec.path} strict UTF-8`,
      text !== null,
      text === null ? "body is not valid UTF-8" : `${result.bytes.length} bytes`,
    ),
  );
  if (text !== null) {
    checks.push(
      check(
        `${spec.slug}.non-empty`,
        `${spec.path} non-empty`,
        text.trim().length > 0,
        `${text.length} chars`,
      ),
    );
    if (spec.requireShebang) {
      checks.push(
        check(
          `${spec.slug}.shebang`,
          `${spec.path} shebang`,
          text.startsWith("#!/"),
          text.startsWith("#!/")
            ? text.slice(0, text.indexOf("\n") === -1 ? undefined : text.indexOf("\n"))
            : "missing #!/ prefix",
        ),
      );
    }
  }

  const actualSha = await sha256Hex(result.bytes);
  if (expected === null) {
    checks.push(
      check(
        `${spec.slug}.sha256`,
        `${spec.path} SHA-256`,
        false,
        `actual=${actualSha} expected=unavailable`,
      ),
    );
  } else {
    checks.push(
      check(
        `${spec.slug}.sha256`,
        `${spec.path} SHA-256 matches main`,
        actualSha === expected,
        `actual=${actualSha} expected=${expected}`,
      ),
    );
  }

  const headLabel = `HEAD ${spec.path}`;
  try {
    const head = await requestBytes(
      fetchImpl,
      url,
      { method: "HEAD", redirect: "follow" },
      timeoutMs,
    );
    checks.push(
      check(
        `${spec.slug}.head-status`,
        `${headLabel} status`,
        head.status === 200,
        `status=${head.status} expected=200`,
      ),
    );
    checks.push(
      check(
        `${spec.slug}.head-empty`,
        `${headLabel} empty body`,
        head.bytes.length === 0,
        `${head.bytes.length} bytes`,
      ),
    );
  } catch (err) {
    checks.push(
      check(`${spec.slug}.head-status`, headLabel, false, `request failed: ${errorMessage(err)}`),
    );
  }
}

async function verifyNegativePaths(options: {
  readonly fetchImpl: typeof fetch;
  readonly baseUrl: string;
  readonly timeoutMs: number;
  readonly checks: VerifyCheck[];
}): Promise<void> {
  const { fetchImpl, baseUrl, timeoutMs, checks } = options;
  const missingPath = "/__prism_verify_missing__";
  try {
    const notFound = await requestBytes(
      fetchImpl,
      `${baseUrl}${missingPath}`,
      { method: "GET" },
      timeoutMs,
    );
    checks.push(
      check(
        "negative.unknown-404",
        `GET ${missingPath} 404`,
        notFound.status === 404,
        `status=${notFound.status} expected=404`,
      ),
    );
    checks.push(
      check(
        "negative.unknown-nosniff",
        `GET ${missingPath} nosniff`,
        notFound.headers.get("X-Content-Type-Options") === "nosniff",
        `X-Content-Type-Options=${JSON.stringify(notFound.headers.get("X-Content-Type-Options") ?? "")}`,
      ),
    );
  } catch (err) {
    checks.push(
      check(
        "negative.unknown-404",
        `GET ${missingPath} 404`,
        false,
        `request failed: ${errorMessage(err)}`,
      ),
    );
  }

  for (const spec of ASSETS) {
    try {
      const response = await requestBytes(
        fetchImpl,
        `${baseUrl}${spec.path}`,
        { method: "POST" },
        timeoutMs,
      );
      checks.push(
        check(
          `negative.post-${spec.slug}-405`,
          `POST ${spec.path} 405`,
          response.status === 405,
          `status=${response.status} expected=405`,
        ),
      );
      const allow = response.headers.get("Allow") ?? "";
      checks.push(
        check(
          `negative.post-${spec.slug}-allow`,
          `POST ${spec.path} Allow`,
          allow === "GET, HEAD",
          `actual=${JSON.stringify(allow)}`,
        ),
      );
      checks.push(
        check(
          `negative.post-${spec.slug}-cache-control`,
          `POST ${spec.path} no-store`,
          response.headers.get("Cache-Control") === "no-store",
          `Cache-Control=${JSON.stringify(response.headers.get("Cache-Control") ?? "")}`,
        ),
      );
      checks.push(
        check(
          `negative.post-${spec.slug}-nosniff`,
          `POST ${spec.path} nosniff`,
          response.headers.get("X-Content-Type-Options") === "nosniff",
          `X-Content-Type-Options=${JSON.stringify(response.headers.get("X-Content-Type-Options") ?? "")}`,
        ),
      );
    } catch (err) {
      checks.push(
        check(
          `negative.post-${spec.slug}-405`,
          `POST ${spec.path} 405`,
          false,
          `request failed: ${errorMessage(err)}`,
        ),
      );
    }
  }
}

export async function verifyPrismWeb(options: VerifyOptions = {}): Promise<VerifyReport> {
  const baseUrl = (options.baseUrl ?? DEFAULT_BASE_URL).replace(/\/+$/, "");
  const upstreamBase = (options.upstreamBase ?? DEFAULT_UPSTREAM_BASE).replace(/\/+$/, "");
  const fetchImpl = options.fetchImpl ?? fetch;
  const timeoutMs = options.timeoutMs ?? REQUEST_TIMEOUT_MS;
  const checks: VerifyCheck[] = [];

  for (const spec of ASSETS) {
    const sha256Override = spec.slug === "install" ? options.installSha256 : options.startSha256;
    await verifyAsset(spec, {
      fetchImpl,
      baseUrl,
      upstreamBase,
      timeoutMs,
      sha256Override,
      checks,
    });
  }
  await verifyNegativePaths({ fetchImpl, baseUrl, timeoutMs, checks });

  return { ok: checks.every((entry) => entry.ok), baseUrl, checks };
}

export interface CliOptions extends VerifyOptions {
  readonly json: boolean;
  readonly help: boolean;
}

function requireValue(argv: readonly string[], index: number, flag: string): string {
  const value = argv[index];
  if (value === undefined || value.startsWith("--")) {
    throw new Error(`${flag} requires a value`);
  }
  return value;
}

function parseHttpUrl(value: string, flag: string): string {
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    throw new Error(`${flag} must be a valid URL`);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(`${flag} must use http or https`);
  }
  return value;
}

function parseShaPin(value: string, flag: string): string {
  const normalized = value.toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(normalized)) {
    throw new Error(`${flag} must be a 64-character hex SHA-256`);
  }
  return normalized;
}

export function parseArgs(argv: readonly string[]): CliOptions {
  let baseUrl: string | undefined;
  let upstreamBase: string | undefined;
  let installSha256: string | undefined;
  let startSha256: string | undefined;
  let json = false;
  let help = false;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    switch (arg) {
      case "--base":
        baseUrl = parseHttpUrl(requireValue(argv, i + 1, arg), arg);
        i += 1;
        break;
      case "--upstream":
        upstreamBase = parseHttpUrl(requireValue(argv, i + 1, arg), arg);
        i += 1;
        break;
      case "--install-sha256":
        installSha256 = parseShaPin(requireValue(argv, i + 1, arg), arg);
        i += 1;
        break;
      case "--start-sha256":
        startSha256 = parseShaPin(requireValue(argv, i + 1, arg), arg);
        i += 1;
        break;
      case "--json":
        json = true;
        break;
      case "--help":
      case "-h":
        help = true;
        break;
      default:
        throw new Error(`unknown argument: ${String(arg)}`);
    }
  }

  return { baseUrl, upstreamBase, installSha256, startSha256, json, help };
}

function usage(): string {
  return [
    "Usage: bun run scripts/verify-prism-web.ts [options]",
    "",
    "Options:",
    `  --base <url>            Worker base URL (default ${DEFAULT_BASE_URL})`,
    `  --upstream <url>        Raw main base URL (default ${DEFAULT_UPSTREAM_BASE})`,
    "  --install-sha256 <hex>  Pin the expected /install.sh SHA-256 instead of fetching main",
    "  --start-sha256 <hex>    Pin the expected /START.md SHA-256 instead of fetching main",
    "  --json                  Print the machine-readable report",
    "  -h, --help              Show this help",
  ].join("\n");
}

function printHuman(report: VerifyReport): void {
  for (const entry of report.checks) {
    console.log(`${entry.ok ? "PASS" : "FAIL"} ${entry.name} (${entry.detail})`);
  }
  const failed = report.checks.filter((entry) => !entry.ok).length;
  console.log(
    report.ok
      ? `\nPASS prism web verification (${report.checks.length} checks) at ${report.baseUrl}`
      : `\nFAIL prism web verification (${failed}/${report.checks.length} checks failed) at ${report.baseUrl}`,
  );
}

const isDirectRun =
  typeof process !== "undefined" &&
  Array.isArray(process.argv) &&
  process.argv.some((arg) => typeof arg === "string" && arg.endsWith("verify-prism-web.ts"));

if (isDirectRun) {
  try {
    const cli = parseArgs(process.argv.slice(2));
    if (cli.help) {
      console.log(usage());
    } else {
      const report = await verifyPrismWeb(cli);
      if (cli.json) console.log(JSON.stringify(report, null, 2));
      else printHuman(report);
      if (!report.ok) process.exitCode = 1;
    }
  } catch (err) {
    console.error(errorMessage(err));
    console.error(usage());
    process.exitCode = 2;
  }
}
