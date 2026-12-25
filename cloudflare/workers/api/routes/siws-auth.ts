import { Effect } from "effect";
import { Hono, type Context } from "hono";
import { isRecord, readJsonObjectBody, type JsonObject } from "../../shared/http";
import { timingSafeEqual } from "../../shared/security";
import type { ApiHonoEnv, Env } from "../env";
import { rateLimitHit } from "../lib/core";
import {
  SIWS_CLOCK_SKEW_MS,
  SIWS_DEVICE_INTERVAL_SECONDS,
  SIWS_DEVICE_TTL_SECONDS,
  SIWS_NONCE_TTL_SECONDS,
  SIWS_SESSION_TTL_SECONDS,
  SOLANA_MAINNET_CHAIN_ID,
  generateDeviceCode,
  generateSessionId,
  generateSessionToken,
  generateUserCode,
  isAllowedScope,
  isValidSiwsDomain,
  isValidSolanaAddress,
  parseIsoTimestamp,
  parseScopes,
  parseSiwsMessage,
  randomHex,
  sha256Hex,
  verifyEd25519Signature,
  type SiwsMessageFields,
  type SiwsScope,
} from "../lib/siws";

const MAX_AUTH_BODY_BYTES = 16 * 1024;

const RATE_LIMITS = {
  nonce: 60,
  verify: 30,
  deviceStart: 20,
  deviceApprove: 30,
  devicePoll: 120,
  sessions: 120,
} as const;

type RateLimitBucket = keyof typeof RATE_LIMITS;

type ErrorStatus = 400 | 401 | 403 | 404 | 409 | 429 | 500;

function authError(
  c: Context<ApiHonoEnv>,
  status: ErrorStatus,
  error: string,
  errorDescription?: string,
) {
  return c.json(
    { error, ...(errorDescription !== undefined ? { error_description: errorDescription } : {}) },
    status,
  );
}

function logRouteError(message: string, cause: unknown): void {
  console.error(
    JSON.stringify({
      message,
      error: cause instanceof Error ? cause.message : String(cause),
    }),
  );
}

function expectedDomain(c: Context<ApiHonoEnv>): string {
  return new URL(c.req.url).host;
}

function expectedUri(c: Context<ApiHonoEnv>): string {
  return new URL(c.req.url).origin;
}

async function allowRequest(c: Context<ApiHonoEnv>, bucket: RateLimitBucket): Promise<boolean> {
  const clientIp = c.req.header("CF-Connecting-IP") || "unknown";
  try {
    return await Effect.runPromise(
      rateLimitHit(c.env.DB, `rate_limit:auth:${bucket}:${clientIp}`, RATE_LIMITS[bucket]),
    );
  } catch {
    return false;
  }
}

// ─── Single-use nonces (D1 atomic consume, KV fallback for tests) ────────────

interface NonceRecord {
  readonly nonce: string;
  readonly domain: string;
  readonly uri: string;
  readonly chainId: string;
  readonly issuedAt: string;
  readonly expiresAtMs: number;
}

interface NonceRow {
  readonly nonce?: unknown;
  readonly domain?: unknown;
  readonly uri?: unknown;
  readonly chain_id?: unknown;
  readonly issued_at?: unknown;
  readonly expires_at_ms?: unknown;
}

function mapNonceRow(row: NonceRow): NonceRecord | null {
  if (
    typeof row.nonce !== "string" ||
    typeof row.domain !== "string" ||
    typeof row.uri !== "string" ||
    typeof row.chain_id !== "string" ||
    typeof row.issued_at !== "string" ||
    typeof row.expires_at_ms !== "number" ||
    !Number.isFinite(row.expires_at_ms)
  ) {
    return null;
  }
  return {
    nonce: row.nonce,
    domain: row.domain,
    uri: row.uri,
    chainId: row.chain_id,
    issuedAt: row.issued_at,
    expiresAtMs: row.expires_at_ms,
  };
}

function mapNonceObject(value: JsonObject): NonceRecord | null {
  const row: NonceRow = {
    nonce: value.nonce,
    domain: value.domain,
    uri: value.uri,
    chain_id: value.chainId,
    issued_at: value.issuedAt,
    expires_at_ms: value.expiresAtMs,
  };
  return mapNonceRow(row);
}

async function storeNonce(env: Env, record: NonceRecord, nowMs: number): Promise<boolean> {
  try {
    await env.DB.batch([
      env.DB.prepare("DELETE FROM auth_nonces WHERE expires_at_ms <= ?").bind(nowMs),
      env.DB.prepare(
        `INSERT INTO auth_nonces (nonce, domain, uri, chain_id, issued_at, expires_at_ms, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      ).bind(
        record.nonce,
        record.domain,
        record.uri,
        record.chainId,
        record.issuedAt,
        record.expiresAtMs,
        new Date(nowMs).toISOString(),
      ),
    ]);
    return true;
  } catch {
    // D1 nonce table unavailable: fall back to KV with a bounded TTL.
  }
  try {
    await env.CACHE.put(`auth_nonce:${record.nonce}`, JSON.stringify(record), {
      expirationTtl: SIWS_NONCE_TTL_SECONDS + 30,
    });
    return true;
  } catch {
    return false;
  }
}

async function consumeNonce(env: Env, nonce: string, nowMs: number): Promise<NonceRecord | null> {
  try {
    const row = await env.DB.prepare(
      `DELETE FROM auth_nonces WHERE nonce = ?
       RETURNING nonce, domain, uri, chain_id, issued_at, expires_at_ms`,
    )
      .bind(nonce)
      .first<NonceRow>();
    if (row !== null) {
      const record = mapNonceRow(row);
      if (record === null || record.expiresAtMs <= nowMs) return null;
      return record;
    }
  } catch {
    // Fall through to the KV fallback store.
  }
  try {
    const raw = await env.CACHE.get(`auth_nonce:${nonce}`);
    if (raw === null) return null;
    await env.CACHE.delete(`auth_nonce:${nonce}`);
    const parsed: unknown = JSON.parse(raw);
    if (!isRecord(parsed)) return null;
    const record = mapNonceObject(parsed);
    if (record === null || record.expiresAtMs <= nowMs) return null;
    return record;
  } catch {
    return null;
  }
}

// ─── SIWS proof verification ─────────────────────────────────────────────────

interface VerifiedSiwsProof {
  readonly subjectPubkey: string;
  readonly fields: SiwsMessageFields;
  readonly nonceRecord: NonceRecord;
}

type SiwsProofResult =
  | { readonly ok: true; readonly proof: VerifiedSiwsProof }
  | { readonly ok: false; readonly status: 400 | 401; readonly error: string };

async function verifySiwsProof(
  env: Env,
  body: JsonObject,
  domain: string,
  uri: string,
  nowMs: number,
): Promise<SiwsProofResult> {
  const message = body.message;
  const signature = body.signature;
  if (typeof message !== "string" || message.length === 0) {
    return { ok: false, status: 400, error: "message is required" };
  }
  if (typeof signature !== "string" || signature.length === 0) {
    return { ok: false, status: 400, error: "signature is required" };
  }
  const parsed = parseSiwsMessage(message);
  if (!parsed.ok) return { ok: false, status: 401, error: parsed.error };
  const fields = parsed.fields;

  // Single-use: consume before signature verification so a replay or a
  // tampered proof can never reuse the nonce.
  const nonceRecord = await consumeNonce(env, fields.nonce, nowMs);
  if (nonceRecord === null) return { ok: false, status: 401, error: "invalid_or_expired_nonce" };

  if (
    fields.domain !== domain ||
    nonceRecord.domain !== domain ||
    fields.domain !== nonceRecord.domain
  ) {
    return { ok: false, status: 401, error: "domain_mismatch" };
  }
  if (fields.uri !== uri || nonceRecord.uri !== uri || fields.uri !== nonceRecord.uri) {
    return { ok: false, status: 401, error: "uri_mismatch" };
  }
  if (fields.chainId !== nonceRecord.chainId) {
    return { ok: false, status: 401, error: "chain_id_mismatch" };
  }
  if (fields.issuedAt !== nonceRecord.issuedAt) {
    return { ok: false, status: 401, error: "issued_at_mismatch" };
  }
  const issuedAtMs = parseIsoTimestamp(fields.issuedAt);
  if (issuedAtMs === null) return { ok: false, status: 401, error: "invalid_issued_at" };
  if (issuedAtMs > nowMs + SIWS_CLOCK_SKEW_MS) {
    return { ok: false, status: 401, error: "issued_at_in_future" };
  }
  if (fields.expirationTime === undefined) {
    return { ok: false, status: 401, error: "expiration_time_required" };
  }
  const expirationMs = parseIsoTimestamp(fields.expirationTime);
  if (expirationMs === null) return { ok: false, status: 401, error: "invalid_expiration_time" };
  if (expirationMs <= nowMs) return { ok: false, status: 401, error: "expired_timestamp" };
  if (expirationMs > nonceRecord.expiresAtMs + SIWS_CLOCK_SKEW_MS) {
    return { ok: false, status: 401, error: "expiration_out_of_bounds" };
  }
  if (fields.notBefore !== undefined) {
    const notBeforeMs = parseIsoTimestamp(fields.notBefore);
    if (notBeforeMs === null) return { ok: false, status: 401, error: "invalid_not_before" };
    if (nowMs < notBeforeMs) return { ok: false, status: 401, error: "not_yet_valid" };
  }
  const validSignature = await verifyEd25519Signature(fields.address, message, signature);
  if (!validSignature) return { ok: false, status: 401, error: "invalid_signature" };
  return {
    ok: true,
    proof: { subjectPubkey: fields.address, fields, nonceRecord },
  };
}

// ─── Sessions ────────────────────────────────────────────────────────────────

interface AuthSessionRow {
  readonly id?: unknown;
  readonly subject_pubkey?: unknown;
  readonly label?: unknown;
  readonly token_hash?: unknown;
  readonly scopes_json?: unknown;
  readonly created_at?: unknown;
  readonly expires_at?: unknown;
  readonly last_used_at?: unknown;
  readonly revoked_at?: unknown;
}

interface ActiveSession {
  readonly sessionId: string;
  readonly subjectPubkey: string;
  readonly label: string | null;
  readonly scopes: ReadonlyArray<SiwsScope>;
  readonly createdAt: string;
  readonly expiresAt: string;
  readonly lastUsedAt: string | null;
  readonly revokedAt: string | null;
}

function parseSessionScopes(scopesJson: unknown): SiwsScope[] | null {
  if (typeof scopesJson !== "string") return null;
  try {
    const parsed: unknown = JSON.parse(scopesJson);
    if (!Array.isArray(parsed) || parsed.length === 0 || parsed.length > 16) return null;
    const scopes: SiwsScope[] = [];
    for (const item of parsed) {
      if (!isAllowedScope(item)) return null;
      scopes.push(item);
    }
    return scopes;
  } catch {
    return null;
  }
}

function mapSessionRow(row: AuthSessionRow): ActiveSession | null {
  if (
    typeof row.id !== "string" ||
    typeof row.subject_pubkey !== "string" ||
    typeof row.token_hash !== "string" ||
    typeof row.created_at !== "string" ||
    typeof row.expires_at !== "string"
  ) {
    return null;
  }
  const scopes = parseSessionScopes(row.scopes_json);
  if (scopes === null) return null;
  return {
    sessionId: row.id,
    subjectPubkey: row.subject_pubkey,
    label: typeof row.label === "string" ? row.label : null,
    scopes,
    createdAt: row.created_at,
    expiresAt: row.expires_at,
    lastUsedAt: typeof row.last_used_at === "string" ? row.last_used_at : null,
    revokedAt: typeof row.revoked_at === "string" ? row.revoked_at : null,
  };
}

const SESSION_COLUMNS =
  "id, subject_pubkey, label, token_hash, scopes_json, created_at, expires_at, last_used_at, revoked_at";

type SessionAuthResult =
  | { readonly ok: true; readonly session: ActiveSession }
  | { readonly ok: false; readonly status: 401; readonly error: string };

async function authenticateSession(
  c: Context<ApiHonoEnv>,
  nowMs: number,
): Promise<SessionAuthResult> {
  const authHeader = c.req.header("Authorization") ?? "";
  const match = /^Bearer\s+(.+)$/.exec(authHeader);
  const token = match?.[1]?.trim();
  if (!token) return { ok: false, status: 401, error: "Unauthorized" };
  const tokenHash = await sha256Hex(token);
  try {
    let row: AuthSessionRow | null = null;
    const dotIndex = token.indexOf(".");
    if (dotIndex > 0) {
      const sessionId = token.slice(0, dotIndex);
      const candidate = await c.env.DB.prepare(
        `SELECT ${SESSION_COLUMNS} FROM auth_sessions WHERE id = ?`,
      )
        .bind(sessionId)
        .first<AuthSessionRow>();
      if (candidate !== null && typeof candidate.token_hash === "string") {
        if (await timingSafeEqual(candidate.token_hash, tokenHash)) row = candidate;
      }
    }
    if (row === null) {
      const candidate = await c.env.DB.prepare(
        `SELECT ${SESSION_COLUMNS} FROM auth_sessions WHERE token_hash = ?`,
      )
        .bind(tokenHash)
        .first<AuthSessionRow>();
      if (candidate !== null && typeof candidate.token_hash === "string") {
        if (await timingSafeEqual(candidate.token_hash, tokenHash)) row = candidate;
      }
    }
    if (row === null) return { ok: false, status: 401, error: "Unauthorized" };
    const session = mapSessionRow(row);
    if (session === null) return { ok: false, status: 401, error: "Unauthorized" };
    if (session.revokedAt !== null) return { ok: false, status: 401, error: "Session revoked" };
    const expiresMs = parseIsoTimestamp(session.expiresAt);
    if (expiresMs === null || expiresMs <= nowMs) {
      return { ok: false, status: 401, error: "Session expired" };
    }
    const nowIso = new Date(nowMs).toISOString();
    try {
      await c.env.DB.prepare("UPDATE auth_sessions SET last_used_at = ? WHERE id = ?")
        .bind(nowIso, session.sessionId)
        .run();
    } catch {
      // last_used_at is observability only.
    }
    return { ok: true, session: { ...session, lastUsedAt: nowIso } };
  } catch (cause) {
    logRouteError("Failed to authenticate auth session", cause);
    return { ok: false, status: 401, error: "Unauthorized" };
  }
}

async function createSessionRow(
  env: Env,
  subjectPubkey: string,
  scopes: ReadonlyArray<SiwsScope>,
  label: string | null,
  nowMs: number,
): Promise<{ readonly sessionId: string; readonly token: string; readonly expiresAt: string } | null> {
  const sessionId = generateSessionId();
  const token = generateSessionToken(sessionId);
  const tokenHash = await sha256Hex(token);
  const createdAt = new Date(nowMs).toISOString();
  const expiresAt = new Date(nowMs + SIWS_SESSION_TTL_SECONDS * 1000).toISOString();
  try {
    await env.DB.prepare(
      `INSERT INTO auth_sessions
         (id, subject_pubkey, label, token_hash, scopes_json, created_at, expires_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    )
      .bind(sessionId, subjectPubkey, label, tokenHash, JSON.stringify(scopes), createdAt, expiresAt)
      .run();
    return { sessionId, token, expiresAt };
  } catch (cause) {
    logRouteError("Failed to create auth session", cause);
    return null;
  }
}

// ─── Device code rows ────────────────────────────────────────────────────────

interface DeviceCodeRow {
  readonly device_code_hash?: unknown;
  readonly user_code?: unknown;
  readonly scopes_json?: unknown;
  readonly status?: unknown;
  readonly subject_pubkey?: unknown;
  readonly session_id?: unknown;
  readonly expires_at?: unknown;
  readonly created_at?: unknown;
}

export function registerSiwsAuthRoutes(app: Hono<ApiHonoEnv>): void {
  app.post("/v1/auth/nonce", async (c) => {
    const parsedBody = await readJsonObjectBody(c.req.raw, MAX_AUTH_BODY_BYTES);
    if (!parsedBody.ok) return c.json({ error: parsedBody.error }, parsedBody.status);
    const body = parsedBody.body;
    const domain = expectedDomain(c);
    const uri = expectedUri(c);
    if (!isValidSiwsDomain(domain)) {
      return authError(c, 400, "invalid_domain", "Request host is not a valid SIWS domain");
    }
    if (body.domain !== undefined && (typeof body.domain !== "string" || body.domain !== domain)) {
      return authError(c, 400, "domain_mismatch", `domain must be ${domain}`);
    }
    if (body.uri !== undefined && (typeof body.uri !== "string" || body.uri !== uri)) {
      return authError(c, 400, "uri_mismatch", `uri must be ${uri}`);
    }
    if (!(await allowRequest(c, "nonce"))) {
      return authError(c, 429, "rate_limited", "Rate limit exceeded. Try again later.");
    }
    const nowMs = Date.now();
    const nonce = randomHex(24);
    const issuedAt = new Date(nowMs).toISOString();
    const expiresAtMs = nowMs + SIWS_NONCE_TTL_SECONDS * 1000;
    const record: NonceRecord = {
      nonce,
      domain,
      uri,
      chainId: SOLANA_MAINNET_CHAIN_ID,
      issuedAt,
      expiresAtMs,
    };
    const stored = await storeNonce(c.env, record, nowMs);
    if (!stored) return authError(c, 500, "nonce_store_unavailable", "Unable to issue nonce");
    return c.json({
      nonce,
      domain,
      uri,
      chainId: record.chainId,
      issuedAt,
      expiresAt: new Date(expiresAtMs).toISOString(),
      ttlSeconds: SIWS_NONCE_TTL_SECONDS,
    });
  });

  app.post("/v1/auth/siws/verify", async (c) => {
    const parsedBody = await readJsonObjectBody(c.req.raw, MAX_AUTH_BODY_BYTES);
    if (!parsedBody.ok) return c.json({ error: parsedBody.error }, parsedBody.status);
    if (!(await allowRequest(c, "verify"))) {
      return authError(c, 429, "rate_limited", "Rate limit exceeded. Try again later.");
    }
    const body = parsedBody.body;
    const scopesParsed = parseScopes(body.scopes);
    if (!scopesParsed.ok) return authError(c, 400, "invalid_scope", scopesParsed.error);
    const rawLabel = body.label;
    if (
      rawLabel !== undefined &&
      (typeof rawLabel !== "string" || rawLabel.trim().length === 0 || rawLabel.length > 64)
    ) {
      return authError(c, 400, "invalid_label", "label must be a non-empty string up to 64 chars");
    }
    const label = typeof rawLabel === "string" ? rawLabel.trim() : "siws";
    const nowMs = Date.now();
    const proof = await verifySiwsProof(c.env, body, expectedDomain(c), expectedUri(c), nowMs);
    if (!proof.ok) return authError(c, proof.status, proof.error);
    const created = await createSessionRow(
      c.env,
      proof.proof.subjectPubkey,
      scopesParsed.scopes,
      label,
      nowMs,
    );
    if (created === null) {
      return authError(c, 500, "session_create_failed", "Unable to create session");
    }
    return c.json({
      sessionId: created.sessionId,
      token: created.token,
      subjectPubkey: proof.proof.subjectPubkey,
      scopes: scopesParsed.scopes,
      expiresAt: created.expiresAt,
    });
  });

  app.post("/v1/auth/device/start", async (c) => {
    const parsedBody = await readJsonObjectBody(c.req.raw, MAX_AUTH_BODY_BYTES);
    if (!parsedBody.ok) return c.json({ error: parsedBody.error }, parsedBody.status);
    const scopesParsed = parseScopes(parsedBody.body.scopes);
    if (!scopesParsed.ok) return authError(c, 400, "invalid_scope", scopesParsed.error);
    if (!(await allowRequest(c, "deviceStart"))) {
      return authError(c, 429, "rate_limited", "Rate limit exceeded. Try again later.");
    }
    const nowMs = Date.now();
    const deviceCode = generateDeviceCode();
    const deviceCodeHash = await sha256Hex(deviceCode);
    const userCode = generateUserCode();
    const createdAt = new Date(nowMs).toISOString();
    const expiresAt = new Date(nowMs + SIWS_DEVICE_TTL_SECONDS * 1000).toISOString();
    try {
      await c.env.DB.prepare(
        `INSERT INTO auth_device_codes
           (device_code_hash, user_code, scopes_json, status, expires_at, created_at)
         VALUES (?, ?, ?, 'pending', ?, ?)`,
      )
        .bind(deviceCodeHash, userCode, JSON.stringify(scopesParsed.scopes), expiresAt, createdAt)
        .run();
    } catch (cause) {
      logRouteError("Failed to start device login", cause);
      return authError(c, 500, "device_start_failed", "Unable to start device login");
    }
    const origin = new URL(c.req.url).origin;
    const verificationUri = `${origin}/device`;
    return c.json({
      deviceCode,
      userCode,
      verificationUri,
      verificationUriComplete: `${verificationUri}?user_code=${encodeURIComponent(userCode)}`,
      expiresIn: SIWS_DEVICE_TTL_SECONDS,
      interval: SIWS_DEVICE_INTERVAL_SECONDS,
    });
  });

  app.post("/v1/auth/device/approve", async (c) => {
    const parsedBody = await readJsonObjectBody(c.req.raw, MAX_AUTH_BODY_BYTES);
    if (!parsedBody.ok) return c.json({ error: parsedBody.error }, parsedBody.status);
    if (!(await allowRequest(c, "deviceApprove"))) {
      return authError(c, 429, "rate_limited", "Rate limit exceeded. Try again later.");
    }
    const body = parsedBody.body;
    const rawUserCode = body.userCode;
    if (typeof rawUserCode !== "string") {
      return authError(c, 400, "user_code_required", "userCode is required");
    }
    const userCode = rawUserCode.trim().toUpperCase();
    if (!/^[A-Z2-9]{4}-[A-Z2-9]{4}$/.test(userCode)) {
      return authError(c, 400, "invalid_user_code", "userCode must match ABCD-EFGH");
    }
    const decision = body.decision;
    if (decision !== "approve" && decision !== "deny") {
      return authError(c, 400, "invalid_decision", "decision must be 'approve' or 'deny'");
    }
    const nowMs = Date.now();
    let subjectPubkey: string;
    const authHeader = c.req.header("Authorization");
    if (authHeader !== undefined && authHeader.trim().length > 0) {
      const auth = await authenticateSession(c, nowMs);
      if (!auth.ok) return authError(c, auth.status, auth.error);
      subjectPubkey = auth.session.subjectPubkey;
    } else {
      const proof = await verifySiwsProof(c.env, body, expectedDomain(c), expectedUri(c), nowMs);
      if (!proof.ok) return authError(c, proof.status, proof.error);
      subjectPubkey = proof.proof.subjectPubkey;
    }
    try {
      const row = await c.env.DB.prepare(
        "SELECT user_code, status, expires_at FROM auth_device_codes WHERE user_code = ?",
      )
        .bind(userCode)
        .first<DeviceCodeRow>();
      if (row === null) return authError(c, 404, "invalid_user_code", "Unknown user code");
      const expiresAt = typeof row.expires_at === "string" ? row.expires_at : null;
      const expiresMs = expiresAt !== null ? parseIsoTimestamp(expiresAt) : null;
      if (expiresMs === null || expiresMs <= nowMs) {
        return authError(c, 400, "expired_token", "User code expired");
      }
      if (row.status !== "pending") {
        return authError(c, 409, "already_processed", "User code already processed");
      }
      const nextStatus = decision === "approve" ? "approved" : "denied";
      const update = await c.env.DB.prepare(
        `UPDATE auth_device_codes
         SET status = ?, subject_pubkey = ?
         WHERE user_code = ? AND status = 'pending' AND expires_at > ?`,
      )
        .bind(nextStatus, subjectPubkey, userCode, new Date(nowMs).toISOString())
        .run();
      if ((update.meta.changes ?? 0) !== 1) {
        return authError(c, 409, "already_processed", "User code already processed");
      }
      return c.json({ ok: true, userCode, status: nextStatus, subjectPubkey });
    } catch (cause) {
      logRouteError("Failed to approve device code", cause);
      return authError(c, 500, "device_approve_failed", "Unable to approve device code");
    }
  });

  app.post("/v1/auth/device/poll", async (c) => {
    const parsedBody = await readJsonObjectBody(c.req.raw, MAX_AUTH_BODY_BYTES);
    if (!parsedBody.ok) return c.json({ error: parsedBody.error }, parsedBody.status);
    if (!(await allowRequest(c, "devicePoll"))) {
      return authError(c, 429, "rate_limited", "Rate limit exceeded. Try again later.");
    }
    const rawDeviceCode = parsedBody.body.deviceCode;
    if (
      typeof rawDeviceCode !== "string" ||
      rawDeviceCode.length < 16 ||
      rawDeviceCode.length > 256
    ) {
      return authError(c, 400, "invalid_request", "deviceCode is required");
    }
    const nowMs = Date.now();
    const deviceCodeHash = await sha256Hex(rawDeviceCode);
    try {
      const row = await c.env.DB.prepare(
        `SELECT device_code_hash, user_code, scopes_json, status, subject_pubkey, session_id, expires_at, created_at
         FROM auth_device_codes WHERE device_code_hash = ?`,
      )
        .bind(deviceCodeHash)
        .first<DeviceCodeRow>();
      if (row === null) return authError(c, 400, "invalid_grant", "Unknown device code");
      const expiresAt = typeof row.expires_at === "string" ? row.expires_at : null;
      const expiresMs = expiresAt !== null ? parseIsoTimestamp(expiresAt) : null;
      if (expiresMs === null || expiresMs <= nowMs) {
        return authError(c, 400, "expired_token", "Device code expired");
      }
      if (row.status === "pending") {
        return authError(c, 400, "authorization_pending", "Authorization pending");
      }
      if (row.status === "denied") {
        return authError(c, 400, "access_denied", "Access denied");
      }
      if (row.status !== "approved") {
        return authError(c, 400, "invalid_grant", "Device code already consumed");
      }
      const subjectPubkey = typeof row.subject_pubkey === "string" ? row.subject_pubkey : null;
      if (subjectPubkey === null || !isValidSolanaAddress(subjectPubkey)) {
        return authError(c, 400, "invalid_grant", "Device code has no valid approver");
      }
      const scopes = parseSessionScopes(row.scopes_json);
      if (scopes === null) return authError(c, 500, "server_error", "Device code scopes invalid");

      const sessionId = generateSessionId();
      const token = generateSessionToken(sessionId);
      const tokenHash = await sha256Hex(token);
      const createdAt = new Date(nowMs).toISOString();
      const sessionExpiresAt = new Date(nowMs + SIWS_SESSION_TTL_SECONDS * 1000).toISOString();
      const claim = await c.env.DB.prepare(
        `UPDATE auth_device_codes
         SET status = 'consumed', session_id = ?
         WHERE device_code_hash = ? AND status = 'approved' AND expires_at > ?`,
      )
        .bind(sessionId, deviceCodeHash, createdAt)
        .run();
      if ((claim.meta.changes ?? 0) !== 1) {
        return authError(c, 400, "invalid_grant", "Device code already consumed");
      }
      await c.env.DB.prepare(
        `INSERT INTO auth_sessions
           (id, subject_pubkey, label, token_hash, scopes_json, created_at, expires_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
        .bind(
          sessionId,
          subjectPubkey,
          "device-flow",
          tokenHash,
          JSON.stringify(scopes),
          createdAt,
          sessionExpiresAt,
        )
        .run();
      return c.json({
        sessionId,
        token,
        tokenType: "Bearer",
        subjectPubkey,
        scopes,
        expiresAt: sessionExpiresAt,
      });
    } catch (cause) {
      logRouteError("Failed to poll device code", cause);
      return authError(c, 500, "server_error", "Unable to poll device code");
    }
  });

  app.get("/v1/auth/whoami", async (c) => {
    if (!(await allowRequest(c, "sessions"))) {
      return authError(c, 429, "rate_limited", "Rate limit exceeded. Try again later.");
    }
    const auth = await authenticateSession(c, Date.now());
    if (!auth.ok) return authError(c, auth.status, auth.error);
    return c.json({
      sessionId: auth.session.sessionId,
      subjectPubkey: auth.session.subjectPubkey,
      scopes: auth.session.scopes,
      createdAt: auth.session.createdAt,
      expiresAt: auth.session.expiresAt,
    });
  });

  app.get("/v1/auth/sessions", async (c) => {
    if (!(await allowRequest(c, "sessions"))) {
      return authError(c, 429, "rate_limited", "Rate limit exceeded. Try again later.");
    }
    const nowMs = Date.now();
    const auth = await authenticateSession(c, nowMs);
    if (!auth.ok) return authError(c, auth.status, auth.error);
    try {
      const result = await c.env.DB.prepare(
        `SELECT ${SESSION_COLUMNS} FROM auth_sessions
         WHERE subject_pubkey = ?
         ORDER BY created_at DESC
         LIMIT 100`,
      )
        .bind(auth.session.subjectPubkey)
        .all<AuthSessionRow>();
      const sessions = (result.results ?? []).flatMap((row) => {
        const session = mapSessionRow(row);
        if (session === null) return [];
        const expiresMs = parseIsoTimestamp(session.expiresAt);
        const active =
          session.revokedAt === null && expiresMs !== null && expiresMs > nowMs;
        return [
          {
            sessionId: session.sessionId,
            label: session.label,
            scopes: session.scopes,
            createdAt: session.createdAt,
            expiresAt: session.expiresAt,
            lastUsedAt: session.lastUsedAt,
            revokedAt: session.revokedAt,
            active,
          },
        ];
      });
      return c.json({ sessions });
    } catch (cause) {
      logRouteError("Failed to list auth sessions", cause);
      return authError(c, 500, "server_error", "Unable to list sessions");
    }
  });

  const revokeSessionHandler = async (c: Context<ApiHonoEnv>, sessionId: string) => {
    if (!(await allowRequest(c, "sessions"))) {
      return authError(c, 429, "rate_limited", "Rate limit exceeded. Try again later.");
    }
    const nowMs = Date.now();
    const auth = await authenticateSession(c, nowMs);
    if (!auth.ok) return authError(c, auth.status, auth.error);
    if (sessionId.length === 0 || sessionId.length > 128) {
      return authError(c, 404, "not_found", "Session not found");
    }
    try {
      const target = await c.env.DB.prepare(
        "SELECT id, subject_pubkey, revoked_at FROM auth_sessions WHERE id = ?",
      )
        .bind(sessionId)
        .first<{ id?: unknown; subject_pubkey?: unknown; revoked_at?: unknown }>();
      if (target === null) return authError(c, 404, "not_found", "Session not found");
      if (
        typeof target.subject_pubkey !== "string" ||
        target.subject_pubkey !== auth.session.subjectPubkey
      ) {
        return authError(c, 403, "forbidden", "Cannot revoke another subject's session");
      }
      if (typeof target.revoked_at === "string" && target.revoked_at.length > 0) {
        return c.json({ ok: true, sessionId, revokedAt: target.revoked_at });
      }
      const revokedAt = new Date(nowMs).toISOString();
      await c.env.DB.prepare(
        "UPDATE auth_sessions SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL",
      )
        .bind(revokedAt, sessionId)
        .run();
      const after = await c.env.DB.prepare("SELECT revoked_at FROM auth_sessions WHERE id = ?")
        .bind(sessionId)
        .first<{ revoked_at?: unknown }>();
      const finalRevokedAt =
        typeof after?.revoked_at === "string" ? after.revoked_at : revokedAt;
      return c.json({ ok: true, sessionId, revokedAt: finalRevokedAt });
    } catch (cause) {
      logRouteError("Failed to revoke auth session", cause);
      return authError(c, 500, "server_error", "Unable to revoke session");
    }
  };

  app.delete("/v1/auth/sessions/:id", async (c) => revokeSessionHandler(c, c.req.param("id")));
  app.post("/v1/auth/sessions/:id/revoke", async (c) =>
    revokeSessionHandler(c, c.req.param("id")),
  );
}
