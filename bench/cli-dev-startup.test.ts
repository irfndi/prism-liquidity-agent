/**
 * `prism dev` startup must not block on cloud credential validation.
 * Credentials are read offline; only the explicit telemetry opt-in pings the
 * API. Temp dirs only — never the operator's real config/token.
 */
import { describe, it, expect, afterEach, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pingInstall, readCredentials, requireRegistered } from "../cli/api.js";
import { enableTelemetryCategory } from "../engine/fleet-telemetry.js";

const tmpDirs: string[] = [];
const savedEnv = new Map<string, string | undefined>();

function tmpDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "prism-dev-startup-"));
  tmpDirs.push(dir);
  return dir;
}

function writeCreds(dir: string, creds: { apiKey: string; userId: string; createdAt: string }) {
  const file = path.join(dir, "credentials.json");
  fs.writeFileSync(file, JSON.stringify(creds), { mode: 0o600 });
  return file;
}

function setEnv(updates: Record<string, string | undefined>): void {
  for (const [key, value] of Object.entries(updates)) {
    if (!savedEnv.has(key)) savedEnv.set(key, process.env[key]);
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
}

afterEach(() => {
  vi.restoreAllMocks();
  for (const [key, value] of savedEnv) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  savedEnv.clear();
  while (tmpDirs.length > 0) {
    const dir = tmpDirs.pop();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("dev startup credential read", () => {
  it("requireRegistered(false) reads stored credentials without touching the network", async () => {
    const dir = tmpDir();
    const file = writeCreds(dir, {
      apiKey: "sk-test-startup",
      userId: "user-1",
      createdAt: "2026-01-01T00:00:00.000Z",
    });
    setEnv({
      PRISM_CREDENTIALS_FILE: file,
      PRISM_API_URL: "https://10.255.255.1",
      PRISM_TELEMETRY: "0",
    });
    const fetchSpy = vi.spyOn(globalThis, "fetch");

    const creds = await requireRegistered(false);

    expect(creds.apiKey).toBe("sk-test-startup");
    expect(readCredentials()?.userId).toBe("user-1");
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("unregistered local-first installs stay offline and silent", async () => {
    const dir = tmpDir();
    setEnv({
      PRISM_CREDENTIALS_FILE: path.join(dir, "missing.json"),
      PRISM_API_URL: "https://10.255.255.1",
      PRISM_TELEMETRY: "0",
    });
    const fetchSpy = vi.spyOn(globalThis, "fetch");

    await expect(requireRegistered(false)).rejects.toThrow(/Prism account required/);
    expect(await pingInstall("dev_start", { userId: "local" })).toBe(false);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("default-OFF telemetry consent keeps dev_start offline with zero fetch calls", async () => {
    const dir = tmpDir();
    const file = writeCreds(dir, {
      apiKey: "sk-test-startup",
      userId: "user-1",
      createdAt: "2026-01-01T00:00:00.000Z",
    });
    setEnv({
      PRISM_CREDENTIALS_FILE: file,
      PRISM_CONFIG_DIR: dir,
      PRISM_API_URL: "https://api.example.test",
      PRISM_TELEMETRY: "true",
    });
    const fetchSpy = vi.spyOn(globalThis, "fetch");

    expect(await pingInstall("dev_start", { userId: "user-1" })).toBe(false);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("telemetry opt-in pings dev_start with the stored key and reports success", async () => {
    const dir = tmpDir();
    const file = writeCreds(dir, {
      apiKey: "sk-test-startup",
      userId: "user-1",
      createdAt: "2026-01-01T00:00:00.000Z",
    });
    enableTelemetryCategory(dir, "usage");
    setEnv({
      PRISM_CREDENTIALS_FILE: file,
      PRISM_CONFIG_DIR: dir,
      PRISM_API_URL: "https://api.example.test",
      PRISM_TELEMETRY: "true",
    });
    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValue(new Response(JSON.stringify({ ok: true }), { status: 200 }));

    expect(await pingInstall("dev_start", { userId: "user-1" })).toBe(true);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    const call = fetchSpy.mock.calls[0];
    expect(call?.[0]).toBe("https://api.example.test/v1/installs/ping");
    expect(call?.[1]?.method).toBe("POST");
  });
});
