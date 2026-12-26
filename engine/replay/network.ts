// oxlint-disable anti-slop/no-unknown-parameters, anti-slop/no-runtime-typeof, anti-slop/require-safety-comment-for-type-assertion, anti-slop/no-unsafe-dictionary-type -- this module IS the DOM fetch boundary: `fetch(input, init)` is typed as opaque DOM values, so inspecting (and re-emitting) them is the parsing step these rules ask for, not a way around it. A request body is arbitrary JSON whose credential fields must be found by name, which no static record type can express.
/**
 * Network seam for cycle replay.
 *
 * Most external input reaches the loop through a Context.Service, which the
 * replay boundary already records. A few clients still call `fetch` directly —
 * the token-risk overlay (GoPlus / Jupiter audit / RugCheck), the update check,
 * telemetry — and those are decision inputs too: a RugCheck verdict changes
 * whether a pool is admitted. Patching `fetch` for the duration of a cycle
 * records them so a replay answers from the fixture instead of the internet.
 *
 * Everything the seam sees is recorded EXCEPT RPC traffic: a service's typed
 * result already captures what the cycle learned from chain endpoints, and the
 * raw account/bin payloads behind it would multiply the fixture size for no
 * extra fidelity. The skip is a URL filter rather than a "call in flight"
 * counter because the scan loop forks prefetches concurrently — a global
 * counter would drop unrelated requests that happen to overlap.
 */
import { createHash } from "node:crypto";
import type { NetworkRecording, RecordedCall } from "./cycle-fixture.js";
import { argsKey, encodeCaptured } from "./cycle-fixture.js";

interface RunnerPolicy {
  /** "record" passes through to the real fetch; "replay" answers from the fixture. */
  readonly mode: "record" | "replay";
  readonly recording: NetworkRecording;
  readonly misses?: NetworkMiss[];
  /** True for URLs whose traffic the recording deliberately leaves out (RPC). */
  readonly skipUrl?: (url: string) => boolean;
}

/**
 * Default RPC filter: the configured chain endpoints plus the public Solana
 * hosts. Those responses are represented by the adapter boundary, not here.
 */
export function rpcUrlFilter(hosts: ReadonlyArray<string>): (url: string) => boolean {
  const normalized = hosts
    .map((host) => host.trim().toLowerCase())
    .filter((host) => host.length > 0);
  return (url: string) => {
    const lower = url.toLowerCase();
    if (normalized.some((host) => lower.includes(host))) return true;
    return /(^|\/\/)([^/]*\.)?(helius-rpc\.com|solana\.com|solana-mainnet|quiknode\.pro|rpcpool\.com)/.test(
      lower,
    );
  };
}

export interface NetworkMiss {
  readonly key: string;
  readonly method: string;
  readonly url: string;
}

export interface NetworkSeam {
  restore(): void;
}

function digestUrl(url: string): string {
  return createHash("sha256").update(url).digest("hex").slice(0, 32);
}

/**
 * Body keys that carry a credential (GoPlus derives `sign` from the app key and
 * secret). They are replaced before the body is hashed or stored, so capture and
 * replay match the same request without the fixture ever holding the secret —
 * the frozen clock already pins the companion `time` field.
 */
const CREDENTIAL_BODY_KEYS =
  /^(app_?key|sign|signature|api_?key|access_?token|bearer|secret|password)$/i;

/** Canonical body used for matching: credential fields replaced, keys sorted. */
function matchableBody(body: string): string {
  const trimmed = body.trimStart();
  if (!trimmed.startsWith("{")) return body;
  try {
    // SAFETY: the parsed document is checked for shape immediately below and
    // rebuilt field by field, so it never flows on as an unchecked object.
    const parsed = JSON.parse(trimmed) as unknown;
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return body;
    const entries = Object.entries(parsed as Record<string, unknown>).sort(([a], [b]) =>
      a < b ? -1 : a > b ? 1 : 0,
    );
    const out: Record<string, unknown> = {};
    for (const [key, value] of entries)
      out[key] = CREDENTIAL_BODY_KEYS.test(key) ? "[redacted]" : value;
    return JSON.stringify(out);
  } catch {
    return body;
  }
}

function callKey(url: string, method: string, body: string): string {
  return argsKey([digestUrl(url), method, body]);
}

function stringifyBody(body: unknown): string {
  if (body === undefined || body === null) return "";
  if (typeof body === "string") return body;
  if (body instanceof Uint8Array) return Buffer.from(body).toString("base64");
  return encodeCaptured(body) === null ? "" : JSON.stringify(encodeCaptured(body));
}

function headerPairs(headers: Headers): string[][] {
  const pairs: string[][] = [];
  headers.forEach((value, key) => pairs.push([key, value]));
  return pairs;
}

const BINARY_CONTENT_TYPE = /binary|octet-stream|zstd|gzip/i;
const NULL_BODY_STATUSES: ReadonlySet<number> = new Set([101, 204, 205, 304]);

function isBinaryContentType(contentType: string | null | undefined): boolean {
  return contentType !== null && contentType !== undefined && BINARY_CONTENT_TYPE.test(contentType);
}

function decodeBody(encoded: string, contentType: string | null | undefined): string | ArrayBuffer {
  if (isBinaryContentType(contentType)) {
    const bytes = Buffer.from(encoded, "base64");
    return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
  }
  return encoded;
}

async function encodeResponseBody(response: Response): Promise<string> {
  const contentType = response.headers.get("content-type");
  if (isBinaryContentType(contentType)) {
    return Buffer.from(await response.clone().arrayBuffer()).toString("base64");
  }
  return response.clone().text();
}

/**
 * Install the fetch seam. Returns a handle whose `restore()` puts the real
 * fetch back; call it in an `ensuring`.
 */
export function installNetworkSeam(policy: RunnerPolicy): NetworkSeam {
  const realFetch = globalThis.fetch;
  // SAFETY: the seam is the only writer of the recording during a capture; the
  // fixture type keeps it readonly for every other consumer.
  const recorded = policy.recording as Record<string, RecordedCall[]>;
  const misses = policy.misses;
  const skipUrl = policy.skipUrl;
  const consumed = new Set<RecordedCall>();

  // oxlint-disable-next-line complexity -- record/replay halves of one seam: passthrough, capture, and ordered replay of one response.
  const seam = async (input: unknown, init?: unknown): Promise<Response> => {
    const url =
      typeof input === "string" ? input : String((input as { url?: string })?.url ?? input);
    const initRecord = (init ?? {}) as { method?: string; body?: unknown };
    const method = String(initRecord.method ?? "GET").toUpperCase();
    const body = matchableBody(stringifyBody(initRecord.body));
    const key = callKey(url, method, body);

    if (policy.mode === "record") {
      // Chain RPC is represented by the adapter boundary and would dwarf the
      // fixture; everything else is a real decision input and gets recorded.
      if (skipUrl?.(url) === true) {
        return realFetch(input as string, init as RequestInit);
      }
      // A rejection, a timeout, or a failed body read is a decision input too:
      // the production caller catches it and continues, so the fixture must be
      // able to reproduce the same failure instead of reporting an unrecorded
      // network call.
      try {
        const response = await realFetch(input as string, init as RequestInit);
        const text = await encodeResponseBody(response);
        (recorded[key] ??= []).push({
          argsKey: key,
          args: JSON.stringify(encodeCaptured([digestUrl(url), method, body])),
          outcome: {
            kind: "ok",
            value: encodeCaptured({
              status: response.status,
              statusText: response.statusText,
              headers: headerPairs(response.headers),
              body: text,
            }),
          },
        });
        return response;
      } catch (error: unknown) {
        // SAFETY: a failed fetch or body read is always an Error (or a value
        // carrying a message); both branches below only read its text.
        const failure = error instanceof Error ? error : new Error(String(error));
        (recorded[key] ??= []).push({
          argsKey: key,
          args: JSON.stringify(encodeCaptured([digestUrl(url), method, body])),
          outcome: {
            kind: "fail",
            errorName: failure.name,
            value: encodeCaptured({ message: failure.message }),
          },
        });
        throw failure;
      }
    }

    // Replay: answer in capture order, one recorded answer per recorded call.
    const next = (recorded[key] ?? []).find((call) => !consumed.has(call));
    if (next === undefined) {
      misses?.push({ key, method, url });
      throw new Error(`replay network miss: ${method} ${url}`);
    }
    consumed.add(next);
    if (next.outcome.kind === "fail") {
      // Replay the recorded rejection as itself: the caller's catch path (and
      // its fail-open handling) runs exactly as it did in capture.
      const failurePayload = next.outcome.value as { message?: string };
      const failure = new Error(failurePayload.message ?? "recorded network failure");
      if (next.outcome.errorName !== undefined) failure.name = next.outcome.errorName;
      throw failure;
    }
    const payload = next.outcome.value as {
      status?: number;
      statusText?: string;
      headers?: string[][];
      body?: string | undefined;
    };
    const headers = new Headers();
    for (const pair of payload.headers ?? []) {
      const [name, value] = pair;
      if (name !== undefined && value !== undefined) headers.append(name, value);
    }
    const status = payload.status ?? 200;
    const replayBody = NULL_BODY_STATUSES.has(status)
      ? null
      : decodeBody(payload.body ?? "", headers.get("content-type"));
    return new Response(replayBody, {
      status,
      statusText: payload.statusText ?? "",
      headers,
    });
  };

  // SAFETY: `seam` accepts everything `fetch` accepts and returns its Response.
  globalThis.fetch = seam as typeof fetch;
  return {
    restore() {
      globalThis.fetch = realFetch;
    },
  };
}
