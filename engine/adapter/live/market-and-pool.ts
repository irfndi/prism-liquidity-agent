import { PublicKey, type AccountInfo } from "@solana/web3.js";
import * as Effect from "effect/Effect";
import { createLogger } from "../../logger.js";
import { resolveModeledBaseFeeRate } from "../../fee-capture.js";
import { resolveHeliusEnhancedHost } from "../../helius-host.js";
import { resolveMarketScanConfig } from "../../market-gate.js";
import { collectWashRows } from "../entry-planning.js";
import { scoreWashEvidence, type WashEvidence } from "../../wash-forensics.js";
import { screenToken2022Mint } from "../../token2022-screen.js";
import {
  screenToken2022MintKernel,
  screenToken2022MintsKernel,
} from "../../blood-policy-kernels.js";
import { failOpenPromise } from "../../promise-seam.js";
import { AdapterError, DiscoverPoolsError, underlyingErrorMessage } from "../../errors.js";
import {
  buildMeteoraDiscoveryPageUrl,
  selectRecurringDiscoveryPage,
} from "../../discovery-policy.js";
import {
  buildLaunchHotPoolsUrl,
  buildMarketScanPageUrl,
  configuredOperatorFilterBy,
  DEFAULT_METEORA_POOLS_URL,
  fetchDiscoveryWithFilterFallback,
  isPoolsEnvelope,
  isValidPoolState,
  marketScanUniverseSorts,
  parseDiscoveryResponse,
  resolveDiscoveryMinTvl,
  safeMeteoraPageSize,
  toDiscoveredPool,
} from "../discovery.js";
import {
  isNumberValue,
  isObject,
  isStringValue,
  NUMBER_TAG,
  resolveDlmmBaseFeeRate,
  trimOldestCacheEntries,
  type JsonValue,
} from "../types-and-constants.js";
import type { BinData } from "../../types.js";
import { usdToMicroUsdField } from "../../fixed-usd.js";
import type { AdapterApi, DiscoveredPool } from "../../services.js";
import type { AdapterRuntimeContext } from "./context.js";
import { slicedBytes, type BinSlicesRuntime } from "./bin-slices.js";
import type { PricesRuntime } from "./prices-and-metadata.js";

/**
 * Read-only market data: pool state/bin arrays, immutable pool metadata, pool
 * discovery (recurring + top pages + hot radar), mint authorities, and the
 * wash-forensics evidence feed.
 *
 * Move-only extraction from `engine/adapter-service.ts` (Phase 4).
 */

const logger = createLogger("adapter-service");

export interface TransferFeeRate {
  readonly transferFeeBasisPoints?: number | string;
  readonly maximumFee?: number | string;
}

/** A Token-2022 mint extension entry from the parsed account RPC payload. */
export interface MintExtension {
  readonly extension: string;
  readonly state?: TransferFeeRate & {
    readonly newerTransferFee?: TransferFeeRate;
    readonly olderTransferFee?: TransferFeeRate;
  };
}

/**
 * Parsed Token-2022 mint account (`parsed.info` from getParsedAccountInfo).
 * The genuine contract for the RPC payload decoded at the caller's boundary.
 */
export interface ParsedMintInfo {
  readonly mintAuthority?: string | null;
  readonly freezeAuthority?: string | null;
  readonly extensions?: ReadonlyArray<MintExtension>;
}

/** True only when an RPC parser supplied both authority fields explicitly. */
export function hasParsedMintAuthorities(
  parsedInfo: unknown,
): parsedInfo is ParsedMintInfo &
  Required<Pick<ParsedMintInfo, "mintAuthority" | "freezeAuthority">> {
  if (!isObject(parsedInfo)) return false;
  const mintAuthority = parsedInfo["mintAuthority"];
  const freezeAuthority = parsedInfo["freezeAuthority"];
  return (
    Object.hasOwn(parsedInfo, "mintAuthority") &&
    Object.hasOwn(parsedInfo, "freezeAuthority") &&
    (mintAuthority === null || isStringValue(mintAuthority)) &&
    (freezeAuthority === null || isStringValue(freezeAuthority))
  );
}

export function finiteUsdOrNull(value: number): number | null {
  return Number.isFinite(value) ? value : null;
}

/** True when a basis-point rate is a positive runtime number. */
function positiveBasisPoints(v: number | string | undefined): boolean {
  if (v === undefined) return false;
  // SAFETY: The preceding branch or fixture establishes the asserted primitive type before this operation.
  return Object.prototype.toString.call(v) === NUMBER_TAG && (v as number) > 0;
}

/** True when a max-fee is a positive number or a numeric string. */
function positiveMaxFee(v: number | string | undefined): boolean {
  if (v === undefined) return false;
  if (isNumberValue(v)) return v > 0;
  if (isStringValue(v)) return Number(v) > 0;
  return false;
}

/**
 * Detect the Token-2022 transfer-fee extension on a parsed mint account (the
 * `parsed.info` JSON from getParsedAccountInfo). The spl-token RPC parser
 * lists extensions as `{ extension, state }` entries and nests the fee rates
 * as `newerTransferFee`/`olderTransferFee`, each
 * `{ transferFeeBasisPoints, maximumFee }`; the top level of `state` is also
 * checked for older parsers that flatten the fields. A non-zero basis-point
 * rate OR non-zero max fee means the mint taxes transfers (the Robinhood
 * rule 4 tax screen). Pure and exported for direct testing.
 */
export function parsedMintHasTransferFee(parsedInfo: ParsedMintInfo | null | undefined): boolean {
  const extensions = parsedInfo?.extensions;
  if (!Array.isArray(extensions)) return false;
  for (const ext of extensions) {
    if (ext.extension !== "transferFeeConfig" || !ext.state) continue;
    const candidates: ReadonlyArray<TransferFeeRate | undefined> = [
      ext.state,
      ext.state.newerTransferFee,
      ext.state.olderTransferFee,
    ];
    for (const candidate of candidates) {
      if (!candidate) continue;
      if (positiveBasisPoints(candidate.transferFeeBasisPoints)) return true;
      if (positiveMaxFee(candidate.maximumFee)) return true;
    }
  }
  return false;
}

export interface MarketAndPoolRuntime extends Pick<
  AdapterApi,
  | "getPoolState"
  | "getBinArray"
  | "getPriceScale"
  | "getMintAuthorities"
  | "prefetchMintAuthorities"
  | "getPoolWashEvidence"
  | "discoverPools"
  | "discoverPoolsTopPages"
  | "discoverHotPools"
> {}

export function createMarketAndPool(
  ctx: AdapterRuntimeContext,
  prices: PricesRuntime,
  bins: BinSlicesRuntime,
): MarketAndPoolRuntime {
  const { config, rpcCall, getDlmm, getPoolImmutableMeta } = ctx;
  const { getTokenMeta, fetchTokenPrices } = prices;
  const { ACTIVE_BIN_MEMO_TTL_MS, activeBinMemo, memoizedActiveBin, memoizedBinsAround } = bins;

  // Mint authorities are quasi-static (revocation is one-way), so a long TTL
  // is safe and keeps the per-cycle safety screening to one RPC call per
  // mint per hour.
  const MINT_AUTHORITIES_CACHE_TTL_MS = 60 * 60 * 1000;
  const MINT_AUTHORITIES_FAILURE_CACHE_TTL_MS = 60_000;
  const MAX_MINT_AUTHORITIES_CACHE_ENTRIES = 5000;
  interface MintAuthoritiesEntry {
    readonly mintAuthority: string | null;
    readonly freezeAuthority: string | null;
    readonly transferFeeEnabled: boolean;
    readonly tokenProgram: "token" | "token-2022";
    readonly token2022Safe: boolean;
    readonly token2022RejectReasons: ReadonlyArray<string>;
    readonly token2022Extensions: ReadonlyArray<string>;
    readonly fetchedAt: number;
  }
  type MintAuthoritiesResult = Omit<MintAuthoritiesEntry, "fetchedAt">;
  const mintAuthoritiesCache = new Map<string, MintAuthoritiesEntry>();
  // Short negative cache: a failed mint safety read is an identical fail-closed
  // verdict for every pool holding that mint, so retrying the same mint per pool
  // within the cooldown only amplifies an RPC outage / 429 storm. The error is
  // still surfaced (live ENTER stays fail-closed); only the transport attempt is
  // deduped, and a later success clears the failure entry.
  const mintAuthoritiesFailureCache = new Map<
    string,
    { readonly message: string; readonly fetchedAt: number }
  >();
  function recordMintAuthoritiesFailure(mintAddress: string, err: Error): void {
    mintAuthoritiesFailureCache.set(mintAddress, { message: err.message, fetchedAt: Date.now() });
    trimOldestCacheEntries(mintAuthoritiesFailureCache, MAX_MINT_AUTHORITIES_CACHE_ENTRIES);
  }
  function cacheMintAuthorities(
    mintAddress: string,
    entry: MintAuthoritiesResult,
  ): MintAuthoritiesResult {
    mintAuthoritiesCache.set(mintAddress, { ...entry, fetchedAt: Date.now() });
    mintAuthoritiesFailureCache.delete(mintAddress);
    trimOldestCacheEntries(mintAuthoritiesCache, MAX_MINT_AUTHORITIES_CACHE_ENTRIES);
    return entry;
  }

  function cachedMintAuthorities(mintAddress: string): MintAuthoritiesResult | null {
    const cached = mintAuthoritiesCache.get(mintAddress);
    if (cached === undefined || Date.now() - cached.fetchedAt >= MINT_AUTHORITIES_CACHE_TTL_MS) {
      return null;
    }
    return {
      mintAuthority: cached.mintAuthority,
      freezeAuthority: cached.freezeAuthority,
      transferFeeEnabled: cached.transferFeeEnabled,
      tokenProgram: cached.tokenProgram,
      token2022Safe: cached.token2022Safe,
      token2022RejectReasons: cached.token2022RejectReasons,
      token2022Extensions: cached.token2022Extensions,
    };
  }
  function freshMintAuthoritiesFailure(mintAddress: string): Error | null {
    const failed = mintAuthoritiesFailureCache.get(mintAddress);
    if (failed === undefined) return null;
    if (Date.now() - failed.fetchedAt < MINT_AUTHORITIES_FAILURE_CACHE_TTL_MS) {
      return new Error(failed.message);
    }
    mintAuthoritiesFailureCache.delete(mintAddress);
    return null;
  }
  type MintScreenOutcome =
    | { readonly ok: true; readonly entry: MintAuthoritiesResult }
    | { readonly ok: false; readonly error: Error };
  function mintScreenOutcomeOf(
    mintAddress: string,
    screen: ReturnType<typeof screenToken2022Mint>,
  ): MintScreenOutcome {
    if (!screen.decodable) {
      return {
        ok: false,
        error: new Error(
          `Mint account ${mintAddress} raw safety decode failed: ${screen.rejectReasons.join("; ")}`,
        ),
      };
    }
    return {
      ok: true,
      entry: {
        mintAuthority: screen.mintAuthority,
        freezeAuthority: screen.freezeAuthority,
        transferFeeEnabled: screen.transferFeeEnabled,
        tokenProgram: screen.program === "token-2022" ? "token-2022" : "token",
        token2022Safe: screen.safe,
        token2022RejectReasons: screen.rejectReasons,
        token2022Extensions: screen.extensions,
      },
    };
  }
  function screenMintAccountInput(
    mintPubkey: PublicKey,
    info: AccountInfo<Buffer> | null | undefined,
  ): Parameters<typeof screenToken2022Mint>[0] | null {
    if (info === null || info === undefined) return null;
    // SAFETY: base64 RPC account data returns Buffer at runtime (verified live); slicedBytes also handles the [b64,enc] tuple shape.
    const bytes = slicedBytes(info.data as Buffer);
    return {
      owner: info.owner,
      data: bytes,
      mintAddress: mintPubkey,
      options: { allowTransferFeeTokens: config.allowTransferFeeTokens === true },
    };
  }
  function screenMintAccountOutcomeFor(
    mintAddress: string,
    screen: ReturnType<typeof screenToken2022Mint> | undefined,
    hadInput: boolean,
  ): MintScreenOutcome {
    if (!hadInput) {
      return {
        ok: false,
        error: new Error(`Mint account ${mintAddress} returned incomplete authority data`),
      };
    }
    if (screen === undefined) {
      return {
        ok: false,
        error: new Error(`Mint account ${mintAddress} raw safety decode failed`),
      };
    }
    return mintScreenOutcomeOf(mintAddress, screen);
  }
  function screenMintAccount(
    mintAddress: string,
    mintPubkey: PublicKey,
    info: AccountInfo<Buffer> | null | undefined,
  ): MintScreenOutcome {
    const input = screenMintAccountInput(mintPubkey, info);
    if (input === null) {
      return {
        ok: false,
        error: new Error(`Mint account ${mintAddress} returned incomplete authority data`),
      };
    }
    return mintScreenOutcomeOf(mintAddress, screenToken2022Mint(input));
  }
  async function screenMintAccountKernel(
    mintAddress: string,
    mintPubkey: PublicKey,
    info: AccountInfo<Buffer> | null | undefined,
  ): Promise<MintScreenOutcome> {
    const input = screenMintAccountInput(mintPubkey, info);
    if (input === null) {
      return {
        ok: false,
        error: new Error(`Mint account ${mintAddress} returned incomplete authority data`),
      };
    }
    const screen = await screenToken2022MintKernel(input, { pool: mintAddress });
    return mintScreenOutcomeOf(mintAddress, screen);
  }

  function getMintAuthorities(mintAddress: string): Effect.Effect<MintAuthoritiesResult, Error> {
    return Effect.gen(function* () {
      const cached = cachedMintAuthorities(mintAddress);
      if (cached !== null) return cached;
      const cachedFailure = freshMintAuthoritiesFailure(mintAddress);
      if (cachedFailure !== null) return yield* Effect.fail(cachedFailure);
      const fetchAndScreen = Effect.gen(function* () {
        const mintPubkey = yield* Effect.try({
          try: () => new PublicKey(mintAddress),
          catch: (cause) => new Error(`Invalid mint address ${mintAddress}`, { cause }),
        });
        // Raw full-account read: Token-2022 extensions (TLV) live past the
        // 82-byte base header and MUST be decoded deterministically from raw
        // bytes (never trusted from a summarized jsonParsed payload).
        const infos = yield* rpcCall((conn) => conn.getMultipleAccountsInfo([mintPubkey]));
        const outcome = yield* failOpenPromise(
          "adapter.mint-screen-blood",
          () =>
            screenMintAccountKernel(mintAddress, mintPubkey, infos.length === 1 ? infos[0] : null),
          () => screenMintAccount(mintAddress, mintPubkey, infos.length === 1 ? infos[0] : null),
        );
        if (!outcome.ok) return yield* Effect.fail(outcome.error);
        return cacheMintAuthorities(mintAddress, outcome.entry);
      });
      return yield* fetchAndScreen.pipe(
        Effect.tapError((err) => Effect.sync(() => recordMintAuthoritiesFailure(mintAddress, err))),
      );
    });
  }

  /**
   * Cycle-top batched mint-authority prefetch: one getMultipleAccountsInfo per
   * ≤100 cache-cold mints instead of one single-account RPC per mint per pool
   * (2 mints/pool serial on cold start / hourly TTL expiry). Warms the same
   * 1h cache and short failure negative cache the per-mint reader uses; any
   * batch failure is recorded per mint and the normal per-mint path stays
   * fail-closed/fail-open as before. Never fails.
   */
  function prefetchMintAuthorities(mintAddresses: readonly string[]): Effect.Effect<void, never> {
    // oxlint-disable-next-line complexity -- one ordered cache filter → chunked RPC → per-mint cache write.
    return Effect.gen(function* () {
      const needed: Array<{ readonly mintAddress: string; readonly mintPubkey: PublicKey }> = [];
      for (const mintAddress of new Set(mintAddresses)) {
        if (cachedMintAuthorities(mintAddress) !== null) continue;
        if (freshMintAuthoritiesFailure(mintAddress) !== null) continue;
        try {
          needed.push({ mintAddress, mintPubkey: new PublicKey(mintAddress) });
        } catch {
          // Invalid addresses stay on the per-mint path for its exact error.
        }
      }
      const BATCH_SIZE = 100;
      for (let offset = 0; offset < needed.length; offset += BATCH_SIZE) {
        const chunk = needed.slice(offset, offset + BATCH_SIZE);
        const batch = yield* rpcCall((conn) =>
          conn.getMultipleAccountsInfo(chunk.map((item) => item.mintPubkey)),
        ).pipe(
          Effect.map((infos) => ({ ok: true as const, infos })),
          Effect.catch((err) => {
            const error = err instanceof Error ? err : new Error(String(err));
            logger.warn("Mint authority batch prefetch failed — falling back to per-mint reads", {
              mints: chunk.length,
              error: error.message,
            });
            return Effect.succeed({ ok: false as const, error });
          }),
        );
        if (!batch.ok) {
          for (const item of chunk) recordMintAuthoritiesFailure(item.mintAddress, batch.error);
          continue;
        }
        const inputs = chunk.map((item, index) =>
          screenMintAccountInput(
            item.mintPubkey,
            batch.infos.length === chunk.length ? batch.infos[index] : null,
          ),
        );
        const present = inputs.flatMap((input, index) =>
          input === null ? [] : [{ index, input }],
        );
        const batches = yield* failOpenPromise(
          "adapter.mint-screen-prefetch-blood",
          () => screenToken2022MintsKernel(present.map((entry) => entry.input)),
          () => present.map((entry) => screenToken2022Mint(entry.input)),
        );
        const screenByIndex = new Map<number, ReturnType<typeof screenToken2022Mint>>();
        present.forEach((entry, position) => {
          const screen = batches[position];
          if (screen !== undefined) screenByIndex.set(entry.index, screen);
        });
        for (let index = 0; index < chunk.length; index += 1) {
          const item = chunk[index]!;
          const outcome = screenMintAccountOutcomeFor(
            item.mintAddress,
            screenByIndex.get(index),
            inputs[index] !== null,
          );
          if (outcome.ok) cacheMintAuthorities(item.mintAddress, outcome.entry);
          else recordMintAuthoritiesFailure(item.mintAddress, outcome.error);
        }
      }
    }).pipe(Effect.catchCause(() => Effect.void));
  }
  // BR5: wash-evidence TTL. getPoolWashEvidence fetches ~80-200 KB of
  // Helius enhanced transactions per call and the launch radar cleared
  // + refetched the top-30 every 120 s (~18 MB raw/cycle when the lane
  // is on). Evidence is a concentration statistic over the last 40 txs;
  // 30 min staleness is acceptable for an advisory fail-open gate.
  // Only scored evidence caches — fetch failures stay uncached (null).
  const WASH_EVIDENCE_CACHE_TTL_MS = 30 * 60_000;
  const washEvidenceCache = new Map<string, { evidence: WashEvidence; fetchedAt: number }>();

  /**
   * Store wash evidence, sweeping expired entries on write: pools
   * leaving the radar are never read again, so read-path eviction
   * alone would leak entries unboundedly (BR5 review).
   */
  function setWashEvidence(poolAddress: string, evidence: WashEvidence): void {
    const now = Date.now();
    for (const [key, entry] of washEvidenceCache) {
      if (now - entry.fetchedAt >= WASH_EVIDENCE_CACHE_TTL_MS) {
        washEvidenceCache.delete(key);
      }
    }
    washEvidenceCache.set(poolAddress, { evidence, fetchedAt: now });
    trimOldestCacheEntries(washEvidenceCache, 2000);
  }

  // ─── Pool stats ────────────────────────────────────────────────────────

  function fetchPoolStats(
    poolAddress: string,
  ): Effect.Effect<
    { tvlUsd: number; volume24hUsd: number; fees24hUsd: number; apr: number },
    Error
  > {
    return Effect.gen(function* () {
      const meta = yield* getPoolImmutableMeta(poolAddress);
      const tokenXMint = meta.tokenXMint;
      const tokenYMint = meta.tokenYMint;

      const [tokenXMeta, tokenYMeta] = yield* Effect.all(
        [getTokenMeta(tokenXMint), getTokenMeta(tokenYMint)],
        { concurrency: 2 },
      );
      const tokenXDecimals = tokenXMeta.decimals;
      const tokenYDecimals = tokenYMeta.decimals;

      const [balX, balY] = yield* Effect.all(
        [
          rpcCall((conn) => conn.getTokenAccountBalance(new PublicKey(meta.reserveX))),
          rpcCall((conn) => conn.getTokenAccountBalance(new PublicKey(meta.reserveY))),
        ],
        { concurrency: 2 },
      );

      const reserveX = Number(balX.value.amount) / Math.pow(10, tokenXDecimals);
      const reserveY = Number(balY.value.amount) / Math.pow(10, tokenYDecimals);

      const prices = yield* fetchTokenPrices([tokenXMint, tokenYMint]);
      const priceX = prices[tokenXMint] || 0;
      const priceY = prices[tokenYMint] || 0;

      const tvlUsd = reserveX * priceX + reserveY * priceY;
      const binStep = meta.binStep;
      const turnoverRate = 0.3 + (binStep / 100) * 0.5;
      const estimatedVolume24h = tvlUsd * turnoverRate;
      // Modeled fee rate (statsSource stays "heuristic" — never measured):
      // on-chain base fee when the SDK resolved one, else the generic
      // binStep model. 0 only when neither is usable.
      const feeRate =
        resolveModeledBaseFeeRate({ baseFeeRate: meta.baseFeeRate, binStep })?.rate ?? 0;
      const fees24hUsd = estimatedVolume24h * feeRate;
      const apr = tvlUsd > 0 ? ((fees24hUsd * 365) / tvlUsd) * 100 : 0;

      return { tvlUsd, volume24hUsd: estimatedVolume24h, fees24hUsd, apr };
    }).pipe(
      Effect.catch(() => Effect.succeed({ tvlUsd: 0, volume24hUsd: 0, fees24hUsd: 0, apr: 0 })),
    );
  }
  let recurringDiscoveryPageCount = 1;

  const marketApi: MarketAndPoolRuntime = {
    getMintAuthorities: (mintAddress: string) => getMintAuthorities(mintAddress),
    prefetchMintAuthorities: (mintAddresses: readonly string[]) =>
      prefetchMintAuthorities(mintAddresses),
    // Wash forensics: one Helius enhanced-API call on the pool's recent
    // transactions. DLMM swaps are not in Helius's parsed models, but the
    // feePayer per tx survives — the wallet-concentration/burst-density
    // signals only need who paid + when. Fail-open: any fetch/parse error,
    // a non-Helius RPC host, or the switch being off returns null.
    getPoolWashEvidence: (poolAddress) =>
      Effect.gen(function* () {
        if (config.launchWashForensicsEnabled !== true) return null;
        if (!config.heliusApiKey) return null;
        const cachedWash = washEvidenceCache.get(poolAddress);
        if (cachedWash !== undefined) {
          if (Date.now() - cachedWash.fetchedAt < WASH_EVIDENCE_CACHE_TTL_MS) {
            return cachedWash.evidence;
          }
          // Evict expired on read (bounded by radar pools per TTL window).
          washEvidenceCache.delete(poolAddress);
        }
        const enhancedHost = resolveHeliusEnhancedHost(config.solanaRpcUrl);
        if (enhancedHost === null) return null;
        const url =
          `https://${enhancedHost}/v0/addresses/${poolAddress}/transactions` +
          `?limit=40&api-key=${encodeURIComponent(config.heliusApiKey)}`;
        const parsed: JsonValue = yield* Effect.tryPromise({
          try: async () => {
            const res = await fetch(url, { signal: AbortSignal.timeout(5_000) });
            if (!res.ok) throw new Error(`heluis wash fetch ${res.status}`);
            // SAFETY: The surrounding runtime boundary establishes the asserted contract before this value is consumed.
            return (await res.json()) as JsonValue;
          },
          catch: () => null,
        }).pipe(Effect.catch(() => Effect.succeed(null)));
        if (!Array.isArray(parsed) || parsed.length === 0) return null;
        const rows = collectWashRows(parsed);
        if (rows.length === 0) return null;
        const evidence = scoreWashEvidence(rows);
        setWashEvidence(poolAddress, evidence);
        return evidence;
      }).pipe(Effect.catch(() => Effect.succeed(null))),
    getPoolState: (poolAddress, opts) =>
      Effect.gen(function* () {
        const dlmm = yield* getDlmm(poolAddress);
        const lbPair = dlmm.lbPair;
        // Did this call HIT the memo? Only a FRESH fetch may re-stamp the
        // TTL after assembly — re-stamping on hits would make freshness
        // caller-cadence-dependent (a frequent caller keeps the memo alive
        // forever) and could refresh a screener-populated entry whose bins
        // are older than the TTL.
        const memoHit = (() => {
          const m = activeBinMemo.get(poolAddress);
          return (
            m !== undefined && m.price !== "" && Date.now() - m.fetchedAt < ACTIVE_BIN_MEMO_TTL_MS
          );
        })();
        const activeBin = yield* memoizedActiveBin(poolAddress, dlmm);

        // skipStats (datapi-hit path): tvl/volume/fees are overwritten by the
        // overlay — skip the 2 reserve reads + price chain entirely.
        const stats =
          opts?.skipStats === true
            ? { tvlUsd: 0, volume24hUsd: 0, fees24hUsd: 0, apr: 0 }
            : yield* fetchPoolStats(poolAddress);
        const [tokenXMeta, tokenYMeta] = yield* Effect.all(
          [getTokenMeta(lbPair.tokenXMint.toBase58()), getTokenMeta(lbPair.tokenYMint.toBase58())],
          { concurrency: 2 },
        );

        // The TTL clock starts when the pool-state ASSEMBLY completes, not
        // when the active bin was fetched: for a cold or rotating pool the
        // metadata/reserves/pricing resolution can exceed 3s, and the
        // immediately following getBinArray call must still hit the memo
        // (otherwise the dedup is defeated exactly in the high-latency,
        // high-cardinality scenario it exists for).
        if (!memoHit) {
          const assembledMemo = activeBinMemo.get(poolAddress);
          if (assembledMemo) {
            // The active bin was fetched THIS call: extend the TTL across
            // the assembly window so the immediately following getBinArray
            // still hits the memo (the data is at most the assembly
            // duration old). Hits are untouched.
            activeBinMemo.set(poolAddress, { ...assembledMemo, fetchedAt: Date.now() });
            trimOldestCacheEntries(activeBinMemo, 2000);
          }
        }

        return {
          address: poolAddress,
          tokenX: lbPair.tokenXMint.toBase58(),
          tokenY: lbPair.tokenYMint.toBase58(),
          tokenXSymbol: tokenXMeta.symbol,
          tokenYSymbol: tokenYMeta.symbol,
          tvlUsd: stats.tvlUsd,
          tvlUsdMicro: usdToMicroUsdField(stats.tvlUsd),
          volume24hUsd: stats.volume24hUsd,
          fees24hUsd: stats.fees24hUsd,
          apr: stats.apr,
          activeBinId: activeBin.binId,
          binStep: lbPair.binStep,
          // Real human price (tokenY per tokenX), not the raw geometric
          // pricePerLamport. The SDK's BinLiquidity.pricePerToken already
          // folds in the token-decimal scale (pricePerLamport ×
          // 10^(decX - decY)); the raw price is scale-free and useless as a
          // USD-like price (it made SOL/USDC report ~0.0758 instead of ~$76).
          currentPrice: Number(activeBin.pricePerToken || activeBin.price),
          timestamp: Date.now(),
          poolKind: "dlmm" as const,
          spacingBps: lbPair.binStep,
          baseFeeRate: resolveDlmmBaseFeeRate(dlmm),
          // tvl comes from on-chain reserves × price, but volume/fees are
          // modeled — see fetchPoolStats. The Meteora Data API overlay in
          // program.ts upgrades this to "datapi" when available.
          statsSource: "heuristic" as const,
        };
      }).pipe(
        Effect.catch((err) =>
          Effect.fail(
            new AdapterError({
              message: `Failed to get pool state: ${String(err)}`,
              poolAddress,
              cause: err,
            }),
          ),
        ),
      ),

    /**
     * Legacy raw-price → real-price scale factor for a pool, from the token
     * decimals already unpacked by DLMM.create: 10^(decX - decY), the exact
     * per-pool constant pricePerToken / price equals. Used only by the
     * one-time price-scale backfill. Reads NO extra RPC (getActiveBin is
     * deliberately avoided — it is the slow/timeout-prone call and the factor
     * depends only on decimals, which DLMM.create already fetched).
     */
    getPriceScale: (poolAddress) =>
      Effect.gen(function* () {
        const meta = yield* getPoolImmutableMeta(poolAddress);
        const decX = meta.tokenXDecimals;
        const decY = meta.tokenYDecimals;
        if (!Number.isFinite(decX) || !Number.isFinite(decY)) {
          return 1;
        }
        const factor = 10 ** (decX - decY);
        if (!Number.isFinite(factor) || factor <= 0) {
          return 1;
        }
        return factor;
      }),

    getBinArray: (poolAddress) =>
      Effect.gen(function* () {
        const dlmm = yield* getDlmm(poolAddress);
        const halfRange = 20;
        const binStep = Number(dlmm.lbPair.binStep);

        // Real per-bin reserves from the on-chain bin arrays. The SDK fills
        // uninitialized bins with zero-amount placeholders, which is the
        // truthful "empty bin" representation. BR15: served from the
        // scan-interval bins-around memo (separate from the short
        // active-bin memo), so the ±20-bin window is shared across scan
        // cycles while getPoolState still refreshes active bin/price.
        //
        // Bins-around FIRST (RPC dedup): its verified snapshot carries the
        // active bin id and the active slot's price, and the bounds/active
        // below are derived from that snapshot anyway — a preceding
        // memoizedActiveBin fetch (active slice + slot + re-read) was
        // pure duplication on the success path, worst exactly when the
        // memo had expired between getPoolState and here (cold path paid
        // both fetches = 6-7 sliced reads). On a memo hit no RPC runs; on
        // a miss the active-bin fetch runs only where its value is consumed:
        // the failure report below and the missing-snapshot-price fallback.
        const realBins = yield* memoizedBinsAround(poolAddress, dlmm, halfRange).pipe(
          Effect.catch((err) => {
            logger.warn(
              "Real bin reserves unavailable — bin-derived metrics will be marked unknown",
              { pool: poolAddress, error: String(err) },
            );
            return Effect.succeed(null);
          }),
        );

        if (realBins === null) {
          const activeBin = yield* memoizedActiveBin(poolAddress, dlmm);
          // Explicit unknown state: metrics skip the auth/utilization gates
          // with a warning instead of consuming fabricated 1.0 values. The
          // local memo value is the best available fallback.
          return {
            lowerBinId: activeBin.binId - halfRange,
            upperBinId: activeBin.binId + halfRange,
            bins: [],
            activeBinId: activeBin.binId,
            binStep,
            reservesKnown: false,
          };
        }

        // Derive the bounds + active bin FROM THE FETCHED SNAPSHOT, not the
        // local memo value: the pool can move between getPoolState and the
        // bins fetch, and realBins.activeBin is that fetch's own snapshot.
        // Filtering newer bins with an older ±20 range would distort the
        // bin-utilization/concentration inputs while reporting
        // reservesKnown: true.
        const snapshotActiveBinId = realBins.activeBin;
        const snapshotLower = snapshotActiveBinId - halfRange;
        const snapshotUpper = snapshotActiveBinId + halfRange;
        const snapshotActivePrice = realBins.bins.find(
          (b) => b.binId === snapshotActiveBinId,
        )?.price;
        // Missing snapshot price (active bin absent from the window —
        // not expected for ±20): fall back to the memoized active bin,
        // which the bins fetch just populated from this same snapshot,
        // so this is a memo hit, not another RPC.
        const basePrice =
          snapshotActivePrice !== undefined
            ? Number(snapshotActivePrice)
            : Number((yield* memoizedActiveBin(poolAddress, dlmm)).price);
        const bins: BinData[] = realBins.bins
          .filter((b) => b.binId >= snapshotLower && b.binId <= snapshotUpper)
          .map((b) => {
            const parsedPrice = Number(b.price);
            return {
              binId: b.binId,
              price:
                Number.isFinite(parsedPrice) && parsedPrice > 0
                  ? parsedPrice
                  : basePrice * Math.pow(1 + binStep / 10000, b.binId - snapshotActiveBinId),
              reserveX: BigInt(b.xAmount.toString()),
              reserveY: BigInt(b.yAmount.toString()),
              liquiditySupply: BigInt(b.supply.toString()),
            };
          });

        return {
          lowerBinId: snapshotLower,
          upperBinId: snapshotUpper,
          bins,
          activeBinId: snapshotActiveBinId,
          binStep,
          reservesKnown: true,
        };
      }),
    discoverPools: (scanOrdinal) =>
      Effect.gen(function* () {
        const baseUrl =
          config.meteoraPoolsUrl ||
          "https://dlmm.datapi.meteora.ag/pools?page=1&page_size=1000&filter_by=is_blacklisted=false&sort_by=tvl:desc";
        const requestedPage =
          scanOrdinal === undefined
            ? null
            : selectRecurringDiscoveryPage({
                scanOrdinal,
                pageCount: recurringDiscoveryPageCount,
              });
        if (scanOrdinal !== undefined && requestedPage === null) {
          return yield* Effect.fail(
            new DiscoverPoolsError({
              message: `Invalid recurring discovery scan ordinal ${scanOrdinal}`,
              url: baseUrl,
            }),
          );
        }
        // BR6: recurring consumers keep at most 50 pools after the TVL
        // filter (.slice(0, 50) below). Cap their page size at 100 = 2x
        // slice headroom; one-shot calls keep the operator URL's size,
        // defaulting to 1000 when it has no page_size override.
        const pageSize = Math.min(safeMeteoraPageSize(baseUrl) ?? 1000, 100);
        // Non-recurring (one-shot) callers keep their operator URL
        // verbatim; the BR6 cap binds the recurring per-cycle path.
        const url =
          requestedPage === null
            ? baseUrl
            : buildMeteoraDiscoveryPageUrl({
                baseUrl,
                page: requestedPage,
                pageSize,
              });
        if (url === null) {
          return yield* Effect.fail(
            new DiscoverPoolsError({
              message: `Invalid Meteora discovery URL ${baseUrl}`,
              url: baseUrl,
            }),
          );
        }
        const res = yield* Effect.tryPromise({
          try: () => fetch(url, { signal: AbortSignal.timeout(10_000) }),
          catch: (cause) =>
            new DiscoverPoolsError({
              message: `Network error fetching ${url}: ${String(cause)}`,
              url,
              cause,
            }),
        });
        if (!res.ok) {
          logger.warn("Pool discovery: Meteora API returned non-OK", {
            url,
            status: res.status,
          });
          return yield* Effect.fail(
            new DiscoverPoolsError({
              message: `Meteora API returned HTTP ${res.status} for ${url}. Pool discovery disabled for this cycle.`,
              url,
              status: res.status,
            }),
          );
        }
        const parsed: JsonValue = yield* Effect.tryPromise({
          // SAFETY: The surrounding runtime boundary establishes the asserted contract before this value is consumed.
          try: () => res.json().then((body) => body as JsonValue),
          catch: (cause) =>
            new DiscoverPoolsError({
              message: `Invalid JSON from ${url}: ${String(cause)}`,
              url,
              cause,
            }),
        });
        const discovery = yield* parseDiscoveryResponse(parsed, url, requestedPage, pageSize);
        if (requestedPage !== null) {
          recurringDiscoveryPageCount = Math.max(discovery.pages, 1);
        }
        return discovery.pools.filter((p) => p.tvlUsd >= config.discoveryMinTvlUsd).slice(0, 50);
      }),

    // Market-scan universe refresh: the top-N pages of the TVL-ranked
    // universe in one call (no rotating-page semantics, no 50-row slice),
    // with the Data API's token-safety metadata attached for the market
    // gate. Never fails: any page/network/parse problem logs a warning and
    // yields [] so the scan falls back to its last ranked set.
    discoverPoolsTopPages: (pages, pageSize, minTvlUsd) =>
      // oxlint-disable-next-line complexity -- paginated multi-axis scan with total-based short-circuit and per-page failure isolation.
      Effect.gen(function* () {
        const baseUrl = config.meteoraPoolsUrl || DEFAULT_METEORA_POOLS_URL;
        const operatorFilterBy = configuredOperatorFilterBy(config.meteoraPoolsUrl);
        const pageCount = Math.min(Math.max(Math.floor(pages), 1), 10);
        // BR1: caller derives page size from the active-set size (or an
        // explicit env override). Absent (legacy callers/tests) keeps the
        // historical 1000.
        const effectivePageSize =
          pageSize !== undefined && pageSize > 0 ? Math.max(1, Math.floor(pageSize)) : 1000;
        const effectiveMinTvlUsd = resolveDiscoveryMinTvl(minTvlUsd, config.marketScanMinTvlUsd);
        // Dual-axis fetch: TVL-sorted pages alone miss every fee-hot
        // pool below the ~3000th TVL rank (much of the profitable
        // 100-500k band); fee-sorted pages alone fill the slots with
        // micro-TVL pools the gate then rejects. The default `tvl`
        // sort now fetches BOTH axes (deduped by address below); an
        // explicit `fee` sort keeps the operator's single-axis choice.
        const sorts = marketScanUniverseSorts(
          config.marketScanUniverseSort,
          config.marketScanUniverseCreatedAxis !== false,
        );
        const marketGate = resolveMarketScanConfig(config);
        const serverFilterBounds = {
          minFeeAprPct: marketGate.minFeeApr,
          minVolumeTurnover: marketGate.minVolumeTurnover,
          maxVolumeTurnover: marketGate.maxVolumeTurnover,
          ...(marketGate.minVolume24hUsd === undefined
            ? undefined
            : { minVolume24hUsd: marketGate.minVolume24hUsd }),
        };
        interface FetchedMarketPage {
          readonly pools: ReadonlyArray<DiscoveredPool>;
          /** Envelope total matching rows, or null when the page did not answer validly. */
          readonly total: number | null;
          /** Envelope response page size (server may clamp), or null when unknown. */
          readonly pageSize: number | null;
        }
        const fetchPage = (
          page: number,
          sort: "tvl" | "fee" | "created",
        ): Effect.Effect<FetchedMarketPage, never> =>
          Effect.gen(function* () {
            const url = buildMarketScanPageUrl(
              baseUrl,
              page,
              sort,
              effectivePageSize,
              effectiveMinTvlUsd,
              serverFilterBounds,
            );
            if (url === null) return { pools: [], total: null, pageSize: null };
            const res = yield* fetchDiscoveryWithFilterFallback(
              url.toString(),
              15_000,
              "Market scan",
              operatorFilterBy,
            );
            if (!res.ok) {
              logger.warn("Market scan: page fetch non-OK", {
                page,
                sort,
                status: res.status,
              });
              return { pools: [], total: null, pageSize: null };
            }
            const parsed: JsonValue = yield* Effect.tryPromise({
              // SAFETY: The surrounding runtime boundary establishes the asserted contract before this value is consumed.
              try: () => res.json().then((body) => body as JsonValue),
              // SAFETY: This branch normalizes the caught cause to the Error contract before propagation.
              catch: (cause) => cause as Error,
            });
            if (!isPoolsEnvelope(parsed)) return { pools: [], total: null, pageSize: null };
            const valid = parsed.data.filter(isValidPoolState);
            const total =
              Number.isFinite(parsed.total) && parsed.total >= 0 ? Math.floor(parsed.total) : null;
            const pageSize =
              Number.isFinite(parsed.page_size) && parsed.page_size > 0
                ? Math.floor(parsed.page_size)
                : null;
            // No launchpad ban: gates adjudicate (see parseDiscoveryResponse).
            return { pools: valid.map(toDiscoveredPool), total, pageSize };
          }).pipe(
            // Per-page failure isolation: a network error, timeout, or parse
            // failure on ONE page must not discard the pages that succeeded —
            // log a warning and yield [] for that page only.
            Effect.catch((cause) => {
              logger.warn("Market scan: page fetch failed", {
                page,
                sort,
                error: underlyingErrorMessage(cause),
              });
              return Effect.succeed<FetchedMarketPage>({ pools: [], total: null, pageSize: null });
            }),
          );
        // Creation axis (AX-X): ONE newest-first page per refresh — the
        // tvl/fee axes only surface pools after they rank, hours after
        // creation; the created axis is how <1h-old pools enter the
        // fetched universe at all. Single page: page 1 at the derived
        // page size covers the newest creations since the last refresh.
        const buildPageRequests = (
          perAxisPages: number,
        ): ReadonlyArray<{ page: number; sort: "tvl" | "fee" | "created" }> =>
          sorts.flatMap((sort): ReadonlyArray<{ page: number; sort: "tvl" | "fee" | "created" }> =>
            sort === "created"
              ? [{ page: 1, sort }]
              : Array.from({ length: perAxisPages }, (_, i) => ({ page: i + 1, sort })),
          );
        const pageRequests = buildPageRequests(pageCount);
        const firstRequest = pageRequests[0];
        let pagesResult: ReadonlyArray<ReadonlyArray<DiscoveredPool>>;
        if (firstRequest === undefined) {
          pagesResult = [];
        } else {
          // BR32: page 1's envelope `total` proves whether the entire
          // filtered universe fits on this one page. The Data API applies
          // the same sort-independent filter to every axis, so a total
          // <= page_size means every matching row is already in hand and
          // the remaining axes/pages can only repeat the same set.
          const firstPage = yield* fetchPage(firstRequest.page, firstRequest.sort);
          const pageCapacity = firstPage.pageSize ?? effectivePageSize;
          if (firstPage.total !== null && firstPage.total <= pageCapacity) {
            pagesResult = [firstPage.pools];
          } else {
            const neededAxisPages =
              firstPage.total === null
                ? pageCount
                : Math.min(pageCount, Math.max(1, Math.ceil(firstPage.total / pageCapacity)));
            const remainingRequests = buildPageRequests(neededAxisPages).filter(
              (request) => request.page !== 1 || request.sort !== firstRequest.sort,
            );
            const restResult = yield* Effect.all(
              remainingRequests.map(({ page, sort }) => fetchPage(page, sort)),
              { concurrency: 3 },
            ).pipe(
              // SAFETY: The surrounding runtime boundary establishes the asserted contract before this value is consumed.
              Effect.catch(() => Effect.succeed([] as ReadonlyArray<FetchedMarketPage>)),
            );
            pagesResult = [firstPage.pools, ...restResult.map((page) => page.pools)];
          }
        }
        const byAddress = new Map<string, DiscoveredPool>();
        for (const page of pagesResult) {
          for (const pool of page) {
            if (!byAddress.has(pool.address)) byAddress.set(pool.address, pool);
          }
        }
        const merged = [...byAddress.values()];
        if (merged.length > 0) {
          logger.info("Market scan: universe refresh complete", {
            pages: pageCount,
            pageSize: effectivePageSize,
            minTvlUsd: effectiveMinTvlUsd ?? null,
            sorts: sorts.join("+"),
            pools: merged.length,
          });
        }
        return merged;
      }),

    // Launch-mode radar: the top fee-yield pools (24h fee/TVL ratio desc)
    // in ONE page, with the Data API's token-safety metadata attached for
    // the launch gate. Never fails: any network/parse problem logs a
    // warning and yields [] — the radar keeps its last ranked snapshot.
    discoverHotPools: (candidateLimit) =>
      Effect.gen(function* () {
        const baseUrl =
          config.meteoraPoolsUrl ||
          "https://dlmm.datapi.meteora.ag/pools?page=1&page_size=1000&filter_by=is_blacklisted=false&sort_by=fee_tvl_ratio_24h:desc";
        const operatorFilterBy = configuredOperatorFilterBy(config.meteoraPoolsUrl);
        const url = buildLaunchHotPoolsUrl(baseUrl, candidateLimit, config);
        if (url === null) {
          // A malformed METEORA_POOLS_URL must fail open, not become a
          // sync defect that escapes the fail-open catch below.
          logger.warn("Launch radar: malformed pools URL", { url: baseUrl });
          return [];
        }
        const res = yield* fetchDiscoveryWithFilterFallback(
          url.toString(),
          15_000,
          "Launch radar",
          operatorFilterBy,
        );
        if (!res.ok) {
          logger.warn("Launch radar: hot-pool fetch non-OK", { status: res.status });
          return [];
        }
        const parsed: JsonValue = yield* Effect.tryPromise({
          // SAFETY: The surrounding runtime boundary establishes the asserted contract before this value is consumed.
          try: () => res.json().then((body) => body as JsonValue),
          // SAFETY: This branch normalizes the caught cause to the Error contract before propagation.
          catch: (cause) => cause as Error,
        });
        if (!isPoolsEnvelope(parsed)) return [];
        const valid = parsed.data.filter(isValidPoolState);
        // No launchpad ban: the launch gate (age/TVL/1h flow/token
        // safety) is the adjudicator for young hot pools.
        return valid.map(toDiscoveredPool);
      }).pipe(
        Effect.catch((cause) => {
          logger.warn("Launch radar: hot-pool fetch failed", {
            error: underlyingErrorMessage(cause),
          });
          // SAFETY: The surrounding runtime boundary establishes the asserted contract before this value is consumed.
          return Effect.succeed([] as ReadonlyArray<DiscoveredPool>);
        }),
      ),
  };
  return marketApi;
}
