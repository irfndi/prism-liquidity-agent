/**
 * Read-only Base / BSC CLMM pool discovery and ranking.
 *
 * Discovery is EVIDENCE ONLY: it never writes `EVM_LIVE_POOLS`, never sets
 * `EVM_LIVE_ENABLED`, and never opens a position. It reads the keyless public
 * GeckoTerminal / DexScreener pool lists (the same providers the engine already
 * trusts for measured volume/TVL), keeps only pools the micro-canary executor
 * can actually mint into — the chain's wired protocol, settlement-quoted legs,
 * measured liquidity/volume floors — and returns a deterministic ranked list an
 * operator can paste into the allowlist.
 *
 * Filter discipline mirrors the live lane's guardrails:
 *  - only the protocol whose NPM the executor signs for
 *    (`EVM_CANARY_PROTOCOL_BY_CHAIN`): Uniswap V3 on Base, PancakeSwap V3 on
 *    BSC; v2/v4/Slipstream pools and unknown DEX ids are dropped because the
 *    executor has no NPM for them;
 *  - the pool must contain the chain's settlement stablecoin as one leg, so the
 *    single-sided quote band can be minted without a swap;
 *  - `quoteIsToken0` is derived from the canonical Uniswap token ordering
 *    (token0 < token1 by address), never from the provider's base/quote label;
 *  - liquidity / 24h volume floors reject pools whose measured inputs are
 *    missing or below the floor (a candidate is never guessed).
 *
 * The pool fee tier is read from GeckoTerminal's name suffix (`... 0.01%`) and
 * the tick spacing is DERIVED from the protocol's standard fee-tier table so a
 * paper-shadow run can plan a band without RPC. An unknown fee tier leaves
 * `tickSpacing: null` (fail closed for range planning, not for display).
 */
import { EVM_CANARY_PROTOCOL_BY_CHAIN, type EvmCanaryProtocol } from "../evm-canary-ledger.js";
import { waitForGeckoRequestSlot } from "../gecko-pacer.js";
import type { JsonValue } from "../types.js";
import { EVM_LIVE_SETTLEMENT_TOKENS, type EvmLiveChainKey } from "./evm-live-guardrails.js";

type EvmDiscoverySource = "geckoterminal" | "dexscreener";

export interface EvmDiscoveryFetch {
  (input: string | URL | Request, init?: RequestInit): Promise<Response>;
}

interface EvmDiscoveryTokenLeg {
  readonly address: string;
  readonly symbol: string | null;
}

interface EvmDiscoveryCandidate {
  readonly chain: EvmLiveChainKey;
  readonly source: EvmDiscoverySource;
  /** Executor protocol the pool belongs to (`uniswap-v3` on Base, `pancakeswap-v3` on BSC). */
  readonly protocol: EvmCanaryProtocol;
  /** Normalized provider DEX id (for human diagnostics only). */
  readonly dex: string;
  /** Lower-cased pool address. */
  readonly poolAddress: string;
  readonly base: EvmDiscoveryTokenLeg;
  readonly quote: EvmDiscoveryTokenLeg;
  readonly quoteIsToken0: boolean;
  readonly liquidityUsd: number;
  readonly volume24hUsd: number;
  readonly priceChange24hPct: number | null;
  readonly basePriceUsd: number | null;
  /** Base-token price in settlement units (USDC on Base, USDT on BSC). */
  readonly basePriceSettlement: number | null;
  /** Pool fee tier as a percent of volume (0.05 = 0.05%), null when unknown. */
  readonly feeTierPct: number | null;
  /** Tick spacing derived from the protocol's fee-tier table, null when unknown. */
  readonly tickSpacing: number | null;
}

export interface EvmDiscoveryRankedCandidate extends EvmDiscoveryCandidate {
  /** 1-based rank in the deterministic ordering. */
  readonly rank: number;
  /** Composite activity + depth score in [0, 1]. */
  readonly score: number;
  /** Measured 24h volume / liquidity ratio (0 when liquidity is 0). */
  readonly turnoverRatio: number;
}

export interface EvmDiscoveryThresholds {
  readonly minLiquidityUsd: number;
  readonly minVolume24hUsd: number;
}

export const EVM_DISCOVERY_DEFAULT_THRESHOLDS: EvmDiscoveryThresholds = Object.freeze({
  minLiquidityUsd: 25_000,
  minVolume24hUsd: 10_000,
});

/** Provider DEX ids whose NPM the micro-canary executor actually signs for. */
const EXECUTOR_PROTOCOLS: Readonly<Record<EvmLiveChainKey, EvmCanaryProtocol>> =
  EVM_CANARY_PROTOCOL_BY_CHAIN;

const GECKO_DEX_TO_PROTOCOL: Readonly<Record<string, EvmCanaryProtocol>> = Object.freeze({
  "uniswap-v3": "uniswap-v3",
  "pancakeswap-v3": "pancakeswap-v3",
  "pancake-swap-v3": "pancakeswap-v3",
});

const DEXSCREENER_DEX_TO_PROTOCOL: Readonly<Record<string, EvmCanaryProtocol>> = Object.freeze({
  uniswap: "uniswap-v3",
  pancakeswap: "pancakeswap-v3",
});

/** Standard fee-tier (in hundredths of a bip) → tick spacing per protocol. */
const TICK_SPACING_BY_FEE: Readonly<Record<EvmCanaryProtocol, Readonly<Record<number, number>>>> =
  Object.freeze({
    "uniswap-v3": Object.freeze({ 100: 1, 500: 10, 3000: 60, 10_000: 200 }),
    "pancakeswap-v3": Object.freeze({ 100: 1, 500: 10, 2500: 50, 10_000: 200 }),
  });

const EVM_ADDRESS_RE = /^0x[0-9a-f]{40}$/;
const GECKO_DEFAULT_BASE_URL = "https://api.geckoterminal.com/api/v2";
const DEXSCREENER_DEFAULT_BASE_URL = "https://api.dexscreener.com/latest/dex";
const DEFAULT_REQUEST_TIMEOUT_MS = 10_000;
const MAX_TURNOVER_FOR_SCORE = 5;
const LIQUIDITY_SCORE_CEILING_USD = 1_000_000;

interface JsonObject {
  readonly [key: string]: JsonValue;
}

function isNonNullObject<T>(value: T): boolean {
  return value !== null && value instanceof Object && !(value instanceof Function);
}

function readObject<T>(value: T): JsonObject | null {
  if (!isNonNullObject(value)) return null;
  if (Object.prototype.toString.call(value) === "[object Array]") return null;
  // SAFETY: a non-null, non-array object from a parsed JSON value is a keyed record.
  return value as JsonObject;
}

function readArray<T>(value: T): ReadonlyArray<JsonValue> | null {
  if (Object.prototype.toString.call(value) !== "[object Array]") return null;
  // SAFETY: the Array tag check above establishes a runtime array of parsed JSON values.
  return value as ReadonlyArray<JsonValue>;
}

function readString<T>(value: T): string | null {
  if (Object.prototype.toString.call(value) !== "[object String]") return null;
  // SAFETY: the String tag check above establishes a runtime string.
  const text = (value as string).trim();
  return text.length > 0 ? text : null;
}

function readFiniteNumber<T>(value: T): number | null {
  if (Object.prototype.toString.call(value) === "[object Number]") {
    // SAFETY: the Number tag check above establishes a runtime number.
    const num = value as number;
    return Number.isFinite(num) ? num : null;
  }
  const text = readString(value);
  if (text === null) return null;
  const parsed = Number(text);
  return Number.isFinite(parsed) ? parsed : null;
}

function readPositiveNumber<T>(value: T): number | null {
  const parsed = readFiniteNumber(value);
  return parsed !== null && parsed > 0 ? parsed : null;
}

function normalizeAddress<T>(value: T): string | null {
  const text = readString(value);
  if (text === null) return null;
  const lower = text.toLowerCase();
  return EVM_ADDRESS_RE.test(lower) ? lower : null;
}

function stripChainSuffix(dexId: string, chain: EvmLiveChainKey): string {
  const suffix = `-${chain}`;
  return dexId.endsWith(suffix) ? dexId.slice(0, -suffix.length) : dexId;
}

function protocolAllowedOnChain(
  protocol: EvmCanaryProtocol | null,
  chain: EvmLiveChainKey,
): protocol is EvmCanaryProtocol {
  return protocol !== null && protocol === EXECUTOR_PROTOCOLS[chain];
}

function normalizeGeckoDex(dexId: string, chain: EvmLiveChainKey): EvmCanaryProtocol | null {
  const normalized = stripChainSuffix(dexId.toLowerCase(), chain);
  return GECKO_DEX_TO_PROTOCOL[normalized] ?? null;
}

function normalizeDexscreenerDex(
  dexId: string,
  labels: ReadonlyArray<string>,
  chain: EvmLiveChainKey,
): EvmCanaryProtocol | null {
  const lowered = labels.map((label) => label.toLowerCase());
  if (lowered.includes("v4")) return null;
  const base = dexId.toLowerCase();
  const isV3 = lowered.includes("v3") || base.endsWith("-v3");
  if (!isV3) return null;
  const bare = base.endsWith("-v3") ? base.slice(0, -3) : base;
  const protocol = DEXSCREENER_DEX_TO_PROTOCOL[base] ?? DEXSCREENER_DEX_TO_PROTOCOL[bare];
  return protocolAllowedOnChain(protocol ?? null, chain) ? (protocol ?? null) : null;
}

/** Derive tick spacing from a protocol + fee tier percent (0.05 = 0.05%). */
function evmTickSpacingForFee(
  protocol: EvmCanaryProtocol,
  feeTierPct: number | null,
): number | null {
  if (feeTierPct === null || !Number.isFinite(feeTierPct) || feeTierPct <= 0) return null;
  const feeUnits = Math.round(feeTierPct * 10_000);
  return TICK_SPACING_BY_FEE[protocol][feeUnits] ?? null;
}

function parseFeeTierPctFromName(name: string | null): number | null {
  if (name === null) return null;
  const match = /(\d+(?:\.\d+)?)\s*%\s*$/.exec(name);
  if (match === null) return null;
  const parsed = Number(match[1]);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
}

interface NormalizedLegs {
  readonly base: EvmDiscoveryTokenLeg;
  readonly quote: EvmDiscoveryTokenLeg;
  readonly quoteIsToken0: boolean;
}

/**
 * Resolve which leg is the lane's settlement quote and which is the base, then
 * derive `quoteIsToken0` from the canonical token ordering (token0 < token1).
 */
function resolveSettlementLegs(
  chain: EvmLiveChainKey,
  legA: EvmDiscoveryTokenLeg,
  legB: EvmDiscoveryTokenLeg,
): NormalizedLegs | null {
  const settlement = EVM_LIVE_SETTLEMENT_TOKENS[chain].address.toLowerCase();
  const a = normalizeAddress(legA.address);
  const b = normalizeAddress(legB.address);
  if (a === null || b === null || a === b) return null;
  if (a !== settlement && b !== settlement) return null;
  const quoteSource = a === settlement ? legA : legB;
  const baseSource = a === settlement ? legB : legA;
  const quote: EvmDiscoveryTokenLeg = { address: settlement, symbol: quoteSource.symbol };
  const base: EvmDiscoveryTokenLeg = { address: baseSource.address, symbol: baseSource.symbol };
  return { base, quote, quoteIsToken0: settlement < base.address };
}

interface CandidateMetrics {
  readonly liquidityUsd: number | null;
  readonly volume24hUsd: number | null;
  readonly priceChange24hPct: number | null;
  readonly basePriceUsd: number | null;
  readonly basePriceSettlement: number | null;
  readonly feeTierPct: number | null;
}

interface CandidateIdentity {
  readonly chain: EvmLiveChainKey;
  readonly source: EvmDiscoverySource;
  readonly protocol: EvmCanaryProtocol;
  readonly dex: string;
  readonly poolAddress: string;
  readonly legs: NormalizedLegs;
}

function buildCandidate(
  identity: CandidateIdentity,
  metrics: CandidateMetrics,
): EvmDiscoveryCandidate | null {
  if (metrics.liquidityUsd === null || metrics.liquidityUsd <= 0) return null;
  if (metrics.volume24hUsd === null || metrics.volume24hUsd < 0) return null;
  return {
    chain: identity.chain,
    source: identity.source,
    protocol: identity.protocol,
    dex: identity.dex,
    poolAddress: identity.poolAddress,
    base: identity.legs.base,
    quote: identity.legs.quote,
    quoteIsToken0: identity.legs.quoteIsToken0,
    liquidityUsd: metrics.liquidityUsd,
    volume24hUsd: metrics.volume24hUsd,
    priceChange24hPct: metrics.priceChange24hPct,
    basePriceUsd: metrics.basePriceUsd,
    basePriceSettlement: metrics.basePriceSettlement,
    feeTierPct: metrics.feeTierPct,
    tickSpacing: evmTickSpacingForFee(identity.protocol, metrics.feeTierPct),
  };
}

interface ParsedGeckoPool {
  readonly dexId: string;
  readonly baseAddress: string;
  readonly quoteAddress: string;
  readonly basePriceUsd: number | null;
  readonly quotePriceUsd: number | null;
  readonly baseSymbol: string | null;
  readonly quoteSymbol: string | null;
  readonly liquidityUsd: number | null;
  readonly volume24hUsd: number | null;
  readonly priceChange24hPct: number | null;
  readonly name: string | null;
  readonly poolAddress: string;
}

function readGeckoRelationshipData(relationships: JsonObject, key: string): JsonObject | null {
  const relationship = readObject(relationships[key]);
  if (relationship === null) return null;
  return readObject(relationship["data"]);
}

function readGeckoDexId(relationships: JsonObject): string | null {
  const data = readGeckoRelationshipData(relationships, "dex");
  if (data === null) return null;
  return readString(data["id"]);
}

function readGeckoRelationshipAddress(relationships: JsonObject, key: string): string | null {
  const data = readGeckoRelationshipData(relationships, key);
  if (data === null) return null;
  const id = readString(data["id"]);
  if (id === null) return null;
  const underscore = id.lastIndexOf("_");
  return normalizeAddress(underscore === -1 ? id : id.slice(underscore + 1));
}

function parseGeckoEntry<T>(entry: T): ParsedGeckoPool | null {
  const record = readObject(entry);
  if (record === null) return null;
  const attributes = readObject(record["attributes"]);
  const relationships = readObject(record["relationships"]);
  if (attributes === null || relationships === null) return null;
  const poolAddress = normalizeAddress(attributes["address"]);
  const baseAddress = readGeckoRelationshipAddress(relationships, "base_token");
  const quoteAddress = readGeckoRelationshipAddress(relationships, "quote_token");
  const dexId = readGeckoDexId(relationships);
  if (poolAddress === null || baseAddress === null || quoteAddress === null || dexId === null) {
    return null;
  }
  const volumeRecord = readObject(attributes["volume_usd"]);
  const priceChangeRecord = readObject(attributes["price_change_percentage"]);
  return {
    dexId,
    baseAddress,
    quoteAddress,
    basePriceUsd: readPositiveNumber(attributes["base_token_price_usd"]),
    quotePriceUsd: readPositiveNumber(attributes["quote_token_price_usd"]),
    baseSymbol: readString(attributes["base_token_symbol"]),
    quoteSymbol: readString(attributes["quote_token_symbol"]),
    liquidityUsd: readPositiveNumber(attributes["reserve_in_usd"]),
    volume24hUsd: volumeRecord === null ? null : readFiniteNumber(volumeRecord["h24"]),
    priceChange24hPct:
      priceChangeRecord === null ? null : readFiniteNumber(priceChangeRecord["h24"]),
    name: readString(attributes["name"]),
    poolAddress,
  };
}

interface PriceLegs {
  readonly basePriceUsd: number | null;
  readonly basePriceSettlement: number | null;
}

function geckoBasePriceSettlement(parsed: ParsedGeckoPool, legs: NormalizedLegs): PriceLegs {
  const providerBaseIsOurBase = parsed.baseAddress === legs.base.address;
  const basePriceUsd = providerBaseIsOurBase ? parsed.basePriceUsd : parsed.quotePriceUsd;
  const settlementPriceUsd = providerBaseIsOurBase ? parsed.quotePriceUsd : parsed.basePriceUsd;
  const basePriceSettlement =
    basePriceUsd !== null && settlementPriceUsd !== null ? basePriceUsd / settlementPriceUsd : null;
  return {
    basePriceUsd,
    basePriceSettlement:
      basePriceSettlement !== null && Number.isFinite(basePriceSettlement)
        ? basePriceSettlement
        : null,
  };
}

function geckoEntryToCandidate(
  entry: JsonValue,
  chain: EvmLiveChainKey,
): EvmDiscoveryCandidate | null {
  const parsed = parseGeckoEntry(entry);
  if (parsed === null) return null;
  const protocol = normalizeGeckoDex(parsed.dexId, chain);
  if (!protocolAllowedOnChain(protocol, chain)) return null;
  const legs = resolveSettlementLegs(
    chain,
    { address: parsed.baseAddress, symbol: parsed.baseSymbol },
    { address: parsed.quoteAddress, symbol: parsed.quoteSymbol },
  );
  if (legs === null) return null;
  const price = geckoBasePriceSettlement(parsed, legs);
  return buildCandidate(
    {
      chain,
      source: "geckoterminal",
      protocol,
      dex: parsed.dexId.toLowerCase(),
      poolAddress: parsed.poolAddress,
      legs,
    },
    {
      liquidityUsd: parsed.liquidityUsd,
      volume24hUsd: parsed.volume24hUsd,
      priceChange24hPct: parsed.priceChange24hPct,
      basePriceUsd: price.basePriceUsd,
      basePriceSettlement: price.basePriceSettlement,
      feeTierPct: parseFeeTierPctFromName(parsed.name),
    },
  );
}

/**
 * Parse a GeckoTerminal `GET /networks/{chain}/pools` response into discovery
 * candidates: only executor-protocol, settlement-quoted pools with measured
 * liquidity/24h volume survive.
 */
function parseGeckoterminalEvmPools(
  raw: JsonValue,
  chain: EvmLiveChainKey,
): ReadonlyArray<EvmDiscoveryCandidate> {
  const envelope = readObject(raw);
  if (envelope === null) return [];
  const data = readArray(envelope["data"]);
  if (data === null) return [];
  const candidates: EvmDiscoveryCandidate[] = [];
  for (const entry of data) {
    const candidate = geckoEntryToCandidate(entry, chain);
    if (candidate !== null) candidates.push(candidate);
  }
  return dedupeCandidates(candidates);
}

interface ParsedDexPair {
  readonly dexId: string;
  readonly labels: ReadonlyArray<string>;
  readonly poolAddress: string;
  readonly baseToken: EvmDiscoveryTokenLeg;
  readonly quoteToken: EvmDiscoveryTokenLeg;
  readonly priceUsd: number | null;
  readonly priceNative: number | null;
  readonly liquidityUsd: number | null;
  readonly volume24hUsd: number | null;
  readonly priceChange24hPct: number | null;
}

function readDexTokenLeg<T>(value: T): EvmDiscoveryTokenLeg | null {
  const record = readObject(value);
  if (record === null) return null;
  const address = normalizeAddress(record["address"]);
  if (address === null) return null;
  return { address, symbol: readString(record["symbol"]) };
}

function readDexLabels<T>(value: T): ReadonlyArray<string> {
  const entries = readArray(value);
  if (entries === null) return [];
  const labels: string[] = [];
  for (const entry of entries) {
    const label = readString(entry);
    if (label !== null) labels.push(label);
  }
  return labels;
}

interface DexPairMetrics {
  readonly liquidityUsd: number | null;
  readonly volume24hUsd: number | null;
  readonly priceChange24hPct: number | null;
}

function readDexPairMetrics(record: JsonObject): DexPairMetrics {
  const liquidity = readObject(record["liquidity"]);
  const volume = readObject(record["volume"]);
  const priceChange = readObject(record["priceChange"]);
  return {
    liquidityUsd: liquidity === null ? null : readPositiveNumber(liquidity["usd"]),
    volume24hUsd: volume === null ? null : readFiniteNumber(volume["h24"]),
    priceChange24hPct: priceChange === null ? null : readFiniteNumber(priceChange["h24"]),
  };
}

function parseDexPair<T>(entry: T, chain: EvmLiveChainKey): ParsedDexPair | null {
  const record = readObject(entry);
  if (record === null) return null;
  if (readString(record["chainId"])?.toLowerCase() !== chain) return null;
  const dexId = readString(record["dexId"]);
  const poolAddress = normalizeAddress(record["pairAddress"]);
  const baseToken = readDexTokenLeg(record["baseToken"]);
  const quoteToken = readDexTokenLeg(record["quoteToken"]);
  if (dexId === null || poolAddress === null || baseToken === null || quoteToken === null) {
    return null;
  }
  return {
    dexId,
    labels: readDexLabels(record["labels"]),
    poolAddress,
    baseToken,
    quoteToken,
    priceUsd: readPositiveNumber(record["priceUsd"]),
    priceNative: readPositiveNumber(record["priceNative"]),
    ...readDexPairMetrics(record),
  };
}

function dexBasePriceSettlement(parsed: ParsedDexPair, legs: NormalizedLegs): PriceLegs {
  const providerBaseIsOurBase = parsed.baseToken.address === legs.base.address;
  if (providerBaseIsOurBase) {
    return { basePriceUsd: parsed.priceUsd, basePriceSettlement: parsed.priceNative };
  }
  const basePriceSettlement =
    parsed.priceNative !== null && parsed.priceNative > 0 ? 1 / parsed.priceNative : null;
  const basePriceUsd =
    parsed.priceUsd !== null && parsed.priceNative !== null && parsed.priceNative > 0
      ? parsed.priceUsd / parsed.priceNative
      : null;
  return { basePriceUsd, basePriceSettlement };
}

function dexEntryToCandidate(
  entry: JsonValue,
  chain: EvmLiveChainKey,
): EvmDiscoveryCandidate | null {
  const parsed = parseDexPair(entry, chain);
  if (parsed === null) return null;
  const protocol = normalizeDexscreenerDex(parsed.dexId, parsed.labels, chain);
  if (protocol === null) return null;
  const legs = resolveSettlementLegs(chain, parsed.baseToken, parsed.quoteToken);
  if (legs === null) return null;
  const price = dexBasePriceSettlement(parsed, legs);
  return buildCandidate(
    {
      chain,
      source: "dexscreener",
      protocol,
      dex: parsed.dexId.toLowerCase(),
      poolAddress: parsed.poolAddress,
      legs,
    },
    {
      liquidityUsd: parsed.liquidityUsd,
      volume24hUsd: parsed.volume24hUsd,
      priceChange24hPct: parsed.priceChange24hPct,
      basePriceUsd: price.basePriceUsd,
      basePriceSettlement: price.basePriceSettlement,
      feeTierPct: null,
    },
  );
}

/**
 * Parse a DexScreener pair-list response (`search` or `pairs` envelope) into
 * discovery candidates: only chain-matching, v3, executor-protocol,
 * settlement-quoted pairs with measured liquidity/24h volume survive.
 */
function parseDexscreenerEvmPools(
  raw: JsonValue,
  chain: EvmLiveChainKey,
): ReadonlyArray<EvmDiscoveryCandidate> {
  const envelope = readObject(raw);
  const pairs = envelope === null ? readArray(raw) : readArray(envelope["pairs"]);
  if (pairs === null) return [];
  const candidates: EvmDiscoveryCandidate[] = [];
  for (const entry of pairs) {
    const candidate = dexEntryToCandidate(entry, chain);
    if (candidate !== null) candidates.push(candidate);
  }
  return dedupeCandidates(candidates);
}

function dedupeCandidates(
  candidates: ReadonlyArray<EvmDiscoveryCandidate>,
): ReadonlyArray<EvmDiscoveryCandidate> {
  const seen = new Set<string>();
  const result: EvmDiscoveryCandidate[] = [];
  for (const candidate of candidates) {
    const key = `${candidate.chain}:${candidate.poolAddress}`;
    if (seen.has(key)) continue;
    seen.add(key);
    result.push(candidate);
  }
  return result;
}

function thresholdsWithDefaults(
  thresholds: Partial<EvmDiscoveryThresholds> | undefined,
): EvmDiscoveryThresholds {
  return {
    minLiquidityUsd:
      thresholds?.minLiquidityUsd ?? EVM_DISCOVERY_DEFAULT_THRESHOLDS.minLiquidityUsd,
    minVolume24hUsd:
      thresholds?.minVolume24hUsd ?? EVM_DISCOVERY_DEFAULT_THRESHOLDS.minVolume24hUsd,
  };
}

function candidatePassesThresholds(
  candidate: EvmDiscoveryCandidate,
  thresholds: EvmDiscoveryThresholds,
): boolean {
  if (!protocolAllowedOnChain(candidate.protocol, candidate.chain)) return false;
  if (!EVM_ADDRESS_RE.test(candidate.poolAddress)) return false;
  if (candidate.chain !== "base" && candidate.chain !== "bsc") return false;
  if (candidate.liquidityUsd < thresholds.minLiquidityUsd) return false;
  if (candidate.volume24hUsd < thresholds.minVolume24hUsd) return false;
  return true;
}

/**
 * Apply the allowlist filter discipline: executor protocol, valid chain and
 * pool address, measured liquidity/24h-volume floors. The order is preserved
 * (the caller ranks afterwards) and duplicates are dropped.
 */
function filterEvmDiscoveryCandidates(
  candidates: ReadonlyArray<EvmDiscoveryCandidate>,
  thresholds?: Partial<EvmDiscoveryThresholds>,
): ReadonlyArray<EvmDiscoveryCandidate> {
  const resolved = thresholdsWithDefaults(thresholds);
  return dedupeCandidates(
    candidates.filter((candidate) => candidatePassesThresholds(candidate, resolved)),
  );
}

function liquidityScore(liquidityUsd: number): number {
  const numerator = Math.log10(1 + Math.max(0, liquidityUsd));
  const denominator = Math.log10(1 + LIQUIDITY_SCORE_CEILING_USD);
  return Math.min(1, Math.max(0, numerator / denominator));
}

function turnoverFor(candidate: EvmDiscoveryCandidate): number {
  if (candidate.liquidityUsd <= 0) return 0;
  return candidate.volume24hUsd / candidate.liquidityUsd;
}

function candidateScore(candidate: EvmDiscoveryCandidate): number {
  const activity = Math.min(1, Math.max(0, turnoverFor(candidate) / MAX_TURNOVER_FOR_SCORE));
  const depth = liquidityScore(candidate.liquidityUsd);
  return Math.round((0.5 * activity + 0.5 * depth) * 1_000_000) / 1_000_000;
}

function compareScoredCandidates(
  left: { readonly candidate: EvmDiscoveryCandidate; readonly score: number },
  right: { readonly candidate: EvmDiscoveryCandidate; readonly score: number },
): number {
  if (right.score !== left.score) return right.score - left.score;
  if (right.candidate.liquidityUsd !== left.candidate.liquidityUsd) {
    return right.candidate.liquidityUsd - left.candidate.liquidityUsd;
  }
  if (right.candidate.volume24hUsd !== left.candidate.volume24hUsd) {
    return right.candidate.volume24hUsd - left.candidate.volume24hUsd;
  }
  return left.candidate.poolAddress.localeCompare(right.candidate.poolAddress);
}

/**
 * Deterministic ranking: composite 50% turnover activity + 50% depth score,
 * tie-broken by liquidity desc, volume desc, then pool address asc. Inputs are
 * measured only; missing values never invent rank positions.
 */
function rankEvmDiscoveryCandidates(
  candidates: ReadonlyArray<EvmDiscoveryCandidate>,
): ReadonlyArray<EvmDiscoveryRankedCandidate> {
  const scored = dedupeCandidates(candidates).map((candidate) => ({
    candidate,
    score: candidateScore(candidate),
    turnoverRatio: turnoverFor(candidate),
  }));
  scored.sort(compareScoredCandidates);
  return scored.map((entry, index) => ({
    ...entry.candidate,
    rank: index + 1,
    score: entry.score,
    turnoverRatio: entry.turnoverRatio,
  }));
}

interface EvmDiscoverySourceOutcome {
  readonly source: EvmDiscoverySource;
  readonly ok: boolean;
  readonly candidateCount: number;
  readonly error: string | null;
}

export interface EvmDiscoveryReport {
  readonly chain: EvmLiveChainKey;
  readonly fetchedAtMs: number;
  readonly thresholds: EvmDiscoveryThresholds;
  readonly sources: ReadonlyArray<EvmDiscoverySourceOutcome>;
  readonly ranked: ReadonlyArray<EvmDiscoveryRankedCandidate>;
}

export interface EvmPoolDiscoveryOptions {
  readonly chain: EvmLiveChainKey;
  readonly sources?: ReadonlyArray<EvmDiscoverySource>;
  readonly fetchImpl?: EvmDiscoveryFetch;
  readonly timeoutMs?: number;
  readonly geckoPage?: number;
  readonly geckoBaseUrl?: string | undefined;
  readonly dexscreenerBaseUrl?: string | undefined;
  readonly thresholds?: Partial<EvmDiscoveryThresholds>;
  readonly now?: () => number;
}

interface FetchJsonResult {
  readonly ok: boolean;
  readonly value: JsonValue;
  readonly error: string | null;
}

function resolveBaseUrl(
  configured: string | undefined,
  envUrl: string | undefined,
  fallback: string,
): string {
  const candidate = configured ?? envUrl;
  const trimmed = candidate?.trim().replace(/\/+$/, "");
  return trimmed !== undefined && trimmed.length > 0 ? trimmed : fallback;
}

function resolveGeckoDiscoveryUrl(
  chain: EvmLiveChainKey,
  page: number,
  baseUrl: string | undefined,
): string {
  const base = resolveBaseUrl(baseUrl, process.env.GECKO_TERMINAL_API_URL, GECKO_DEFAULT_BASE_URL);
  const safePage = Number.isSafeInteger(page) && page >= 1 ? page : 1;
  return `${base}/networks/${chain}/pools?page=${safePage}`;
}

function resolveDexscreenerDiscoveryUrl(
  chain: EvmLiveChainKey,
  baseUrl: string | undefined,
): string {
  const base = resolveBaseUrl(
    baseUrl,
    process.env.DEXSCREENER_API_URL,
    DEXSCREENER_DEFAULT_BASE_URL,
  );
  const settlement = EVM_LIVE_SETTLEMENT_TOKENS[chain].address;
  return `${base}/search?q=${encodeURIComponent(settlement)}`;
}

function errorText(cause: unknown): string {
  return cause instanceof Error ? cause.message : "non-Error thrown";
}

async function fetchJson(
  fetchImpl: EvmDiscoveryFetch,
  url: string,
  timeoutMs: number,
): Promise<FetchJsonResult> {
  try {
    const response = await fetchImpl(url, {
      headers: { accept: "application/json" },
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!response.ok) {
      return { ok: false, value: null, error: `http ${response.status}` };
    }
    // SAFETY: JSON.parse returns a parsed JSON value by definition.
    return { ok: true, value: (await response.json()) as JsonValue, error: null };
  } catch (cause) {
    return { ok: false, value: null, error: errorText(cause) };
  }
}

interface SourceFetchResult {
  readonly outcome: EvmDiscoverySourceOutcome;
  readonly candidates: ReadonlyArray<EvmDiscoveryCandidate>;
}

async function fetchGeckoSource(
  options: EvmPoolDiscoveryOptions,
  fetchImpl: EvmDiscoveryFetch,
  timeoutMs: number,
): Promise<SourceFetchResult> {
  const page = options.geckoPage ?? 1;
  const url = resolveGeckoDiscoveryUrl(options.chain, page, options.geckoBaseUrl);
  await waitForGeckoRequestSlot();
  const fetched = await fetchJson(fetchImpl, url, timeoutMs);
  if (!fetched.ok) {
    return {
      outcome: { source: "geckoterminal", ok: false, candidateCount: 0, error: fetched.error },
      candidates: [],
    };
  }
  const candidates = parseGeckoterminalEvmPools(fetched.value, options.chain);
  return {
    outcome: { source: "geckoterminal", ok: true, candidateCount: candidates.length, error: null },
    candidates,
  };
}

async function fetchDexscreenerSource(
  options: EvmPoolDiscoveryOptions,
  fetchImpl: EvmDiscoveryFetch,
  timeoutMs: number,
): Promise<SourceFetchResult> {
  const url = resolveDexscreenerDiscoveryUrl(options.chain, options.dexscreenerBaseUrl);
  const fetched = await fetchJson(fetchImpl, url, timeoutMs);
  if (!fetched.ok) {
    return {
      outcome: { source: "dexscreener", ok: false, candidateCount: 0, error: fetched.error },
      candidates: [],
    };
  }
  const candidates = parseDexscreenerEvmPools(fetched.value, options.chain);
  return {
    outcome: { source: "dexscreener", ok: true, candidateCount: candidates.length, error: null },
    candidates,
  };
}

/**
 * Read-only discovery fetch. Sources are tried in order (GeckoTerminal primary,
 * DexScreener secondary) and every failure is recorded instead of thrown; a
 * total outage yields an empty ranking with explicit per-source errors. Never
 * writes configuration or enables the live lane.
 */
export async function fetchEvmPoolDiscovery(
  options: EvmPoolDiscoveryOptions,
): Promise<EvmDiscoveryReport> {
  const fetchImpl = options.fetchImpl ?? ((input, init) => fetch(input, init));
  const timeoutMs = options.timeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
  const sources = options.sources ?? (["geckoterminal", "dexscreener"] as const);
  const thresholds = thresholdsWithDefaults(options.thresholds);
  const outcomes: EvmDiscoverySourceOutcome[] = [];
  const gathered: EvmDiscoveryCandidate[] = [];
  for (const source of sources) {
    const result =
      source === "geckoterminal"
        ? await fetchGeckoSource(options, fetchImpl, timeoutMs)
        : await fetchDexscreenerSource(options, fetchImpl, timeoutMs);
    outcomes.push(result.outcome);
    gathered.push(...result.candidates);
  }
  const filtered = filterEvmDiscoveryCandidates(gathered, thresholds);
  return {
    chain: options.chain,
    fetchedAtMs: (options.now ?? Date.now)(),
    thresholds,
    sources: outcomes,
    ranked: rankEvmDiscoveryCandidates(filtered),
  };
}

export type EvmDiscoveryOhlcvTimeframe = "hour" | "day";

interface EvmDiscoveryOhlcvBar {
  readonly atMs: number;
  /** Close price in USD per base token (settlement stablecoin ≈ USD). */
  readonly closeUsd: number;
  /** Volume in the pool's quote (settlement) token. */
  readonly volumeQuote: number;
}

export interface EvmDiscoveryOhlcvSeries {
  readonly poolAddress: string;
  readonly timeframe: EvmDiscoveryOhlcvTimeframe;
  readonly bars: ReadonlyArray<EvmDiscoveryOhlcvBar>;
}

export interface EvmPoolOhlcvOptions {
  readonly chain: EvmLiveChainKey;
  readonly poolAddress: string;
  readonly timeframe?: EvmDiscoveryOhlcvTimeframe;
  readonly limit?: number;
  readonly fetchImpl?: EvmDiscoveryFetch;
  readonly timeoutMs?: number;
  readonly baseUrl?: string | undefined;
}

interface ParsedOhlcvBar {
  readonly timestampSec: number;
  readonly close: number;
  readonly volumeQuote: number;
}

function parseOhlcvCells(row: JsonValue): ParsedOhlcvBar | null {
  const cells = readArray(row);
  if (cells === null || cells.length < 6) return null;
  const timestampSec = readFiniteNumber(cells[0]);
  const close = readPositiveNumber(cells[4]);
  const volumeQuote = readFiniteNumber(cells[5]);
  if (timestampSec === null || close === null || volumeQuote === null) return null;
  if (timestampSec <= 0 || volumeQuote < 0) return null;
  return { timestampSec, close, volumeQuote };
}

function readOhlcvRows<T>(raw: T): ReadonlyArray<JsonValue> | null {
  const envelope = readObject(raw);
  if (envelope === null) return null;
  const data = readObject(envelope["data"]);
  if (data === null) return null;
  const attributes = readObject(data["attributes"]);
  if (attributes === null) return null;
  return readArray(attributes["ohlcv_list"]);
}

function readOhlcvBarList<T>(raw: T): ReadonlyArray<ParsedOhlcvBar> | null {
  const rows = readOhlcvRows(raw);
  if (rows === null) return null;
  const bars: ParsedOhlcvBar[] = [];
  for (const row of rows) {
    const bar = parseOhlcvCells(row);
    if (bar !== null) bars.push(bar);
  }
  return bars;
}

/**
 * Read-only GeckoTerminal EVM pool OHLCV fetch (hour/day bars). Reuses the
 * shared Gecko pacer; every failure returns null (never throws and never
 * fabricates a series).
 */
export async function fetchEvmPoolOhlcv(
  options: EvmPoolOhlcvOptions,
): Promise<EvmDiscoveryOhlcvSeries | null> {
  const poolAddress = normalizeAddress(options.poolAddress);
  if (poolAddress === null) return null;
  const timeframe = options.timeframe ?? "hour";
  const limit =
    Number.isSafeInteger(options.limit) && (options.limit ?? 0) > 0 ? options.limit : 24;
  const base = resolveBaseUrl(
    options.baseUrl,
    process.env.GECKO_TERMINAL_API_URL,
    GECKO_DEFAULT_BASE_URL,
  );
  const url = `${base}/networks/${options.chain}/pools/${poolAddress}/ohlcv/${timeframe}?limit=${limit}`;
  const fetchImpl = options.fetchImpl ?? ((input, init) => fetch(input, init));
  await waitForGeckoRequestSlot();
  const fetched = await fetchJson(fetchImpl, url, options.timeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS);
  if (!fetched.ok) return null;
  const parsed = readOhlcvBarList(fetched.value);
  if (parsed === null) return null;
  const bars = parsed
    .slice()
    .sort((left, right) => left.timestampSec - right.timestampSec)
    .map((bar) => ({
      atMs: bar.timestampSec * 1000,
      closeUsd: bar.close,
      volumeQuote: bar.volumeQuote,
    }));
  return { poolAddress, timeframe, bars };
}

export interface EvmTokenDecimalsOptions {
  readonly chain: EvmLiveChainKey;
  readonly tokenAddress: string;
  readonly fetchImpl?: EvmDiscoveryFetch;
  readonly timeoutMs?: number;
  readonly baseUrl?: string | undefined;
}

/** Read-only GeckoTerminal token-decimals lookup; null on any failure. */
function parseTokenDecimals<T>(raw: T): number | null {
  const envelope = readObject(raw);
  if (envelope === null) return null;
  const data = readObject(envelope["data"]);
  if (data === null) return null;
  const attributes = readObject(data["attributes"]);
  if (attributes === null) return null;
  const decimals = readFiniteNumber(attributes["decimals"]);
  if (decimals === null || !Number.isSafeInteger(decimals) || decimals < 0 || decimals > 36) {
    return null;
  }
  return decimals;
}

/** Read-only GeckoTerminal token-decimals lookup; null on any failure. */
export async function fetchEvmTokenDecimals(
  options: EvmTokenDecimalsOptions,
): Promise<number | null> {
  const tokenAddress = normalizeAddress(options.tokenAddress);
  if (tokenAddress === null) return null;
  const base = resolveBaseUrl(
    options.baseUrl,
    process.env.GECKO_TERMINAL_API_URL,
    GECKO_DEFAULT_BASE_URL,
  );
  const url = `${base}/networks/${options.chain}/tokens/${tokenAddress}`;
  const fetchImpl = options.fetchImpl ?? ((input, init) => fetch(input, init));
  await waitForGeckoRequestSlot();
  const fetched = await fetchJson(fetchImpl, url, options.timeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS);
  return fetched.ok ? parseTokenDecimals(fetched.value) : null;
}
