import { beforeAll, describe, expect, it, vi } from "vitest";
import { createExecutionContext, env } from "cloudflare:test";
import worker, { type Env } from "./index";
import { buildRequest, setupCommonSchema } from "./test-utils";

const testEnv = env as unknown as Env;

async function fetchDevice(path: string): Promise<Response> {
  return worker.fetch(buildRequest("GET", path), testEnv, createExecutionContext());
}

interface FakeElement {
  value: string;
  textContent: string;
  disabled: boolean;
  removed: boolean;
  classList: { toggle: (token: string, force?: boolean) => void };
  addEventListener: (type: string, listener: () => void) => void;
  dispatch: (type: string) => void;
  getAttribute: (name: string) => string | null;
  remove: () => void;
}

function fakeElement(attributes: Record<string, string> = {}): FakeElement {
  const listeners = new Map<string, Array<() => void>>();
  const element: FakeElement = {
    value: "",
    textContent: "",
    disabled: false,
    removed: false,
    classList: { toggle: () => {} },
    addEventListener(type, listener) {
      const queue = listeners.get(type) ?? [];
      queue.push(listener);
      listeners.set(type, queue);
    },
    dispatch(type) {
      for (const listener of listeners.get(type) ?? []) listener();
    },
    getAttribute(name) {
      return attributes[name] ?? null;
    },
    remove() {
      element.removed = true;
    },
  };
  return element;
}

interface DeviceDom {
  readonly document: {
    readonly getElementById: (id: string) => FakeElement | null;
    readonly querySelector: (selector: string) => FakeElement | null;
  };
  readonly approve: FakeElement;
  readonly deny: FakeElement;
  readonly input: FakeElement;
  readonly status: FakeElement;
}

function deviceDom(reviewedCode: string): DeviceDom {
  const approve = fakeElement();
  const deny = fakeElement();
  const input = fakeElement();
  input.value = reviewedCode;
  const status = fakeElement();
  const actions = fakeElement({ "data-reviewed-code": reviewedCode });
  const byId: Record<string, FakeElement> = {
    "approve-device": approve,
    "deny-device": deny,
    user_code: input,
    "device-status": status,
  };
  return {
    approve,
    deny,
    input,
    status,
    document: {
      getElementById: (id) => byId[id] ?? null,
      querySelector: (selector) => (selector === "[data-reviewed-code]" ? actions : null),
    },
  };
}

/** Executes the exact script served by `/device.js` against a stubbed DOM. */
function runDeviceScript(js: string, dom: DeviceDom, fetchImpl: typeof fetch): void {
  const address = "11111111111111111111111111111111";
  const wallet = {
    connect: async () => ({ publicKey: { toString: () => address } }),
    signMessage: async () => new Uint8Array(64),
    publicKey: { toString: () => address },
  };
  const windowObject = { phantom: wallet, solana: wallet };
  new Function("window", "document", "fetch", js)(windowObject, dom.document, fetchImpl);
}

function jsonResponse(body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
}

function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve: (value: T) => void = () => {};
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

const NONCE = {
  domain: "example.com",
  uri: "https://example.com",
  chainId: "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp",
  nonce: "nonce-1",
  issuedAt: "2027-01-03T00:00:00.000Z",
  expiresAt: "2027-01-03T00:01:00.000Z",
};

const SUBJECT = "11111111111111111111111111111111";

describe("device authorization page", () => {
  beforeAll(async () => {
    await setupCommonSchema(env.DB);
    await env.DB.prepare(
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
    ).run();
    await env.DB.prepare("DELETE FROM auth_device_codes").run();
    await env.DB.prepare(
      `INSERT INTO auth_device_codes
         (device_code_hash, user_code, scopes_json, status, expires_at, created_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
    )
      .bind(
        "a".repeat(64),
        "ABCD-EFGH",
        JSON.stringify(["telemetry:write", "alerts:write"]),
        "pending",
        new Date(Date.now() + 60_000).toISOString(),
        new Date().toISOString(),
      )
      .run();
    await env.DB.prepare(
      `INSERT INTO auth_device_codes
         (device_code_hash, user_code, scopes_json, status, expires_at, created_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
    )
      .bind(
        "b".repeat(64),
        "WXYZ-2345",
        JSON.stringify(["telemetry:write"]),
        "consumed",
        new Date(Date.now() + 60_000).toISOString(),
        new Date().toISOString(),
      )
      .run();
  });

  it("serves the manual code entry page with strict cache and CSP headers", async () => {
    const response = await fetchDevice("/device");
    expect(response.status).toBe(200);
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    expect(response.headers.get("Content-Security-Policy")).toContain("default-src 'none'");
    const html = await response.text();
    expect(html).toContain("Authorize Prism CLI");
    expect(html).toContain('action="/device" method="get"');
  });

  it("serves the external device JavaScript without inline-script requirements", async () => {
    const response = await fetchDevice("/device.js");
    expect(response.status).toBe(200);
    expect(response.headers.get("Content-Type")).toContain("application/javascript");
    const js = await response.text();
    expect(js).toContain("/v1/auth/device/approve");
    expect(js).toContain("/v1/auth/nonce");
  });

  it("renders pending scopes and wallet approval controls for a valid code", async () => {
    const response = await fetchDevice("/device?user_code=abcd-efgh");
    expect(response.status).toBe(200);
    const html = await response.text();
    expect(html).toContain("Requested access");
    expect(html).toContain("telemetry:write");
    expect(html).toContain("alerts:write");
    expect(html).toContain('id="approve-device"');
    expect(html).toContain('id="deny-device"');
  });

  it("renders the reviewed code and accepts lowercase manual entry", async () => {
    const html = await (await fetchDevice("/device?user_code=abcd-efgh")).text();
    // The reviewed code is carried as an immutable server-rendered attribute,
    // not re-read from the editable input at submit time.
    expect(html).toContain('data-reviewed-code="ABCD-EFGH"');
    expect(html).toContain('pattern="[A-HJ-NP-Za-hj-np-z2-9]{4}-[A-HJ-NP-Za-hj-np-z2-9]{4}"');
  });

  it("starts no wallet request when the reviewed code was edited", async () => {
    const js = await (await fetchDevice("/device.js")).text();
    const dom = deviceDom("ABCD-EFGH");
    const requests: string[] = [];
    const fetchImpl = (async (input: RequestInfo | URL) => {
      requests.push(typeof input === "string" ? input : input.toString());
      return jsonResponse({});
    }) as typeof fetch;
    runDeviceScript(js, dom, fetchImpl);

    dom.input.value = "WXYZ-2345";
    dom.input.dispatch("input");
    dom.approve.dispatch("click");
    await Promise.resolve();
    await Promise.resolve();

    expect(requests).toHaveLength(0);
    expect(dom.approve.disabled).toBe(true);
    expect(dom.deny.disabled).toBe(true);
    expect(dom.status.textContent).toContain("Review this code");
  });

  it("submits the reviewed code, not the editable input value", async () => {
    const js = await (await fetchDevice("/device.js")).text();
    const dom = deviceDom("ABCD-EFGH");
    const requests: Array<{ url: string; body: string | null }> = [];
    const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      requests.push({ url, body: typeof init?.body === "string" ? init.body : null });
      return url === "/v1/auth/nonce" ? jsonResponse(NONCE) : jsonResponse({ subjectPubkey: SUBJECT });
    }) as typeof fetch;
    runDeviceScript(js, dom, fetchImpl);

    dom.input.value = "WXYZ-2345";
    dom.input.dispatch("input");
    dom.input.value = "ABCD-EFGH";
    dom.input.dispatch("input");
    dom.approve.dispatch("click");
    await vi.waitFor(() => expect(requests).toHaveLength(2));

    expect(requests[0]?.url).toBe("/v1/auth/nonce");
    expect(requests[1]?.url).toBe("/v1/auth/device/approve");
    expect(JSON.parse(requests[1]?.body ?? "{}")).toMatchObject({
      userCode: "ABCD-EFGH",
      decision: "approve",
    });
  });

  it("cannot start a second submission while one is pending", async () => {
    const js = await (await fetchDevice("/device.js")).text();
    const dom = deviceDom("ABCD-EFGH");
    const nonce = deferred<Response>();
    const requests: string[] = [];
    const fetchImpl = ((input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input.toString();
      requests.push(url);
      if (url === "/v1/auth/nonce") return nonce.promise;
      return Promise.resolve(jsonResponse({ subjectPubkey: SUBJECT }));
    }) as typeof fetch;
    runDeviceScript(js, dom, fetchImpl);

    dom.approve.dispatch("click");
    await vi.waitFor(() => expect(requests).toEqual(["/v1/auth/nonce"]));

    // Editing and restoring the reviewed code must not re-enable the buttons
    // while the first submission is still in flight.
    dom.input.value = "WXYZ-2345";
    dom.input.dispatch("input");
    dom.input.value = "ABCD-EFGH";
    dom.input.dispatch("input");
    dom.approve.dispatch("click");
    dom.deny.dispatch("click");
    await Promise.resolve();

    expect(requests).toEqual(["/v1/auth/nonce"]);
    expect(dom.approve.disabled).toBe(true);
    expect(dom.deny.disabled).toBe(true);

    nonce.resolve(jsonResponse(NONCE));
    await vi.waitFor(() => expect(requests).toContain("/v1/auth/device/approve"));
  });

  it("does not render approval controls for a consumed code", async () => {
    const response = await fetchDevice("/device?user_code=WXYZ-2345");
    expect(response.status).toBe(200);
    const html = await response.text();
    expect(html).toContain("already <strong>consumed</strong>");
    expect(html).not.toContain('id="approve-device"');
  });

  it("rejects malformed and unknown codes in the rendered state", async () => {
    const malformed = await fetchDevice("/device?user_code=bad");
    expect(await malformed.text()).toContain("Codes use the format");
    const unknown = await fetchDevice("/device?user_code=AAAA-2222");
    expect(await unknown.text()).toContain("Unknown device code");
  });
});
