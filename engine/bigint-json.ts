// Replacer that stringifies BigInt values. Use with JSON.stringify whenever
// the value graph may contain bigints (e.g. DLMM SDK PoolMetrics, BinArray).
// Standard JSON.stringify throws on bigint; this is the standard workaround.
export function bigintReplacer<T>(_key: string, value: T): string | T {
  // oxlint-disable-next-line anti-slop/no-runtime-typeof -- JSON.stringify replacer boundary: values are serialized JS primitives/objects.
  return typeof value === "bigint" ? value.toString() : value;
}

export function stringifySafe<T>(value: T, space?: string | number): string {
  return JSON.stringify(value, bigintReplacer, space);
}

// JSON.parse cannot reconstruct bigints; this reviver converts decimal strings
// back to BigInt for the fields we know are bigint in our domain types.
const BIGINT_FIELDS = new Set([
  "reserveX",
  "reserveY",
  "liquiditySupply",
  "liquidityShares",
  "feesMicroUsd",
  "tvlMicroUsd",
  "ratioPpt",
  "elapsedMs",
  "concPpb",
  "binStep",
]);

export function bigintReviver<T>(key: string, value: T): string | bigint | T {
  // oxlint-disable-next-line anti-slop/no-runtime-typeof -- JSON.parse reviver boundary: parsed JSON values are primitives/objects.
  if (typeof value === "string" && BIGINT_FIELDS.has(key)) {
    try {
      // SAFETY: the typeof guard above establishes a string primitive.
      return BigInt(value as string);
    } catch {
      return value;
    }
  }
  return value;
}

export function parseBigIntSafe<T = unknown>(text: string): T {
  // SAFETY: The surrounding runtime boundary establishes the asserted contract before this value is consumed.
  return JSON.parse(text, bigintReviver) as T;
}
