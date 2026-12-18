const BASE58_ALPHABET = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
const BASE58_INDEX = new Map<string, number>(
  Array.from(BASE58_ALPHABET, (char, index) => [char, index] as const),
);
const textEncoder = new TextEncoder();

/**
 * Constant-time string comparison over fixed-length SHA-256 digests.
 *
 * Hashing both inputs to 32 bytes before `crypto.subtle.timingSafeEqual`
 * avoids the length side-channel of comparing variable-length plaintexts.
 */
export async function timingSafeEqual(a: string, b: string): Promise<boolean> {
  const [aDigest, bDigest] = await Promise.all([
    crypto.subtle.digest("SHA-256", textEncoder.encode(a)),
    crypto.subtle.digest("SHA-256", textEncoder.encode(b)),
  ]);
  return crypto.subtle.timingSafeEqual(aDigest, bDigest);
}

function decodeBase58(value: string): Uint8Array | null {
  let leadingZeroes = 0;
  while (leadingZeroes < value.length && value[leadingZeroes] === "1") {
    leadingZeroes += 1;
  }

  let accumulator = 0n;
  for (const char of value) {
    const digit = BASE58_INDEX.get(char);
    if (digit === undefined) return null;
    accumulator = accumulator * 58n + BigInt(digit);
  }

  const bytes: number[] = [];
  while (accumulator > 0n) {
    bytes.push(Number(accumulator & 0xffn));
    accumulator >>= 8n;
  }

  const decoded = new Uint8Array(leadingZeroes + bytes.length);
  for (let index = 0; index < bytes.length; index += 1) {
    decoded[leadingZeroes + index] = bytes[bytes.length - 1 - index] ?? 0;
  }
  return decoded;
}

/** Validates a base58-encoded 32-byte Solana public key. */
export function isValidSolanaPublicKey(value: unknown): value is string {
  if (typeof value !== "string" || value.length < 32 || value.length > 44) return false;
  const decoded = decodeBase58(value);
  return decoded !== null && decoded.length === 32;
}

const URL_PATTERN = /https?:\/\/[^\s"'<>]+/gi;
const BEARER_PATTERN = /\bBearer\s+[A-Za-z0-9._~+/-]+=*/gi;
const TELEGRAM_TOKEN_PATTERN = /\b\d{6,}:[A-Za-z0-9_-]{20,}\b/g;
const API_KEY_PATTERN = /\bsk-prism-[A-Za-z0-9]+/g;
const MAX_LOG_MESSAGE_LENGTH = 500;

function extractErrorMessage(error: unknown, depth = 0): string {
  if (depth > 3) return "[truncated]";
  if (error instanceof Error) {
    const cause = (error as { cause?: unknown }).cause;
    if (cause !== undefined && cause !== error) {
      return `${error.name}: ${error.message} (cause: ${extractErrorMessage(cause, depth + 1)})`;
    }
    return `${error.name}: ${error.message}`;
  }
  if (typeof error === "string") return error;
  if (typeof error === "object" && error !== null) {
    if ("message" in error && typeof error.message === "string") {
      return error.message;
    }
    if ("cause" in error) {
      return extractErrorMessage(error.cause, depth + 1);
    }
    try {
      return JSON.stringify(error) ?? String(error);
    } catch {
      return String(error);
    }
  }
  return String(error);
}

/** Redacts URLs and credentials from text before it is written to logs. */
export function sanitizeErrorForLog(error: unknown): string {
  let sanitized = extractErrorMessage(error);
  sanitized = sanitized
    .replace(URL_PATTERN, "[redacted-url]")
    .replace(BEARER_PATTERN, "Bearer [redacted-token]")
    .replace(TELEGRAM_TOKEN_PATTERN, "[redacted-token]")
    .replace(API_KEY_PATTERN, "[redacted-token]");
  if (sanitized.length > MAX_LOG_MESSAGE_LENGTH) {
    sanitized = `${sanitized.slice(0, MAX_LOG_MESSAGE_LENGTH)}…`;
  }
  return sanitized;
}
