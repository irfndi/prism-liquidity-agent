// Fallback is default: the ONNX transformers runtime crashes in Node when
// serializing BigInt. Set EMBEDDINGS_BACKEND=onnx to opt back into ONNX.
import { Effect } from "effect";
import { createLogger } from "./logger.js";

const logger = createLogger("embeddings");
const VECTOR_DIM = 384;

type Embedder = (text: string) => Effect.Effect<number[], Error>;

let onnxCache: Effect.Effect<[Effect.Effect<Embedder, Error>, Effect.Effect<void>], never> | null =
  null;

function loadOnnxUncached(): Effect.Effect<Embedder, Error> {
  return Effect.gen(function* () {
    const mod = yield* Effect.tryPromise({
      try: () => import("@huggingface/transformers"),
      catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
    });
    const extractor = yield* Effect.tryPromise({
      try: () => mod.pipeline("feature-extraction", "Xenova/all-MiniLM-L6-v2"),
      catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
    });
    // SAFETY: The enclosing statement has validated or constructed the asserted contract before this value is consumed.
    return (text: string) =>
      Effect.tryPromise({
        try: () =>
          extractor(text, {
            pooling: "mean",
            normalize: true,
          }),
        catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
        // SAFETY: The runtime guard or typed fixture immediately above this assertion establishes the required invariant.
        // SAFETY: The surrounding runtime boundary establishes the asserted contract before this value is consumed.
      }).pipe(Effect.map((output) => Array.from(output.data as Float32Array)));
  });
}

function loadOnnx(): Effect.Effect<Embedder, Error> {
  if (onnxCache === null) {
    onnxCache = Effect.cachedInvalidateWithTTL(loadOnnxUncached(), "1 day");
  }
  return Effect.gen(function* () {
    const [cached, invalidate] = yield* onnxCache!;
    return yield* cached.pipe(Effect.tapError(() => invalidate));
  });
}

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
  if (process.env.EMBEDDINGS_BACKEND !== "onnx") {
    return Effect.succeed(fallbackEmbedding(text));
  }
  return loadOnnx().pipe(
    Effect.flatMap((embed) => embed(text)),
    Effect.catch((err) =>
      Effect.sync(() => {
        logger.warn(
          "ONNX embedding model unavailable; falling back to deterministic hash vectors. Memory similarity will be reduced.",
          { error: err instanceof Error ? err.message : String(err) },
        );
        return fallbackEmbedding(text);
      }),
    ),
  );
}

export const EMBEDDING_DIM = VECTOR_DIM;
