import { describe, expect, it } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const cliIndex = fileURLToPath(new URL("../cli/index.ts", import.meta.url));

describe("prism login secret argv hygiene", () => {
  it("reads PRISM_API_KEY from env and stores credentials via loopback API", async () => {
    let authHeader = "";
    const server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch(request) {
        authHeader = request.headers.get("authorization") ?? "";
        if (new URL(request.url).pathname === "/v1/login") {
          return Response.json({ id: "user-1", tier: "free", telegram_id: null });
        }
        return new Response("not found", { status: 404 });
      },
    });
    const port = server.port;
    if (port === undefined) throw new Error("server port unavailable");
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "prism-login-"));
    try {
      const proc = Bun.spawn([process.execPath, cliIndex, "login"], {
        cwd: tmp,
        env: {
          ...process.env,
          PRISM_CONFIG_DIR: tmp,
          PRISM_API_URL: `http://127.0.0.1:${port}`,
          PRISM_API_KEY: "sk-test-login-key",
        },
        stdin: "ignore",
        stdout: "pipe",
        stderr: "pipe",
      });
      const exitCode = await proc.exited;
      const stdout = await new Response(proc.stdout).text();
      const stderr = await new Response(proc.stderr).text();
      expect(exitCode, stderr).toBe(0);
      expect(stdout).toContain("Login successful");
      expect(authHeader).toBe("Bearer sk-test-login-key");
      // SAFETY: credentials.json is written by cli/api.ts writeCredentials with this shape.
      const creds = JSON.parse(fs.readFileSync(path.join(tmp, "credentials.json"), "utf8")) as {
        apiKey: string;
      };
      expect(creds.apiKey).toBe("sk-test-login-key");
    } finally {
      await server.stop(true);
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  }, 60_000);

  it("exposes no <key> positional argument in login help", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "prism-login-help-"));
    try {
      const env: NodeJS.ProcessEnv = { ...process.env, PRISM_CONFIG_DIR: tmp };
      delete env.PRISM_API_KEY;
      const proc = Bun.spawn([process.execPath, cliIndex, "login", "--help"], {
        cwd: tmp,
        env,
        stdin: "ignore",
        stdout: "pipe",
        stderr: "pipe",
      });
      const exitCode = await proc.exited;
      const stdout = await new Response(proc.stdout).text();
      const stderr = await new Response(proc.stderr).text();
      expect(exitCode, stderr).toBe(0);
      expect(stdout).not.toContain("<key>");
      expect(stdout).toContain("prism login");
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  }, 60_000);
});
