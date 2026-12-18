export type JsonObject = Record<string, unknown>;

export type JsonBodyResult =
  | { readonly ok: true; readonly body: JsonObject }
  | { readonly ok: false; readonly status: 400 | 413; readonly error: string };

export function isRecord(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Reads a bounded JSON object body from a request.
 *
 * Rejects oversized `Content-Length` headers and streamed payloads with 413
 * Payload Too Large. Any body that exceeds `maxBytes` is abandoned immediately
 * without buffering the rest of the stream, so an unbounded request cannot
 * exhaust Worker memory. Non-object or malformed JSON returns 400.
 */
export async function readJsonObjectBody(
  request: Request,
  maxBytes: number,
): Promise<JsonBodyResult> {
  if (!Number.isFinite(maxBytes) || maxBytes <= 0) {
    throw new RangeError("maxBytes must be a positive finite number");
  }

  const contentLengthHeader = request.headers.get("Content-Length");
  if (contentLengthHeader !== null) {
    const contentLength = Number(contentLengthHeader);
    if (!Number.isFinite(contentLength) || contentLength < 0) {
      return { ok: false, status: 400, error: "Invalid Content-Length header" };
    }
    if (contentLength > maxBytes) {
      return { ok: false, status: 413, error: "Payload too large" };
    }
  }

  const chunks: Uint8Array[] = [];
  let totalBytes = 0;
  if (request.body !== null) {
    const reader = request.body.getReader();
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value === undefined) continue;
        totalBytes += value.byteLength;
        if (totalBytes > maxBytes) {
          await reader.cancel().catch(() => {});
          return { ok: false, status: 413, error: "Payload too large" };
        }
        chunks.push(value);
      }
    } catch {
      return { ok: false, status: 400, error: "Unable to read request body" };
    } finally {
      try {
        reader.releaseLock();
      } catch {
        // The reader may already be released after cancellation.
      }
    }
  }

  if (totalBytes === 0) {
    return { ok: true, body: {} };
  }

  const bytes = new Uint8Array(totalBytes);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(new TextDecoder().decode(bytes)) as unknown;
  } catch {
    return { ok: false, status: 400, error: "Invalid JSON body" };
  }

  if (!isRecord(parsed)) {
    return { ok: false, status: 400, error: "Request body must be a JSON object" };
  }
  return { ok: true, body: parsed };
}
