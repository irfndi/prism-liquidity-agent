import { parseConfigBoolean } from "../engine/config-service.js";

/** True when PAPER_TRADING parses to false (live) — "off"/"n"/"OFF" count as live. */
export function isLiveMode(raw: string | undefined): boolean {
  return parseConfigBoolean(raw ?? "") === false;
}

export interface PoolSourceConfig {
  readonly watchlistPools: ReadonlyArray<string>;
  readonly marketScanEnabled?: boolean | undefined;
  readonly enablePoolDiscovery: boolean;
}

/** Any configured pool source (watchlist, market scan, or discovery) makes the scan non-empty. */
export function hasPoolSource(config: PoolSourceConfig): boolean {
  return (
    config.watchlistPools.length > 0 ||
    config.marketScanEnabled === true ||
    config.enablePoolDiscovery === true
  );
}

export const EMPTY_SCAN_MESSAGE = [
  "Error: No pool source configured — the engine would scan zero pools.",
  "Set one of:",
  "  prism setup --non-interactive --pool-source=market-scan   # recommended (paper-first)",
  "  prism setup --non-interactive --pool-source=discovery",
  "  prism setup --non-interactive --watchlist=<POOL1,POOL2>   # explicit watchlist",
  "or set MARKET_SCAN_ENABLED=true in your .env / config.toml.",
  "Re-run with --allow-empty-scan to start anyway.",
].join("\n");

export interface FirstRunGateResult {
  readonly allowed: boolean;
  readonly message?: string;
}

/** First-run gate: no pool source anywhere refuses to start unless explicitly allowed. */
export function evaluateFirstRunGate(
  config: PoolSourceConfig,
  allowEmptyScan: boolean,
): FirstRunGateResult {
  if (hasPoolSource(config) || allowEmptyScan) return { allowed: true };
  return { allowed: false, message: EMPTY_SCAN_MESSAGE };
}
