import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createExecutionContext, env, evictDurableObject } from "cloudflare:test";
import worker, { type Env } from "./index";
import { sha256Hex } from "./lib/siws";

const testEnv = env as unknown as Env;
const AGENT_SCHEMA = [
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
];

const SUBJECT_A = "4".repeat(44);
const SUBJECT_B = "7".repeat(44);
let sessionSequence = 0;

async function createSession(
  subjectPubkey: string,
  scopes: ReadonlyArray<string>,
): Promise<string> {
  sessionSequence += 1;
  const sessionId = `relay-session-${sessionSequence}`;
  const token = `${sessionId}.${"t".repeat(32)}`;
  const now = Date.now();
  await env.DB.prepare(
    `INSERT INTO auth_sessions
       (id, subject_pubkey, label, token_hash, scopes_json, created_at, expires_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  )
    .bind(
      sessionId,
      subjectPubkey,
      "relay-test",
      await sha256Hex(token),
      JSON.stringify(scopes),
      new Date(now).toISOString(),
      new Date(now + 10 * 60 * 1000).toISOString(),
    )
    .run();
  return token;
}

function connectRequest(
  agentId: string,
  role: "agent" | "client",
  token: string | undefined,
): Request {
  const headers: Record<string, string> = {
    Upgrade: "websocket",
    "Sec-WebSocket-Protocol": "prism-relay-v1",
  };
  if (token !== undefined) headers.Authorization = `Bearer ${token}`;
  return new Request(
    `https://example.com/v1/relay/connect?agentId=${encodeURIComponent(agentId)}&role=${role}`,
    { headers },
  );
}

function protocolConnectRequest(
  agentId: string,
  role: "agent" | "client",
  token: string,
): Request {
  return new Request(
    `https://example.com/v1/relay/connect?agentId=${encodeURIComponent(agentId)}&role=${role}`,
    {
      headers: {
        Upgrade: "websocket",
        "Sec-WebSocket-Protocol": `prism-relay-v1, bearer.${token}`,
      },
    },
  );
}

async function connect(
  agentId: string,
  role: "agent" | "client",
  token: string,
): Promise<WebSocket> {
  const response = await worker.fetch(connectRequest(agentId, role, token), testEnv, createExecutionContext());
  expect(response.status).toBe(101);
  const socket = response.webSocket;
  if (socket === null) throw new Error("relay route returned no client WebSocket");
  socket.accept();
  return socket;
}

function nextMessage(socket: WebSocket, timeoutMs = 2000): Promise<string> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new Error("timed out waiting for a relay message")),
      timeoutMs,
    );
    socket.addEventListener(
      "message",
      (event: MessageEvent) => {
        clearTimeout(timer);
        const data: unknown = event.data;
        resolve(typeof data === "string" ? data : new TextDecoder().decode(data as ArrayBuffer));
      },
      { once: true },
    );
  });
}

function nextClose(socket: WebSocket, timeoutMs = 2000): Promise<number> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("timed out waiting for a relay close")), timeoutMs);
    socket.addEventListener(
      "close",
      (event: CloseEvent) => {
        clearTimeout(timer);
        resolve(event.code);
      },
      { once: true },
    );
  });
}

function expectNoMessage(socket: WebSocket, waitMs = 150): Promise<void> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      socket.removeEventListener("message", onMessage);
      resolve();
    }, waitMs);
    const onMessage = () => {
      clearTimeout(timer);
      socket.removeEventListener("message", onMessage);
      reject(new Error("relay delivered a frame across an isolation boundary"));
    };
    socket.addEventListener("message", onMessage);
  });
}

async function waitForClose(socket: WebSocket, waitMs = 100): Promise<void> {
  await new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, waitMs);
    socket.addEventListener(
      "close",
      () => {
        clearTimeout(timer);
        resolve();
      },
      { once: true },
    );
  });
}

beforeAll(async () => {
  for (const statement of AGENT_SCHEMA) {
    await env.DB.prepare(statement).run();
  }
});

beforeEach(async () => {
  await env.DB.prepare("DELETE FROM auth_sessions").run();
});

describe("agent relay", () => {
  it("relays opaque frames between the paired daemon and operator", async () => {
    const agentToken = await createSession(SUBJECT_A, ["relay:agent"]);
    const clientToken = await createSession(SUBJECT_A, ["relay:client"]);
    const agentId = "agent-opaque-001";
    const daemon = await connect(agentId, "agent", agentToken);
    const operator = await connect(agentId, "client", clientToken);

    const outbound = "opaque-ciphertext:{\"v\":1,\"nonce\":\"abc\"}";
    const inbound = nextMessage(operator);
    daemon.send(outbound);
    expect(await inbound).toBe(outbound);

    const reply = "opaque-ciphertext:reply";
    const reverse = nextMessage(daemon);
    operator.send(reply);
    expect(await reverse).toBe(reply);

    daemon.close();
    operator.close();
  });

  it("accepts the session bearer from the WebSocket subprotocol", async () => {
    const agentToken = await createSession(SUBJECT_A, ["relay:agent"]);
    const response = await worker.fetch(
      protocolConnectRequest("agent-protocol-001", "agent", agentToken),
      testEnv,
      createExecutionContext(),
    );
    expect(response.status).toBe(101);
    const socket = response.webSocket;
    if (socket === null) throw new Error("relay route returned no client WebSocket");
    socket.accept();
    socket.close();
  });

  it("rejects missing credentials, invalid tokens, and wrong scopes", async () => {
    const agentId = "agent-auth-001";
    const noToken = await worker.fetch(connectRequest(agentId, "agent", undefined), testEnv, createExecutionContext());
    expect(noToken.status).toBe(401);

    const bogus = await worker.fetch(connectRequest(agentId, "agent", "not-a-session"), testEnv, createExecutionContext());
    expect(bogus.status).toBe(401);

    const telemetryToken = await createSession(SUBJECT_A, ["telemetry:write"]);
    const wrongAgentScope = await worker.fetch(
      connectRequest(agentId, "agent", telemetryToken),
      testEnv,
      createExecutionContext(),
    );
    expect(wrongAgentScope.status).toBe(403);

    const agentOnly = await createSession(SUBJECT_A, ["relay:agent"]);
    const wrongClientScope = await worker.fetch(
      connectRequest(agentId, "client", agentOnly),
      testEnv,
      createExecutionContext(),
    );
    expect(wrongClientScope.status).toBe(403);

    const clientOnly = await createSession(SUBJECT_A, ["relay:client"]);
    const wrongAgentRole = await worker.fetch(
      connectRequest(agentId, "agent", clientOnly),
      testEnv,
      createExecutionContext(),
    );
    expect(wrongAgentRole.status).toBe(403);

    const noUpgrade = await worker.fetch(
      new Request(`https://example.com/v1/relay/connect?agentId=${agentId}&role=agent`, {
        headers: { Authorization: `Bearer ${agentOnly}` },
      }),
      testEnv,
      createExecutionContext(),
    );
    expect(noUpgrade.status).toBe(426);
  });

  it("isolates different subjects paired to the same agent id", async () => {
    const agentToken = await createSession(SUBJECT_A, ["relay:agent"]);
    const otherSubjectClientToken = await createSession(SUBJECT_B, ["relay:client"]);
    const agentId = "agent-isolation-001";
    const daemon = await connect(agentId, "agent", agentToken);
    const otherSubjectClient = await connect(agentId, "client", otherSubjectClientToken);

    daemon.send("must-not-cross-subjects");
    await expectNoMessage(otherSubjectClient);

    daemon.close();
    otherSubjectClient.close();
  });

  it("drops an oversized frame and closes the connection", async () => {
    const agentToken = await createSession(SUBJECT_A, ["relay:agent"]);
    const agentId = "agent-oversize-001";
    const daemon = await connect(agentId, "agent", agentToken);

    const closed = nextClose(daemon);
    daemon.send("x".repeat(64 * 1024 + 1));
    expect(await closed).toBe(1009);
  });

  it("closes a connection that exceeds the per-connection frame rate", async () => {
    const agentToken = await createSession(SUBJECT_A, ["relay:agent"]);
    const daemon = await connect("agent-rate-001", "agent", agentToken);
    const closed = nextClose(daemon, 5000);
    for (let index = 0; index < 121; index += 1) {
      daemon.send(`frame-${index}`);
    }
    expect(await closed).toBe(1008);
  });

  it("keeps hibernating sockets usable and cleans up closed peers", async () => {
    const agentToken = await createSession(SUBJECT_A, ["relay:agent"]);
    const clientToken = await createSession(SUBJECT_A, ["relay:client"]);
    const agentId = "agent-hibernate-001";
    const daemon = await connect(agentId, "agent", agentToken);
    const firstClient = await connect(agentId, "client", clientToken);

    const namespace = testEnv.AGENT_RELAY;
    if (namespace === undefined) throw new Error("AGENT_RELAY binding missing in tests");
    const stub = namespace.get(namespace.idFromName(`${SUBJECT_A}:${agentId}`));
    await evictDurableObject(stub, { webSockets: "hibernate" });

    const afterEviction = nextMessage(firstClient);
    daemon.send("after-hibernation");
    expect(await afterEviction).toBe("after-hibernation");

    firstClient.close();
    await waitForClose(firstClient);

    const secondClient = await connect(agentId, "client", clientToken);
    const afterReconnect = nextMessage(secondClient);
    daemon.send("after-close-cleanup");
    expect(await afterReconnect).toBe("after-close-cleanup");

    daemon.close();
    secondClient.close();
  });
});
