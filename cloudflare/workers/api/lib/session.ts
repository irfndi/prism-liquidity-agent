/**
 * Scoped edge-session bearer authentication shared by the SIWS auth routes and
 * the agent relay route (#896 Phase 2A/2B).
 *
 * Sessions store only a SHA-256 token hash; raw tokens are presented by the
 * client. Revoked and expired sessions fail closed. Scope parsing rejects any
 * unknown scope instead of coercing it.
 */

import { timingSafeEqual } from "../../shared/security";
import { isAllowedScope, sha256Hex, type SiwsScope } from "./siws";

export interface AuthSessionRow {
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

export interface ActiveSession {
  readonly sessionId: string;
  readonly subjectPubkey: string;
  readonly label: string | null;
  readonly scopes: ReadonlyArray<SiwsScope>;
  readonly createdAt: string;
  readonly expiresAt: string;
  readonly lastUsedAt: string | null;
  readonly revokedAt: string | null;
}

export type SessionAuthResult =
  | { readonly ok: true; readonly session: ActiveSession }
  | { readonly ok: false; readonly status: 401; readonly error: string };

export const SESSION_COLUMNS =
  "id, subject_pubkey, label, token_hash, scopes_json, created_at, expires_at, last_used_at, revoked_at";

export function parseSessionScopes(scopesJson: unknown): SiwsScope[] | null {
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

export function mapSessionRow(row: AuthSessionRow): ActiveSession | null {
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

function sessionExpiryMs(value: string): number | null {
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : null;
}

/**
 * Resolve a bearer token to an active session. The hash lookup is constant-time
 * compared against the stored hash; every transport/storage failure is a 401.
 */
export async function authenticateBearerSession(
  db: D1Database,
  token: string,
  nowMs: number,
): Promise<SessionAuthResult> {
  const tokenHash = await sha256Hex(token);
  try {
    let row: AuthSessionRow | null = null;
    const dotIndex = token.indexOf(".");
    if (dotIndex > 0) {
      const sessionId = token.slice(0, dotIndex);
      const candidate = await db
        .prepare(`SELECT ${SESSION_COLUMNS} FROM auth_sessions WHERE id = ?`)
        .bind(sessionId)
        .first<AuthSessionRow>();
      if (candidate !== null && typeof candidate.token_hash === "string") {
        if (await timingSafeEqual(candidate.token_hash, tokenHash)) row = candidate;
      }
    }
    if (row === null) {
      const candidate = await db
        .prepare(`SELECT ${SESSION_COLUMNS} FROM auth_sessions WHERE token_hash = ?`)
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
    const expiresMs = sessionExpiryMs(session.expiresAt);
    if (expiresMs === null || expiresMs <= nowMs) {
      return { ok: false, status: 401, error: "Session expired" };
    }
    const nowIso = new Date(nowMs).toISOString();
    try {
      await db
        .prepare("UPDATE auth_sessions SET last_used_at = ? WHERE id = ?")
        .bind(nowIso, session.sessionId)
        .run();
    } catch {
      // last_used_at is observability only.
    }
    return { ok: true, session: { ...session, lastUsedAt: nowIso } };
  } catch (cause) {
    console.error(
      JSON.stringify({
        message: "Failed to authenticate auth session",
        error: cause instanceof Error ? cause.message : String(cause),
      }),
    );
    return { ok: false, status: 401, error: "Unauthorized" };
  }
}
