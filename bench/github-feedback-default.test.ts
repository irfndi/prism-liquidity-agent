/**
 * Default GitHub issue reporting for `prism feedback`, `prism issue`, and
 * `prism support`.
 *
 * Failure modes these tests exist for:
 * - the CLI keeps defaulting to the undeployed Prism Cloud feedback API;
 * - a GitHub submission token leaks into stdout, stderr, or an error result;
 * - the REST fallback is not used when `gh` is unavailable but a token is set;
 * - with no auth the command exits silently instead of printing the pre-filled
 *   GitHub issue URL;
 * - `prism support` points users at a cloud API instead of GitHub Issues.
 *
 * No live network: REST calls use a mocked fetch, and the CLI subprocesses use
 * a fake `gh` executable with no network access.
 */
import { describe, it, expect, vi, afterEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { submitGithubIssueWithFallback } from "../engine/github-feedback.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CLI = path.join(__dirname, "..", "cli", "index.ts");
const ISSUE_API_URL = "https://api.github.com/repos/irfndi/prism-liquidity-agent/issues";
const ISSUE_URL = "https://github.com/irfndi/prism-liquidity-agent/issues/77";

function decode(buffer: Uint8Array): string {
  return new TextDecoder().decode(buffer);
}

function isolatedEnv(home: string, overrides: Readonly<Record<string, string>> = {}) {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries({
    ...process.env,
    NO_COLOR: "1",
    HOME: home,
    PAPER_TRADING: "true",
    PRISM_INSTALL_DIR: path.join(home, "install"),
    PRISM_CONFIG_DIR: path.join(home, ".config", "prism"),
    PRISM_DATA_DIR: path.join(home, ".local", "share", "prism"),
    PRISM_LOGS_DIR: path.join(home, ".local", "share", "prism", "logs"),
    SQLITE_DB_PATH: path.join(home, "prism.db"),
    // Never inherit the developer's real GitHub auth for these tests.
    GITHUB_TOKEN: "",
    GH_TOKEN: "",
    ...overrides,
  })) {
    if (value !== undefined) env[key] = value;
  }
  return env;
}

function newHome(prefix: string): string {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  fs.mkdirSync(path.join(home, "install"), { recursive: true });
  fs.mkdirSync(path.join(home, ".config", "prism"), { recursive: true });
  fs.mkdirSync(path.join(home, ".local", "share", "prism", "logs"), { recursive: true });
  return home;
}

function runCli(env: Record<string, string>, args: ReadonlyArray<string>) {
  const result = Bun.spawnSync([process.execPath, CLI, ...args], {
    env,
    stdout: "pipe",
    stderr: "pipe",
    timeout: 60_000,
  });
  return {
    exitCode: result.exitCode ?? -1,
    stdout: decode(result.stdout),
    stderr: decode(result.stderr),
  };
}

interface FakeGh {
  readonly dir: string;
  readonly marker: string;
}

/** Write a deterministic `gh` stand-in: auth ok + issue create prints a URL. */
function authenticatedFakeGh(home: string, marker: string): FakeGh {
  const dir = path.join(home, "bin");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(
    path.join(dir, "gh"),
    [
      "#!/bin/sh",
      `echo "$@" >> "${marker}"`,
      'if [ "$1" = "auth" ]; then exit 0; fi',
      `echo "${ISSUE_URL}"`,
      "exit 0",
      "",
    ].join("\n"),
    { mode: 0o755 },
  );
  return { dir, marker };
}

/** Write a deterministic unauthenticated `gh` stand-in. */
function unauthenticatedFakeGh(home: string, marker: string): FakeGh {
  const dir = path.join(home, "bin");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(
    path.join(dir, "gh"),
    ["#!/bin/sh", `echo "$@" >> "${marker}"`, "exit 1", ""].join("\n"),
    { mode: 0o755 },
  );
  return { dir, marker };
}

type JsonPrimitive = string | number | boolean | null;
type JsonValue = JsonPrimitive | JsonValue[] | { readonly [key: string]: JsonValue };
type JsonRecord = { readonly [key: string]: JsonValue };

function isJsonRecord(value: JsonValue): value is JsonRecord {
  return value !== null && Object.prototype.toString.call(value) === "[object Object]";
}

function stringOf(value: JsonValue | undefined): string {
  if (Object.prototype.toString.call(value) !== "[object String]") {
    throw new Error("expected a string");
  }
  // SAFETY: the [object String] tag check above establishes a string primitive.
  return value as string;
}

function parseJsonObject(text: string): JsonRecord {
  // SAFETY: tests parse our own CLI JSON stdout; isJsonRecord validates the object shape.
  const parsed = JSON.parse(text) as JsonValue;
  if (!isJsonRecord(parsed)) throw new Error("expected a JSON object");
  return parsed;
}

function ghEnv(home: string, fake: FakeGh): Record<string, string> {
  return isolatedEnv(home, { PATH: fake.dir });
}

/** The pre-filled issue URL is sanitized by redactUrls to scheme+host only. */
function prefillHost(value: JsonValue | undefined): string {
  const parsed = new URL(stringOf(value));
  return `${parsed.protocol}//${parsed.hostname}`;
}

const REPORT = {
  title: "Status JSON drops diagnostics",
  markdown: "## Status JSON drops diagnostics\n\nbody",
};

afterEach(() => {
  vi.unstubAllGlobals();
});

type FetchHandler = (url: string | URL | Request, init?: RequestInit) => Promise<Response>;

function stubFetch(handler: FetchHandler) {
  const mock = vi.fn(handler);
  vi.stubGlobal("fetch", mock);
  return mock;
}

describe("GitHub issue filing auth resolution", () => {
  it("posts to the GitHub REST API with GITHUB_TOKEN when gh is unavailable", async () => {
    const token = ["ghp", "0123456789abcdef"].join("_");
    let requestBody = "";
    const mock = stubFetch(async (_url, init) => {
      requestBody = await new Response(init?.body).text();
      return new Response(JSON.stringify({ html_url: ISSUE_URL }), {
        status: 201,
        headers: { "content-type": "application/json" },
      });
    });
    const result = await submitGithubIssueWithFallback(REPORT, {
      runner: () => ({ ok: false, error: "gh: not logged in" }),
      env: { GITHUB_TOKEN: token },
    });

    expect(result).toMatchObject({
      submitted: true,
      mode: "submitted",
      issueUrl: ISSUE_URL,
    });
    const firstCall = mock.mock.calls[0];
    expect(firstCall?.[0]).toBe(ISSUE_API_URL);
    const init = firstCall?.[1];
    const headers = new Headers(init?.headers);
    expect(headers.get("Authorization")).toBe(`Bearer ${token}`);
    expect(headers.get("Accept")).toBe("application/vnd.github+json");
    expect(JSON.parse(requestBody)).toEqual({ title: REPORT.title, body: REPORT.markdown });
    // The token is a credential: it must never appear in the returned result.
    expect(JSON.stringify(result)).not.toContain(token);
  });

  it("accepts GH_TOKEN as the REST fallback too", async () => {
    const token = ["gho", "abcdef0123456789"].join("_");
    stubFetch(
      async () =>
        new Response(JSON.stringify({ html_url: ISSUE_URL }), {
          status: 201,
          headers: { "content-type": "application/json" },
        }),
    );
    const result = await submitGithubIssueWithFallback(REPORT, {
      runner: () => ({ ok: false, error: "gh missing" }),
      env: { GH_TOKEN: token },
    });
    expect(result).toMatchObject({ submitted: true, issueUrl: ISSUE_URL });
    expect(JSON.stringify(result)).not.toContain(token);
  });

  it("never calls the REST API when gh is authenticated", async () => {
    const mock = stubFetch(async () => new Response("unexpected", { status: 500 }));
    const result = await submitGithubIssueWithFallback(REPORT, {
      runner: (args) =>
        args[0] === "auth" ? { ok: true, stdout: "" } : { ok: true, stdout: `${ISSUE_URL}\n` },
      env: { GITHUB_TOKEN: "unused-token-0123456789" },
    });
    expect(result).toMatchObject({ submitted: true, issueUrl: ISSUE_URL });
    expect(mock).not.toHaveBeenCalled();
  });

  it("returns an actionable draft + does not fetch when neither gh nor a token exists", async () => {
    const mock = stubFetch(async () => new Response("unexpected", { status: 500 }));
    const result = await submitGithubIssueWithFallback(REPORT, {
      runner: () => ({ ok: false, error: "gh missing" }),
      env: { GITHUB_TOKEN: "", GH_TOKEN: "" },
    });
    expect(result).toMatchObject({ submitted: false, mode: "gh_unavailable", issueUrl: null });
    expect(result.reason).toMatch(/gh auth login/);
    expect(result.reason).toMatch(/GITHUB_TOKEN/);
    expect(mock).not.toHaveBeenCalled();
  });

  it("redacts the token from a REST transport failure", async () => {
    const token = "ghp_short-secret-token";
    stubFetch(async () => {
      throw new Error(`connect failed Authorization: Bearer ${token}`);
    });
    const result = await submitGithubIssueWithFallback(REPORT, {
      runner: () => ({ ok: false, error: "gh missing" }),
      env: { GITHUB_TOKEN: token },
    });
    expect(result).toMatchObject({ submitted: false, mode: "draft", issueUrl: null });
    expect(result.reason).not.toContain(token);
    expect(result.reason).toContain("[REDACTED]");
  });

  it("reports the HTTP status without echoing a response body", async () => {
    const token = "ghp_status-secret-token";
    stubFetch(
      async () =>
        new Response(`bad token ${token}`, {
          status: 401,
          headers: { "content-type": "text/plain" },
        }),
    );
    const result = await submitGithubIssueWithFallback(REPORT, {
      runner: () => ({ ok: false, error: "gh missing" }),
      env: { GITHUB_TOKEN: token },
    });
    expect(result).toMatchObject({ submitted: false, mode: "draft", issueUrl: null });
    expect(result.reason).toContain("HTTP 401");
    expect(result.reason).not.toContain(token);
  });
});

describe("CLI defaults to GitHub issue reporting", () => {
  it("prism feedback without --github builds a GitHub draft and prints the pre-filled URL when unauthenticated", () => {
    const home = newHome("prism-feedback-default-");
    const fake = unauthenticatedFakeGh(home, path.join(home, "gh-called"));
    const result = runCli(ghEnv(home, fake), [
      "feedback",
      "Status JSON drops diagnostics",
      "--json",
    ]);

    expect(result.exitCode).toBe(0);
    expect(result.stdout.trimStart().startsWith("{")).toBe(true);
    const payload = parseJsonObject(result.stdout);
    expect(payload).toMatchObject({
      ok: true,
      submitted: false,
      mode: "gh_unavailable",
      issueUrl: null,
    });
    expect(stringOf(payload["reason"])).toMatch(/gh auth login/);
    expect(stringOf(payload["reason"])).toMatch(/GITHUB_TOKEN/);
    expect(prefillHost(payload["url"]).endsWith("github.com")).toBe(true);
    expect(fs.existsSync(fake.marker)).toBe(true);
  });

  it("prism feedback --dry-run never invokes gh or the network", () => {
    const home = newHome("prism-feedback-dry-");
    const fake = authenticatedFakeGh(home, path.join(home, "gh-called"));
    const result = runCli(ghEnv(home, fake), [
      "feedback",
      "Add --yes to setup",
      "--category",
      "improvement",
      "--dry-run",
      "--json",
    ]);

    expect(result.exitCode).toBe(0);
    const payload = parseJsonObject(result.stdout);
    expect(payload).toMatchObject({ ok: true, submitted: false, mode: "draft", issueUrl: null });
    expect(prefillHost(payload["url"])).toBe("https://github.com");
    expect(fs.existsSync(fake.marker)).toBe(false);
  });

  it("prism issue files a GitHub issue by default through authenticated gh", () => {
    const home = newHome("prism-issue-default-");
    const fake = authenticatedFakeGh(home, path.join(home, "gh-called"));
    const result = runCli(ghEnv(home, fake), ["issue", "Status JSON drops diagnostics", "--json"]);

    expect(result.exitCode).toBe(0);
    const payload = parseJsonObject(result.stdout);
    expect(payload).toMatchObject({
      ok: true,
      submitted: true,
      mode: "submitted",
      issueUrl: ISSUE_URL,
    });
    const calls = fs.readFileSync(fake.marker, "utf8");
    expect(calls).toContain("issue create --repo irfndi/prism-liquidity-agent");
    expect(calls).toContain("--title Status JSON drops diagnostics");
  });

  it("prism feedback --cloud keeps the legacy cloud path (actionable registration error)", () => {
    const home = newHome("prism-feedback-cloud-");
    const result = runCli(
      isolatedEnv(home, {
        PRISM_API_URL: "https://feedback.test.local",
        PRISM_CREDENTIALS_FILE: path.join(home, "none.json"),
      }),
      ["feedback", "--cloud", "Needs registration", "--json"],
    );

    expect(result.exitCode).toBe(1);
    const payload = parseJsonObject(result.stdout);
    expect(payload["code"]).toBe("feedback_error");
    expect(stringOf(payload["error"])).toMatch(/prism register/);
  });

  it("prism feedback --cloud fails actionably without PRISM_API_URL and calls no workers.dev host", () => {
    const home = newHome("prism-feedback-cloud-unset-");
    const credentials = path.join(home, "credentials.json");
    fs.writeFileSync(
      credentials,
      JSON.stringify({
        apiKey: "test-key",
        userId: "test-user",
        createdAt: "2024-01-01T00:00:00Z",
      }),
    );
    const result = runCli(
      isolatedEnv(home, { PRISM_API_URL: "", PRISM_CREDENTIALS_FILE: credentials }),
      ["feedback", "--cloud", "No cloud endpoint", "--json"],
    );

    expect(result.exitCode).toBe(1);
    const payload = parseJsonObject(result.stdout);
    expect(payload["code"]).toBe("cloud_not_configured");
    expect(stringOf(payload["error"])).toMatch(/PRISM_API_URL is not configured/);
    expect(stringOf(payload["remediation"])).toMatch(/prism feedback/);
    expect(stringOf(payload["remediation"])).toMatch(/prism issue/);
    expect(result.stdout).not.toContain("workers.dev");
    expect(result.stderr).not.toContain("workers.dev");
  });

  it("prism feedback submit --cloud refuses a missing/insecure endpoint BEFORE submitting and stores no local row", () => {
    const cases: ReadonlyArray<{
      readonly slug: string;
      readonly apiUrl: string;
      readonly code: "cloud_not_configured" | "insecure_api_url";
      readonly error: RegExp;
    }> = [
      {
        slug: "unset",
        apiUrl: "",
        code: "cloud_not_configured",
        error: /PRISM_API_URL is not configured/,
      },
      {
        slug: "insecure",
        apiUrl: "http://example.com",
        code: "insecure_api_url",
        error: /must be an https URL/,
      },
    ];
    for (const testCase of cases) {
      const home = newHome(`prism-feedback-submit-cloud-${testCase.slug}-`);
      const credentials = path.join(home, "credentials.json");
      fs.writeFileSync(
        credentials,
        JSON.stringify({
          apiKey: "test-key",
          userId: "test-user",
          createdAt: "2024-01-01T00:00:00Z",
        }),
      );
      const env = isolatedEnv(home, {
        PRISM_API_URL: testCase.apiUrl,
        PRISM_CREDENTIALS_FILE: credentials,
        PRISM_FEEDBACK_OPT_OUT: "false",
      });
      const result = runCli(env, ["feedback", "submit", "No cloud endpoint", "--cloud", "--json"]);

      expect(result.exitCode, testCase.code).toBe(1);
      const payload = parseJsonObject(result.stdout);
      expect(payload["ok"]).toBe(false);
      expect(payload["code"]).toBe(testCase.code);
      expect(stringOf(payload["error"])).toMatch(testCase.error);
      expect(stringOf(payload["remediation"])).toMatch(/prism feedback/);
      expect(result.stdout).not.toContain("workers.dev");
      expect(result.stderr).not.toContain("workers.dev");

      // The refused submission ran before runSubmit: the local store stays empty.
      const status = runCli(env, ["feedback", "status"]);
      expect(status.exitCode).toBe(0);
      expect(status.stdout).toContain("Total reports: 0");
    }
  });

  it("prism support points at GitHub Issues and the GitHub-default commands", () => {
    const home = newHome("prism-support-");
    const result = runCli(isolatedEnv(home), ["support"]);

    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain("https://github.com/irfndi/prism-liquidity-agent/issues");
    expect(result.stdout).toContain('prism issue "describe the problem"');
    expect(result.stdout).toContain('prism feedback "one-line summary"');
    expect(result.stdout).toContain("gh");
    expect(result.stdout).toContain("GITHUB_TOKEN");
    expect(result.stdout).not.toContain("Prism Cloud feedback store");
    expect(result.stdout).not.toContain("/v1/issue");
  });
});
