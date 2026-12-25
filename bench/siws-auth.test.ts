import { afterEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import * as siwsAuth from "../engine/siws-auth.js";
import {
  formatSiwsMessage as edgeFormatSiwsMessage,
  isValidSolanaAddress,
  parseSiwsMessage,
  verifyEd25519Signature,
} from "../cloudflare/workers/api/lib/siws.js";

const cliIndex = fileURLToPath(new URL("../cli/index.ts", import.meta.url));
const tempDirs: string[] = [];

function makeTempDir(label: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), `prism-siws-${label}-`));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

interface CapturedRequest {
  readonly url: string;
  readonly method: string;
  readonly bodyJson: string | null;
  readonly headers: Headers;
}

type FetchImpl = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

function requestUrlOf(input: string | URL | Request): string {
  if (input instanceof Request) return input.url;
  if (input instanceof URL) return input.toString();
  return input;
}

function parseRequestBody<T>(schema: z.ZodType<T>, request: CapturedRequest | undefined): T | null {
  if (request?.bodyJson === null || request?.bodyJson === undefined) return null;
  const parsed = schema.safeParse(JSON.parse(request.bodyJson));
  return parsed.success ? parsed.data : null;
}

const scopesBodySchema = z.object({ scopes: z.array(z.string()) });
const verifyBodySchema = z.object({
  message: z.string(),
  signature: z.string(),
  scopes: z.array(z.string()),
  label: z.string(),
});
const verifyBodyWithoutLabelSchema = z.object({
  message: z.string(),
  signature: z.string(),
  scopes: z.array(z.string()),
});
const loginJsonSchema = z.object({
  ok: z.boolean(),
  mode: z.string(),
  sessionId: z.string(),
  scopes: z.array(z.string()),
  subjectPubkey: z.string(),
});

interface MockFetchHarness {
  readonly fetchImpl: FetchImpl;
  readonly requests: CapturedRequest[];
}

function makeMockFetch(
  handler: (request: CapturedRequest) => Response | Promise<Response>,
): MockFetchHarness {
  const requests: CapturedRequest[] = [];
  const fetchImpl: FetchImpl = async (input, init) => {
    // SAFETY: every caller in this suite sends a JSON string body (or none).
    const bodyJson = init?.body !== undefined && init.body !== null ? (init.body as string) : null;
    const request: CapturedRequest = {
      url: requestUrlOf(input),
      method: init?.method ?? "GET",
      bodyJson,
      headers: new Headers(init?.headers),
    };
    requests.push(request);
    return handler(request);
  };
  return { fetchImpl, requests };
}

const FIXED_NONCE = {
  nonce: "a".repeat(48),
  domain: "example.com",
  uri: "https://example.com",
  chainId: siwsAuth.SOLANA_MAINNET_CHAIN_ID,
  issuedAt: "2026-12-26T00:00:00.000Z",
  expiresAt: "2026-12-26T00:01:00.000Z",
  ttlSeconds: 60,
} as const;

const FIXED_SESSION = {
  sessionId: `ses_${"1".repeat(32)}`,
  token: `ses_${"1".repeat(32)}.${"2".repeat(64)}`,
  subjectPubkey: "11111111111111111111111111111111",
  scopes: ["telemetry:write", "alerts:write"],
  expiresAt: "2027-01-25T00:00:00.000Z",
} as const;

describe("dedicated local identity keypair", () => {
  it("generates and reuses identity-keypair.json with mode 0600 and never touches trading wallet material", () => {
    const dir = makeTempDir("identity");
    vi.stubEnv("WALLET_PRIVATE_KEY", "trading-wallet-secret-sentinel");
    const first = siwsAuth.loadOrCreateIdentityKeypair({ configDir: dir });
    const file = path.join(dir, "identity-keypair.json");
    expect(existsSync(file)).toBe(true);
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(isValidSolanaAddress(first.publicKey)).toBe(true);
    expect(first.publicKey).not.toBe("trading-wallet-secret-sentinel");

    const raw = readFileSync(file, "utf8");
    expect(raw).not.toContain("trading-wallet-secret-sentinel");
    // SAFETY: the identity file was just written by loadOrCreateIdentityKeypair with this shape.
    const stored = JSON.parse(raw) as {
      version: number;
      algorithm: string;
      publicKey: string;
      secretKey: string;
      createdAt: string;
    };
    expect(stored).toMatchObject({
      version: 1,
      algorithm: "ed25519",
      publicKey: first.publicKey,
    });
    expect(stored.secretKey.length).toBeGreaterThan(0);
    expect(readdirSync(dir)).toEqual(["identity-keypair.json"]);

    const second = siwsAuth.loadOrCreateIdentityKeypair({ configDir: dir });
    expect(second).toEqual(first);
  });

  it("resolves the default keypair path from PRISM_CONFIG_DIR", () => {
    const dir = makeTempDir("identity-default");
    vi.stubEnv("PRISM_CONFIG_DIR", dir);
    const keypair = siwsAuth.loadOrCreateIdentityKeypair();
    expect(existsSync(path.join(dir, "identity-keypair.json"))).toBe(true);
    expect(statSync(path.join(dir, "identity-keypair.json")).mode & 0o777).toBe(0o600);
    expect(isValidSolanaAddress(keypair.publicKey)).toBe(true);
  });

  it("fails closed when identity-keypair.json is corrupted", () => {
    const dir = makeTempDir("identity-corrupt");
    writeFileSync(path.join(dir, "identity-keypair.json"), "{not-json", { mode: 0o600 });
    expect(() => siwsAuth.loadOrCreateIdentityKeypair({ configDir: dir })).toThrow(
      /not valid JSON/,
    );
    writeFileSync(
      path.join(dir, "identity-keypair.json"),
      JSON.stringify({ version: 1, algorithm: "ed25519", publicKey: "bad", secretKey: "bad" }),
      { mode: 0o600 },
    );
    expect(() => siwsAuth.loadOrCreateIdentityKeypair({ configDir: dir })).toThrow(
      /invalid or corrupted/,
    );
  });
});

describe("canonical CAIP-122 SIWS signing round-trip", () => {
  it("builds the same canonical message as the edge verifier and signs it with the identity keypair", async () => {
    const dir = makeTempDir("roundtrip");
    const keypair = siwsAuth.loadOrCreateIdentityKeypair({ configDir: dir });
    const { fetchImpl, requests } = makeMockFetch((request) => {
      if (request.url === "https://edge.example/v1/auth/nonce") {
        return Response.json(FIXED_NONCE);
      }
      if (request.url === "https://edge.example/v1/auth/siws/verify") {
        const parsedBody = parseRequestBody(verifyBodySchema, request);
        if (parsedBody === null) return new Response("bad body", { status: 400 });
        return Response.json({
          sessionId: FIXED_SESSION.sessionId,
          token: FIXED_SESSION.token,
          subjectPubkey: keypair.publicKey,
          scopes: parsedBody.scopes,
          expiresAt: FIXED_SESSION.expiresAt,
        });
      }
      return new Response("not found", { status: 404 });
    });

    const session = await siwsAuth.loginWithSiws({
      apiUrl: "https://edge.example",
      scopes: ["telemetry:write", "alerts:write"],
      keypair,
      configDir: dir,
      fetchImpl,
    });

    expect(requests).toHaveLength(2);
    expect(requests[0]).toMatchObject({
      url: "https://edge.example/v1/auth/nonce",
      method: "POST",
    });
    expect(requests[1]).toMatchObject({
      url: "https://edge.example/v1/auth/siws/verify",
      method: "POST",
    });
    const capturedVerify = parseRequestBody(verifyBodySchema, requests[1]);
    expect(capturedVerify).not.toBeNull();
    if (capturedVerify === null) throw new Error("missing captured verify body");
    const expectedMessage = [
      "example.com wants you to sign in with your Solana account:",
      keypair.publicKey,
      "",
      "Sign in to Prism.",
      "",
      "URI: https://example.com",
      "Version: 1",
      `Chain ID: ${siwsAuth.SOLANA_MAINNET_CHAIN_ID}`,
      `Nonce: ${FIXED_NONCE.nonce}`,
      `Issued At: ${FIXED_NONCE.issuedAt}`,
      `Expiration Time: ${FIXED_NONCE.expiresAt}`,
    ].join("\n");
    expect(capturedVerify.message).toBe(expectedMessage);
    expect(capturedVerify.scopes).toEqual(["telemetry:write", "alerts:write"]);
    expect(capturedVerify.label).toBe("siws-cli");
    expect(
      siwsAuth.formatSiwsMessage({
        domain: FIXED_NONCE.domain,
        address: keypair.publicKey,
        statement: siwsAuth.SIWS_STATEMENT,
        uri: FIXED_NONCE.uri,
        chainId: FIXED_NONCE.chainId,
        nonce: FIXED_NONCE.nonce,
        issuedAt: FIXED_NONCE.issuedAt,
        expirationTime: FIXED_NONCE.expiresAt,
      }),
    ).toBe(expectedMessage);

    // Edge parser + formatter agree byte-for-byte with the local formatter.
    const parsed = parseSiwsMessage(expectedMessage);
    expect(parsed.ok).toBe(true);
    if (parsed.ok) {
      expect(edgeFormatSiwsMessage(parsed.fields)).toBe(expectedMessage);
      expect(parsed.fields.address).toBe(keypair.publicKey);
      expect(parsed.fields.statement).toBe("Sign in to Prism.");
      expect(parsed.fields.nonce).toBe(FIXED_NONCE.nonce);
    }

    const signature = capturedVerify.signature;
    expect(await verifyEd25519Signature(keypair.publicKey, expectedMessage, signature)).toBe(true);
    expect(
      await verifyEd25519Signature(
        keypair.publicKey,
        expectedMessage.replace("Sign in to Prism.", "Sign in to Evil."),
        signature,
      ),
    ).toBe(false);

    expect(session).toEqual({
      sessionId: FIXED_SESSION.sessionId,
      token: FIXED_SESSION.token,
      subjectPubkey: keypair.publicKey,
      scopes: ["telemetry:write", "alerts:write"],
      expiresAt: FIXED_SESSION.expiresAt,
    });
    const sessionFile = path.join(dir, "auth-session.json");
    expect(statSync(sessionFile).mode & 0o777).toBe(0o600);
    expect(siwsAuth.loadAuthSession({ configDir: dir })).toEqual(session);
    expect(siwsAuth.clearAuthSession({ configDir: dir })).toBe(true);
    expect(existsSync(sessionFile)).toBe(false);
    expect(siwsAuth.loadAuthSession({ configDir: dir })).toBeNull();
    expect(siwsAuth.clearAuthSession({ configDir: dir })).toBe(false);
  });

  it("keeps engine and edge formatters identical with optional fields", () => {
    const fields: siwsAuth.SiwsMessageFields = {
      domain: "localhost:8787",
      address: FIXED_SESSION.subjectPubkey,
      statement: "Sign in to Prism.",
      uri: "http://localhost:8787",
      chainId: siwsAuth.SOLANA_MAINNET_CHAIN_ID,
      nonce: "nonce-with_optional-fields-1234",
      issuedAt: "2026-12-26T00:00:00.000Z",
      expirationTime: "2026-12-26T00:01:00.000Z",
      notBefore: "2026-12-26T00:00:00.000Z",
      requestId: "req-1",
      resources: ["https://prism.example/scopes/telemetry:write"],
    };
    expect(siwsAuth.formatSiwsMessage(fields)).toBe(edgeFormatSiwsMessage(fields));
    const parsed = parseSiwsMessage(siwsAuth.formatSiwsMessage(fields));
    expect(parsed.ok).toBe(true);
  });
});

describe("fail-closed edge API URL configuration", () => {
  const fakeSession: siwsAuth.AuthSession = {
    sessionId: FIXED_SESSION.sessionId,
    token: FIXED_SESSION.token,
    subjectPubkey: FIXED_SESSION.subjectPubkey,
    scopes: ["telemetry:write"],
    expiresAt: FIXED_SESSION.expiresAt,
  };

  it("rejects every HTTP helper when PRISM_API_URL is unset without calling fetch", async () => {
    const dir = makeTempDir("unconfigured");
    const calls: string[] = [];
    const fetchImpl: FetchImpl = async (input) => {
      calls.push(requestUrlOf(input));
      throw new Error("fetch must not be called");
    };
    const env = {};

    await expect(siwsAuth.loginWithSiws({ env, configDir: dir, fetchImpl })).rejects.toMatchObject({
      code: "api_url_unconfigured",
    });
    await expect(siwsAuth.startDeviceLogin({ env, fetchImpl })).rejects.toMatchObject({
      code: "api_url_unconfigured",
    });
    await expect(
      siwsAuth.pollDeviceLogin({ deviceCode: "device-code", env, fetchImpl }),
    ).rejects.toMatchObject({ code: "api_url_unconfigured" });
    await expect(
      siwsAuth.fetchWhoami({ env, session: fakeSession, fetchImpl }),
    ).rejects.toMatchObject({ code: "api_url_unconfigured" });
    await expect(
      siwsAuth.listSessions({ env, session: fakeSession, fetchImpl }),
    ).rejects.toMatchObject({ code: "api_url_unconfigured" });
    await expect(
      siwsAuth.revokeSession("ses_other", { env, session: fakeSession, fetchImpl }),
    ).rejects.toMatchObject({ code: "api_url_unconfigured" });
    expect(calls).toEqual([]);

    await expect(
      siwsAuth.loginWithSiws({
        apiUrl: "http://edge.example",
        configDir: dir,
        fetchImpl,
      }),
    ).rejects.toMatchObject({ code: "insecure_api_url" });
    expect(calls).toEqual([]);
  });

  it("allows explicit loopback http endpoints and uses the configured base URL", async () => {
    const { fetchImpl, requests } = makeMockFetch(() =>
      Response.json({
        deviceCode: "d".repeat(64),
        userCode: "ABCD-EFGH",
        verificationUri: "http://127.0.0.1:8787/device",
        expiresIn: 600,
        interval: 5,
      }),
    );
    const started = await siwsAuth.startDeviceLogin({
      apiUrl: "http://127.0.0.1:8787/",
      scopes: ["relay:agent"],
      fetchImpl,
    });
    expect(started.userCode).toBe("ABCD-EFGH");
    expect(requests[0]?.url).toBe("http://127.0.0.1:8787/v1/auth/device/start");
  });
});

describe("mocked edge client calls", () => {
  it("handles the device flow, session reads, and revocation with bearer auth", async () => {
    const dir = makeTempDir("device");
    vi.stubEnv("PRISM_CONFIG_DIR", dir);
    const pollResponses: Response[] = [
      new Response(JSON.stringify({ error: "authorization_pending" }), { status: 400 }),
      Response.json({
        sessionId: FIXED_SESSION.sessionId,
        token: FIXED_SESSION.token,
        tokenType: "Bearer",
        subjectPubkey: FIXED_SESSION.subjectPubkey,
        scopes: ["relay:agent", "signals:subscribe"],
        expiresAt: FIXED_SESSION.expiresAt,
      }),
      new Response(JSON.stringify({ error: "invalid_grant" }), { status: 400 }),
      new Response(JSON.stringify({ error: "access_denied" }), { status: 400 }),
      new Response(JSON.stringify({ error: "expired_token" }), { status: 400 }),
    ];
    const { fetchImpl, requests } = makeMockFetch((request) => {
      if (request.url === "https://edge.example/v1/auth/device/start") {
        return Response.json({
          deviceCode: "device-code-1234567890",
          userCode: "ABCD-EFGH",
          verificationUri: "https://edge.example/device",
          verificationUriComplete: "https://edge.example/device?user_code=ABCD-EFGH",
          expiresIn: 600,
          interval: 5,
        });
      }
      if (request.url === "https://edge.example/v1/auth/device/poll") {
        return (
          pollResponses.shift() ??
          new Response(JSON.stringify({ error: "invalid_grant" }), { status: 400 })
        );
      }
      if (request.url === "https://edge.example/v1/auth/whoami") {
        return Response.json({
          sessionId: FIXED_SESSION.sessionId,
          subjectPubkey: FIXED_SESSION.subjectPubkey,
          scopes: ["relay:agent", "signals:subscribe"],
          createdAt: "2026-12-26T00:00:00.000Z",
          expiresAt: FIXED_SESSION.expiresAt,
        });
      }
      if (request.url === "https://edge.example/v1/auth/sessions") {
        return Response.json({
          sessions: [
            {
              sessionId: FIXED_SESSION.sessionId,
              label: "device-flow",
              scopes: ["relay:agent", "signals:subscribe"],
              createdAt: "2026-12-26T00:00:00.000Z",
              expiresAt: FIXED_SESSION.expiresAt,
              lastUsedAt: null,
              revokedAt: null,
              active: true,
            },
          ],
        });
      }
      if (
        request.url === "https://edge.example/v1/auth/sessions/ses_other" &&
        request.method === "DELETE"
      ) {
        return Response.json({
          ok: true,
          sessionId: "ses_other",
          revokedAt: "2026-12-26T00:05:00.000Z",
        });
      }
      return new Response("not found", { status: 404 });
    });

    const started = await siwsAuth.startDeviceLogin({
      apiUrl: "https://edge.example",
      scopes: ["relay:agent", "signals:subscribe"],
      fetchImpl,
    });
    expect(started).toEqual({
      deviceCode: "device-code-1234567890",
      userCode: "ABCD-EFGH",
      verificationUri: "https://edge.example/device",
      verificationUriComplete: "https://edge.example/device?user_code=ABCD-EFGH",
      expiresIn: 600,
      interval: 5,
    });
    expect(parseRequestBody(scopesBodySchema, requests[0])).toEqual({
      scopes: ["relay:agent", "signals:subscribe"],
    });

    expect(
      await siwsAuth.pollDeviceLogin({
        apiUrl: "https://edge.example",
        deviceCode: started.deviceCode,
        fetchImpl,
      }),
    ).toEqual({ status: "pending" });

    const approved = await siwsAuth.pollDeviceLogin({
      apiUrl: "https://edge.example",
      deviceCode: started.deviceCode,
      fetchImpl,
    });
    expect(approved.status).toBe("approved");
    if (approved.status === "approved") {
      expect(approved.session.scopes).toEqual(["relay:agent", "signals:subscribe"]);
    }

    // Session persisted under the default PRISM_CONFIG_DIR path with mode 0600.
    const sessionFile = path.join(dir, "auth-session.json");
    expect(statSync(sessionFile).mode & 0o777).toBe(0o600);
    expect(siwsAuth.loadAuthSession()).toEqual({
      sessionId: FIXED_SESSION.sessionId,
      token: FIXED_SESSION.token,
      subjectPubkey: FIXED_SESSION.subjectPubkey,
      scopes: ["relay:agent", "signals:subscribe"],
      expiresAt: FIXED_SESSION.expiresAt,
    });

    // Replay of a consumed device code and RFC 8628 denial/expiry map cleanly.
    expect(
      await siwsAuth.pollDeviceLogin({
        apiUrl: "https://edge.example",
        deviceCode: started.deviceCode,
        fetchImpl,
      }),
    ).toEqual({ status: "error", code: "invalid_grant", message: "invalid_grant" });
    expect(
      await siwsAuth.pollDeviceLogin({
        apiUrl: "https://edge.example",
        deviceCode: started.deviceCode,
        fetchImpl,
      }),
    ).toEqual({ status: "denied" });
    expect(
      await siwsAuth.pollDeviceLogin({
        apiUrl: "https://edge.example",
        deviceCode: started.deviceCode,
        fetchImpl,
      }),
    ).toEqual({ status: "expired" });

    const whoami = await siwsAuth.fetchWhoami({
      apiUrl: "https://edge.example",
      fetchImpl,
    });
    expect(whoami).toEqual({
      sessionId: FIXED_SESSION.sessionId,
      subjectPubkey: FIXED_SESSION.subjectPubkey,
      scopes: ["relay:agent", "signals:subscribe"],
      createdAt: "2026-12-26T00:00:00.000Z",
      expiresAt: FIXED_SESSION.expiresAt,
    });
    const whoamiRequest = requests.find((r) => r.url.endsWith("/v1/auth/whoami"));
    expect(whoamiRequest?.headers.get("authorization")).toBe(`Bearer ${FIXED_SESSION.token}`);

    const listed = await siwsAuth.listSessions({
      apiUrl: "https://edge.example",
      fetchImpl,
    });
    expect(listed.sessions).toHaveLength(1);
    expect(listed.sessions[0]?.sessionId).toBe(FIXED_SESSION.sessionId);
    expect(JSON.stringify(listed)).not.toContain(FIXED_SESSION.token);

    const revoked = await siwsAuth.revokeSession("ses_other", {
      apiUrl: "https://edge.example",
      fetchImpl,
    });
    expect(revoked).toEqual({
      sessionId: "ses_other",
      revokedAt: "2026-12-26T00:05:00.000Z",
    });
    const revokeRequest = requests.find((r) => r.url.endsWith("/v1/auth/sessions/ses_other"));
    expect(revokeRequest?.method).toBe("DELETE");
    expect(revokeRequest?.headers.get("authorization")).toBe(`Bearer ${FIXED_SESSION.token}`);

    expect(siwsAuth.clearAuthSession()).toBe(true);
    expect(siwsAuth.loadAuthSession()).toBeNull();
  });

  it("rejects scope input outside the allowlist before making a network call", async () => {
    const dir = makeTempDir("scopes");
    const calls: string[] = [];
    const fetchImpl: FetchImpl = async (input) => {
      calls.push(requestUrlOf(input));
      return Response.json({});
    };
    await expect(
      siwsAuth.loginWithSiws({
        apiUrl: "https://edge.example",
        scopes: "telemetry:write,root:all",
        configDir: dir,
        fetchImpl,
      }),
    ).rejects.toMatchObject({ code: "invalid_scope" });
    expect(calls).toEqual([]);
  });

  it("maps unauthorized whoami responses to a typed error", async () => {
    const { fetchImpl } = makeMockFetch(
      () => new Response(JSON.stringify({ error: "Unauthorized" }), { status: 401 }),
    );
    await expect(
      siwsAuth.fetchWhoami({
        apiUrl: "https://edge.example",
        session: {
          sessionId: FIXED_SESSION.sessionId,
          token: FIXED_SESSION.token,
          subjectPubkey: FIXED_SESSION.subjectPubkey,
          scopes: ["telemetry:write"],
          expiresAt: FIXED_SESSION.expiresAt,
        },
        fetchImpl,
      }),
    ).rejects.toMatchObject({ code: "unauthorized", status: 401 });
  });
});

describe("prism auth CLI (loopback stub E2E)", () => {
  it("logs in with SIWS, persists 0600 files, queries whoami/sessions, and logs out", async () => {
    const dir = makeTempDir("cli");
    const capturedVerifyBodies: Array<z.infer<typeof verifyBodyWithoutLabelSchema>> = [];
    const revokedIds: string[] = [];
    const server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      async fetch(request) {
        const url = new URL(request.url);
        if (url.pathname === "/v1/auth/nonce") {
          return Response.json(FIXED_NONCE);
        }
        if (url.pathname === "/v1/auth/siws/verify") {
          const parsedBody = verifyBodyWithoutLabelSchema.safeParse(await request.json());
          if (!parsedBody.success) return new Response("bad body", { status: 400 });
          capturedVerifyBodies.push(parsedBody.data);
          const parsedMessage = parseSiwsMessage(parsedBody.data.message);
          const subjectPubkey = parsedMessage.ok
            ? parsedMessage.fields.address
            : "11111111111111111111111111111111";
          return Response.json({
            sessionId: FIXED_SESSION.sessionId,
            token: FIXED_SESSION.token,
            subjectPubkey,
            scopes: parsedBody.data.scopes,
            expiresAt: FIXED_SESSION.expiresAt,
          });
        }
        if (url.pathname === "/v1/auth/whoami") {
          if (request.headers.get("authorization") !== `Bearer ${FIXED_SESSION.token}`) {
            return new Response(JSON.stringify({ error: "Unauthorized" }), { status: 401 });
          }
          return Response.json({
            sessionId: FIXED_SESSION.sessionId,
            subjectPubkey: "11111111111111111111111111111111",
            scopes: ["telemetry:write"],
            createdAt: "2026-12-26T00:00:00.000Z",
            expiresAt: FIXED_SESSION.expiresAt,
          });
        }
        if (url.pathname === "/v1/auth/sessions") {
          return Response.json({
            sessions: [
              {
                sessionId: FIXED_SESSION.sessionId,
                label: "siws-cli",
                scopes: ["telemetry:write"],
                createdAt: "2026-12-26T00:00:00.000Z",
                expiresAt: FIXED_SESSION.expiresAt,
                lastUsedAt: null,
                revokedAt: null,
                active: true,
              },
            ],
          });
        }
        if (url.pathname.startsWith("/v1/auth/sessions/") && request.method === "DELETE") {
          const sessionId = decodeURIComponent(url.pathname.slice("/v1/auth/sessions/".length));
          revokedIds.push(sessionId);
          return Response.json({
            ok: true,
            sessionId,
            revokedAt: "2026-12-26T00:05:00.000Z",
          });
        }
        return new Response("not found", { status: 404 });
      },
    });
    const port = server.port;
    if (port === undefined) throw new Error("server port unavailable");
    const apiUrl = `http://127.0.0.1:${port}`;
    const baseEnv: NodeJS.ProcessEnv = {
      ...process.env,
      PRISM_CONFIG_DIR: dir,
      PRISM_API_URL: "",
    };
    delete baseEnv.PRISM_API_KEY;

    async function runCli(
      args: string[],
    ): Promise<{ exitCode: number; stdout: string; stderr: string }> {
      const proc = Bun.spawn([process.execPath, cliIndex, ...args], {
        cwd: dir,
        env: baseEnv,
        stdin: "ignore",
        stdout: "pipe",
        stderr: "pipe",
      });
      const exitCode = await proc.exited;
      const stdout = await new Response(proc.stdout).text();
      const stderr = await new Response(proc.stderr).text();
      return { exitCode, stdout, stderr };
    }

    try {
      const login = await runCli([
        "login",
        "--siws",
        "--api-url",
        apiUrl,
        "--scopes",
        "telemetry:write",
        "--json",
      ]);
      expect(login.exitCode, login.stderr).toBe(0);
      const loginJson = loginJsonSchema.parse(JSON.parse(login.stdout));
      expect(loginJson).toMatchObject({
        ok: true,
        mode: "siws",
        sessionId: FIXED_SESSION.sessionId,
        scopes: ["telemetry:write"],
      });
      const identityFile = path.join(dir, "identity-keypair.json");
      const sessionFile = path.join(dir, "auth-session.json");
      expect(statSync(identityFile).mode & 0o777).toBe(0o600);
      expect(statSync(sessionFile).mode & 0o777).toBe(0o600);
      const capturedVerify = capturedVerifyBodies[0];
      if (capturedVerify === undefined) throw new Error("missing captured verify body");
      expect(capturedVerify.scopes).toEqual(["telemetry:write"]);
      expect(
        await verifyEd25519Signature(
          loginJson.subjectPubkey,
          capturedVerify.message,
          capturedVerify.signature,
        ),
      ).toBe(true);
      const parsed = parseSiwsMessage(capturedVerify.message);
      expect(parsed.ok).toBe(true);

      const whoami = await runCli(["auth", "whoami", "--api-url", apiUrl, "--json"]);
      expect(whoami.exitCode, whoami.stderr).toBe(0);
      expect(JSON.parse(whoami.stdout)).toMatchObject({
        ok: true,
        sessionId: FIXED_SESSION.sessionId,
      });

      const sessions = await runCli(["auth", "sessions", "--api-url", apiUrl, "--json"]);
      expect(sessions.exitCode, sessions.stderr).toBe(0);
      expect(JSON.parse(sessions.stdout)).toMatchObject({
        ok: true,
        sessions: [{ sessionId: FIXED_SESSION.sessionId }],
      });

      const revokeOther = await runCli([
        "auth",
        "revoke",
        "ses_other",
        "--api-url",
        apiUrl,
        "--json",
      ]);
      expect(revokeOther.exitCode, revokeOther.stderr).toBe(0);
      expect(JSON.parse(revokeOther.stdout)).toMatchObject({
        ok: true,
        command: "auth revoke",
        sessionId: "ses_other",
        localCleared: false,
      });

      const logout = await runCli(["logout", "--api-url", apiUrl, "--json"]);
      expect(logout.exitCode, logout.stderr).toBe(0);
      expect(JSON.parse(logout.stdout)).toMatchObject({
        ok: true,
        loggedOut: true,
        revoked: true,
        localCleared: true,
      });
      expect(revokedIds).toEqual(["ses_other", FIXED_SESSION.sessionId]);
      expect(existsSync(sessionFile)).toBe(false);

      // Fail-closed unconfigured PRISM_API_URL in the CLI (clear error, no network).
      const unconfigured = await runCli(["auth", "whoami", "--json"]);
      expect(unconfigured.exitCode).toBe(1);
      expect(JSON.parse(unconfigured.stdout)).toMatchObject({
        ok: false,
        code: "api_url_unconfigured",
      });
    } finally {
      await server.stop(true);
    }
  }, 60_000);
});
