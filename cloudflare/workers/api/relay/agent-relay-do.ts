/**
 * AgentRelayDO — opaque, authenticated E2EE frame relay (#896 Phase 2B).
 *
 * Cloudflare terminates the WebSocket and forwards bytes. It never has a
 * private key, never parses a payload, and never stores message content.
 * Connections are scoped by the pair `(subjectPubkey, agentId)` chosen by the
 * API route from a verified session: daemon (`relay:agent`) and operator
 * (`relay:client`) sessions for the same subject land in the same Durable
 * Object; any other subject gets a different instance and never sees a frame.
 *
 * Hibernation: `acceptWebSocket` + the `webSocket*` handlers let the runtime
 * evict the object between frames. Per-connection metadata (role, subject,
 * agent id, rate-limit window) lives in the WebSocket attachment so it
 * survives eviction.
 */

import type { Env } from "../env";

export const RELAY_MAX_FRAME_BYTES = 64 * 1024;
const RELAY_RATE_LIMIT_WINDOW_MS = 10_000;
const RELAY_RATE_LIMIT_MAX_FRAMES = 120;
const AGENT_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const SUBJECT_PATTERN = /^[A-Za-z0-9_-]{32,64}$/;

type RelayRole = "agent" | "client";

interface RelaySocketAttachment {
  readonly role: RelayRole;
  readonly subjectPubkey: string;
  readonly agentId: string;
  readonly connectionId: string;
  readonly windowStartedAtMs: number;
  readonly messageCount: number;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readAttachment(ws: WebSocket): RelaySocketAttachment | null {
  const attachment: unknown = ws.deserializeAttachment();
  if (!isRecord(attachment)) return null;
  const { role, subjectPubkey, agentId, connectionId, windowStartedAtMs, messageCount } = attachment;
  if (role !== "agent" && role !== "client") return null;
  if (typeof subjectPubkey !== "string" || typeof agentId !== "string") return null;
  if (typeof connectionId !== "string") return null;
  if (typeof windowStartedAtMs !== "number" || typeof messageCount !== "number") return null;
  return { role, subjectPubkey, agentId, connectionId, windowStartedAtMs, messageCount };
}

function frameByteLength(message: string | ArrayBuffer): number {
  if (typeof message === "string") return new TextEncoder().encode(message).byteLength;
  return message.byteLength;
}

function oppositeRole(role: RelayRole): RelayRole {
  return role === "agent" ? "client" : "agent";
}

export class AgentRelayDO implements DurableObject {
  private readonly ctx: DurableObjectState;

  constructor(ctx: DurableObjectState, _env: Env) {
    this.ctx = ctx;
  }

  async fetch(request: Request): Promise<Response> {
    if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket") {
      return new Response("Expected WebSocket upgrade", { status: 426 });
    }
    const role = request.headers.get("x-prism-relay-role");
    const subjectPubkey = request.headers.get("x-prism-relay-subject");
    const agentId = request.headers.get("x-prism-relay-agent-id");
    if (role !== "agent" && role !== "client") {
      return new Response("Missing relay role", { status: 400 });
    }
    if (subjectPubkey === null || !SUBJECT_PATTERN.test(subjectPubkey)) {
      return new Response("Missing relay subject", { status: 400 });
    }
    if (agentId === null || !AGENT_ID_PATTERN.test(agentId)) {
      return new Response("Missing relay agent id", { status: 400 });
    }
    const pair = new WebSocketPair();
    const client = pair[0];
    const server = pair[1];
    const connectionId = crypto.randomUUID();
    server.serializeAttachment({
      role,
      subjectPubkey,
      agentId,
      connectionId,
      windowStartedAtMs: Date.now(),
      messageCount: 0,
    } satisfies RelaySocketAttachment);
    this.ctx.acceptWebSocket(server, [
      `subject:${subjectPubkey}`,
      `agent:${agentId}`,
      `role:${role}`,
    ]);
    return new Response(null, { status: 101, webSocket: client });
  }

  async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
    const attachment = readAttachment(ws);
    if (attachment === null) {
      try {
        ws.close(1008, "missing relay session");
      } catch {
        // Already closed.
      }
      return;
    }
    const bytes = frameByteLength(message);
    if (bytes > RELAY_MAX_FRAME_BYTES) {
      try {
        ws.close(1009, "frame too large");
      } catch {
        // Already closed.
      }
      return;
    }
    const nowMs = Date.now();
    const windowExpired =
      nowMs - attachment.windowStartedAtMs >= RELAY_RATE_LIMIT_WINDOW_MS;
    const windowStartedAtMs = windowExpired ? nowMs : attachment.windowStartedAtMs;
    const messageCount = (windowExpired ? 0 : attachment.messageCount) + 1;
    if (messageCount > RELAY_RATE_LIMIT_MAX_FRAMES) {
      try {
        ws.close(1008, "rate limit exceeded");
      } catch {
        // Already closed.
      }
      return;
    }
    ws.serializeAttachment({
      ...attachment,
      windowStartedAtMs,
      messageCount,
    } satisfies RelaySocketAttachment);

    const peers = this.ctx.getWebSockets(`agent:${attachment.agentId}`);
    for (const peer of peers) {
      if (peer === ws) continue;
      const peerAttachment = readAttachment(peer);
      if (peerAttachment === null) continue;
      // The DO name already binds subject + agent, but re-check on every frame
      // so a stale or unexpectedly shared instance can never leak across pairs.
      if (peerAttachment.subjectPubkey !== attachment.subjectPubkey) continue;
      if (peerAttachment.agentId !== attachment.agentId) continue;
      if (peerAttachment.role !== oppositeRole(attachment.role)) continue;
      try {
        peer.send(message);
      } catch {
        // A dead peer is cleaned up by webSocketClose/webSocketError.
      }
    }
  }

  async webSocketClose(
    ws: WebSocket,
    code: number,
    reason: string,
    _wasClean: boolean,
  ): Promise<void> {
    try {
      ws.close(code, reason);
    } catch {
      // The runtime already completed the close handshake.
    }
  }

  async webSocketError(ws: WebSocket, error: unknown): Promise<void> {
    console.error(
      JSON.stringify({
        message: "AgentRelayDO websocket error",
        error: error instanceof Error ? error.message : String(error),
      }),
    );
    try {
      ws.close(1011, "relay error");
    } catch {
      // Already closed.
    }
  }
}
