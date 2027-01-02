// E2E suite for the prism web worker: runs the real handler against the
// vitest-pool-workers D1 binding and verifies the abuse-hardening invariants
// (anonymous page-view dedupe, uniform signup responses, per-client login
// budgets, and founder-gated analytics).
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { env } from "cloudflare:test";
import worker, { type Env } from "./index";

const testEnv = env as unknown as Env;

const encoder = new TextEncoder();

async function sha256Hex(input: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", encoder.encode(input));
  return Array.from(new Uint8Array(digest))
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");
}

function pageRequest(path: string, ip: string): Request {
  return new Request(`https://example.com${path}`, {
    method: "GET",
    headers: { "CF-Connecting-IP": ip },
  });
}

function formRequest(
  path: string,
  fields: Record<string, string>,
  ip: string,
  headers: Record<string, string> = {},
): Request {
  return new Request(`https://example.com${path}`, {
    method: "POST",
    headers: {
      "Content-Type": "application/x-www-form-urlencoded",
      "CF-Connecting-IP": ip,
      ...headers,
    },
    body: new URLSearchParams(fields).toString(),
  });
}

async function insertSession(userId: string, token: string): Promise<void> {
  await env.DB.prepare(
    `INSERT INTO web_sessions (id, user_id, token_hash, created_at, expires_at)
     VALUES (?, ?, ?, datetime('now'), datetime('now', '+30 days'))`,
  )
    .bind(crypto.randomUUID().replaceAll("-", "").slice(0, 16), userId, await sha256Hex(token))
    .run();
}

beforeAll(async () => {
  await env.DB.prepare(
    `CREATE TABLE IF NOT EXISTS web_users (
      id TEXT PRIMARY KEY,
      email TEXT NOT NULL UNIQUE,
      password_hash TEXT NOT NULL,
      salt TEXT NOT NULL,
      created_at TEXT NOT NULL,
      is_founder INTEGER NOT NULL DEFAULT 0
    )`,
  ).run();
  await env.DB.prepare(
    `CREATE TABLE IF NOT EXISTS web_sessions (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      token_hash TEXT NOT NULL UNIQUE,
      created_at TEXT NOT NULL,
      expires_at TEXT NOT NULL
    )`,
  ).run();
  await env.DB.prepare(
    `CREATE TABLE IF NOT EXISTS web_events (
      id TEXT PRIMARY KEY,
      kind TEXT NOT NULL,
      user_id TEXT,
      path TEXT,
      created_at TEXT NOT NULL
    )`,
  ).run();
  await env.DB.prepare(
    `CREATE TABLE IF NOT EXISTS web_throttle (
      key TEXT PRIMARY KEY,
      count INTEGER NOT NULL,
      window_start TEXT NOT NULL
    )`,
  ).run();
  await env.DB.batch([
    env.DB.prepare("DELETE FROM web_users"),
    env.DB.prepare("DELETE FROM web_sessions"),
    env.DB.prepare("DELETE FROM web_events"),
    env.DB.prepare("DELETE FROM web_throttle"),
  ]);
});

describe("prism web worker", () => {
  it("dedupes anonymous page views per path and IP", async () => {
    const ip = "203.0.113.10";
    await worker.fetch(pageRequest("/login", ip), testEnv);
    await worker.fetch(pageRequest("/login", ip), testEnv);
    await worker.fetch(pageRequest("/signup", ip), testEnv);
    const rows = await env.DB.prepare(
      `SELECT path, COUNT(*) AS n FROM web_events WHERE kind='page_view' GROUP BY path ORDER BY path`,
    ).all<{ path: string; n: number }>();
    expect(rows.results).toEqual([
      { path: "/login", n: 1 },
      { path: "/signup", n: 1 },
    ]);
  }, 30_000);

  it("returns the same redirect for fresh and duplicate signups", async () => {
    const fields = { email: "duplicate@example.com", password: "correct-horse-battery" };
    const first = await worker.fetch(formRequest("/signup", fields, "203.0.113.11"), testEnv);
    const second = await worker.fetch(formRequest("/signup", fields, "203.0.113.12"), testEnv);
    for (const response of [first, second]) {
      expect(response.status).toBe(302);
      expect(response.headers.get("Location")).toBe("/login?registered=1");
    }
    const row = await env.DB.prepare(`SELECT COUNT(*) AS n FROM web_users WHERE email = ?`)
      .bind(fields.email)
      .first<{ n: number }>();
    expect(row?.n).toBe(1);
  }, 30_000);

  it("scopes password attempts to the requesting client", async () => {
    const email = "owner@example.com";
    const password = "correct-horse-battery";
    await worker.fetch(formRequest("/signup", { email, password }, "203.0.113.20"), testEnv);
    const attackerIp = "203.0.113.21";
    for (let attempt = 0; attempt < 10; attempt += 1) {
      const wrong = await worker.fetch(
        formRequest("/login", { email, password: "not-the-password" }, attackerIp),
        testEnv,
      );
      expect(wrong.status).toBe(401);
    }
    const attackerCorrect = await worker.fetch(
      formRequest("/login", { email, password }, attackerIp),
      testEnv,
    );
    expect(attackerCorrect.status).toBe(429);

    const owner = await worker.fetch(
      formRequest("/login", { email, password }, "198.51.100.9"),
      testEnv,
    );
    expect(owner.status).toBe(302);
    expect(owner.headers.get("Set-Cookie")).toContain("prism_session=");
  }, 30_000);

  it("requires the persisted founder flag for aggregate analytics", async () => {
    const email = "founder@example.com";
    await worker.fetch(
      formRequest("/signup", { email, password: "correct-horse-battery" }, "203.0.113.30"),
      testEnv,
    );
    const user = await env.DB.prepare(`SELECT id FROM web_users WHERE email = ?`)
      .bind(email)
      .first<{ id: string }>();
    if (user === null) throw new Error("signup did not create the account");
    const token = "a".repeat(64);
    await insertSession(user.id, token);
    const adminEnv: Env = { ...testEnv, ADMIN_EMAILS: email };
    const dashboardRequest = () =>
      new Request("https://example.com/dashboard", {
        headers: { "CF-Connecting-IP": "203.0.113.31", Cookie: `prism_session=${token}` },
      });
    const beforeHtml = await (await worker.fetch(dashboardRequest(), adminEnv)).text();
    expect(beforeHtml).toContain("Your usage");
    expect(beforeHtml).not.toContain("Usage analytics");

    await env.DB.prepare(`UPDATE web_users SET is_founder = 1 WHERE id = ?`).bind(user.id).run();
    const afterHtml = await (await worker.fetch(dashboardRequest(), adminEnv)).text();
    expect(afterHtml).toContain("Usage analytics");
  }, 30_000);
});

interface UpstreamCall {
  readonly url: string;
  readonly init: RequestInit | undefined;
}

const UPSTREAM_BASE = "https://raw.githubusercontent.com/irfndi/prism-liquidity-agent/main";

function stubUpstream(handler: (url: string, init?: RequestInit) => Response): UpstreamCall[] {
  const calls: UpstreamCall[] = [];
  vi.stubGlobal("fetch", (input: RequestInfo | URL, init?: RequestInit) => {
    const url =
      typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    calls.push({ url, init });
    return Promise.resolve(handler(url, init));
  });
  return calls;
}

function assetRequest(path: string, method = "GET"): Request {
  return new Request(`https://example.com${path}`, { method });
}

async function countEvents(): Promise<number> {
  const row = await env.DB.prepare("SELECT COUNT(*) AS n FROM web_events").first<{ n: number }>();
  return row?.n ?? 0;
}

describe("install and quickstart assets", () => {
  const installBody = "#!/usr/bin/env bash\nset -euo pipefail\necho install\n";
  const startBody = "# Prism quickstart\n\nRun `prism dev`.\n";

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("serves /install.sh with validated headers, edge caching, and no D1 writes", async () => {
    const calls = stubUpstream(() => new Response(installBody, { status: 200 }));
    const eventsBefore = await countEvents();
    const response = await worker.fetch(assetRequest("/install.sh"), testEnv);
    expect(response.status).toBe(200);
    expect(response.headers.get("Content-Type")).toBe("text/plain; charset=utf-8");
    expect(response.headers.get("X-Content-Type-Options")).toBe("nosniff");
    expect(response.headers.get("Referrer-Policy")).toBe("strict-origin-when-cross-origin");
    expect(response.headers.get("X-Frame-Options")).toBe("DENY");
    expect(response.headers.get("Content-Security-Policy")).toContain("default-src 'none'");
    expect(response.headers.get("Cache-Control")).toBe("public, max-age=300");
    expect(await response.text()).toBe(installBody);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toBe(`${UPSTREAM_BASE}/scripts/install.sh`);
    expect(calls[0]?.init?.cf).toEqual({ cacheTtl: 300, cacheEverything: true });
    expect(calls[0]?.init?.signal).toBeInstanceOf(AbortSignal);
    expect(await countEvents()).toBe(eventsBefore);
  });

  it("supports HEAD on both assets without returning a body", async () => {
    stubUpstream(
      (url) => new Response(url.endsWith("/START.md") ? startBody : installBody, { status: 200 }),
    );
    const install = await worker.fetch(assetRequest("/install.sh", "HEAD"), testEnv);
    expect(install.status).toBe(200);
    expect(install.headers.get("Content-Type")).toBe("text/plain; charset=utf-8");
    expect(install.headers.get("Cache-Control")).toBe("public, max-age=300");
    expect(await install.text()).toBe("");

    const start = await worker.fetch(assetRequest("/START.md", "HEAD"), testEnv);
    expect(start.status).toBe(200);
    expect(start.headers.get("Content-Type")).toBe("text/markdown; charset=utf-8");
    expect(await start.text()).toBe("");
  });

  it("serves /START.md as markdown", async () => {
    stubUpstream(() => new Response(startBody, { status: 200 }));
    const response = await worker.fetch(assetRequest("/START.md"), testEnv);
    expect(response.status).toBe(200);
    expect(response.headers.get("Content-Type")).toBe("text/markdown; charset=utf-8");
    expect(response.headers.get("X-Content-Type-Options")).toBe("nosniff");
    expect(response.headers.get("Cache-Control")).toBe("public, max-age=300");
    expect(await response.text()).toBe(startBody);
  });

  it("fails closed with 502 when the install body is not a shell script", async () => {
    stubUpstream(() => new Response("<html>not a script</html>", { status: 200 }));
    const response = await worker.fetch(assetRequest("/install.sh"), testEnv);
    expect(response.status).toBe(502);
    expect(response.headers.get("Content-Type")).toBe("text/plain; charset=utf-8");
    expect(response.headers.get("X-Content-Type-Options")).toBe("nosniff");
    expect(response.headers.get("Content-Security-Policy")).toContain("frame-ancestors 'none'");
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    const body = await response.text();
    expect(body).not.toContain("<html>");
    expect(body).toContain("temporarily unavailable");
  });

  it("fails closed with 502 on upstream errors and empty bodies", async () => {
    stubUpstream(() => new Response("upstream down", { status: 500 }));
    expect((await worker.fetch(assetRequest("/install.sh"), testEnv)).status).toBe(502);
    expect((await worker.fetch(assetRequest("/START.md"), testEnv)).status).toBe(502);

    stubUpstream(() => new Response("   \n", { status: 200 }));
    expect((await worker.fetch(assetRequest("/START.md"), testEnv)).status).toBe(502);
  });

  it("rejects non-GET/HEAD methods", async () => {
    stubUpstream(() => new Response(installBody, { status: 200 }));
    const response = await worker.fetch(
      new Request("https://example.com/install.sh", { method: "POST" }),
      testEnv,
    );
    expect(response.status).toBe(405);
    expect(response.headers.get("Allow")).toBe("GET, HEAD");
    expect(response.headers.get("X-Content-Type-Options")).toBe("nosniff");
    expect(response.headers.get("Content-Security-Policy")).toContain("default-src 'none'");
    expect(response.headers.get("Cache-Control")).toBe("no-store");
  });
});

it("fails closed with 502 on invalid UTF-8 upstream bodies", async () => {
  stubUpstream(
    () =>
      new Response(
        new Uint8Array([0x23, 0x21, 0x2f, 0x62, 0x69, 0x6e, 0x2f, 0x73, 0x68, 0x0a, 0xff]),
        {
          status: 200,
        },
      ),
  );
  const response = await worker.fetch(assetRequest("/install.sh"), testEnv);
  expect(response.status).toBe(502);
});
