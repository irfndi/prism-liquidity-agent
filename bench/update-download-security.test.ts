import { afterEach, describe, expect, it } from "vitest";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { downloadAndVerify } from "../cli/lib/update-download.js";

describe("release download redirect hardening", () => {
  const servers: Array<ReturnType<typeof Bun.serve>> = [];
  const dirs: string[] = [];

  afterEach(() => {
    for (const server of servers.splice(0)) void server.stop(true);
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  function tempDir(): string {
    const dir = mkdtempSync(join(tmpdir(), "prism-update-download-"));
    dirs.push(dir);
    return dir;
  }

  it("re-validates redirect hops and rejects downgrade to insecure URLs", async () => {
    const server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch(request) {
        const url = new URL(request.url);
        if (url.pathname === "/redirect-to-http") {
          return new Response(null, {
            status: 302,
            headers: { location: "http://example.com/prism.tar.gz" },
          });
        }
        if (url.pathname === "/redirect-to-metadata") {
          return new Response(null, {
            status: 302,
            headers: { location: "http://169.254.169.254/latest/meta-data/" },
          });
        }
        return new Response("ok");
      },
    });
    servers.push(server);
    const bundle = join(tempDir(), "bundle.tar.gz");
    await expect(
      downloadAndVerify(`http://127.0.0.1:${server.port}/redirect-to-http`, undefined, bundle),
    ).rejects.toThrow(/must use https|redirect/i);
    await expect(
      downloadAndVerify(
        `http://127.0.0.1:${server.port}/redirect-to-metadata`,
        "http://127.0.0.1:1/checksum",
        bundle,
      ),
    ).rejects.toThrow(/must use https|redirect/i);
    expect(() => readFileSync(bundle)).toThrow();
  });

  it("follows bounded secure redirects and verifies the redirected checksum", async () => {
    const payload = Buffer.from("prism release bundle test payload\n");
    const checksum = createHash("sha256").update(payload).digest("hex");
    let hops = 0;
    const server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch(request) {
        const url = new URL(request.url);
        if (url.pathname === "/bundle") {
          return new Response(null, { status: 302, headers: { location: "/assets/bundle" } });
        }
        if (url.pathname === "/assets/bundle") return new Response(payload);
        if (url.pathname === "/checksum") {
          return new Response(`${checksum}  prism.tar.gz\n`);
        }
        if (url.pathname === "/loop") {
          hops += 1;
          return new Response(null, { status: 302, headers: { location: "/loop" } });
        }
        return new Response("not found", { status: 404 });
      },
    });
    servers.push(server);
    const bundle = join(tempDir(), "bundle.tar.gz");
    await downloadAndVerify(
      `http://127.0.0.1:${server.port}/bundle`,
      `http://127.0.0.1:${server.port}/checksum`,
      bundle,
      { pubkey: "" },
    );
    expect(readFileSync(bundle).equals(payload)).toBe(true);

    await expect(
      downloadAndVerify(
        `http://127.0.0.1:${server.port}/loop`,
        `http://127.0.0.1:${server.port}/checksum`,
        join(tempDir(), "loop.tar.gz"),
      ),
    ).rejects.toThrow(/exceeded 5 redirects/i);
    expect(hops).toBeGreaterThan(1);
  });

  it("reuses one timeout signal for every hop in a download redirect chain", async () => {
    const payload = Buffer.from("prism redirect deadline test payload\n");
    const checksum = createHash("sha256").update(payload).digest("hex");
    const server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch(request) {
        const url = new URL(request.url);
        if (url.pathname === "/start") {
          return new Response(null, { status: 302, headers: { location: "/final" } });
        }
        if (url.pathname === "/final") return new Response(payload);
        if (url.pathname === "/checksum") return new Response(`${checksum}  prism.tar.gz\n`);
        return new Response("not found", { status: 404 });
      },
    });
    servers.push(server);
    const seenSignals: Array<AbortSignal | null | undefined> = [];
    const originalFetch = globalThis.fetch;
    // SAFETY: the wrapper preserves fetch's exact signature and delegates to the real implementation.
    globalThis.fetch = ((input: string | URL | Request, init?: RequestInit) => {
      seenSignals.push(init?.signal);
      return originalFetch(input, init);
    }) as typeof fetch;
    try {
      await downloadAndVerify(
        `http://127.0.0.1:${server.port}/start`,
        `http://127.0.0.1:${server.port}/checksum`,
        join(tempDir(), "bundle.tar.gz"),
        { pubkey: "" },
      );
    } finally {
      globalThis.fetch = originalFetch;
    }
    // Bundle redirect hop + final response share one deadline; checksum is a
    // separate download with its own signal.
    expect(seenSignals.length).toBeGreaterThanOrEqual(3);
    expect(seenSignals[0]).toBeDefined();
    expect(seenSignals[0]).toBe(seenSignals[1]);
  });

  it("does not echo malformed checksum body content in the error", async () => {
    const server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch(request) {
        if (new URL(request.url).pathname === "/bundle") return new Response("payload");
        return new Response("reflected-secret-marker-not-a-checksum");
      },
    });
    servers.push(server);
    const bundle = join(tempDir(), "bundle.tar.gz");
    await expect(
      downloadAndVerify(
        `http://127.0.0.1:${server.port}/bundle`,
        `http://127.0.0.1:${server.port}/checksum`,
        bundle,
        { pubkey: "" },
      ),
    ).rejects.toThrow(/malformed/i);
    await expect(
      downloadAndVerify(
        `http://127.0.0.1:${server.port}/bundle`,
        `http://127.0.0.1:${server.port}/checksum`,
        bundle,
        { pubkey: "" },
      ),
    ).rejects.not.toThrow(/reflected-secret-marker/);
  });
});
