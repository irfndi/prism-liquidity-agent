// Deterministic hash embeddings are the only backend. The optional ONNX
// path (@huggingface/transformers, ~80MB model download) was removed: it
// crashed under Node BigInt serialization, was opt-in only, and no
// deployment used it — the FNV-1a hash vectors below are stable, fast,
// and need no network or native deps.
import { Effect } from "effect";
import { createLogger } from "./logger.js";

const logger = createLogger("embeddings");
const VECTOR_DIM = 384;

let warnedOnnxIgnored = false;

function fallbackEmbedding(text: string): number[] {
  const vec = Array.from<number>({ length: VECTOR_DIM }).fill(0);
  // FNV-1a over 8-byte windows: no per-window allocation, runs on the
  // hot path. Not semantically meaningful — just stable and fast.
  const bytes = Buffer.from(text, "utf-8");
  const window = 8;
  for (let i = 0; i < bytes.length; i++) {
    const end = Math.min(i + window, bytes.length);
    let hash = 0x811c9dc5;
    for (let j = i; j < end; j++) {
      hash ^= bytes[j] ?? 0;
      hash = Math.imul(hash, 0x01000193);
    }
    const slot = (hash >>> 0) % VECTOR_DIM;
    vec[slot] = (vec[slot] ?? 0) + 1;
  }
  // L2-normalize so callers that expect a unit vector keep working.
  let norm = 0;
  for (const v of vec) norm += v * v;
  norm = Math.sqrt(norm) || 1;
  for (let i = 0; i < vec.length; i++) vec[i] = (vec[i] ?? 0) / norm;
  return vec;
}

export function getEmbedding(text: string): Effect.Effect<number[], never> {
  if (process.env.EMBEDDINGS_BACKEND === "onnx" && !warnedOnnxIgnored) {
    warnedOnnxIgnored = true;
    logger.warn(
      "EMBEDDINGS_BACKEND=onnx is no longer supported (ONNX backend removed); using deterministic hash vectors.",
    );
  }
  return Effect.succeed(fallbackEmbedding(text));
}
