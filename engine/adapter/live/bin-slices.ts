import { zstdDecompressSync } from "node:zlib";
import { Connection, PublicKey, type AccountInfo } from "@solana/web3.js";
import * as Effect from "effect/Effect";
import { createLogger } from "../../logger.js";
import { isCircuitBreakerOpenError, isUnsupportedEncodingError } from "../../adapter-retry.js";
import {
  BIN_ARRAY_BINS_OFFSET,
  BIN_SLOT_SIZE,
  LB_PAIR_ACTIVE_SLICE,
  binArrayIndexFor,
  decodeActiveSlice,
  decodeBinSlot,
  deriveBinArrayPda,
  sliceWindowForArray,
  slotIndexFor,
  u128PriceToDecimalString,
  pricePerTokenString,
  type ArraySliceWindow,
  type BinSlot,
} from "../../bin-layout.js";
import {
  DLMM_PROGRAM_ID,
  POSITION_SHARES_SLICE,
  POSITION_TAIL_SLICE,
  computePositionBinTotals,
  decodePositionMarkSlices,
} from "../../position-layout.js";
import {
  isObject,
  isStringValue,
  trimOldestCacheEntries,
  type JsonValue,
  type MeteoraDlmmBinsAround,
  type MeteoraDlmmClient,
} from "../types-and-constants.js";
import type { AdapterRuntimeContext } from "./context.js";
import {
  decodeBinsPrefetchCandidates,
  type BinsPrefetchCandidate,
  type BinsPrefetchTarget,
} from "./bin-prefetch-decode.js";

/**
 * Sliced on-chain bin reads (BR4/BR15/BR19/BR23) plus the active-bin,
 * bins-around, bin-price and active-slice memos.
 *
 * Move-only extraction from `engine/adapter-service.ts` (Phase 4). Every
 * anomaly still returns null so the caller falls back to the full SDK read;
 * the memos keep their TTLs and invalidation semantics.
 */

const logger = createLogger("adapter-service");

export interface ActiveBinMemo {
  readonly binId: number;
  readonly price: string;
  /** Real human price (tokenY per tokenX) — pricePerLamport × 10^(decX - decY). */
  readonly pricePerToken: string;
  readonly fetchedAt: number;
}

interface BinsAroundMemo {
  readonly halfRange: number;
  readonly bins: MeteoraDlmmBinsAround;
  readonly fetchedAt: number;
}

/** Bins-around memo bounds (BR15): the ±20-bin window is reused across scan cycles. */
const BINS_AROUND_MEMO_MIN_TTL_MS = 60_000;
const BINS_AROUND_MEMO_MAX_TTL_MS = 180_000;

/**
 * TTL for the bins-around reserve snapshot (BR15). Two scan intervals keep a
 * live window valid for the next cycle (and one grace cycle for scheduler
 * jitter), clamped to [60s, 180s] so slow profiles do not serve stale reserves
 * for minutes and fast profiles do not pay a window read every cycle. The
 * active-bin price memo stays at its short 3s TTL and still refreshes per cycle.
 */
export function resolveBinsAroundMemoTtlMs(scanIntervalMs: number | undefined): number {
  const scan =
    scanIntervalMs !== undefined && Number.isFinite(scanIntervalMs) && scanIntervalMs > 0
      ? scanIntervalMs
      : 600_000;
  return Math.min(BINS_AROUND_MEMO_MAX_TTL_MS, Math.max(BINS_AROUND_MEMO_MIN_TTL_MS, scan * 2));
}

/**
 * web3 returns account.data as a Buffer for base64+sliced reads at runtime.
 * A `base64+zstd` tuple is inflated here; an undecodable payload yields the
 * empty slice so the callers' exact-length validation reports the existing
 * anomaly (and takes the unchanged fallback) instead of throwing.
 */
export function slicedBytes(data: Buffer | [string, string]): Uint8Array {
  if (Buffer.isBuffer(data)) return data;
  const raw = Buffer.from(data[0], "base64");
  return data[1] === SLICE_ENCODING_ZSTD ? (inflateZstdPayload(raw) ?? new Uint8Array(0)) : raw;
}

/** Slice payload encodings the JSON-RPC batch path can request. */
const SLICE_ENCODING_BASE64 = "base64";
/**
 * BR33: `base64+zstd` for bin-array windows. A ±20-bin window is 41 × 144 B of
 * mostly-zero slots, so the server-side zstd payload is 3-10× smaller than the
 * base64 of the raw slice (live mainnet 2026-12-22: 8,129 B → 826 B on an idle
 * pool, 2,793 B on a stocked one) — same sliced bytes, same exact-length
 * validation, only the transport encoding changes.
 */
const SLICE_ENCODING_ZSTD = "base64+zstd";
type SliceEncoding = typeof SLICE_ENCODING_BASE64 | typeof SLICE_ENCODING_ZSTD;

/**
 * BR33 latch: a provider that refuses `base64+zstd` (JSON-RPC error, or a
 * plain-base64 payload answering a zstd request) downgrades every later slice
 * read to base64 for the rest of the process, so an unsupported endpoint costs
 * one round-trip instead of one per pool per cycle.
 */
let zstdSlicesDisabled = false;

/**
 * Slices below this size do not pay for a zstd frame: the frame header plus
 * base64 expansion outweighs what a few bytes of slot data save. Everything
 * at or above it (bin-array windows, position liquidity-share arrays) is
 * mostly zero padding and compresses 3-10×.
 */
const SLICE_ZSTD_MIN_BYTES = 1_024;

/** Inflate a zstd-compressed slice payload; null when it is not valid zstd. */
function inflateZstdPayload(raw: Buffer): Uint8Array | null {
  try {
    return zstdDecompressSync(raw);
  } catch {
    return null;
  }
}

export interface SlicedAccountQuery {
  readonly pubkey: PublicKey;
  readonly offset: number;
  readonly length: number;
  /** Optional expected account owner; a mismatched/missing owner yields null. */
  readonly expectedOwner?: PublicKey;
  /** Requested payload encoding; defaults to plain base64. */
  readonly encoding?: SliceEncoding;
}

/** Active-bin snapshot from a fresh bins-around fetch (short 3s memo only). */
function buildActiveBinMemoFromBins(
  bins: MeteoraDlmmBinsAround,
  memo: ActiveBinMemo | undefined,
): ActiveBinMemo {
  // The bins fetch carries its OWN active-bin snapshot (the SDK reads
  // the active bin internally): align the short active-bin memo with it so
  // binId/price always describe the same point in time. This only feeds the
  // short-TTL active memo; the long-TTL bins-around memo owns the bins.
  const activeBinSnapshot = bins.bins.find((b) => b.binId === bins.activeBin);
  return {
    binId: bins.activeBin,
    price: activeBinSnapshot?.price ?? memo?.price ?? "",
    pricePerToken: activeBinSnapshot?.pricePerToken ?? memo?.pricePerToken ?? "",
    fetchedAt: Date.now(),
  };
}

export interface BinSlicesRuntime {
  readonly ACTIVE_BIN_MEMO_TTL_MS: number;
  readonly activeBinMemo: Map<string, ActiveBinMemo>;
  readonly memoizedActiveBin: (
    poolAddress: string,
    dlmm: MeteoraDlmmClient,
  ) => Effect.Effect<{ binId: number; price: string; pricePerToken: string }, Error>;
  readonly memoizedBinsAround: (
    poolAddress: string,
    dlmm: MeteoraDlmmClient,
    halfRange: number,
  ) => Effect.Effect<MeteoraDlmmBinsAround, Error>;
  readonly prefetchActiveSlices: (poolAddresses: readonly string[]) => Effect.Effect<void, never>;
  readonly fetchSlicedAccountBatch: (
    queries: ReadonlyArray<SlicedAccountQuery>,
  ) => Effect.Effect<ReadonlyArray<Uint8Array | null>, Error>;
  readonly fetchPositionMarkSlices: (
    poolAddress: string,
    positionPubKey: string,
    options?: { readonly bypassCache?: boolean },
  ) => Effect.Effect<{ readonly totalX: bigint; readonly totalY: bigint } | null, Error>;
}

export function createBinSlices(ctx: AdapterRuntimeContext): BinSlicesRuntime {
  const { config, paceAnyRpc, rpcCall, canonicalPoolAddresses, registerCacheInvalidator } = ctx;
  // Active-bin memo (issue: the audit's RPC dedup — getActiveBin is fetched
  // TWICE per pool per cycle: once in getPoolState, once in getBinArray, and
  // getBinsAroundActiveBin re-fetches the same bin array getActiveBin just
  // loaded). A SHORT TTL serves the within-cycle pair (ms apart) without
  // going stale across cycles (the active bin moves with every swap). The
  // DLMM instance itself is cached 5 min; this memo is strictly tighter.
  // getBinArray additionally fetches bins-around FIRST (its verified
  // snapshot carries the active bin + price), so a cold getBinArray no
  // longer pays a separate active-bin fetch whose result it discarded;
  // memoizedActiveBin runs there only on the bins-failure report path.
  const ACTIVE_BIN_MEMO_TTL_MS = 3_000;
  const activeBinMemo = new Map<string, ActiveBinMemo>();

  // BR15: bins-around memo separate from the active-bin price memo. The
  // ±20-bin reserve window (~8 KB base64 per pool) is reused across scan
  // cycles for scanInterval-derived TTL while getPoolState still refreshes
  // active bin/price every cycle. Keyed by pool + halfRange so a caller
  // asking for a different window never gets the wrong slice; invalidated
  // with the other balance/position caches on every mutating tx.
  const binsAroundMemoTtlMs = resolveBinsAroundMemoTtlMs(config.scanIntervalMs);
  const binsAroundMemo = new Map<string, BinsAroundMemo>();
  let binsAroundMemoGeneration = 0;

  function binsAroundMemoKey(poolAddress: string, halfRange: number): string {
    return `${poolAddress}|${halfRange}`;
  }

  function pruneBinsAroundMemo(now: number): void {
    for (const [key, memo] of binsAroundMemo) {
      if (now - memo.fetchedAt >= binsAroundMemoTtlMs) {
        binsAroundMemo.delete(key);
      }
    }
  }

  function recordBinsAroundMemo(
    poolAddress: string,
    halfRange: number,
    bins: MeteoraDlmmBinsAround,
    startedAt: number,
    startedGeneration: number,
  ): void {
    if (startedGeneration !== binsAroundMemoGeneration) return;
    const key = binsAroundMemoKey(poolAddress, halfRange);
    const existing = binsAroundMemo.get(key);
    if (existing !== undefined && existing.fetchedAt > startedAt) return;
    const now = Date.now();
    pruneBinsAroundMemo(now);
    binsAroundMemo.set(key, { halfRange, bins, fetchedAt: now });
    trimOldestCacheEntries(binsAroundMemo, 2000);
  }

  // Opportunistic eviction: pools rotate out of the active set, and in
  // paper mode no mutation ever clears the memo — without pruning, dropped
  // pools' bin arrays would accumulate unboundedly. Each read prunes the
  // entries that have aged past the TTL, bounding the map by the pools
  // touched within one TTL window (the active set).
  function pruneActiveBinMemo(): void {
    const now = Date.now();
    for (const [addr, memo] of activeBinMemo) {
      if (now - memo.fetchedAt >= ACTIVE_BIN_MEMO_TTL_MS) {
        activeBinMemo.delete(addr);
      }
    }
  }

  // BR19a: deterministic per-pool binId → price cache. A DLMM bin's
  // priceU128 is immutable for a given (pool, binId) — swaps move
  // amounts/supply, never the bin price — so a price observed from a
  // sliced bin slot or a ±20-bin window can serve later active-bin
  // reads for the SAME activeId without fetching the 144 B slot again.
  // Freshness is preserved because activeId is still read every cycle
  // (batched by prefetchActiveSlices); only the immutable price is cached.
  const MAX_BIN_PRICE_POOLS = 600;
  const MAX_BIN_PRICE_ENTRIES_PER_POOL = 512;
  const binPriceCache = new Map<string, Map<number, string>>();

  function cacheBinPrice(poolAddress: string, binId: number, price: string): void {
    const parsed = Number(price);
    if (price === "" || !Number.isFinite(parsed) || parsed <= 0) return;
    let poolPrices = binPriceCache.get(poolAddress);
    if (poolPrices === undefined) {
      poolPrices = new Map<number, string>();
      binPriceCache.set(poolAddress, poolPrices);
    }
    poolPrices.delete(binId);
    poolPrices.set(binId, price);
    while (poolPrices.size > MAX_BIN_PRICE_ENTRIES_PER_POOL) {
      const oldest = poolPrices.keys().next().value;
      if (oldest === undefined) break;
      poolPrices.delete(oldest);
    }
    while (binPriceCache.size > MAX_BIN_PRICE_POOLS) {
      const oldestPool = binPriceCache.keys().next().value;
      if (oldestPool === undefined) break;
      binPriceCache.delete(oldestPool);
    }
  }

  function cacheBinPrices(
    poolAddress: string,
    bins: ReadonlyArray<{ readonly binId: number; readonly price: string }>,
  ): void {
    for (const bin of bins) cacheBinPrice(poolAddress, bin.binId, bin.price);
  }

  function cachedBinPrice(poolAddress: string, binId: number): string | null {
    return binPriceCache.get(poolAddress)?.get(binId) ?? null;
  }

  // BR19b: short-lived active-bin slice memo. Populated by every fresh
  // 6 B readActiveSlice and by the cycle-level batched prefetch (which
  // uses a longer expiry spanning the scan cycle). `fresh: true` bypasses
  // it for the post-window torn-snapshot verification read.
  const activeSliceMemo = new Map<
    string,
    { readonly activeId: number; readonly binStep: number; readonly expiresAt: number }
  >();
  const prefetchActiveSliceTtlMs = Math.max(ACTIVE_BIN_MEMO_TTL_MS, binsAroundMemoTtlMs);

  function writeActiveSliceMemo(
    poolAddress: string,
    slice: { readonly activeId: number; readonly binStep: number },
    ttlMs: number,
  ): void {
    const now = Date.now();
    for (const [key, entry] of activeSliceMemo) {
      if (entry.expiresAt <= now) activeSliceMemo.delete(key);
    }
    activeSliceMemo.set(poolAddress, {
      activeId: slice.activeId,
      binStep: slice.binStep,
      expiresAt: now + Math.max(0, ttlMs),
    });
    trimOldestCacheEntries(activeSliceMemo, 2000);
  }

  function cachedActiveSlice(
    poolAddress: string,
  ): { readonly activeId: number; readonly binStep: number } | null {
    const entry = activeSliceMemo.get(poolAddress);
    if (entry === undefined) return null;
    if (entry.expiresAt <= Date.now()) {
      activeSliceMemo.delete(poolAddress);
      return null;
    }
    return { activeId: entry.activeId, binStep: entry.binStep };
  }

  // ─── Sliced hot reads (BR4) ────────────────────────────────────────────
  // getActiveBin/getBinsAroundActiveBin via 6 B + slot-sized slices
  // instead of full accounts (see bin-layout.ts). Any anomaly (short
  // read, missing array, binStep drift vs the cached client) returns
  // null and the caller falls back to the SDK path unchanged.
  function fetchSlicedActiveBin(
    poolAddress: string,
    dlmm: MeteoraDlmmClient,
  ): Effect.Effect<{ binId: number; price: string; pricePerToken: string } | null, Error> {
    return Effect.gen(function* () {
      const poolPk = new PublicKey(poolAddress);
      const active = yield* readActiveSlice(poolPk);
      if (active === null || active.binStep !== Number(dlmm.lbPair.binStep)) return null;
      const decimalsX = dlmm.tokenX.mint.decimals;
      const decimalsY = dlmm.tokenY.mint.decimals;
      // BR19a: immutable bin-price fast path. An activeId already observed
      // in a sliced slot or ±20-bin window read needs NO second 144 B
      // fetchSlicedBinSlot RPC — the bin price is immutable for that binId.
      const cachedPrice = cachedBinPrice(poolAddress, active.activeId);
      if (cachedPrice !== null) {
        const cachedNum = Number(cachedPrice);
        if (Number.isFinite(cachedNum) && cachedNum > 0) {
          return {
            binId: active.activeId,
            price: cachedPrice,
            pricePerToken: pricePerTokenString(cachedNum, decimalsX, decimalsY),
          };
        }
      }
      const slot = yield* fetchSlicedBinSlot(poolPk, poolAddress, active.activeId, active.activeId);
      if (slot === null) return null;
      // No consistency re-read (RPC dedup): the returned pair cannot be
      // torn. The slot is fetched for the FIXED id read above, and a
      // bin's priceU128 is immutable for that binId (set when the bin
      // array is initialized; swaps move amounts/supply, never price),
      // so (activeId, slot.price) always describe the same bin. A
      // re-read would only prove currency at return time — freshness
      // the 3s memo already bounds more loosely (a hit may serve a
      // pair up to TTL old). Worst case added here: the pair is stale
      // by the slot-read duration (one RPC round-trip), still inside
      // that same TTL bound. Compare fetchSlicedBinsAround, where
      // reserves ARE mutable and the verify re-read stays load-bearing.
      const price = u128PriceToDecimalString(slot.priceU128);
      const priceNum = Number(price);
      if (!Number.isFinite(priceNum) || priceNum <= 0) return null;
      cacheBinPrice(poolAddress, active.activeId, price);
      return {
        binId: active.activeId,
        price,
        pricePerToken: pricePerTokenString(priceNum, decimalsX, decimalsY),
      };
    });
  }

  /**
   * Fresh (activeId, binStep) via the 6 B lbPair slice. Length-validated:
   * a provider that ignores dataSlice returns the full account, whose
   * bytes would decode as garbage at these offsets — treat any length
   * mismatch as anomalous (caller falls back to the SDK read).
   */
  function fetchActiveSliceRpc(
    poolPk: PublicKey,
  ): Effect.Effect<{ activeId: number; binStep: number } | null, Error> {
    return Effect.gen(function* () {
      const lbInfo = yield* rpcCall((conn) =>
        conn.getAccountInfo(poolPk, {
          dataSlice: { ...LB_PAIR_ACTIVE_SLICE },
        }),
      );
      if (lbInfo === null) return null;
      // SAFETY: base64+sliced reads return Buffer data at runtime
      // (verified live); slicedBytes also handles the tuple shape.
      const bytes = slicedBytes(lbInfo.data as Buffer);
      if (bytes.length !== LB_PAIR_ACTIVE_SLICE.length) return null;
      return decodeActiveSlice(bytes);
    });
  }

  function readActiveSlice(
    poolPk: PublicKey,
    opts?: { readonly fresh?: boolean; readonly ttlMs?: number },
  ): Effect.Effect<{ activeId: number; binStep: number } | null, Error> {
    return Effect.gen(function* () {
      const key = poolPk.toBase58();
      if (opts?.fresh !== true) {
        const cached = cachedActiveSlice(key);
        if (cached !== null) return cached;
      }
      const slice = yield* fetchActiveSliceRpc(poolPk);
      if (slice !== null) {
        writeActiveSliceMemo(key, slice, opts?.ttlMs ?? ACTIVE_BIN_MEMO_TTL_MS);
      }
      return slice;
    });
  }

  /** One bin slot via a 144 B slice; null when the array account is absent/short. */
  function fetchSlicedBinSlot(
    poolPk: PublicKey,
    poolAddress: string,
    arrayBinId: number,
    targetBinId: number,
  ): Effect.Effect<BinSlot | null, Error> {
    return Effect.gen(function* () {
      const arrayIndex = binArrayIndexFor(arrayBinId);
      const slot = slotIndexFor(targetBinId, arrayIndex);
      const pda = deriveBinArrayPda(poolPk, arrayIndex);
      const info = yield* rpcCall((conn) =>
        conn.getAccountInfo(pda, {
          dataSlice: {
            offset: BIN_ARRAY_BINS_OFFSET + slot * BIN_SLOT_SIZE,
            length: BIN_SLOT_SIZE,
          },
        }),
      );
      if (info === null) return null;
      // SAFETY: same base64+slice runtime shape as readActiveSlice.
      // Length-validated: a full-account response (provider ignored the
      // slice) must never be decoded as a slot.
      const bytes = slicedBytes(info.data as Buffer);
      if (bytes.length !== BIN_SLOT_SIZE) return null;
      const decoded = decodeBinSlot(bytes);
      if (decoded !== null) {
        cacheBinPrice(poolAddress, targetBinId, u128PriceToDecimalString(decoded.priceU128));
      }
      return decoded;
    });
  }

  function decodeSlicedArrayWindowBytes(
    bytes: Uint8Array | null,
    window: ArraySliceWindow,
    activeId: number,
    // Null decimals (cycle-top prefetch): omit pricePerToken rather than
    // fabricate a wrongly-scaled value. Consumers derive the scaled price
    // from the DLMM client's decimals at the use site (binPriceCache path).
    decimalsX: number | null,
    decimalsY: number | null,
  ): MeteoraDlmmBinsAround["bins"] | null {
    if (bytes !== null && bytes.length !== window.length) return null;
    const slotCount = window.length / BIN_SLOT_SIZE;
    const bins: MeteoraDlmmBinsAround["bins"] = [];
    for (let s = 0; s < slotCount; s += 1) {
      const binId = window.startBinId + s;
      if (bytes === null) {
        if (binId === activeId) return null;
        bins.push({ binId, price: "", xAmount: 0n, yAmount: 0n, supply: 0n });
        continue;
      }
      const slot = decodeBinSlot(bytes.subarray(s * BIN_SLOT_SIZE, (s + 1) * BIN_SLOT_SIZE));
      if (slot === null) return null;
      const price = u128PriceToDecimalString(slot.priceU128);
      const bin: MeteoraDlmmBinsAround["bins"][number] = {
        binId,
        price,
        xAmount: slot.xAmount,
        yAmount: slot.yAmount,
        supply: slot.supply,
      };
      // Every bin carries its scaled price so the bins/active memo
      // never retains a stale/empty pricePerToken (BR4 review High).
      // Prefetch decodes pass null decimals and omit the field entirely.
      if (decimalsX !== null && decimalsY !== null) {
        const scaledBin: MeteoraDlmmBinsAround["bins"][number] = {
          ...bin,
          pricePerToken: pricePerTokenString(Number(price), decimalsX, decimalsY),
        };
        bins.push(scaledBin);
      } else {
        bins.push(bin);
      }
    }
    return bins;
  }

  /**
   * Individual base64 window read — the pre-BR33 transport, kept as the
   * fail-open fallback when the encoded batch read fails.
   */
  function fetchBase64ArrayWindow(
    pda: PublicKey,
    window: ArraySliceWindow,
  ): Effect.Effect<Uint8Array | null, Error> {
    return Effect.gen(function* () {
      const info = yield* rpcCall((conn) =>
        conn.getAccountInfo(pda, {
          dataSlice: { offset: window.offset, length: window.length },
        }),
      );
      // SAFETY: base64+sliced reads return Buffer data at runtime (verified
      // live); slicedBytes also handles the [base64, encoding] tuple shape.
      return info === null ? null : slicedBytes(info.data as Buffer);
    });
  }

  /**
   * One array window via an encoded single slice. Null account = zero-fill
   * (uninitialized array) UNLESS the window contains the active bin —
   * then the read is anomalous and the caller falls back. Length-
   * validated against the requested window (see readActiveSlice).
   */
  function fetchSlicedArrayWindow(
    poolPk: PublicKey,
    window: ArraySliceWindow,
    activeId: number,
    decimalsX: number,
    decimalsY: number,
  ): Effect.Effect<MeteoraDlmmBinsAround["bins"] | null, Error> {
    return Effect.gen(function* () {
      // BR33: one-entry JSON-RPC batch instead of getAccountInfo so the
      // payload encoding is ours (`base64+zstd`) — web3's AccountInfo
      // decode base64s whatever comes back and would hand us the
      // compressed payload. Any batch anomaly falls back to the individual
      // base64 read exactly as before.
      const pda = deriveBinArrayPda(poolPk, window.arrayIndex);
      const bytes = yield* fetchSlicedAccountBatch([
        {
          pubkey: pda,
          offset: window.offset,
          length: window.length,
          encoding: requestedSliceEncoding(window.length),
        },
      ]).pipe(
        Effect.map((batch) => batch[0] ?? null),
        // A failed encoded read falls back to the individual base64 read, but
        // its ERROR still propagates: a transport failure is not a confirmed
        // absent account (zero-filling here would report known reserves from
        // an incomplete window). Only a null answer stays null.
        Effect.catch(() => fetchBase64ArrayWindow(pda, window)),
      );
      const bins = decodeSlicedArrayWindowBytes(bytes, window, activeId, decimalsX, decimalsY);
      if (bins === null) return null;
      cacheBinPrices(poolPk.toBase58(), bins);
      return bins;
    });
  }

  function requestedSliceEncoding(length: number): SliceEncoding {
    if (zstdSlicesDisabled || length < SLICE_ZSTD_MIN_BYTES) return SLICE_ENCODING_BASE64;
    return SLICE_ENCODING_ZSTD;
  }

  function hasZstdQuery(queries: ReadonlyArray<SlicedAccountQuery>): boolean {
    return queries.some((query) => query.encoding === SLICE_ENCODING_ZSTD);
  }

  function downgradeZstdQueries(
    queries: ReadonlyArray<SlicedAccountQuery>,
  ): ReadonlyArray<SlicedAccountQuery> {
    return queries.map((query) =>
      query.encoding === SLICE_ENCODING_ZSTD
        ? { ...query, encoding: SLICE_ENCODING_BASE64 }
        : query,
    );
  }

  function disableZstdSlices(reason: string): void {
    if (zstdSlicesDisabled) return;
    zstdSlicesDisabled = true;
    logger.warn("base64+zstd account slices unavailable — falling back to base64", { reason });
  }

  interface RpcAccountSliceConfig {
    readonly encoding: SliceEncoding;
    readonly commitment: "confirmed";
    readonly dataSlice: { readonly offset: number; readonly length: number };
  }

  interface RpcBatchAccountRequest {
    readonly methodName: "getAccountInfo";
    readonly args: readonly [string, RpcAccountSliceConfig];
  }

  /** web3 Connection's internal JSON-RPC batch hook (1.99 runtime). */
  interface ConnectionWithRpcBatch {
    readonly _rpcBatchRequest?: (
      requests: ReadonlyArray<RpcBatchAccountRequest>,
    ) => Promise<JsonValue>;
  }

  function decodeRawBatchAccountData(data: JsonValue | undefined): Uint8Array | null {
    if (Array.isArray(data)) {
      const encoded = data[0];
      const encoding = data[1];
      if (!isStringValue(encoded)) return null;
      if (encoding === SLICE_ENCODING_ZSTD) {
        const inflated = inflateZstdPayload(Buffer.from(encoded, "base64"));
        // A decoded zstd payload proves the provider supports the encoding,
        // so a latch armed by an earlier hard failure re-arms on its own.
        if (inflated !== null) zstdSlicesDisabled = false;
        return inflated;
      }
      if (encoding !== undefined && encoding !== SLICE_ENCODING_BASE64) return null;
      return Buffer.from(encoded, "base64");
    }
    if (isStringValue(data)) return Buffer.from(data, "base64");
    return null;
  }

  // oxlint-disable-next-line complexity -- JSON-RPC batch entry validation.
  function parseRpcBatchAccountValue(
    entry: JsonValue | undefined,
    expectedLength: number,
    expectedOwner?: PublicKey,
    queryWantedZstd = false,
  ): Uint8Array | null {
    if (!isObject(entry)) throw new Error("RPC batch entry missing");
    const error = entry["error"];
    if (error !== undefined && error !== null) {
      // An ENCODING refusal must not read as a batch-protocol capability
      // failure: the endpoint happily accepts batches. Keep that word out of
      // the message so `isJsonRpcBatchUnsupportedError` cannot learn
      // `supportsBatch = false` from it (the downgraded retry then succeeds
      // on the same endpoint instead of skipping it forever).
      const detail = JSON.stringify(error);
      // Any error on a request that ASKED for zstd is an encoding refusal, whatever
      // the provider's wording — classifying on the phrase "encoding" missed refusals
      // worded "base64+zstd is not supported", whose wrapper text then matched the
      // batch-capability classifier and disabled batching for the whole process.
      if (queryWantedZstd || isUnsupportedEncodingError(detail)) {
        throw new Error(`RPC slice encoding refused: ${detail}`);
      }
      throw new Error(`RPC batch error: ${detail}`);
    }
    const result = entry["result"];
    if (!isObject(result)) throw new Error("RPC batch result missing");
    const value = result["value"];
    if (value === null) return null;
    if (!isObject(value)) throw new Error("RPC batch account value missing");
    if (expectedOwner !== undefined) {
      const owner = value["owner"];
      if (!isStringValue(owner) || owner !== expectedOwner.toBase58()) return null;
    }
    const data = value["data"];
    // A provider that ignores `base64+zstd` answers with the plain base64
    // slice — the bytes are still correct, so keep them and stop asking.
    if (queryWantedZstd && Array.isArray(data) && data[1] !== SLICE_ENCODING_ZSTD) {
      disableZstdSlices("provider answered base64 for a zstd slice request");
    }
    const bytes = decodeRawBatchAccountData(data);
    if (bytes === null || bytes.length !== expectedLength) {
      throw new Error("RPC batch account slice invalid");
    }
    return bytes;
  }

  function buildAccountSliceBatchRequests(
    queries: ReadonlyArray<SlicedAccountQuery>,
  ): ReadonlyArray<RpcBatchAccountRequest> {
    return queries.map((query) => ({
      methodName: "getAccountInfo",
      args: [
        query.pubkey.toBase58(),
        {
          encoding: query.encoding ?? SLICE_ENCODING_BASE64,
          commitment: "confirmed",
          dataSlice: { offset: query.offset, length: query.length },
        },
      ],
    }));
  }

  function parseBatchAccountSliceResponses(
    raw: JsonValue,
    queries: ReadonlyArray<SlicedAccountQuery>,
  ): ReadonlyArray<Uint8Array | null> {
    if (!Array.isArray(raw) || raw.length !== queries.length) {
      throw new Error("RPC batch response shape mismatch");
    }
    return queries.map((query, index) =>
      parseRpcBatchAccountValue(
        raw[index],
        query.length,
        query.expectedOwner,
        query.encoding === SLICE_ENCODING_ZSTD,
      ),
    );
  }

  async function fetchAccountSliceBatchFallback(
    conn: Connection,
    queries: ReadonlyArray<SlicedAccountQuery>,
  ): Promise<ReadonlyArray<Uint8Array | null>> {
    // Plain base64 on purpose: this fallback runs through web3's AccountInfo
    // decode, which base64s the payload regardless of the requested encoding,
    // so a `base64+zstd` request here would hand back compressed bytes.
    const infos = await Promise.all(
      queries.map((query) =>
        conn.getAccountInfo(query.pubkey, {
          dataSlice: { offset: query.offset, length: query.length },
        }),
      ),
    );
    return infos.map((info, index) => {
      const query = queries[index]!;
      if (info === null) return null;
      if (query.expectedOwner !== undefined && !info.owner.equals(query.expectedOwner)) {
        return null;
      }
      // SAFETY: base64+sliced reads return Buffer data at runtime
      // (verified live); slicedBytes also handles the tuple shape.
      const bytes = slicedBytes(info.data as Buffer);
      if (bytes.length !== query.length) {
        throw new Error("RPC account slice invalid");
      }
      return bytes;
    });
  }

  /**
   * BR21: fetch multiple account slices in ONE JSON-RPC batch (web3's
   * internal Connection._rpcBatchRequest) so a ±20 bin window spanning
   * two bin arrays pays one HTTP/RPC call instead of two sequential
   * getAccountInfo calls. Throws on any transport/shape/length error so
   * the caller falls back to the existing individual fetches.
   */
  function runSlicedAccountBatch(
    queries: ReadonlyArray<SlicedAccountQuery>,
  ): Effect.Effect<ReadonlyArray<Uint8Array | null>, Error> {
    return rpcCall(
      async (conn) => {
        // SAFETY: web3.js 1.99 Connection exposes `_rpcBatchRequest` at
        // runtime; the undefined guard below handles builds without it.
        const batchConn = conn as Connection & ConnectionWithRpcBatch;
        const batchRequest = batchConn._rpcBatchRequest;
        if (batchRequest === undefined) {
          return fetchAccountSliceBatchFallback(conn, queries);
        }
        const raw = await batchRequest.call(batchConn, buildAccountSliceBatchRequests(queries));
        return parseBatchAccountSliceResponses(raw, queries);
      },
      { requiresBatch: true },
    );
  }

  /**
   * BR33: one downgraded retry when a `base64+zstd` batch fails outright (a
   * provider-specific encoding refusal) — the latch then keeps every later
   * slice read on base64, so the retry cost is bounded to one round-trip.
   */
  function fetchSlicedAccountBatch(
    queries: ReadonlyArray<SlicedAccountQuery>,
  ): Effect.Effect<ReadonlyArray<Uint8Array | null>, Error> {
    return runSlicedAccountBatch(queries).pipe(
      Effect.catch((err) => {
        if (zstdSlicesDisabled || !hasZstdQuery(queries)) return Effect.fail(err);
        disableZstdSlices(err instanceof Error ? err.message : String(err));
        return runSlicedAccountBatch(downgradeZstdQueries(queries));
      }),
    );
  }

  function freshActiveBinMemoId(poolAddress: string): number | null {
    const memo = activeBinMemo.get(poolAddress);
    if (memo === undefined) return null;
    if (Date.now() - memo.fetchedAt >= ACTIVE_BIN_MEMO_TTL_MS) return null;
    return memo.binId;
  }

  function fetchSlicedBinsAround(
    poolAddress: string,
    dlmm: MeteoraDlmmClient,
    halfRange: number,
  ): Effect.Effect<MeteoraDlmmBinsAround | null, Error> {
    return Effect.gen(function* () {
      const poolPk = new PublicKey(poolAddress);
      const expectedBinStep = Number(dlmm.lbPair.binStep);
      // BR21: a fresh activeId already memoized this cycle (e.g. the
      // getPoolState read immediately before getBinArray) skips the
      // redundant pre-window active slice. The post-window verify below
      // ALWAYS reads fresh from chain so torn windows are still caught.
      const freshActiveId = freshActiveBinMemoId(poolAddress);
      let active: { readonly activeId: number; readonly binStep: number } | null;
      if (freshActiveId !== null) {
        active = { activeId: freshActiveId, binStep: expectedBinStep };
      } else {
        active = yield* readActiveSlice(poolPk);
      }
      if (active === null || active.binStep !== expectedBinStep) return null;
      // Bounded 2-attempt fetch. Consistency: the active bin must not
      // have moved across the window reads (separate rpcCalls may span
      // slots/endpoints) — mixed snapshots would mark reserves known
      // from two different chain states. The verify slice proves that
      // for the attempt that returns; on mismatch it also yields the
      // NEW active id, so the one retry re-reads windows around it
      // without paying a fresh initial slice. A second mismatch (or a
      // null/short verify) returns null and the caller takes the SDK
      // fallback exactly as before — torn reads are never served.
      for (let attempt = 0; attempt < 2; attempt += 1) {
        const bins = yield* fetchSlicedBinsWindow(
          poolPk,
          active.activeId,
          halfRange,
          dlmm.tokenX.mint.decimals,
          dlmm.tokenY.mint.decimals,
        );
        if (bins === null) return null;
        const verify = yield* readActiveSlice(poolPk, { fresh: true });
        if (verify === null || verify.binStep !== expectedBinStep) return null;
        if (verify.activeId === active.activeId) {
          return { activeBin: active.activeId, bins };
        }
        active = verify;
      }
      return null;
    });
  }

  /** One ±halfRange window sweep around `activeId`; null on any anomalous slice. */
  function fetchSlicedBinsWindow(
    poolPk: PublicKey,
    activeId: number,
    halfRange: number,
    decimalsX: number,
    decimalsY: number,
  ): Effect.Effect<MeteoraDlmmBinsAround["bins"] | null, Error> {
    return Effect.gen(function* () {
      const lo = activeId - halfRange;
      const hi = activeId + halfRange;
      const windows: ArraySliceWindow[] = [];
      for (
        let arrayIndex = binArrayIndexFor(lo);
        arrayIndex <= binArrayIndexFor(hi);
        arrayIndex += 1
      ) {
        const window = sliceWindowForArray(lo, hi, arrayIndex);
        if (window !== null) windows.push(window);
      }
      // BR21: a ±20-bin window crossing a bin-array boundary spans two
      // windows with different dataSlices, so fetch both in one JSON-RPC
      // batch (single HTTP/RPC call) and fall back to the individual
      // getAccountInfo loop if the batch fails for any reason.
      if (windows.length > 1) {
        const queries: SlicedAccountQuery[] = windows.map((window) => ({
          pubkey: deriveBinArrayPda(poolPk, window.arrayIndex),
          offset: window.offset,
          length: window.length,
          encoding: requestedSliceEncoding(window.length),
        }));
        const batchedBytes = yield* fetchSlicedAccountBatch(queries).pipe(
          Effect.catch(() => Effect.succeed(null)),
        );
        if (batchedBytes !== null) {
          const allBins: MeteoraDlmmBinsAround["bins"] = [];
          for (let index = 0; index < windows.length; index += 1) {
            const window = windows[index]!;
            const windowBins = decodeSlicedArrayWindowBytes(
              batchedBytes[index] ?? null,
              window,
              activeId,
              decimalsX,
              decimalsY,
            );
            if (windowBins === null) return null;
            allBins.push(...windowBins);
          }
          cacheBinPrices(poolPk.toBase58(), allBins);
          return allBins;
        }
      }
      const bins: MeteoraDlmmBinsAround["bins"] = [];
      for (const window of windows) {
        const windowBins = yield* fetchSlicedArrayWindow(
          poolPk,
          window,
          activeId,
          decimalsX,
          decimalsY,
        );
        if (windowBins === null) return null;
        bins.push(...windowBins);
      }
      return bins;
    });
  }

  /**
   * Generation guard (BR4 review): a slow in-flight read must never
   * overwrite a memo entry written by a NEWER snapshot that started
   * after it. `startedAt` is the reader's fetch-start stamp; entries
   * stamped later win regardless of completion order.
   */
  function setActiveBinMemoIfNewer(
    poolAddress: string,
    startedAt: number,
    entry: ActiveBinMemo,
  ): void {
    const existing = activeBinMemo.get(poolAddress);
    if (existing !== undefined && existing.fetchedAt > startedAt) return;
    activeBinMemo.set(poolAddress, entry);
    trimOldestCacheEntries(activeBinMemo, 2000);
  }

  function memoizedActiveBin(
    poolAddress: string,
    dlmm: MeteoraDlmmClient,
  ): Effect.Effect<{ binId: number; price: string; pricePerToken: string }, Error> {
    return Effect.gen(function* () {
      const startedAt = Date.now();
      pruneActiveBinMemo();
      const memo = activeBinMemo.get(poolAddress);
      if (memo && Date.now() - memo.fetchedAt < ACTIVE_BIN_MEMO_TTL_MS) {
        return { binId: memo.binId, price: memo.price, pricePerToken: memo.pricePerToken };
      }
      const sliced = yield* fetchSlicedActiveBin(poolAddress, dlmm).pipe(
        Effect.catch(() => Effect.succeed(null)),
      );
      if (sliced !== null) {
        setActiveBinMemoIfNewer(poolAddress, startedAt, {
          binId: sliced.binId,
          price: sliced.price,
          pricePerToken: sliced.pricePerToken,
          fetchedAt: Date.now(),
        });
        return sliced;
      }
      // Sliced read anomalous/unavailable — SDK fallback (full-account
      // reads). Warned so fallback rate is observable via the meter/logs.
      logger.warn("Sliced active-bin read unavailable — SDK fallback", {
        pool: poolAddress,
      });
      const activeBin = yield* paceAnyRpc().pipe(
        Effect.andThen(Effect.tryPromise(() => dlmm.getActiveBin())),
      );
      setActiveBinMemoIfNewer(poolAddress, startedAt, {
        binId: activeBin.binId,
        price: activeBin.price,
        pricePerToken: activeBin.pricePerToken ?? activeBin.price,
        fetchedAt: Date.now(),
      });
      return {
        binId: activeBin.binId,
        price: activeBin.price,
        pricePerToken: activeBin.pricePerToken ?? activeBin.price,
      };
    });
  }

  function memoizedBinsAround(
    poolAddress: string,
    dlmm: MeteoraDlmmClient,
    halfRange: number,
  ): Effect.Effect<MeteoraDlmmBinsAround, Error> {
    return Effect.gen(function* () {
      const startedAt = Date.now();
      const cacheKey = binsAroundMemoKey(poolAddress, halfRange);
      pruneBinsAroundMemo(startedAt);
      const cached = binsAroundMemo.get(cacheKey);
      if (
        cached !== undefined &&
        cached.halfRange === halfRange &&
        startedAt - cached.fetchedAt < binsAroundMemoTtlMs
      ) {
        return cached.bins;
      }
      const startedGeneration = binsAroundMemoGeneration;
      const slicedBins = yield* fetchSlicedBinsAround(poolAddress, dlmm, halfRange).pipe(
        Effect.catch(() => Effect.succeed(null)),
      );
      if (slicedBins !== null) {
        recordBinsAroundMemo(poolAddress, halfRange, slicedBins, startedAt, startedGeneration);
        // Only a FRESH bins snapshot may refresh the short active-bin
        // memo; a long-TTL cache hit must not serve a stale active id to
        // a subsequent getPoolState within the 3s window. A read that
        // started before a mutation invalidation must not repopulate it.
        if (startedGeneration === binsAroundMemoGeneration) {
          setActiveBinMemoIfNewer(
            poolAddress,
            startedAt,
            buildActiveBinMemoFromBins(slicedBins, activeBinMemo.get(poolAddress)),
          );
        }
        return slicedBins;
      }
      // Sliced read anomalous/unavailable — SDK fallback (see above).
      logger.warn("Sliced bins-around read unavailable — SDK fallback", {
        pool: poolAddress,
        halfRange,
      });
      const bins = yield* paceAnyRpc().pipe(
        Effect.andThen(Effect.tryPromise(() => dlmm.getBinsAroundActiveBin(halfRange, halfRange))),
      );
      recordBinsAroundMemo(poolAddress, halfRange, bins, startedAt, startedGeneration);
      if (startedGeneration === binsAroundMemoGeneration) {
        setActiveBinMemoIfNewer(
          poolAddress,
          startedAt,
          buildActiveBinMemoFromBins(bins, activeBinMemo.get(poolAddress)),
        );
      }
      return bins;
    });
  }

  // ─── BR23: sliced position-mark reads ──────────────────────────────────
  // getPositionValueUsd only needs the position's bin liquidity shares,
  // range, and covering bin reserves — not the SDK's full ~8 KB position
  // account (plus extended data), clock account, and full 10 KB bin
  // arrays. Fetch the minimal slices, reuse the pool's fresh ±20 cached
  // bin window when it covers the position, and otherwise fetch only the
  // minimal covering array slices. Any anomaly returns null so the caller
  // falls back to the full SDK read.
  interface MarkBinAmounts {
    readonly xAmount: bigint;
    readonly yAmount: bigint;
    readonly supply: bigint;
  }

  function cachedPoolMarkBins(poolAddress: string): Map<number, MarkBinAmounts> {
    const bins = new Map<number, MarkBinAmounts>();
    const now = Date.now();
    pruneBinsAroundMemo(now);
    const prefix = `${poolAddress}|`;
    for (const [key, entry] of binsAroundMemo) {
      if (!key.startsWith(prefix)) continue;
      if (now - entry.fetchedAt >= binsAroundMemoTtlMs) continue;
      for (const bin of entry.bins.bins) {
        bins.set(bin.binId, {
          xAmount: BigInt(bin.xAmount.toString()),
          yAmount: BigInt(bin.yAmount.toString()),
          supply: BigInt(bin.supply.toString()),
        });
      }
    }
    return bins;
  }

  /**
   * Drop ONE pool's cached bins-around snapshots after a mark read proved the
   * window disagrees with the position account (a positive position share
   * cannot exceed a bin's supply). The generation bump keeps an in-flight read
   * that started before the drop from re-recording the known-stale window.
   */
  function invalidateBinsAroundMemoForPool(poolAddress: string): void {
    const prefix = `${poolAddress}|`;
    let dropped = false;
    for (const key of binsAroundMemo.keys()) {
      if (!key.startsWith(prefix)) continue;
      binsAroundMemo.delete(key);
      dropped = true;
    }
    if (dropped) binsAroundMemoGeneration += 1;
  }

  type DecodedMarkSlices = NonNullable<ReturnType<typeof decodePositionMarkSlices>>;

  interface MarkTotalsAttempt {
    readonly totals: { readonly totalX: bigint; readonly totalY: bigint } | null;
    /**
     * True only when the null totals can be retried with fresh bins: the
     * attempt consumed at least one cached-window bin and failed the
     * consistency math (rather than an anomalous slice read, where a retry
     * cannot help).
     */
    readonly retryWithFreshBins: boolean;
  }

  function sharesUseCachedBins(
    decoded: DecodedMarkSlices,
    bins: ReadonlyMap<number, MarkBinAmounts>,
  ): boolean {
    const width = decoded.upperBinId - decoded.lowerBinId + 1;
    for (let index = 0; index < width; index += 1) {
      if ((decoded.liquidityShares[index] ?? 0n) === 0n) continue;
      if (bins.has(decoded.lowerBinId + index)) return true;
    }
    return false;
  }

  /**
   * One mark-totals attempt over the given bin snapshot. `useCachedBins`
   * false starts empty so every positive-share bin comes from fresh slices.
   */
  function fetchMarkTotalsAttempt(
    poolPk: PublicKey,
    poolAddress: string,
    decoded: DecodedMarkSlices,
    useCachedBins: boolean,
  ): Effect.Effect<MarkTotalsAttempt, Error> {
    // oxlint-disable-next-line complexity -- slice validation and bin-window coverage loop.
    return Effect.gen(function* () {
      const bins: Map<number, MarkBinAmounts> = useCachedBins
        ? cachedPoolMarkBins(poolAddress)
        : new Map<number, MarkBinAmounts>();
      const cachedBinsUsed = sharesUseCachedBins(decoded, bins);
      const missingByArray = new Map<number, { min: number; max: number }>();
      const width = decoded.upperBinId - decoded.lowerBinId + 1;
      for (let index = 0; index < width; index += 1) {
        const share = decoded.liquidityShares[index] ?? 0n;
        if (share === 0n) continue;
        const binId = decoded.lowerBinId + index;
        if (bins.has(binId)) continue;
        const arrayIndex = binArrayIndexFor(binId);
        const existing = missingByArray.get(arrayIndex);
        if (existing === undefined) {
          missingByArray.set(arrayIndex, { min: binId, max: binId });
        } else {
          existing.min = Math.min(existing.min, binId);
          existing.max = Math.max(existing.max, binId);
        }
      }
      const orderedArrays = [...missingByArray.entries()].sort((a, b) => a[0] - b[0]);
      for (const [arrayIndex, range] of orderedArrays) {
        const window = sliceWindowForArray(range.min, range.max, arrayIndex);
        if (window === null) return { totals: null, retryWithFreshBins: false };
        const pda = deriveBinArrayPda(poolPk, arrayIndex);
        const info = yield* rpcCall((conn) =>
          conn.getAccountInfo(pda, {
            dataSlice: { offset: window.offset, length: window.length },
          }),
        );
        if (info === null) return { totals: null, retryWithFreshBins: false };
        // SAFETY: same base64+sliced runtime shape as headInfo above.
        const bytes = slicedBytes(info.data as Buffer);
        if (bytes.length !== window.length) {
          return { totals: null, retryWithFreshBins: false };
        }
        const slots = window.length / BIN_SLOT_SIZE;
        for (let slotIndex = 0; slotIndex < slots; slotIndex += 1) {
          const slotBytes = bytes.subarray(
            slotIndex * BIN_SLOT_SIZE,
            (slotIndex + 1) * BIN_SLOT_SIZE,
          );
          const slot = decodeBinSlot(slotBytes);
          if (slot === null) return { totals: null, retryWithFreshBins: false };
          bins.set(window.startBinId + slotIndex, {
            xAmount: slot.xAmount,
            yAmount: slot.yAmount,
            supply: slot.supply,
          });
        }
      }

      const totals = computePositionBinTotals({
        lowerBinId: decoded.lowerBinId,
        upperBinId: decoded.upperBinId,
        liquidityShares: decoded.liquidityShares,
        bins,
      });
      if (totals === null) return { totals: null, retryWithFreshBins: cachedBinsUsed };
      return { totals, retryWithFreshBins: false };
    });
  }

  function fetchPositionMarkSlices(
    poolAddress: string,
    positionPubKey: string,
    options?: { readonly bypassCache?: boolean },
  ): Effect.Effect<{ readonly totalX: bigint; readonly totalY: bigint } | null, Error> {
    const useCachedBins = options?.bypassCache !== true;
    return Effect.gen(function* () {
      const poolPk = new PublicKey(poolAddress);
      const positionPk = new PublicKey(positionPubKey);
      // BR29: two minimal slices (1,200 B total) in ONE JSON-RPC batch
      // replace the 7,920 B full-position slice (rewards/fee arrays never
      // read by the mark). Same exact-length validation, same single HTTP
      // request; any batch anomaly returns null so the caller falls back to
      // the SDK read.
      const [sharesBytes, tailBytes] = yield* fetchSlicedAccountBatch([
        {
          pubkey: positionPk,
          offset: POSITION_SHARES_SLICE.offset,
          length: POSITION_SHARES_SLICE.length,
          expectedOwner: DLMM_PROGRAM_ID,
          // Mostly-zero liquidity-share array: the same zstd win as a bin
          // window, with the identical exact-length validation below.
          encoding: requestedSliceEncoding(POSITION_SHARES_SLICE.length),
        },
        {
          pubkey: positionPk,
          offset: POSITION_TAIL_SLICE.offset,
          length: POSITION_TAIL_SLICE.length,
          expectedOwner: DLMM_PROGRAM_ID,
        },
      ]);
      if (
        sharesBytes === null ||
        sharesBytes === undefined ||
        tailBytes === null ||
        tailBytes === undefined
      ) {
        return null;
      }
      const decoded = decodePositionMarkSlices(sharesBytes, tailBytes);
      if (decoded === null || !decoded.lbPair.equals(poolPk)) return null;

      const first = yield* fetchMarkTotalsAttempt(poolPk, poolAddress, decoded, useCachedBins);
      if (first.totals !== null) {
        return { totalX: first.totals.totalX, totalY: first.totals.totalY };
      }
      if (!first.retryWithFreshBins) return null;
      // The cached ±20 window cannot describe the same chain state as the
      // position account (a positive share above the bin supply, or in a
      // zero-supply bin, is impossible on-chain). Drop it so no later cycle
      // re-reads the poisoned snapshot, then retry ONCE with fresh bin-array
      // slices before taking the full SDK fallback.
      logger.warn("Position mark disagrees with cached bin window — refetching bin slices", {
        pool: poolAddress,
        position: positionPubKey,
      });
      invalidateBinsAroundMemoForPool(poolAddress);
      const retry = yield* fetchMarkTotalsAttempt(poolPk, poolAddress, decoded, false);
      if (retry.totals === null) return null;
      return { totalX: retry.totals.totalX, totalY: retry.totals.totalY };
    });
  }

  const PREFETCH_ACTIVE_SLICE_CHUNK_SIZE = 100;

  function decodePrefetchedActiveSlice(
    info: AccountInfo<Buffer> | null | undefined,
  ): { activeId: number; binStep: number } | null {
    if (info === null || info === undefined) return null;
    // SAFETY: base64+sliced reads return Buffer data at runtime (verified
    // live); slicedBytes also handles the tuple shape.
    const bytes = slicedBytes(info.data as Buffer);
    if (bytes.length !== LB_PAIR_ACTIVE_SLICE.length) return null;
    return decodeActiveSlice(bytes);
  }

  function applyPrefetchedActiveSliceChunk(
    chunk: ReadonlyArray<string>,
    infos: ReadonlyArray<AccountInfo<Buffer> | null> | null,
  ): string[] {
    if (infos === null || infos.length !== chunk.length) return [...chunk];
    const fallback: string[] = [];
    for (let index = 0; index < chunk.length; index += 1) {
      const address = chunk[index]!;
      const decoded = decodePrefetchedActiveSlice(infos[index]);
      if (decoded === null) {
        fallback.push(address);
      } else {
        writeActiveSliceMemo(address, decoded, prefetchActiveSliceTtlMs);
      }
    }
    return fallback;
  }

  type PrefetchSliceBatch =
    | { readonly ok: true; readonly infos: ReadonlyArray<AccountInfo<Buffer> | null> }
    | { readonly ok: false; readonly skipped: boolean };

  // ─── Cycle-top batched bins-around prefetch ────────────────────────────
  // getBinArray always asks for the ±20 window, so a cold cycle otherwise
  // pays per pool: active slice + window slice(s) + verify slice, all
  // sequential. This prefetch collapses the window leg across the scan set:
  // small paced JSON-RPC batches of ≤4 heterogeneous slices
  // (getMultipleAccountsInfo carries ONE dataSlice for every account, so it
  // cannot express per-pool windows — the batch hook can), then one
  // getMultipleAccountsInfo per ≤100 pools re-reading the uniform 6 B active
  // slice. A pool is recorded
  // into binsAroundMemo ONLY when the verify slice still equals the active
  // id the windows were fetched around (the same torn-window proof the
  // per-pool path makes); moved/mismatched/malformed pools are discarded
  // and fall back to that per-pool verified path unchanged. Immutable bin
  // prices decoded along the way stay in binPriceCache either way (BR19a).
  //
  // Free-tier providers count each JSON-RPC batch entry against their
  // per-second request limit (a 44-entry batch trips Helius 429 even at
  // the 500ms HTTP pacing). Four entries per batch keeps a paced scan
  // under ~8 RPC sub-calls/sec per endpoint.
  const PREFETCH_BINS_HALF_RANGE = 20;
  const PREFETCH_BINS_BATCH_CHUNK_SIZE = 4;

  function runPrefetchSliceBatchStrict(
    queries: ReadonlyArray<SlicedAccountQuery>,
  ): Effect.Effect<ReadonlyArray<Uint8Array | null>, Error> {
    return rpcCall(
      async (conn) => {
        // SAFETY: same web3 `_rpcBatchRequest` runtime hook as
        // fetchSlicedAccountBatch; strictness is the difference — no
        // per-query fallback fan-out, the caller abandons the prefetch.
        const batchConn = conn as Connection & ConnectionWithRpcBatch;
        const batchRequest = batchConn._rpcBatchRequest;
        if (batchRequest === undefined) {
          throw new Error("RPC JSON-RPC batch unavailable for bins prefetch");
        }
        const raw = await batchRequest.call(batchConn, buildAccountSliceBatchRequests(queries));
        return parseBatchAccountSliceResponses(raw, queries);
      },
      { requiresBatch: true },
    );
  }

  function fetchPrefetchSliceBatchStrict(
    queries: ReadonlyArray<SlicedAccountQuery>,
  ): Effect.Effect<ReadonlyArray<Uint8Array | null>, Error> {
    // The prefetch chunks are built once, before the first send, so a provider that
    // rejects zstd on one chunk leaves every later chunk still carrying zstd. Without
    // re-reading the latch here those chunks fail the guard below and the whole prefetch
    // is discarded; downgrading first keeps the queued work usable.
    const effective = zstdSlicesDisabled ? downgradeZstdQueries(queries) : queries;
    return runPrefetchSliceBatchStrict(effective).pipe(
      Effect.catch((err) => {
        if (zstdSlicesDisabled || !hasZstdQuery(effective)) return Effect.fail(err);
        disableZstdSlices(err instanceof Error ? err.message : String(err));
        return runPrefetchSliceBatchStrict(downgradeZstdQueries(effective));
      }),
    );
  }

  function hasFreshBinsAroundMemo(poolAddress: string, now: number): boolean {
    const memo = binsAroundMemo.get(binsAroundMemoKey(poolAddress, PREFETCH_BINS_HALF_RANGE));
    return memo !== undefined && now - memo.fetchedAt < binsAroundMemoTtlMs;
  }

  function collectBinsPrefetchTargets(
    unique: readonly string[],
  ): ReadonlyArray<BinsPrefetchTarget> {
    const now = Date.now();
    const targets: BinsPrefetchTarget[] = [];
    for (const poolAddress of unique) {
      // A still-fresh memo entry needs no prefetch; the per-pool path will
      // serve it under the same TTL check as before.
      if (hasFreshBinsAroundMemo(poolAddress, now)) continue;
      const slice = cachedActiveSlice(poolAddress);
      if (slice === null) continue;
      const lo = slice.activeId - PREFETCH_BINS_HALF_RANGE;
      const hi = slice.activeId + PREFETCH_BINS_HALF_RANGE;
      const windows: ArraySliceWindow[] = [];
      for (
        let arrayIndex = binArrayIndexFor(lo);
        arrayIndex <= binArrayIndexFor(hi);
        arrayIndex += 1
      ) {
        const window = sliceWindowForArray(lo, hi, arrayIndex);
        if (window !== null) windows.push(window);
      }
      if (windows.length === 0) continue;
      targets.push({ poolAddress, activeId: slice.activeId, binStep: slice.binStep, windows });
    }
    return targets;
  }

  function decodeTargets(
    targets: ReadonlyArray<BinsPrefetchTarget>,
    bytesByQuery: ReadonlyArray<Uint8Array | null>,
  ): ReadonlyArray<BinsPrefetchCandidate> {
    return decodeBinsPrefetchCandidates(
      targets,
      bytesByQuery,
      (bytes, window, activeId) =>
        decodeSlicedArrayWindowBytes(bytes, window, activeId, null, null),
      cacheBinPrices,
    );
  }

  function applyBinsPrefetchVerifyChunk(
    chunk: ReadonlyArray<BinsPrefetchCandidate>,
    infos: ReadonlyArray<AccountInfo<Buffer> | null> | null,
  ): ReadonlyArray<BinsPrefetchCandidate> {
    if (infos === null || infos.length !== chunk.length) return [];
    const verified: BinsPrefetchCandidate[] = [];
    for (let index = 0; index < chunk.length; index += 1) {
      const candidate = chunk[index]!;
      const decoded = decodePrefetchedActiveSlice(infos[index]);
      if (decoded === null) continue;
      // The verify slice is the freshest known active id either way:
      // publish it so a discarded pool's per-pool retry starts current.
      writeActiveSliceMemo(candidate.target.poolAddress, decoded, prefetchActiveSliceTtlMs);
      if (
        decoded.activeId === candidate.target.activeId &&
        decoded.binStep === candidate.target.binStep
      ) {
        verified.push(candidate);
      }
    }
    return verified;
  }

  type PrefetchBytesBatch =
    | { readonly ok: true; readonly bytes: ReadonlyArray<Uint8Array | null> }
    | { readonly ok: false; readonly skipped: boolean };

  function fetchPrefetchBytesChunk(
    queries: ReadonlyArray<SlicedAccountQuery>,
  ): Effect.Effect<PrefetchBytesBatch, never> {
    return fetchPrefetchSliceBatchStrict(queries).pipe(
      Effect.map((bytes): PrefetchBytesBatch => ({ ok: true, bytes })),
      Effect.catch((err) => {
        if (isCircuitBreakerOpenError(err)) {
          logger.warn("Bins-around prefetch skipped — RPC circuits open", {
            slices: queries.length,
            error: err instanceof Error ? err.message : String(err),
          });
          return Effect.succeed<PrefetchBytesBatch>({ ok: false, skipped: true });
        }
        logger.warn("Bins-around prefetch batch failed — per-pool reads unchanged", {
          slices: queries.length,
          error: err instanceof Error ? err.message : String(err),
        });
        return Effect.succeed<PrefetchBytesBatch>({ ok: false, skipped: false });
      }),
    );
  }

  function prefetchBinsAroundSlices(unique: readonly string[]): Effect.Effect<void, never> {
    // oxlint-disable-next-line complexity -- chunked batch fetch/decode/verify/record pipeline.
    return Effect.gen(function* () {
      const startedAt = Date.now();
      const startedGeneration = binsAroundMemoGeneration;
      const targets = collectBinsPrefetchTargets(unique);
      if (targets.length === 0) return;
      const queries: SlicedAccountQuery[] = [];
      for (const target of targets) {
        const poolPk = new PublicKey(target.poolAddress);
        for (const window of target.windows) {
          queries.push({
            pubkey: deriveBinArrayPda(poolPk, window.arrayIndex),
            offset: window.offset,
            length: window.length,
            encoding: requestedSliceEncoding(window.length),
          });
        }
      }
      const bytesByQuery: Array<Uint8Array | null> = [];
      for (let offset = 0; offset < queries.length; offset += PREFETCH_BINS_BATCH_CHUNK_SIZE) {
        const chunkQueries = queries.slice(offset, offset + PREFETCH_BINS_BATCH_CHUNK_SIZE);
        const batch = yield* fetchPrefetchBytesChunk(chunkQueries);
        if (!batch.ok) return;
        bytesByQuery.push(...batch.bytes);
      }
      const candidates = decodeTargets(targets, bytesByQuery);
      if (candidates.length === 0) return;
      for (let offset = 0; offset < candidates.length; offset += PREFETCH_ACTIVE_SLICE_CHUNK_SIZE) {
        const chunk = candidates.slice(offset, offset + PREFETCH_ACTIVE_SLICE_CHUNK_SIZE);
        const pubkeys = chunk.map((candidate) => new PublicKey(candidate.target.poolAddress));
        const batch = yield* rpcCall((conn) =>
          conn.getMultipleAccountsInfo(pubkeys, {
            dataSlice: { ...LB_PAIR_ACTIVE_SLICE },
          }),
        ).pipe(
          Effect.map((infos): PrefetchSliceBatch => ({ ok: true, infos })),
          Effect.catch((err) => {
            if (isCircuitBreakerOpenError(err)) {
              logger.warn("Bins-around verify skipped — RPC circuits open", {
                pools: chunk.length,
                error: err instanceof Error ? err.message : String(err),
              });
              return Effect.succeed<PrefetchSliceBatch>({ ok: false, skipped: true });
            }
            logger.warn("Bins-around verify failed — discarding unverified prefetches", {
              pools: chunk.length,
              error: err instanceof Error ? err.message : String(err),
            });
            return Effect.succeed<PrefetchSliceBatch>({ ok: false, skipped: false });
          }),
        );
        if (!batch.ok) return;
        const verified = applyBinsPrefetchVerifyChunk(chunk, batch.ok ? batch.infos : null);
        for (const candidate of verified) {
          recordBinsAroundMemo(
            candidate.target.poolAddress,
            PREFETCH_BINS_HALF_RANGE,
            { activeBin: candidate.target.activeId, bins: candidate.bins },
            startedAt,
            startedGeneration,
          );
        }
      }
    }).pipe(
      Effect.catchCause((cause) =>
        Effect.sync(() => {
          logger.warn("Bins-around prefetch failed — per-pool reads unchanged", {
            error: String(cause),
          });
        }),
      ),
    );
  }

  /**
   * BR19b: warm the 6 B active-bin slice memo for the whole scan set with
   * one getMultipleAccounts call per ≤100 pools (instead of one
   * getAccountInfo per pool). Fail-open: batch errors/missing entries
   * fall back to individual readActiveSlice reads; neither can fail the
   * cycle. The prefetched entries use a longer expiry so every pool in
   * the sequential scan cycle is served by the batch.
   */
  function prefetchActiveSlices(poolAddresses: readonly string[]): Effect.Effect<void, never> {
    return Effect.gen(function* () {
      const unique = canonicalPoolAddresses(poolAddresses);
      if (unique.length === 0) return;
      // A fresh cycle prefetch is authoritative for this cycle's activeId:
      // drop the previous cycle's short-TTL price/slice memos first so a
      // stale active bin can never win if this prefetch is called within
      // the 3s memo window. The immutable bin-price cache is kept.
      for (const address of unique) {
        activeBinMemo.delete(address);
        activeSliceMemo.delete(address);
      }
      for (let offset = 0; offset < unique.length; offset += PREFETCH_ACTIVE_SLICE_CHUNK_SIZE) {
        const chunk = unique.slice(offset, offset + PREFETCH_ACTIVE_SLICE_CHUNK_SIZE);
        const pubkeys = chunk.map((address) => new PublicKey(address));
        const batch = yield* rpcCall((conn) =>
          conn.getMultipleAccountsInfo(pubkeys, {
            dataSlice: { ...LB_PAIR_ACTIVE_SLICE },
          }),
        ).pipe(
          Effect.map((infos): PrefetchSliceBatch => ({ ok: true, infos })),
          Effect.catch((err) => {
            if (isCircuitBreakerOpenError(err)) {
              logger.warn("Active-bin slice prefetch skipped — RPC circuits open", {
                pools: chunk.length,
                error: err instanceof Error ? err.message : String(err),
              });
              return Effect.succeed<PrefetchSliceBatch>({ ok: false, skipped: true });
            }
            logger.warn("Active-bin slice prefetch failed — falling back to per-pool reads", {
              pools: chunk.length,
              error: err instanceof Error ? err.message : String(err),
            });
            return Effect.succeed<PrefetchSliceBatch>({ ok: false, skipped: false });
          }),
        );
        if (!batch.ok && batch.skipped) return;
        const fallback = applyPrefetchedActiveSliceChunk(chunk, batch.ok ? batch.infos : null);
        for (const address of fallback) {
          yield* readActiveSlice(new PublicKey(address), {
            fresh: true,
            ttlMs: prefetchActiveSliceTtlMs,
          }).pipe(Effect.catch(() => Effect.succeed(null)));
        }
      }
      // Same cycle-top moment: batch-prefetch the ±20 bins windows around
      // the just-warmed active ids and record only verify-matching pools.
      // Fail-open: every failure above leaves the per-pool verified path
      // exactly as it was. Runs only when the active prefetch was not
      // circuit-skipped (that path returns early above).
      yield* prefetchBinsAroundSlices(unique);
    }).pipe(Effect.catch(() => Effect.void));
  }
  /**
   * Cache invalidation after a mutating transaction: the slices and memos all
   * describe accounts the mutation rewrote — EXCEPT binPriceCache. A DLMM
   * bin's priceU128 is immutable for a given (pool, binId) (BR19a: swaps
   * move amounts/supply, never the bin price), so clearing it only forced
   * needless active-slot refetches after every tx. Freshness is preserved
   * because activeId is still re-read (activeSliceMemo is cleared here);
   * only the immutable price survives.
   */
  registerCacheInvalidator(
    Effect.sync(() => {
      activeBinMemo.clear();
      activeSliceMemo.clear();
      binsAroundMemo.clear();
      binsAroundMemoGeneration += 1;
    }),
  );

  return {
    ACTIVE_BIN_MEMO_TTL_MS,
    activeBinMemo,
    memoizedActiveBin,
    memoizedBinsAround,
    prefetchActiveSlices,
    fetchSlicedAccountBatch,
    fetchPositionMarkSlices,
  };
}
