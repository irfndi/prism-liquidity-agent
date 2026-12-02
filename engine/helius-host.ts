/** Map a Helius RPC host to the host that serves enhanced transaction APIs. */
export function mapHeliusEnhancedHost(host: string): string {
  if (host.startsWith("mainnet.")) return `api-mainnet.${host.slice("mainnet.".length)}`;
  if (host.startsWith("devnet.")) return `api-devnet.${host.slice("devnet.".length)}`;
  return host;
}

/** Resolve the enhanced host from a Helius RPC URL, or null for another RPC. */
export function resolveHeliusEnhancedHost(rpcUrl: string): string | null {
  let host: string;
  try {
    host = new URL(rpcUrl).host;
  } catch {
    return null;
  }
  if (host !== "helius-rpc.com" && !host.endsWith(".helius-rpc.com")) return null;
  return mapHeliusEnhancedHost(host);
}
