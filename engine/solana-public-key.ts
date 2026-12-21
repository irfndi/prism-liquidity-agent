import bs58 from "bs58";

/**
 * Validate a base58 Solana public key without loading @solana/web3.js.
 *
 * Mirrors `new PublicKey(value)` + canonical base58 round-trip: exactly 32
 * decoded bytes and an encoding that round-trips byte-for-byte. Config and
 * DB-config parsing hot paths only need this predicate, not the SDK class.
 */
export function normalizeSolanaPublicKey(value: string): string | null {
  if (value.length === 0) return null;
  try {
    const decoded = bs58.decode(value);
    return decoded.length === 32 && bs58.encode(decoded) === value ? value : null;
  } catch {
    return null;
  }
}

export function isValidSolanaPublicKey(value: string): boolean {
  return normalizeSolanaPublicKey(value) !== null;
}
