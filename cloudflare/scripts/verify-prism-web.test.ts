import { describe, expect, it } from "vitest";
import {
  EXPECTED_CACHE_CONTROL,
  decodeUtf8Strict,
  parseArgs,
  sha256Hex,
  verifyPrismWeb,
} from "./verify-prism-web";

const BASE = "https://prism.test";
const UPSTREAM = "https://raw.test";

const installBody = "#!/usr/bin/env bash\nset -euo pipefail\necho install\n";
const startBody = "# Prism quickstart\n\nRun `prism dev`.\n";

const assetSecurityHeaders = {
  "Content-Type": "text/plain; charset=utf-8",
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "strict-origin-when-cross-origin",
  "X-Frame-Options": "DENY",
  "Content-Security-Policy": "default-src 'none'; frame-ancestors 'none'; base-uri 'none'",
  "Cache-Control": EXPECTED_CACHE_CONTROL,
};

function installResponse(
  body: string | Uint8Array = installBody,
  headers: Record<string, string> = {},
): Response {
  return new Response(typeof body === "string" ? body : new Uint8Array(body), {
    status: 200,
    headers: { ...assetSecurityHeaders, ...headers },
  });
}

function startResponse(
  body: string | Uint8Array = startBody,
  headers: Record<string, string> = {},
): Response {
  return new Response(typeof body === "string" ? body : new Uint8Array(body), {
    status: 200,
    headers: {
      ...assetSecurityHeaders,
      "Content-Type": "text/markdown; charset=utf-8",
      ...headers,
    },
  });
}

interface FixtureOptions {
  readonly notFoundStatus?: number;
  readonly methodNotAllowedStatus?: number;
  readonly install?: () => Response;
  readonly start?: () => Response;
  readonly upstreamFails?: boolean;
}

function fixtureFetch(options: FixtureOptions = {}): typeof fetch {
  const impl = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url =
      typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const method = init?.method ?? "GET";

    if (url.startsWith(`${UPSTREAM}/`)) {
      if (options.upstreamFails) throw new Error("upstream unreachable");
      const path = url.slice(UPSTREAM.length);
      if (path === "/scripts/install.sh") return new Response(installBody, { status: 200 });
      if (path === "/START.md") return new Response(startBody, { status: 200 });
      return new Response("not found", { status: 404 });
    }

    const path = url.slice(BASE.length);
    if (path === "/install.sh" || path === "/START.md") {
      if (method !== "GET" && method !== "HEAD") {
        return new Response("Method not allowed\n", {
          status: options.methodNotAllowedStatus ?? 405,
          headers: {
            "Content-Type": "text/plain; charset=utf-8",
            "X-Content-Type-Options": "nosniff",
            "Content-Security-Policy":
              "default-src 'none'; frame-ancestors 'none'; base-uri 'none'",
            Allow: "GET, HEAD",
            "Cache-Control": "no-store",
          },
        });
      }
      const response =
        path === "/install.sh"
          ? (options.install ?? installResponse)()
          : (options.start ?? startResponse)();
      if (method === "HEAD") {
        return new Response(null, { status: response.status, headers: response.headers });
      }
      return response;
    }

    return new Response("<html>404</html>", {
      status: options.notFoundStatus ?? 404,
      headers: {
        "Content-Type": "text/html; charset=utf-8",
        "X-Content-Type-Options": "nosniff",
      },
    });
  };
  return impl as typeof fetch;
}

async function verify(fetchImpl: typeof fetch, extra: Record<string, string> = {}) {
  return verifyPrismWeb({
    baseUrl: BASE,
    upstreamBase: UPSTREAM,
    fetchImpl,
    ...extra,
  });
}

describe("verify-prism-web", () => {
  it("passes on a healthy deployment", async () => {
    const report = await verify(fixtureFetch());
    const failures = report.checks.filter((entry) => !entry.ok);
    expect(failures).toEqual([]);
    expect(report.ok).toBe(true);
    expect(report.checks.some((entry) => entry.id === "install.sha256")).toBe(true);
    expect(report.checks.some((entry) => entry.id === "negative.post-install-405")).toBe(true);
    expect(report.checks.some((entry) => entry.id === "negative.unknown-404")).toBe(true);
  });

  it("fails when the served script differs from main", async () => {
    const report = await verify(
      fixtureFetch({ install: () => installResponse("#!/usr/bin/env bash\necho tampered\n") }),
    );
    expect(report.ok).toBe(false);
    expect(report.checks.find((entry) => entry.id === "install.sha256")?.ok).toBe(false);
  });

  it("fails when required security or cache headers are missing", async () => {
    const report = await verify(
      fixtureFetch({
        start: () =>
          new Response(startBody, {
            status: 200,
            headers: {
              "Content-Type": "text/markdown; charset=utf-8",
              "X-Content-Type-Options": "nosniff",
              "Cache-Control": "no-store",
            },
          }),
      }),
    );
    expect(report.ok).toBe(false);
    const failedNames = report.checks.filter((entry) => !entry.ok).map((entry) => entry.id);
    expect(failedNames).toContain("start.header.csp");
    expect(failedNames).toContain("start.header.cache-control");
    expect(failedNames).toContain("start.header.referrer-policy");
  });

  it("fails closed when the upstream SHA source is unreachable", async () => {
    const report = await verify(fixtureFetch({ upstreamFails: true }));
    expect(report.ok).toBe(false);
    expect(report.checks.find((entry) => entry.id === "install.expected-sha256")?.ok).toBe(false);
    expect(report.checks.find((entry) => entry.id === "start.expected-sha256")?.ok).toBe(false);
  });

  it("fails when the upstream body is not valid UTF-8", async () => {
    const invalid = new Uint8Array([
      0x23, 0x21, 0x2f, 0x62, 0x69, 0x6e, 0x2f, 0x73, 0x68, 0x0a, 0xff,
    ]);
    const report = await verify(fixtureFetch({ install: () => installResponse(invalid) }));
    expect(report.ok).toBe(false);
    expect(report.checks.find((entry) => entry.id === "install.utf8")?.ok).toBe(false);
  });

  it("fails when an install body lacks a shebang", async () => {
    const report = await verify(
      fixtureFetch({ install: () => installResponse("<html>not a script</html>") }),
    );
    expect(report.ok).toBe(false);
    expect(report.checks.find((entry) => entry.id === "install.shebang")?.ok).toBe(false);
  });

  it("fails when negative paths return success", async () => {
    const report = await verify(fixtureFetch({ notFoundStatus: 200, methodNotAllowedStatus: 200 }));
    expect(report.ok).toBe(false);
    expect(report.checks.find((entry) => entry.id === "negative.unknown-404")?.ok).toBe(false);
    expect(report.checks.find((entry) => entry.id === "negative.post-install-405")?.ok).toBe(false);
    expect(report.checks.find((entry) => entry.id === "negative.post-start-405")?.ok).toBe(false);
  });

  it("accepts pinned SHA-256 values without fetching main", async () => {
    const installSha = await sha256Hex(new TextEncoder().encode(installBody));
    const startSha = await sha256Hex(new TextEncoder().encode(startBody));
    const report = await verify(fixtureFetch({ upstreamFails: true }), {
      installSha256: installSha,
      startSha256: startSha,
    });
    expect(report.ok).toBe(true);
  });
});

describe("verify-prism-web helpers", () => {
  it("decodes strict UTF-8 and rejects invalid bytes", () => {
    expect(decodeUtf8Strict(new TextEncoder().encode("ok"))).toBe("ok");
    expect(decodeUtf8Strict(new Uint8Array([0xc3, 0x28]))).toBeNull();
  });

  it("parses CLI arguments and rejects unknown flags", () => {
    const pin = "a".repeat(64);
    expect(parseArgs(["--base", "https://x.test/", "--json", "--install-sha256", pin])).toEqual({
      baseUrl: "https://x.test/",
      upstreamBase: undefined,
      installSha256: pin,
      startSha256: undefined,
      json: true,
      help: false,
    });
    expect(() => parseArgs(["--bogus"])).toThrow("unknown argument");
    expect(() => parseArgs(["--install-sha256"])).toThrow("requires a value");
    expect(() => parseArgs(["--base", "--json"])).toThrow("requires a value");
    expect(() => parseArgs(["--install-sha256", "abc"])).toThrow("64-character hex");
    expect(() => parseArgs(["--base", "not-a-url"])).toThrow("valid URL");
    expect(parseArgs(["--install-sha256", "A".repeat(64)]).installSha256).toBe("a".repeat(64));
  });
});
