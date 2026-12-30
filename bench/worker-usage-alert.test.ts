import { describe, expect, it } from "vitest";
import { fileURLToPath } from "node:url";

const scriptPath = fileURLToPath(new URL("../scripts/worker-usage-alert.ts", import.meta.url));

interface GraphqlRequest {
  readonly query: string;
  readonly variables: Record<string, string>;
}

function serveGraphql(rows: readonly { readonly datetime: string; readonly requests: number }[]) {
  const requests: GraphqlRequest[] = [];
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(request) {
      // SAFETY: the script posts the Cloudflare GraphQL body `{ query, variables }` as JSON.
      requests.push((await request.json()) as GraphqlRequest);
      return Response.json({
        data: {
          viewer: {
            accounts: [
              {
                workersInvocationsAdaptive: rows.map((row) => ({
                  sum: { requests: row.requests },
                  dimensions: { datetime: row.datetime },
                })),
              },
            ],
          },
        },
        errors: null,
      });
    },
  });
  const port = server.port;
  if (port === undefined) throw new Error("server port unavailable");
  return { url: `http://127.0.0.1:${port}/graphql`, requests, stop: () => server.stop(true) };
}

async function runScript(args: readonly string[], env: Record<string, string | undefined>) {
  const merged: Record<string, string> = {};
  for (const [key, value] of Object.entries({ ...process.env, ...env })) {
    if (value !== undefined) merged[key] = value;
  }
  for (const [key, value] of Object.entries(env)) {
    if (value === undefined) delete merged[key];
  }
  const proc = Bun.spawn([process.execPath, scriptPath, ...args], {
    env: merged,
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  const exitCode = await proc.exited;
  return {
    exitCode,
    stdout: await new Response(proc.stdout).text(),
    stderr: await new Response(proc.stderr).text(),
  };
}

const baseEnv = {
  CLOUDFLARE_API_TOKEN: "test-token",
  CLOUDFLARE_ACCOUNT_ID: "acct-123",
  WORKER_USAGE_SCRIPT_NAME: undefined,
  WORKER_USAGE_ALERT_THRESHOLD: undefined,
};

describe("worker-usage-alert script", () => {
  it("exits 2 and reports the breach when the daily total reaches the threshold", async () => {
    const stub = serveGraphql([
      { datetime: "2026-12-19T03:00:00Z", requests: 20_000 },
      { datetime: "2026-12-19T18:00:00Z", requests: 13_734 },
    ]);
    try {
      const result = await runScript(
        ["--day", "2026-12-19", "--threshold", "20000", "--json", "--github-output"],
        { ...baseEnv, WORKER_USAGE_GRAPHQL_URL: stub.url, GITHUB_OUTPUT: undefined },
      );
      expect(result.exitCode).toBe(2);
      // SAFETY: with --json stdout is exactly one UsageReport JSON document.
      const report = JSON.parse(result.stdout) as {
        scriptName: string;
        day: string;
        requests: number;
        breach: boolean;
        threshold: number;
      };
      expect(report).toMatchObject({
        scriptName: "prism-api",
        day: "2026-12-19",
        requests: 33_734,
        threshold: 20_000,
        breach: true,
      });
      expect(result.stderr).toContain("::warning::");
      expect(stub.requests).toHaveLength(1);
      expect(stub.requests[0]?.query).toContain("workersInvocationsAdaptive");
      expect(stub.requests[0]?.variables).toMatchObject({
        accountTag: "acct-123",
        scriptName: "prism-api",
        start: "2026-12-19T00:00:00Z",
        end: "2026-12-20T00:00:00Z",
      });
    } finally {
      await stub.stop();
    }
  }, 30_000);

  it("exits 0 under the threshold and writes the GitHub outputs", async () => {
    const stub = serveGraphql([{ datetime: "2026-12-29T10:00:00Z", requests: 637 }]);
    const outFile = `/tmp/prism-worker-usage-${crypto.randomUUID()}.out`;
    try {
      const result = await runScript(["--day", "2026-12-29", "--github-output"], {
        ...baseEnv,
        WORKER_USAGE_GRAPHQL_URL: stub.url,
        GITHUB_OUTPUT: outFile,
      });
      expect(result.exitCode).toBe(0);
      expect(result.stdout).toContain("prism-api 2026-12-29: 637 requests");
      const written = await Bun.file(outFile).text();
      expect(written).toContain("day=2026-12-29");
      expect(written).toContain("requests=637");
      expect(written).toContain("breach=false");
    } finally {
      await stub.stop();
      await Bun.file(outFile)
        .delete()
        .catch(() => undefined);
    }
  }, 30_000);

  it("reads the threshold from WORKER_USAGE_ALERT_THRESHOLD when no flag is passed", async () => {
    const stub = serveGraphql([{ datetime: "2026-12-19T03:00:00Z", requests: 2_500 }]);
    try {
      const result = await runScript(["--day", "2026-12-19", "--json"], {
        ...baseEnv,
        WORKER_USAGE_ALERT_THRESHOLD: "2500",
        WORKER_USAGE_GRAPHQL_URL: stub.url,
      });
      expect(result.exitCode).toBe(2);
      expect(JSON.parse(result.stdout)).toMatchObject({
        requests: 2_500,
        threshold: 2_500,
        breach: true,
      });
    } finally {
      await stub.stop();
    }
  }, 30_000);

  it("fails with a clear message when credentials are missing", async () => {
    const result = await runScript(["--day", "2026-12-19"], {
      ...baseEnv,
      CLOUDFLARE_API_TOKEN: undefined,
    });
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain("CLOUDFLARE_API_TOKEN is not set");
  }, 30_000);

  it("fails on a Cloudflare analytics error payload", async () => {
    const server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch() {
        return Response.json({ data: null, errors: [{ message: "not authorized" }] });
      },
    });
    const port = server.port;
    if (port === undefined) throw new Error("server port unavailable");
    try {
      const result = await runScript(["--day", "2026-12-19"], {
        ...baseEnv,
        WORKER_USAGE_GRAPHQL_URL: `http://127.0.0.1:${port}/graphql`,
      });
      expect(result.exitCode).toBe(1);
      expect(result.stderr).toContain("not authorized");
    } finally {
      await server.stop(true);
    }
  }, 30_000);

  it("rejects a malformed --day value", async () => {
    const result = await runScript(["--day", "2026-13-40"], baseEnv);
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain("invalid --day");
  }, 30_000);
});

describe("worker-usage-alert workflow", () => {
  const workflowUrl = new URL("../.github/workflows/worker-usage-alert.yml", import.meta.url);

  it("runs daily and on demand with issue permission", async () => {
    const workflow = await Bun.file(workflowUrl).text();
    expect(workflow).toMatch(
      /^on:\n {2}schedule:\n {4}- cron: "\d+ \d+ \* \* \*"\n {2}workflow_dispatch: \{\}\n/m,
    );
    expect(workflow).toContain("issues: write");
    expect(workflow).toContain("bun run scripts/worker-usage-alert.ts --github-output");
  });

  it("opens the alert issue even though a breach exits the measurement step non-zero", async () => {
    const workflow = await Bun.file(workflowUrl).text();
    expect(workflow).toContain("if: ${{ !cancelled() && steps.usage.outputs.breach == 'true' }}");
  });
});
