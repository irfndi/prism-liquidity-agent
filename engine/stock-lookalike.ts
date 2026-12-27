/**
 * Tokenized-stock vs stock-lookalike classification (pure, fail-open).
 *
 * Tokenized US equities (xStocks and similar) are legitimate RWA assets, but a
 * memecoin can copy the ticker (`TSLA`, `$TSLA`, `TSLAx`) to borrow the equity's
 * credibility without being redeemable for the share. The two cases are only
 * distinguishable by mint provenance: the operator curates the official
 * tokenized-equity mints in `RWA_MINTS`, and everything else that matches a
 * well-known US ticker is a LOOKALIKE.
 *
 * The ticker table is deliberately restricted to >= 3-character, well-known
 * names. Short tickers (`V`, `MA`, `KO`, `BA`) are omitted because they collide
 * with ordinary meme/crypto symbols, and no listed ticker may shadow a major
 * Solana asset (SOL, USDC, USDT, PYUSD, EURC, BONK, WIF, JUP, RAY, JLP, WBTC,
 * WETH, PENGU, MET, ORCA). A symbol match is never proof of a stock: absent or
 * unparsable symbols classify as neither case, and the caller decides whether
 * to warn or reject.
 */

/** Curated US stock/ETF tickers whose symbols are impersonated on-chain. */
const STOCK_LOOKALIKE_TICKERS: ReadonlySet<string> = new Set([
  "AAPL",
  "AMD",
  "AMC",
  "AMZN",
  "ARM",
  "AVGO",
  "BABA",
  "COIN",
  "COST",
  "CRCL",
  "CVX",
  "DIS",
  "GME",
  "GLD",
  "GOOG",
  "GOOGL",
  "HOOD",
  "IBM",
  "INTC",
  "IWM",
  "JNJ",
  "JPM",
  "LCID",
  "LLY",
  "MCD",
  "META",
  "MSFT",
  "MSTR",
  "NFLX",
  "NIO",
  "NKE",
  "NVDA",
  "ORCL",
  "PEP",
  "PFE",
  "PLTR",
  "PYPL",
  "QQQ",
  "RIVN",
  "SBUX",
  "SCHD",
  "SHOP",
  "SLV",
  "SOFI",
  "SPY",
  "SQQQ",
  "TLT",
  "TQQQ",
  "TSLA",
  "TSM",
  "UBER",
  "UNH",
  "VOO",
  "VTI",
  "WMT",
  "XOM",
]);

const EMPTY_MINTS: ReadonlySet<string> = new Set();

/** Trimmed, `$`-stripped, upper-cased symbol (null when unusable). */
function normalizeSymbol(symbol: string | null | undefined): string | null {
  if (symbol === null || symbol === undefined) return null;
  const normalized = symbol.trim().replace(/^\$+/, "").trim().toUpperCase();
  return normalized.length === 0 ? null : normalized;
}

/**
 * The curated ticker a normalized symbol imitates, or null.
 *
 * The xStocks convention suffixes the ticker with a lowercase `x` (`TSLAx`,
 * `SPYx`); the suffix is stripped only when the remaining base is a curated
 * ticker, so a genuine crypto symbol is never reclassified.
 */
function matchStockTicker(normalizedSymbol: string | null): string | null {
  if (normalizedSymbol === null) return null;
  if (STOCK_LOOKALIKE_TICKERS.has(normalizedSymbol)) return normalizedSymbol;
  if (normalizedSymbol.length > 3 && normalizedSymbol.endsWith("X")) {
    const base = normalizedSymbol.slice(0, -1);
    return STOCK_LOOKALIKE_TICKERS.has(base) ? base : null;
  }
  return null;
}

export interface StockLegClassification {
  /** The mint is an operator-curated official tokenized-equity mint. */
  readonly isTokenizedStock: boolean;
  /** The symbol imitates a US equity ticker but the mint is not curated. */
  readonly isStockLookalike: boolean;
  /** Curated ticker the symbol matched (null when the symbol matches none). */
  readonly matchedTicker: string | null;
}

export interface StockLegInput {
  readonly symbol: string | null | undefined;
  readonly mint: string | null | undefined;
  /** Operator-curated official tokenized-equity mints (`RWA_MINTS`). */
  readonly rwaMints?: ReadonlySet<string> | undefined;
}

/**
 * Classify one pool leg. Official provenance wins over the symbol: an
 * `RWA_MINTS` mint is a tokenized stock even when its symbol also matches the
 * ticker, and a matching symbol on any other mint is a lookalike.
 */
export function classifyTokenizedStockLeg(input: StockLegInput): StockLegClassification {
  const matchedTicker = matchStockTicker(normalizeSymbol(input.symbol));
  const rwaMints = input.rwaMints ?? EMPTY_MINTS;
  if (input.mint !== null && input.mint !== undefined && rwaMints.has(input.mint)) {
    return { isTokenizedStock: true, isStockLookalike: false, matchedTicker };
  }
  if (matchedTicker !== null) {
    return { isTokenizedStock: false, isStockLookalike: true, matchedTicker };
  }
  return { isTokenizedStock: false, isStockLookalike: false, matchedTicker: null };
}

export interface PoolStockExposureInput {
  readonly tokenXSymbol: string | null | undefined;
  readonly tokenXMint: string | null | undefined;
  readonly tokenYSymbol: string | null | undefined;
  readonly tokenYMint: string | null | undefined;
  /** Operator-curated official tokenized-equity mints (`RWA_MINTS`). */
  readonly rwaMints?: ReadonlySet<string> | undefined;
}

export interface PoolStockExposure {
  /** Either leg is an official tokenized-equity mint. */
  readonly isTokenizedStock: boolean;
  /** Either leg imitates a US equity ticker without official provenance. */
  readonly isStockLookalike: boolean;
  /** Leg carrying the lookalike (X preferred when both match). */
  readonly lookalikeLeg: "x" | "y" | null;
  /** Normalized lookalike symbol (null when no leg is a lookalike). */
  readonly lookalikeSymbol: string | null;
  /** Curated ticker the lookalike (or official leg) matched. */
  readonly matchedTicker: string | null;
}

function lookalikeLegOf(x: StockLegClassification, y: StockLegClassification): "x" | "y" | null {
  if (x.isStockLookalike) return "x";
  if (y.isStockLookalike) return "y";
  return null;
}

function symbolForLeg(input: PoolStockExposureInput, leg: "x" | "y" | null): string | null {
  if (leg === "x") return normalizeSymbol(input.tokenXSymbol);
  if (leg === "y") return normalizeSymbol(input.tokenYSymbol);
  return null;
}

function matchedTickerOf(
  lookalike: StockLegClassification | null,
  x: StockLegClassification,
  y: StockLegClassification,
): string | null {
  if (lookalike !== null && lookalike.matchedTicker !== null) return lookalike.matchedTicker;
  if (x.matchedTicker !== null) return x.matchedTicker;
  return y.matchedTicker;
}

/**
 * Classify a whole pool. Official provenance and lookalike symbols are
 * independent facts: a pool pairing an official tokenized stock with a fake
 * ticker leg is BOTH, and the lookalike verdict names the fake leg.
 */
export function classifyPoolStockExposure(input: PoolStockExposureInput): PoolStockExposure {
  const x = classifyTokenizedStockLeg({
    symbol: input.tokenXSymbol,
    mint: input.tokenXMint,
    rwaMints: input.rwaMints,
  });
  const y = classifyTokenizedStockLeg({
    symbol: input.tokenYSymbol,
    mint: input.tokenYMint,
    rwaMints: input.rwaMints,
  });
  const lookalikeLeg = lookalikeLegOf(x, y);
  const lookalike = lookalikeLeg === "x" ? x : lookalikeLeg === "y" ? y : null;
  return {
    isTokenizedStock: [x, y].some((leg) => leg.isTokenizedStock),
    isStockLookalike: lookalikeLeg !== null,
    lookalikeLeg,
    lookalikeSymbol: symbolForLeg(input, lookalikeLeg),
    matchedTicker: matchedTickerOf(lookalike, x, y),
  };
}
