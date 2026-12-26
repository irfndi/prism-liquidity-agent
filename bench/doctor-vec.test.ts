import { describe, expect, it, vi } from "vitest";
import { existsSync } from "fs";
import { fileURLToPath } from "url";
import * as Effect from "effect/Effect";

import { probeVecAvailability } from "../engine/db.js";
import {
  checkConfigWarnings,
  checkMemory,
  checkNativeBindings,
  checkSystemOne,
} from "../cli/doctor.js";
import { ConfigLive, ConfigService, clearConfigWarnings } from "../engine/config-service.js";

const unavailableVecDependencies = {
  loadVec: () => {
    throw new Error("sqlite-vec disabled by the test dependency seam");
  },
  getEmbeddedVec0Path: () => null,
};

function withEnv(key: string, value: string | undefined, run: () => void): void {
  const previous = process.env[key];
  if (value === undefined) {
    delete process.env[key];
  } else {
    process.env[key] = value;
  }
  try {
    run();
  } finally {
    if (previous === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = previous;
    }
  }
}

describe("probeVecAvailability failure surface (bundle path)", () => {
  it("reports unavailable with an error when PRISM_VEC0_PATH points at a nonexistent file", () => {
    const garbagePath = "/nonexistent/prism-doctor-test/vec0.dylib";
    withEnv("PRISM_VEC0_PATH", garbagePath, () => {
      const result = probeVecAvailability(unavailableVecDependencies);
      expect(result.available).toBe(false);
      expect(result.source).toBeNull();
      expect(result.error).not.toBeNull();
      expect(result.error?.length ?? 0).toBeGreaterThan(0);
      expect(result.error).toContain("vec0.dylib");
    });
  });

  it("reports unavailable with an error when PRISM_VEC0_PATH is unset", () => {
    withEnv("PRISM_VEC0_PATH", undefined, () => {
      const result = probeVecAvailability(unavailableVecDependencies);
      expect(result.available).toBe(false);
      expect(result.source).toBeNull();
      expect(result.error).not.toBeNull();
      expect(result.error?.length ?? 0).toBeGreaterThan(0);
    });
  });

  it("reports available via PRISM_VEC0_PATH when the env library loads (skipped where SQLite cannot load extensions)", () => {
    const suffix =
      process.platform === "win32" ? "dll" : process.platform === "darwin" ? "dylib" : "so";
    const pkgName = `sqlite-vec-${process.platform === "win32" ? "windows" : process.platform}-${process.arch}`;
    const libPath = fileURLToPath(
      new URL(`../node_modules/${pkgName}/vec0.${suffix}`, import.meta.url),
    );
    if (!existsSync(libPath)) {
      // Platform extension package not installed; nothing to probe against.
      return;
    }
    withEnv("PRISM_VEC0_PATH", libPath, () => {
      const result = probeVecAvailability(unavailableVecDependencies);
      if (!result.available) {
        // Host SQLite is not extension-capable; skip the positive path.
        return;
      }
      expect(result.source).toBe("env");
      expect(result.error).toBeNull();
    });
  });
});

describe("doctor memory check", () => {
  it("maps an available probe to PASS and reports the load source", () => {
    const result = checkMemory(() => ({ available: true, source: "env", error: null }));
    expect(result.name).toBe("memory");
    expect(result.status).toBe("pass");
    expect(result.message).toContain("env");
  });

  it("maps an unavailable probe to FAIL with remediation and the underlying error", () => {
    const result = checkMemory(() => ({
      available: false,
      source: null,
      error: "This build of sqlite3 does not support dynamic extension loading",
    }));
    expect(result.name).toBe("memory");
    expect(result.status).toBe("fail");
    expect(result.message).toContain(
      process.platform === "darwin" ? "brew install sqlite" : "libsqlite3-0",
    );
    expect(result.message).toContain("PRISM_VEC0_PATH");
    expect(result.message).toContain("does not support dynamic extension loading");
  });

  it("fails through the real probe when every vec0 source is unavailable", () => {
    withEnv("PRISM_VEC0_PATH", "/nonexistent/prism-doctor-test/vec0.dylib", () => {
      const result = checkMemory(() => probeVecAvailability(unavailableVecDependencies));
      expect(result.status).toBe("fail");
      expect(result.message).toContain("unavailable");
    });
  });
});

describe("doctor system-one check", () => {
  it("passes when System One is disabled (default)", () => {
    const result = checkSystemOne({});
    expect(result.name).toBe("system-one");
    expect(result.status).toBe("pass");
    expect(result.message).toContain("Disabled by default");
  });

  it("warns when enabled without Cloudflare credentials", () => {
    const result = checkSystemOne({ SYSTEMONE_ENABLED: "true" });
    expect(result.status).toBe("warn");
    expect(result.message).toContain("CLOUDFLARE_ACCOUNT_ID");
    expect(result.message).toContain("CLOUDFLARE_API_TOKEN");
  });

  it("warns when only one credential is present", () => {
    const result = checkSystemOne({
      SYSTEMONE_ENABLED: "true",
      CLOUDFLARE_ACCOUNT_ID: "acct-1",
    });
    expect(result.status).toBe("warn");
    expect(result.message).toContain("CLOUDFLARE_API_TOKEN");
    expect(result.message).not.toContain("CLOUDFLARE_ACCOUNT_ID,");
  });

  it("passes when enabled with both credentials", () => {
    const result = checkSystemOne({
      SYSTEMONE_ENABLED: "true",
      CLOUDFLARE_ACCOUNT_ID: "acct-1",
      CLOUDFLARE_API_TOKEN: "tok-1",
      SYSTEMONE_CACHE_TTL_MS: "60000",
    });
    expect(result.status).toBe("pass");
    expect(result.message).toContain("60000ms");
  });

  it("recognizes bracketed IPv6 loopback endpoints as local", () => {
    const result = checkSystemOne({
      SYSTEMONE_ENABLED: "true",
      SYSTEMONE_PROVIDER: "ollama",
      SYSTEMONE_MODEL: "custom-decision",
      SYSTEMONE_BASE_URL: "http://[::1]:11434/v1/chat/completions",
    });
    expect(result.status).toBe("pass");
  });

  it("uses the effective runtime configuration selected by the DB sidecar", () => {
    const env = { SYSTEMONE_ENABLED: "true", GEMINI_API_KEY: "gem-key" };
    const result = checkSystemOne(env, {
      systemOneEnabled: true,
      systemOneProvider: "gemini-decisions",
      systemOneModel: "gemini-decision-2",
      systemOneBaseUrl: "",
      systemOneApiKey: "",
      geminiApiKey: "gem-key",
      cloudflareAccountId: "",
      cloudflareApiToken: "",
      systemOneStressHalveEnabled: false,
      systemOneCacheTtlMs: 2_700_000,
      paperTrading: true,
    });
    expect(result.status).toBe("pass");
    expect(result.message).toContain("gemini-decisions");
  });

  it("warns when a credentialed endpoint fails the service transport check", () => {
    const insecure = checkSystemOne({
      SYSTEMONE_ENABLED: "true",
      SYSTEMONE_PROVIDER: "gemini-decisions",
      SYSTEMONE_MODEL: "gemini-decision-2",
      SYSTEMONE_BASE_URL: "http://example.com",
      GEMINI_API_KEY: "gem-key",
    });
    expect(insecure.status).toBe("warn");
    expect(insecure.message).toContain("transport check");

    const secure = checkSystemOne({
      SYSTEMONE_ENABLED: "true",
      SYSTEMONE_PROVIDER: "gemini-decisions",
      SYSTEMONE_MODEL: "gemini-decision-2",
      SYSTEMONE_BASE_URL: "https://example.com",
      GEMINI_API_KEY: "gem-key",
    });
    expect(secure.status).toBe("pass");
  });
});

describe("doctor native-bindings check", () => {
  it("passes (no permanent WARN) and explains the harmless bigint-buffer fallback", () => {
    const result = checkNativeBindings();
    expect(result.name).toBe("native-bindings");
    expect(result.status).toBe("pass");
    expect(result.status).not.toBe("fail");
    expect(result.message).toContain("bigint");
    expect(result.message.toLowerCase()).toContain("pure-js");
    expect(result.message.toLowerCase()).toContain("no action");
  });
});

describe("doctor config warnings", () => {
  it("fails fast on removed AGENT_PROPOSAL_MODE values with an actionable error", async () => {
    clearConfigWarnings();
    vi.stubEnv("AGENT_PROPOSAL_MODE", "veto");
    try {
      let failure = "";
      try {
        await Effect.runPromise(
          Effect.provide(
            Effect.gen(function* () {
              return yield* ConfigService;
            }),
            ConfigLive,
          ),
        );
      } catch (error) {
        failure = error instanceof Error ? error.message : String(error);
      }
      // The v0.8.0 cut: no silent fallback to autonomous. The message points
      // at the two supported modes and the migration command.
      expect(failure).toContain("removed in v0.8.0");
      expect(failure).toContain("supervised");
      expect(failure).toContain("prism config migrate");
    } finally {
      vi.unstubAllEnvs();
      clearConfigWarnings();
    }
  });

  it("passes config-warnings when nothing fell back", () => {
    expect(checkConfigWarnings([])).toMatchObject({
      name: "config-warnings",
      status: "pass",
    });
  });
});
