/**
 * `/v1/relay/connect` — authenticated WebSocket entry to `AgentRelayDO`.
 *
 * Authentication is a scoped edge session, not an API key:
 *   - `role=agent`  requires `relay:agent`
 *   - `role=client` requires `relay:client`
 *
 * The route derives `subjectPubkey` from the verified session (never from a
 * client-supplied header) and forwards one opaque socket to a Durable Object
 * instance named by `(subjectPubkey, agentId)`. Wrong scope is 403, missing or
 * invalid credentials are 401, and a missing DO binding fails closed with 503
 * (local-first: the API worker still serves every other route).
 */

import { Hono, type Context } from "hono";
import type { ApiHonoEnv } from "../env";
import { authenticateBearerSession, type ActiveSession } from "../lib/session";

const AGENT_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const AUTH_PROTOCOL_PREFIX = "bearer.";

function relayError(c: Context<ApiHonoEnv>, status: 400 | 401 | 403 | 426 | 503, error: string) {
  return c.json({ error }, status);
}

function bearerToken(c: Context<ApiHonoEnv>): string | null {
  const authorization = c.req.header("Authorization") ?? "";
  const match = /^Bearer\s+(.+)$/.exec(authorization);
  const fromHeader = match?.[1]?.trim();
  if (fromHeader !== undefined && fromHeader.length > 0) return fromHeader;
  const protocols = (c.req.header("Sec-WebSocket-Protocol") ?? "").split(",");
  for (const protocol of protocols) {
    const trimmed = protocol.trim();
    if (trimmed.startsWith(AUTH_PROTOCOL_PREFIX)) {
      const token = trimmed.slice(AUTH_PROTOCOL_PREFIX.length).trim();
      if (token.length > 0) return token;
    }
  }
  return null;
}

function requiredScope(role: "agent" | "client"): "relay:agent" | "relay:client" {
  return role === "agent" ? "relay:agent" : "relay:client";
}

function hasScope(session: ActiveSession, scope: "relay:agent" | "relay:client"): boolean {
  return session.scopes.some((candidate) => candidate === scope);
}

export function registerRelayRoutes(app: Hono<ApiHonoEnv>): void {
  app.get("/v1/relay/connect", async (c) => {
    const token = bearerToken(c);
    if (token === null) return relayError(c, 401, "Unauthorized");
    const auth = await authenticateBearerSession(c.env.DB, token, Date.now());
    if (!auth.ok) return relayError(c, 401, auth.error);

    const role = c.req.query("role");
    if (role !== "agent" && role !== "client") {
      return relayError(c, 400, "role must be agent or client");
    }
    const scope = requiredScope(role);
    if (!hasScope(auth.session, scope)) {
      return relayError(c, 403, `Missing required scope ${scope}`);
    }
    const agentId = c.req.query("agentId") ?? "";
    if (!AGENT_ID_PATTERN.test(agentId)) {
      return relayError(c, 400, "agentId is invalid");
    }
    if (c.req.header("Upgrade")?.toLowerCase() !== "websocket") {
      return relayError(c, 426, "Expected WebSocket upgrade");
    }
    const namespace = c.env.AGENT_RELAY;
    if (namespace === undefined) {
      return relayError(c, 503, "Agent relay is not configured");
    }

    const headers = new Headers(c.req.raw.headers);
    headers.set("x-prism-relay-role", role);
    headers.set("x-prism-relay-subject", auth.session.subjectPubkey);
    headers.set("x-prism-relay-agent-id", agentId);
    const forwarded = new Request(c.req.raw.url, { method: "GET", headers });
    const durableObjectId = namespace.idFromName(`${auth.session.subjectPubkey}:${agentId}`);
    return namespace.get(durableObjectId).fetch(forwarded);
  });
}
