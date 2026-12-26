import { describe, it, expect, beforeAll, beforeEach } from "vitest";
import { env, createExecutionContext } from "cloudflare:test";
import worker, { type Env } from "./index";
import { buildRequest } from "./test-utils";
import {
  encodeBase58,
  formatSiwsMessage,
  sha256Hex,
  verifyEd25519Signature,
} from "./lib/siws";

const testEnv = env as unknown as Env;

const SIWS_SCHEMA = [
  `CREATE TABLE IF NOT EXISTS rate_limits (
    key TEXT PRIMARY KEY,
    count INTEGER NOT NULL DEFAULT 0,
    updated_at INTEGER NOT NULL DEFAULT (unixepoch())
  )`,
  `CREATE TABLE IF NOT EXISTS auth_sessions (
    id TEXT PRIMARY KEY,
    subject_pubkey TEXT NOT NULL,
    label TEXT,
    token_hash TEXT NOT NULL UNIQUE,
    scopes_json TEXT NOT NULL,
    created_at TEXT NOT NULL,
    expires_at TEXT NOT NULL,
    last_used_at TEXT,
    revoked_at TEXT
  )`,
  `CREATE TABLE IF NOT EXISTS auth_device_codes (
    device_code_hash TEXT PRIMARY KEY,
    user_code TEXT NOT NULL,
    scopes_json TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'pending',
    subject_pubkey TEXT,
    session_id TEXT,
    expires_at TEXT NOT NULL,
    created_at TEXT NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS auth_nonces (
    nonce TEXT PRIMARY KEY,
    domain TEXT NOT NULL,
    uri TEXT NOT NULL,
    chain_id TEXT NOT NULL,
    issued_at TEXT NOT NULL,
    expires_at_ms INTEGER NOT NULL,
    created_at TEXT NOT NULL
  )`,
];

async function setupSchema(db: D1Database): Promise<void> {
  for (const statement of SIWS_SCHEMA) {
    await db.prepare(statement).run();
  }
}

interface TestKeypair {
  readonly publicKey: string;
  readonly privateKey: CryptoKey;
}

function base64UrlDecode(value: string): Uint8Array {
  const padded =
    value.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - (value.length % 4)) % 4);
  const binary = atob(padded);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) {
    bytes[index] = binary.charCodeAt(index);
  }
  return bytes;
}

async function generateTestKeypair(): Promise<TestKeypair> {
  const pair = (await crypto.subtle.generateKey("Ed25519", true, [
    "sign",
    "verify",
  ])) as CryptoKeyPair;
  const jwk = (await crypto.subtle.exportKey("jwk", pair.publicKey)) as JsonWebKey;
  if (typeof jwk.x !== "string") throw new Error("Ed25519 JWK missing x");
  return { publicKey: encodeBase58(base64UrlDecode(jwk.x)), privateKey: pair.privateKey };
}

async function signMessage(keypair: TestKeypair, message: string): Promise<string> {
  const signature = await crypto.subtle.sign(
    "Ed25519",
    keypair.privateKey,
    new TextEncoder().encode(message),
  );
  return encodeBase58(new Uint8Array(signature));
}

interface NonceResponse {
  readonly nonce: string;
  readonly domain: string;
  readonly uri: string;
  readonly chainId: string;
  readonly issuedAt: string;
  readonly expiresAt: string;
  readonly ttlSeconds: number;
}

interface SessionResponse {
  readonly sessionId: string;
  readonly token: string;
  readonly subjectPubkey: string;
  readonly scopes: ReadonlyArray<string>;
  readonly expiresAt: string;
}

interface SiwsProof {
  readonly nonce: NonceResponse;
  readonly message: string;
  readonly signature: string;
}

function requestWithIp(
  method: string,
  path: string,
  body?: unknown,
  headers: Record<string, string> = {},
  ip = "10.0.0.1",
): Request {
  return buildRequest(method, path, body, { "CF-Connecting-IP": ip, ...headers });
}

async function requestNonce(ip = "10.0.0.1"): Promise<NonceResponse> {
  const response = await worker.fetch(
    requestWithIp("POST", "/v1/auth/nonce", {}, {}, ip),
    testEnv,
    createExecutionContext(),
  );
  expect(response.status).toBe(200);
  return (await response.json()) as NonceResponse;
}

async function createSiwsProof(
  keypair: TestKeypair,
  overrides: {
    readonly ip?: string;
    readonly domain?: string;
    readonly nonce?: string;
    readonly expirationTime?: string;
    readonly statement?: string;
  } = {},
): Promise<SiwsProof> {
  const ip = overrides.ip ?? "10.0.0.1";
  const nonce = await requestNonce(ip);
  const message = formatSiwsMessage({
    domain: overrides.domain ?? nonce.domain,
    address: keypair.publicKey,
    statement: overrides.statement ?? "Sign in to Prism.",
    uri: nonce.uri,
    chainId: nonce.chainId,
    nonce: overrides.nonce ?? nonce.nonce,
    issuedAt: nonce.issuedAt,
    expirationTime: overrides.expirationTime ?? nonce.expiresAt,
  });
  const signature = await signMessage(keypair, message);
  return { nonce, message, signature };
}

async function verifySiws(
  keypair: TestKeypair,
  options: {
    readonly ip?: string;
    readonly scopes?: ReadonlyArray<string>;
    readonly label?: string;
  } = {},
): Promise<{ response: Response; proof: SiwsProof }> {
  const ip = options.ip ?? "10.0.0.1";
  const proof = await createSiwsProof(keypair, { ip });
  const body = {
    message: proof.message,
    signature: proof.signature,
    scopes: options.scopes ?? ["telemetry:write", "alerts:write"],
    ...(options.label !== undefined ? { label: options.label } : {}),
  };
  const response = await worker.fetch(
    requestWithIp("POST", "/v1/auth/siws/verify", body, {}, ip),
    testEnv,
    createExecutionContext(),
  );
  return { response, proof };
}

async function loginSession(keypair: TestKeypair, ip = "10.0.0.1"): Promise<SessionResponse> {
  const { response } = await verifySiws(keypair, { ip });
  expect(response.status).toBe(200);
  return (await response.json()) as SessionResponse;
}

describe("SIWS / CAIP-122 auth + RFC 8628 device flow", () => {
  beforeAll(async () => {
    await setupSchema(env.DB);
  });

  beforeEach(async () => {
    for (const table of [
      "auth_sessions",
      "auth_device_codes",
      "auth_nonces",
      "rate_limits",
    ]) {
      await env.DB.prepare(`DELETE FROM ${table}`).run();
    }
  });

  it("issues a 60s single-use nonce bound to the request domain and rejects domain overrides", async () => {
    const response = await worker.fetch(
      requestWithIp("POST", "/v1/auth/nonce", {}),
      testEnv,
      createExecutionContext(),
    );
    expect(response.status).toBe(200);
    const nonce = (await response.json()) as NonceResponse;
    expect(nonce.domain).toBe("example.com");
    expect(nonce.uri).toBe("https://example.com");
    expect(nonce.chainId).toMatch(/^solana:/);
    expect(nonce.ttlSeconds).toBe(60);
    expect(Date.parse(nonce.expiresAt) - Date.parse(nonce.issuedAt)).toBe(60_000);

    const mismatch = await worker.fetch(
      requestWithIp("POST", "/v1/auth/nonce", { domain: "evil.example" }),
      testEnv,
      createExecutionContext(),
    );
    expect(mismatch.status).toBe(400);
    expect(await mismatch.json()).toMatchObject({ error: "domain_mismatch" });
  });

  it("verifies a valid SIWS signature, stores only the token hash, and authenticates whoami", async () => {
    const keypair = await generateTestKeypair();
    const { response, proof } = await verifySiws(keypair, {
      scopes: ["telemetry:write", "alerts:write"],
      label: "cli-test",
    });
    expect(response.status).toBe(200);
    const session = (await response.json()) as SessionResponse;
    expect(session.subjectPubkey).toBe(keypair.publicKey);
    expect(session.scopes).toEqual(["telemetry:write", "alerts:write"]);
    expect(session.sessionId).toMatch(/^ses_[0-9a-f]{32}$/);
    expect(session.token.startsWith(`${session.sessionId}.`)).toBe(true);
    expect(session.expiresAt).toBeTruthy();

    const row = await env.DB.prepare(
      "SELECT id, subject_pubkey, label, token_hash, scopes_json FROM auth_sessions WHERE id = ?",
    )
      .bind(session.sessionId)
      .first<{
        id: string;
        subject_pubkey: string;
        label: string;
        token_hash: string;
        scopes_json: string;
      }>();
    expect(row?.subject_pubkey).toBe(keypair.publicKey);
    expect(row?.label).toBe("cli-test");
    expect(row?.token_hash).toBe(await sha256Hex(session.token));
    expect(row?.token_hash).not.toBe(session.token);
    expect(row?.token_hash).not.toContain(session.token);
    expect(JSON.parse(row?.scopes_json ?? "[]")).toEqual(["telemetry:write", "alerts:write"]);

    const whoami = await worker.fetch(
      requestWithIp("GET", "/v1/auth/whoami", undefined, {
        Authorization: `Bearer ${session.token}`,
      }),
      testEnv,
      createExecutionContext(),
    );
    expect(whoami.status).toBe(200);
    const whoamiBody = (await whoami.json()) as {
      sessionId: string;
      subjectPubkey: string;
      scopes: string[];
      createdAt: string;
      expiresAt: string;
    };
    expect(whoamiBody.sessionId).toBe(session.sessionId);
    expect(whoamiBody.subjectPubkey).toBe(keypair.publicKey);
    expect(whoamiBody.scopes).toEqual(["telemetry:write", "alerts:write"]);
    expect(whoamiBody.createdAt).toBeTruthy();
    expect(whoamiBody.expiresAt).toBe(session.expiresAt);

    // Proof sanity check: the raw message verifies with the edge verifier.
    expect(await verifyEd25519Signature(keypair.publicKey, proof.message, proof.signature)).toBe(
      true,
    );

    const anonymous = await worker.fetch(
      requestWithIp("GET", "/v1/auth/whoami"),
      testEnv,
      createExecutionContext(),
    );
    expect(anonymous.status).toBe(401);
  });

  it("rejects a replayed nonce / verification request fail-closed", async () => {
    const keypair = await generateTestKeypair();
    const proof = await createSiwsProof(keypair);
    const body = {
      message: proof.message,
      signature: proof.signature,
      scopes: ["telemetry:write"],
    };
    const first = await worker.fetch(
      requestWithIp("POST", "/v1/auth/siws/verify", body),
      testEnv,
      createExecutionContext(),
    );
    expect(first.status).toBe(200);

    const replay = await worker.fetch(
      requestWithIp("POST", "/v1/auth/siws/verify", body),
      testEnv,
      createExecutionContext(),
    );
    expect(replay.status).toBe(401);
    expect(await replay.json()).toMatchObject({ error: "invalid_or_expired_nonce" });
    const count = await env.DB.prepare("SELECT COUNT(*) as n FROM auth_sessions").first<{
      n: number;
    }>();
    expect(count?.n).toBe(1);
  });

  it("rejects tampered messages, tampered signatures, and malformed base58", async () => {
    const keypair = await generateTestKeypair();
    const otherKeypair = await generateTestKeypair();
    const proof = await createSiwsProof(keypair);

    const tamperedMessage = proof.message.replace("Sign in to Prism.", "Sign in to Evil.");
    const tampered = await worker.fetch(
      requestWithIp("POST", "/v1/auth/siws/verify", {
        message: tamperedMessage,
        signature: proof.signature,
        scopes: ["telemetry:write"],
      }),
      testEnv,
      createExecutionContext(),
    );
    expect(tampered.status).toBe(401);
    expect(await tampered.json()).toMatchObject({ error: "invalid_signature" });

    const wrongSignerProof = await createSiwsProof(keypair);
    const wrongSignerSignature = await signMessage(otherKeypair, wrongSignerProof.message);
    const wrongSigner = await worker.fetch(
      requestWithIp("POST", "/v1/auth/siws/verify", {
        message: wrongSignerProof.message,
        signature: wrongSignerSignature,
        scopes: ["telemetry:write"],
      }),
      testEnv,
      createExecutionContext(),
    );
    expect(wrongSigner.status).toBe(401);
    expect(await wrongSigner.json()).toMatchObject({ error: "invalid_signature" });

    const malformedProof = await createSiwsProof(keypair);
    const malformed = await worker.fetch(
      requestWithIp("POST", "/v1/auth/siws/verify", {
        message: malformedProof.message,
        signature: "0OIl-not-base58",
        scopes: ["telemetry:write"],
      }),
      testEnv,
      createExecutionContext(),
    );
    expect(malformed.status).toBe(401);

    const malformedAddressProof = await createSiwsProof(keypair);
    const badAddressMessage = malformedAddressProof.message.replace(
      keypair.publicKey,
      "not-a-valid-solana-address",
    );
    const malformedAddress = await worker.fetch(
      requestWithIp("POST", "/v1/auth/siws/verify", {
        message: badAddressMessage,
        signature: malformedAddressProof.signature,
        scopes: ["telemetry:write"],
      }),
      testEnv,
      createExecutionContext(),
    );
    expect(malformedAddress.status).toBe(401);
    expect(await malformedAddress.json()).toMatchObject({ error: "invalid_address" });
  });

  it("rejects expired timestamps, domain mismatch, and nonce mismatch", async () => {
    const keypair = await generateTestKeypair();

    const expiredProof = await createSiwsProof(keypair, {
      expirationTime: new Date(Date.now() - 5_000).toISOString(),
    });
    const expired = await worker.fetch(
      requestWithIp("POST", "/v1/auth/siws/verify", {
        message: expiredProof.message,
        signature: expiredProof.signature,
        scopes: ["telemetry:write"],
      }),
      testEnv,
      createExecutionContext(),
    );
    expect(expired.status).toBe(401);
    expect(await expired.json()).toMatchObject({ error: "expired_timestamp" });

    const domainProof = await createSiwsProof(keypair, { domain: "evil.example" });
    const domain = await worker.fetch(
      requestWithIp("POST", "/v1/auth/siws/verify", {
        message: domainProof.message,
        signature: domainProof.signature,
        scopes: ["telemetry:write"],
      }),
      testEnv,
      createExecutionContext(),
    );
    expect(domain.status).toBe(401);
    expect(await domain.json()).toMatchObject({ error: "domain_mismatch" });

    const nonceProof = await createSiwsProof(keypair, {
      nonce: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
    });
    const nonce = await worker.fetch(
      requestWithIp("POST", "/v1/auth/siws/verify", {
        message: nonceProof.message,
        signature: nonceProof.signature,
        scopes: ["telemetry:write"],
      }),
      testEnv,
      createExecutionContext(),
    );
    expect(nonce.status).toBe(401);
    expect(await nonce.json()).toMatchObject({ error: "invalid_or_expired_nonce" });
  });

  it("rejects unknown scopes and accepts the full allowlist", async () => {
    const keypair = await generateTestKeypair();
    const proof = await createSiwsProof(keypair);
    const unknownScope = await worker.fetch(
      requestWithIp("POST", "/v1/auth/siws/verify", {
        message: proof.message,
        signature: proof.signature,
        scopes: ["telemetry:write", "root:all"],
      }),
      testEnv,
      createExecutionContext(),
    );
    expect(unknownScope.status).toBe(400);
    expect(await unknownScope.json()).toMatchObject({ error: "invalid_scope" });
    const sessionsAfterReject = await env.DB.prepare("SELECT COUNT(*) as n FROM auth_sessions").first<{
      n: number;
    }>();
    expect(sessionsAfterReject?.n).toBe(0);

    const allScopes = [
      "telemetry:write",
      "alerts:write",
      "relay:agent",
      "relay:client",
      "signals:publish",
      "signals:subscribe",
    ];
    const valid = await worker.fetch(
      requestWithIp("POST", "/v1/auth/siws/verify", {
        message: proof.message,
        signature: proof.signature,
        scopes: allScopes,
      }),
      testEnv,
      createExecutionContext(),
    );
    expect(valid.status).toBe(200);
    expect(await valid.json()).toMatchObject({ scopes: allScopes });
  });

  it("caps auth request bodies with 413", async () => {
    const oversized = await worker.fetch(
      requestWithIp("POST", "/v1/auth/nonce", { padding: "x".repeat(17_000) }),
      testEnv,
      createExecutionContext(),
    );
    expect(oversized.status).toBe(413);

    const oversizedVerify = await worker.fetch(
      requestWithIp("POST", "/v1/auth/siws/verify", { padding: "x".repeat(17_000) }),
      testEnv,
      createExecutionContext(),
    );
    expect(oversizedVerify.status).toBe(413);
  });

  it("runs the RFC 8628 device flow: start → pending → approve → poll → replay fails", async () => {
    const keypair = await generateTestKeypair();
    const start = await worker.fetch(
      requestWithIp("POST", "/v1/auth/device/start", {
        scopes: ["relay:agent", "signals:subscribe"],
      }),
      testEnv,
      createExecutionContext(),
    );
    expect(start.status).toBe(200);
    const started = (await start.json()) as {
      deviceCode: string;
      userCode: string;
      verificationUri: string;
      expiresIn: number;
      interval: number;
    };
    expect(started.deviceCode).toMatch(/^[0-9a-f]{64}$/);
    expect(started.userCode).toMatch(/^[A-Z2-9]{4}-[A-Z2-9]{4}$/);
    expect(started.verificationUri).toBe("https://example.com/device");
    expect(started.expiresIn).toBe(600);
    expect(started.interval).toBe(5);

    const stored = await env.DB.prepare(
      "SELECT device_code_hash, status FROM auth_device_codes WHERE user_code = ?",
    )
      .bind(started.userCode)
      .first<{ device_code_hash: string; status: string }>();
    expect(stored?.status).toBe("pending");
    expect(stored?.device_code_hash).toBe(await sha256Hex(started.deviceCode));
    expect(stored?.device_code_hash).not.toBe(started.deviceCode);

    const pending = await worker.fetch(
      requestWithIp("POST", "/v1/auth/device/poll", { deviceCode: started.deviceCode }),
      testEnv,
      createExecutionContext(),
    );
    expect(pending.status).toBe(400);
    expect(await pending.json()).toMatchObject({ error: "authorization_pending" });

    const approvalProof = await createSiwsProof(keypair);
    const approve = await worker.fetch(
      requestWithIp("POST", "/v1/auth/device/approve", {
        userCode: started.userCode,
        decision: "approve",
        message: approvalProof.message,
        signature: approvalProof.signature,
      }),
      testEnv,
      createExecutionContext(),
    );
    expect(approve.status).toBe(200);
    expect(await approve.json()).toMatchObject({
      ok: true,
      userCode: started.userCode,
      status: "approved",
      subjectPubkey: keypair.publicKey,
    });

    const poll = await worker.fetch(
      requestWithIp("POST", "/v1/auth/device/poll", { deviceCode: started.deviceCode }),
      testEnv,
      createExecutionContext(),
    );
    expect(poll.status).toBe(200);
    const session = (await poll.json()) as SessionResponse & { tokenType: string };
    expect(session.subjectPubkey).toBe(keypair.publicKey);
    expect(session.scopes).toEqual(["relay:agent", "signals:subscribe"]);
    expect(session.tokenType).toBe("Bearer");
    expect(session.token.startsWith(`${session.sessionId}.`)).toBe(true);

    const consumed = await env.DB.prepare(
      "SELECT status, session_id FROM auth_device_codes WHERE device_code_hash = ?",
    )
      .bind(await sha256Hex(started.deviceCode))
      .first<{ status: string; session_id: string }>();
    expect(consumed).toEqual({ status: "consumed", session_id: session.sessionId });

    const replay = await worker.fetch(
      requestWithIp("POST", "/v1/auth/device/poll", { deviceCode: started.deviceCode }),
      testEnv,
      createExecutionContext(),
    );
    expect(replay.status).toBe(400);
    expect(await replay.json()).toMatchObject({ error: "invalid_grant" });

    const whoami = await worker.fetch(
      requestWithIp("GET", "/v1/auth/whoami", undefined, {
        Authorization: `Bearer ${session.token}`,
      }),
      testEnv,
      createExecutionContext(),
    );
    expect(whoami.status).toBe(200);
  });

  it("supports device deny via an active session, expiry, and rejects unauthenticated approve", async () => {
    const keypair = await generateTestKeypair();
    const session = await loginSession(keypair);

    const startDeny = await worker.fetch(
      requestWithIp("POST", "/v1/auth/device/start", { scopes: ["telemetry:write"] }),
      testEnv,
      createExecutionContext(),
    );
    const denyStarted = (await startDeny.json()) as { deviceCode: string; userCode: string };

    const unauthenticated = await worker.fetch(
      requestWithIp("POST", "/v1/auth/device/approve", {
        userCode: denyStarted.userCode,
        decision: "approve",
      }),
      testEnv,
      createExecutionContext(),
    );
    expect(unauthenticated.status).toBe(400);
    expect(await unauthenticated.json()).toMatchObject({ error: "message is required" });

    const denyApprove = await worker.fetch(
      requestWithIp(
        "POST",
        "/v1/auth/device/approve",
        { userCode: denyStarted.userCode, decision: "deny" },
        { Authorization: `Bearer ${session.token}` },
      ),
      testEnv,
      createExecutionContext(),
    );
    expect(denyApprove.status).toBe(200);
    expect(await denyApprove.json()).toMatchObject({ status: "denied" });

    const deniedPoll = await worker.fetch(
      requestWithIp("POST", "/v1/auth/device/poll", { deviceCode: denyStarted.deviceCode }),
      testEnv,
      createExecutionContext(),
    );
    expect(deniedPoll.status).toBe(400);
    expect(await deniedPoll.json()).toMatchObject({ error: "access_denied" });

    const startExpired = await worker.fetch(
      requestWithIp("POST", "/v1/auth/device/start", { scopes: ["telemetry:write"] }),
      testEnv,
      createExecutionContext(),
    );
    const expiredStarted = (await startExpired.json()) as { deviceCode: string; userCode: string };
    await env.DB.prepare(
      "UPDATE auth_device_codes SET expires_at = ? WHERE user_code = ?",
    )
      .bind(new Date(Date.now() - 60_000).toISOString(), expiredStarted.userCode)
      .run();
    const expiredPoll = await worker.fetch(
      requestWithIp("POST", "/v1/auth/device/poll", { deviceCode: expiredStarted.deviceCode }),
      testEnv,
      createExecutionContext(),
    );
    expect(expiredPoll.status).toBe(400);
    expect(await expiredPoll.json()).toMatchObject({ error: "expired_token" });

    const unknownCode = await worker.fetch(
      requestWithIp(
        "POST",
        "/v1/auth/device/approve",
        { userCode: "AAAA-BBBB", decision: "approve" },
        { Authorization: `Bearer ${session.token}` },
      ),
      testEnv,
      createExecutionContext(),
    );
    expect(unknownCode.status).toBe(404);
  });

  it("lists sessions without secrets, rejects cross-subject revocation, and enforces revoke/expiry", async () => {
    const keypairA = await generateTestKeypair();
    const keypairB = await generateTestKeypair();
    const sessionA = await loginSession(keypairA);
    const sessionA2 = await loginSession(keypairA);
    const sessionB = await loginSession(keypairB);

    const listA = await worker.fetch(
      requestWithIp("GET", "/v1/auth/sessions", undefined, {
        Authorization: `Bearer ${sessionA.token}`,
      }),
      testEnv,
      createExecutionContext(),
    );
    expect(listA.status).toBe(200);
    const listText = await listA.text();
    expect(listText).not.toContain(sessionA.token);
    expect(listText).not.toContain(sessionA2.token);
    expect(listText).not.toContain("token_hash");
    const listBody = JSON.parse(listText) as {
      sessions: Array<{ sessionId: string; active: boolean }>;
    };
    expect(listBody.sessions.map((s) => s.sessionId).sort()).toEqual(
      [sessionA.sessionId, sessionA2.sessionId].sort(),
    );
    expect(listBody.sessions.every((s) => s.active)).toBe(true);

    const crossRevoke = await worker.fetch(
      requestWithIp("DELETE", `/v1/auth/sessions/${sessionA.sessionId}`, undefined, {
        Authorization: `Bearer ${sessionB.token}`,
      }),
      testEnv,
      createExecutionContext(),
    );
    expect(crossRevoke.status).toBe(403);
    const stillActive = await worker.fetch(
      requestWithIp("GET", "/v1/auth/whoami", undefined, {
        Authorization: `Bearer ${sessionA.token}`,
      }),
      testEnv,
      createExecutionContext(),
    );
    expect(stillActive.status).toBe(200);

    const unknownRevoke = await worker.fetch(
      requestWithIp("DELETE", "/v1/auth/sessions/ses_missing", undefined, {
        Authorization: `Bearer ${sessionB.token}`,
      }),
      testEnv,
      createExecutionContext(),
    );
    expect(unknownRevoke.status).toBe(404);

    const revoke = await worker.fetch(
      requestWithIp("DELETE", `/v1/auth/sessions/${sessionA.sessionId}`, undefined, {
        Authorization: `Bearer ${sessionA.token}`,
      }),
      testEnv,
      createExecutionContext(),
    );
    expect(revoke.status).toBe(200);
    expect(await revoke.json()).toMatchObject({ ok: true, sessionId: sessionA.sessionId });

    const afterRevoke = await worker.fetch(
      requestWithIp("GET", "/v1/auth/whoami", undefined, {
        Authorization: `Bearer ${sessionA.token}`,
      }),
      testEnv,
      createExecutionContext(),
    );
    expect(afterRevoke.status).toBe(401);

    const revokeViaPost = await worker.fetch(
      requestWithIp(
        "POST",
        `/v1/auth/sessions/${sessionB.sessionId}/revoke`,
        {},
        { Authorization: `Bearer ${sessionB.token}` },
      ),
      testEnv,
      createExecutionContext(),
    );
    expect(revokeViaPost.status).toBe(200);

    await env.DB.prepare("UPDATE auth_sessions SET expires_at = ? WHERE id = ?")
      .bind(new Date(Date.now() - 60_000).toISOString(), sessionA2.sessionId)
      .run();
    const expired = await worker.fetch(
      requestWithIp("GET", "/v1/auth/whoami", undefined, {
        Authorization: `Bearer ${sessionA2.token}`,
      }),
      testEnv,
      createExecutionContext(),
    );
    expect(expired.status).toBe(401);
  });

  it("falls back to KV nonce storage when the D1 nonce table is unavailable", async () => {
    const keypair = await generateTestKeypair();
    await env.DB.prepare("DROP TABLE auth_nonces").run();
    try {
      const proof = await createSiwsProof(keypair);
      const response = await worker.fetch(
        requestWithIp("POST", "/v1/auth/siws/verify", {
          message: proof.message,
          signature: proof.signature,
          scopes: ["telemetry:write"],
        }),
        testEnv,
        createExecutionContext(),
      );
      expect(response.status).toBe(200);

      const replay = await worker.fetch(
        requestWithIp("POST", "/v1/auth/siws/verify", {
          message: proof.message,
          signature: proof.signature,
          scopes: ["telemetry:write"],
        }),
        testEnv,
        createExecutionContext(),
      );
      expect(replay.status).toBe(401);
    } finally {
      await env.DB.prepare(SIWS_SCHEMA[3] ?? "").run();
    }
  });

  it("rate-limits nonce issuance per client IP", async () => {
    const ip = "10.9.9.9";
    for (let index = 0; index < 60; index += 1) {
      const response = await worker.fetch(
        requestWithIp("POST", "/v1/auth/nonce", {}, {}, ip),
        testEnv,
        createExecutionContext(),
      );
      expect(response.status).toBe(200);
    }
    const limited = await worker.fetch(
      requestWithIp("POST", "/v1/auth/nonce", {}, {}, ip),
      testEnv,
      createExecutionContext(),
    );
    expect(limited.status).toBe(429);
  });
});
