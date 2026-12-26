import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import fs from "fs";
import os from "os";
import path from "path";
import http from "node:http";
import { Database } from "bun:sqlite";
import * as Effect from "effect/Effect";
import { Keypair } from "@solana/web3.js";
import bs58 from "bs58";
import {
  acquireLock,
  activeDaemonLock,
  CORRUPT_LOCK_GRACE_MS,
  findRunningEngineProcess,
  isEngineCommandLine,
  readLockfile,
  releaseLock,
} from "../cli/lockfile.js";
import { createBackup, discoverProfileDatabases, restoreBackup } from "../engine/backup.js";
import { parseConfigTomlText } from "../engine/config-toml.js";
import { setupCustomSQLite } from "../engine/db.js";
import { runMigrate } from "../cli/config.js";
import { DbLive } from "../engine/db-service.js";
import { DbService } from "../engine/services.js";
import { isSecureEndpointUrl, requireSecureEndpointUrl } from "../engine/endpoint-url.js";
import { getApiBaseUrl } from "../cli/api.js";
import { createErrorReporter } from "../engine/error-reporter.js";
import { HttpStatusServer } from "../engine/http-status-server.js";
import { postEngineStatus } from "../engine/cycle/proposal-dispatch.js";
import type { AppConfig } from "../engine/config-service.js";
import type { AgentStateApi } from "../engine/services.js";
import type { PrismStateSnapshot } from "../engine/state-service.js";
import { markVersionInstallTimestamp } from "../cli/update.js";
import { readVersionInstalledAtFile } from "../engine/update-check.js";
import {
  checkKeystorePermissions,
  getWalletKeystorePath,
  loadKeystoreSecretKeyBase58,
} from "../engine/wallet-keystore.js";
import { channelManifestToInfo } from "../engine/update-utils.js";

const tempDirs: string[] = [];

function scratchDir(label: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `prism-ops-sec-${label}-`));
  tempDirs.push(dir);
  return dir;
}

beforeEach(() => {
  vi.restoreAllMocks();
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function makeSqliteDb(dbPath: string): void {
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  setupCustomSQLite();
  const db = new Database(dbPath);
  try {
    db.run("CREATE TABLE items (id INTEGER PRIMARY KEY, name TEXT)");
    db.run("INSERT INTO items (name) VALUES ('alpha')");
    db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
  } finally {
    db.close();
  }
}

describe("lockfile hardening", () => {
  it("acquires atomically with 0600 metadata and leaves no temp leftovers", () => {
    const dir = scratchDir("lock-atomic");
    const lockPath = path.join(dir, "dev.lock");
    const result = acquireLock(lockPath);
    expect(result).toEqual({ acquired: true });
    const mode = fs.statSync(lockPath).mode & 0o777;
    expect(mode).toBe(0o600);
    const data = readLockfile(lockPath);
    expect(data).not.toBeNull();
    expect(data?.pid).toBe(process.pid);
    expect(data?.timestamp).toBeGreaterThan(0);
    if (process.platform !== "win32") {
      expect(data?.command ?? "").not.toBe("");
      expect(data?.processStartTime ?? data?.bootId ?? "").not.toBe("");
    }
    const entries = fs.readdirSync(dir);
    expect(entries).toEqual(["dev.lock"]);
    releaseLock(lockPath);
    expect(fs.existsSync(lockPath)).toBe(false);
  });

  it("cleans up orphaned dev.lock.*.tmp leftovers on acquire", () => {
    const dir = scratchDir("lock-temp");
    const lockPath = path.join(dir, "dev.lock");
    const orphan = `${lockPath}.99999999.${Date.now()}.deadbeef.tmp`;
    fs.writeFileSync(orphan, "partial-lock", { mode: 0o600 });
    const result = acquireLock(lockPath);
    expect(result).toEqual({ acquired: true });
    expect(fs.existsSync(orphan)).toBe(false);
    releaseLock(lockPath);
  });

  it("fails closed on a fresh corrupt lockfile, then recovers after the grace period", () => {
    const dir = scratchDir("lock-corrupt");
    const lockPath = path.join(dir, "dev.lock");
    fs.writeFileSync(lockPath, "", { mode: 0o600 });
    const fresh = acquireLock(lockPath);
    expect(fresh).toEqual({ acquired: false, pid: 0 });
    expect(fs.existsSync(lockPath)).toBe(true);

    const stale = new Date(Date.now() - CORRUPT_LOCK_GRACE_MS - 5_000);
    fs.utimesSync(lockPath, stale, stale);
    const recovered = acquireLock(lockPath);
    expect(recovered).toEqual({ acquired: true });
    expect(readLockfile(lockPath)?.pid).toBe(process.pid);
    releaseLock(lockPath);
  });

  it("reclaims a lock whose stored identity no longer matches the live PID (PID reuse)", () => {
    const dir = scratchDir("lock-identity");
    const lockPath = path.join(dir, "dev.lock");
    fs.writeFileSync(
      lockPath,
      JSON.stringify({
        pid: process.pid,
        timestamp: Date.now(),
        processStartTime: "bogus-start-time",
      }),
      { mode: 0o600 },
    );
    const result = acquireLock(lockPath);
    expect(result).toEqual({ acquired: true });
    releaseLock(lockPath);
  });

  it("rejects a lock held by a live non-Prism process once command metadata exists", async () => {
    if (process.platform === "win32") return;
    const dir = scratchDir("lock-nonprism");
    const lockPath = path.join(dir, "dev.lock");
    const child = Bun.spawn(["sleep", "5"], { stdout: "ignore", stderr: "ignore" });
    try {
      fs.writeFileSync(
        lockPath,
        JSON.stringify({
          pid: child.pid,
          timestamp: Date.now(),
          command: "sleep 5",
        }),
        { mode: 0o600 },
      );
      expect(activeDaemonLock(lockPath)).toBeNull();
      const result = acquireLock(lockPath);
      expect(result).toEqual({ acquired: true });
      releaseLock(lockPath);
    } finally {
      child.kill();
      await child.exited;
    }
  });

  it("detects compiled binary `/usr/local/bin/prism dev` and rejects unrelated dev runs", () => {
    expect(isEngineCommandLine("/usr/local/bin/prism dev")).toBe(true);
    expect(isEngineCommandLine("prism dev")).toBe(true);
    expect(isEngineCommandLine("/usr/local/bin/prism status")).toBe(false);
    expect(isEngineCommandLine("/usr/bin/node /srv/app/index.mjs dev")).toBe(false);

    const spawner = () => ({
      stdout: [
        "PID ARGS",
        `${process.pid} bun run test`,
        "42001 /usr/local/bin/prism dev",
        "42002 /usr/local/bin/prism status",
      ].join("\n"),
    });
    const found = findRunningEngineProcess(spawner);
    expect(found).toEqual({ pid: 42001, command: "/usr/local/bin/prism dev" });
  });
});

describe("backup manifest containment & discovery", () => {
  it("rejects artifact path traversal and sourcePath outside allowed dirs", async () => {
    const root = scratchDir("backup-traversal");
    const dbPath = path.join(root, "live", "prism.db");
    makeSqliteDb(dbPath);
    const archive = await createBackup({
      sources: [{ path: dbPath }],
      outDir: path.join(root, "archive"),
      now: 1_790_000_000_000,
    });
    const manifestPath = path.join(archive.dir, "manifest.json");
    const originalManifest = fs.readFileSync(manifestPath, "utf8");

    // SAFETY: The manifest under test is produced by createBackup above in this test.
    const baseManifest = JSON.parse(originalManifest) as {
      databases: Array<{ artifact: string; sourcePath: string }>;
    };
    expect(baseManifest.databases[0]?.artifact).toBe("prism.db");

    const traversalManifest = structuredClone(baseManifest);
    traversalManifest.databases[0]!.artifact = "../escaped.db";
    fs.writeFileSync(manifestPath, JSON.stringify(traversalManifest, null, 2));
    const targetDir = path.join(root, "restore-target");
    const traversalReport = await restoreBackup({
      archiveDir: archive.dir,
      targetDir,
      now: 1_790_000_100_000,
    });
    expect(traversalReport.problems.join(" ")).toContain("basename");
    expect(fs.existsSync(path.join(root, "escaped.db"))).toBe(false);
    expect(fs.existsSync(path.join(targetDir, "escaped.db"))).toBe(false);

    // Restore without targetDir must refuse an arbitrary manifest sourcePath.
    fs.writeFileSync(manifestPath, originalManifest);
    const configDir = scratchDir("backup-allowed-config");
    const dataDir = scratchDir("backup-allowed-data");
    vi.stubEnv("PRISM_CONFIG_DIR", configDir);
    vi.stubEnv("PRISM_DATA_DIR", dataDir);
    vi.stubEnv("SQLITE_DB_PATH", "");
    const outsideReport = await restoreBackup({
      archiveDir: archive.dir,
      force: true,
      now: 1_790_000_200_000,
    });
    expect(outsideReport.problems.join(" ")).toContain("sourcePath outside allowed");

    const safeRestore = await restoreBackup({
      archiveDir: archive.dir,
      targetDir: path.join(root, "safe-restore"),
      now: 1_790_000_300_000,
    });
    expect(safeRestore.problems).toEqual([]);
    expect(fs.existsSync(path.join(root, "safe-restore", "prism.db"))).toBe(true);
  });

  it("discovers PRISM_DATA_DIR / profile data dirs and skips missing sources with a warning", async () => {
    const root = scratchDir("backup-discovery");
    const configRoot = path.join(root, "config");
    const dataBase = path.join(root, "share");
    const configProfile = path.join(configRoot, "prism-paper");
    const dataProfile = path.join(dataBase, "prism-paper");
    fs.mkdirSync(configProfile, { recursive: true });
    fs.mkdirSync(dataProfile, { recursive: true });
    fs.writeFileSync(path.join(configProfile, ".env"), "PAPER_TRADING=true\n");
    const dataDb = path.join(dataProfile, "prism.db");
    makeSqliteDb(dataDb);

    const activeDataDir = path.join(dataBase, "prism-active");
    fs.mkdirSync(activeDataDir, { recursive: true });
    const activeDb = path.join(activeDataDir, "prism.db");
    makeSqliteDb(activeDb);
    vi.stubEnv("PRISM_DATA_DIR", activeDataDir);

    const discovered = discoverProfileDatabases(configRoot, dataBase);
    const paths = discovered.map((source) => path.resolve(source.path));
    expect(paths).toContain(dataDb);
    expect(paths).toContain(activeDb);
    // Env-declared stale path is kept by discovery (skip happens at backup time).
    const staleDir = path.join(configRoot, "prism-stale");
    fs.mkdirSync(staleDir, { recursive: true });
    const missingDb = path.join(root, "missing.db");
    fs.writeFileSync(path.join(staleDir, ".env"), `SQLITE_DB_PATH=${missingDb}\n`);
    const discoveredWithStale = discoverProfileDatabases(configRoot, dataBase);
    expect(discoveredWithStale.map((source) => path.resolve(source.path))).toContain(missingDb);

    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const archive = await createBackup({
      sources: [{ path: missingDb }, { path: dataDb }],
      outDir: path.join(root, "archive"),
      now: 1_790_000_000_000,
    });
    expect(archive.manifest.databases).toHaveLength(1);
    expect(archive.manifest.databases[0]?.sourcePath).toBe(path.resolve(dataDb));
    expect(archive.warnings.join(" ")).toContain("skipping missing database source");
    expect(warnSpy).toHaveBeenCalled();
  });
});

describe("config migration data-loss and metadata batch", () => {
  it("preserves config.toml supervised when .env veto maps to autonomous default", () => {
    const configDir = scratchDir("migrate-mode");
    const envPath = path.join(configDir, ".env");
    const tomlPath = path.join(configDir, "config.toml");
    const yamlPath = path.join(configDir, "config.yaml");
    fs.writeFileSync(envPath, "HELIUS_API_KEY=test-key\nAGENT_PROPOSAL_MODE=veto\n", {
      mode: 0o600,
    });
    fs.writeFileSync(tomlPath, 'AGENT_PROPOSAL_MODE = "supervised"\n', { mode: 0o600 });

    const report = runMigrate({
      acknowledgeBreaking: true,
      configDir,
      envPath,
      tomlPath,
      yamlPath,
    });
    expect(report.applied).toBe(true);
    expect(report.plan.warnings.some((warning) => warning.includes("AGENT_PROPOSAL_MODE"))).toBe(
      true,
    );
    expect(
      report.plan.warnings.some(
        (warning) => warning.includes("supervised") && warning.includes("default"),
      ),
    ).toBe(true);

    const envAfter = fs.readFileSync(envPath, "utf8");
    const tomlAfter = fs.readFileSync(tomlPath, "utf8");
    expect(envAfter).not.toMatch(/^AGENT_PROPOSAL_MODE=/m);
    expect(tomlAfter).toContain('AGENT_PROPOSAL_MODE = "supervised"');
    expect(parseConfigTomlText(tomlAfter).values.get("AGENT_PROPOSAL_MODE")).toBe("supervised");
    expect(report.plan.drop.some((drop) => drop.key === "AGENT_PROPOSAL_MODE")).toBe(false);
  });

  it("reads config overrides with one prefix query", async () => {
    const layer = DbLive(":memory:");
    await Effect.runPromise(
      Effect.gen(function* () {
        const db = yield* DbService;
        yield* db.setMetadata("config.MIN_POOL_TVL_USD", "12345");
        yield* db.setMetadata("config.MAX_OPEN_POSITIONS", "7");
        yield* db.setMetadata("other.key", "ignored");
        const rows = yield* db.getMetadataByPrefix("config.");
        expect(rows.get("config.MIN_POOL_TVL_USD")).toBe("12345");
        expect(rows.get("config.MAX_OPEN_POSITIONS")).toBe("7");
        expect(rows.has("other.key")).toBe(false);
        expect(rows.size).toBe(2);
      }).pipe(Effect.provide(layer)),
    );
  });
});

describe("endpoint, HTTP server and update timestamp hardening", () => {
  it("enforces https with loopback http exceptions", () => {
    expect(isSecureEndpointUrl("https://api.example.com/v1")).toBe(true);
    expect(isSecureEndpointUrl("http://127.0.0.1:8787/v1")).toBe(true);
    expect(isSecureEndpointUrl("http://localhost:8787/v1")).toBe(true);
    expect(isSecureEndpointUrl("http://[::1]:8787/v1")).toBe(true);
    expect(isSecureEndpointUrl("http://api.example.com/v1")).toBe(false);
    expect(isSecureEndpointUrl("ftp://api.example.com/v1")).toBe(false);
    expect(isSecureEndpointUrl("not-a-url")).toBe(false);
    expect(() => requireSecureEndpointUrl("http://evil.example", "TEST_URL")).toThrow(/https/);

    vi.stubEnv("PRISM_API_URL", "http://evil.example");
    expect(() => getApiBaseUrl()).toThrow(/https/);
    vi.stubEnv("PRISM_API_URL", "http://127.0.0.1:9999");
    expect(getApiBaseUrl()).toBe("http://127.0.0.1:9999");

    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const reporter = createErrorReporter({
      endpoint: "http://evil.example/report",
      enabled: true,
      flushIntervalMs: 60_000,
    });
    reporter.report(new Error("should not enqueue"));
    expect(reporter.getPending()).toEqual([]);
    expect(warnSpy.mock.calls.map(([line]) => String(line)).join("\n")).toContain(
      "Refusing insecure error endpoint",
    );
    void reporter.dispose();

    expect(() =>
      channelManifestToInfo({
        version: "0.7.4",
        channel: "canary",
        tarball_url: "http://evil.example/prism.tar.gz",
        sha256_url: "https://example.com/prism.tar.gz.sha256",
        published_at: new Date().toISOString(),
        min_cli_version: "0.7.0",
      }),
    ).toThrow(/https/);
  });

  it("refuses an insecure PRISM_API_URL for engine status reporting without sending credentials", async () => {
    const configDir = scratchDir("engine-status-config");
    fs.mkdirSync(configDir, { recursive: true });
    fs.writeFileSync(
      path.join(configDir, "credentials.json"),
      JSON.stringify({ apiKey: "test-status-key", userId: "u1", createdAt: "2026-01-01" }),
    );
    vi.stubEnv("PRISM_CONFIG_DIR", configDir);
    vi.stubEnv("PRISM_API_URL", "http://evil.example");
    const fetchSpy = vi.fn(async () => new Response("unexpected", { status: 500 }));
    vi.stubGlobal("fetch", fetchSpy);
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const delivered = await Effect.runPromise(postEngineStatus("running", 1, 2.5));
      expect(delivered).toBe(false);
      expect(fetchSpy).not.toHaveBeenCalled();
      expect(
        warnSpy.mock.calls.some((args) =>
          args.some((arg) => String(arg).includes("insecure PRISM_API_URL")),
        ),
      ).toBe(true);
    } finally {
      warnSpy.mockRestore();
      vi.unstubAllGlobals();
      vi.unstubAllEnvs();
    }
  });

  it("scopes version-installed-at to the resolved PRISM_CONFIG_DIR", () => {
    const configDir = scratchDir("update-config");
    const homeDir = scratchDir("update-home");
    vi.stubEnv("PRISM_CONFIG_DIR", configDir);
    vi.stubEnv("HOME", homeDir);
    vi.stubEnv("USERPROFILE", homeDir);

    markVersionInstallTimestamp();
    const scopedFile = path.join(configDir, "version-installed-at");
    expect(fs.existsSync(scopedFile)).toBe(true);
    expect(fs.existsSync(path.join(homeDir, ".config", "prism", "version-installed-at"))).toBe(
      false,
    );
    const stored = readVersionInstalledAtFile();
    expect(stored).toBeGreaterThan(0);
    expect(Number(fs.readFileSync(scopedFile, "utf8"))).toBe(stored);
    if (process.platform !== "win32") {
      expect(fs.statSync(scopedFile).mode & 0o777).toBe(0o600);
    }

    const otherConfigDir = scratchDir("update-config-other");
    vi.stubEnv("PRISM_CONFIG_DIR", otherConfigDir);
    expect(readVersionInstalledAtFile()).toBeNull();
  });

  it("rejects DNS-rebinding Host/Origin headers and converts handler defects to HTTP 500", async () => {
    const port = await ephemeralPort();
    // SAFETY: /health only reads programStartTime from the snapshot.
    const baseSnapshot = { programStartTime: Date.now() } as PrismStateSnapshot;
    const state: AgentStateApi = {
      getSnapshot: () => Effect.succeed(baseSnapshot),
      updateSnapshot: () => Effect.void,
      setAgentPolicy: () => Effect.void,
    };
    // SAFETY: The status server only reads agentHttpPort from the config.
    const config = { agentHttpPort: port } as AppConfig;
    const server = new HttpStatusServer(config, state);
    await Effect.runPromise(server.start());
    try {
      const badHost = await rawRequest(port, "/health", { Host: "evil.example" });
      expect(badHost.status).toBe(403);
      expect(badHost.body).toContain("forbidden_host");

      const badOrigin = await rawRequest(port, "/health", {
        Host: `127.0.0.1:${port}`,
        Origin: "http://evil.example",
      });
      expect(badOrigin.status).toBe(403);
      expect(badOrigin.body).toContain("forbidden_origin");

      const allowed = await rawRequest(port, "/health", {
        Host: `localhost:${port}`,
        Origin: `http://localhost:${port}`,
      });
      expect(allowed.status).toBe(200);
    } finally {
      await Effect.runPromise(server.stop());
    }

    const defectPort = await ephemeralPort();
    const defectState: AgentStateApi = {
      getSnapshot: () =>
        Effect.sync((): PrismStateSnapshot => {
          throw new Error("snapshot defect");
        }),
      updateSnapshot: () => Effect.void,
      setAgentPolicy: () => Effect.void,
    };
    // SAFETY: The status server only reads agentHttpPort from the config.
    const defectConfig = { agentHttpPort: defectPort } as AppConfig;
    const defectServer = new HttpStatusServer(defectConfig, defectState);
    await Effect.runPromise(defectServer.start());
    try {
      const response = await rawRequest(defectPort, "/status", {
        Host: `127.0.0.1:${defectPort}`,
      });
      expect(response.status).toBe(500);
      expect(response.body).toContain("internal_error");
    } finally {
      await Effect.runPromise(defectServer.stop());
    }
  });
});

describe("wallet keystore permission check", () => {
  it("warns on group/world-readable keystore without breaking load, and stays silent at 0600", () => {
    if (process.platform === "win32") return;
    const dir = scratchDir("keystore-perms");
    vi.stubEnv("PRISM_CONFIG_DIR", dir);
    const keypair = Keypair.generate();
    const keystorePath = getWalletKeystorePath();
    fs.writeFileSync(
      keystorePath,
      JSON.stringify({
        pubkey: keypair.publicKey.toBase58(),
        secretKey: Array.from(keypair.secretKey),
      }),
    );
    fs.chmodSync(keystorePath, 0o644);
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    expect(loadKeystoreSecretKeyBase58()).toBe(bs58.encode(keypair.secretKey));
    const warningLines = warnSpy.mock.calls.map(([line]) => String(line)).join("\n");
    expect(warningLines).toContain("insecure permissions");
    expect(warningLines).toContain("chmod 600");

    fs.chmodSync(keystorePath, 0o600);
    warnSpy.mockClear();
    checkKeystorePermissions(keystorePath);
    expect(loadKeystoreSecretKeyBase58()).toBe(bs58.encode(keypair.secretKey));
    expect(warnSpy).not.toHaveBeenCalled();
  });
});

async function ephemeralPort(): Promise<number> {
  const probe = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch: () => new Response("ok"),
  });
  const port = probe.port;
  void probe.stop(true);
  if (port === undefined) throw new Error("ephemeral port probe failed");
  return port;
}

function rawRequest(
  port: number,
  requestPath: string,
  headers: Record<string, string>,
): Promise<{ readonly status: number; readonly body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      { host: "127.0.0.1", port, path: requestPath, method: "GET", headers },
      (res) => {
        let body = "";
        res.setEncoding("utf8");
        res.on("data", (chunk: string) => {
          body += chunk;
        });
        res.on("end", () => resolve({ status: res.statusCode ?? 0, body }));
      },
    );
    req.on("error", reject);
    req.end();
  });
}
