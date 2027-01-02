const ACTIVE_ENTRY_OPERATION_MAX_AGE_MS = 24 * 60 * 60 * 1000;
const SUBMITTED_ENTRY_OPERATION_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
import {
  PACKET_DATA_SIZE,
  PublicKey,
  Transaction,
  type AccountInfo,
  type Connection,
} from "@solana/web3.js";
import { TOKEN_PROGRAM_ID, TOKEN_2022_PROGRAM_ID } from "@solana/spl-token";
import * as Effect from "effect/Effect";
import { createLogger } from "../../logger.js";
import {
  effectGetOpenPositions,
  PositionCrawlCache,
  type OpenPosition,
} from "../../datapi-position-service.js";
import { AdapterError, underlyingErrorMessage } from "../../errors.js";
import { trimOldestCacheEntries } from "../types-and-constants.js";
import { SOL_MINT, USDC_MINT } from "../../constants.js";
import {
  SPL_MINT_DECIMALS_OFFSET,
  decodeMintDecimals,
  decodeSplTokenAccount,
} from "../../wallet-account-layout.js";
import {
  DLMM_PROGRAM_ID,
  POSITION_HEAD_SLICE,
  POSITION_TAIL_SLICE,
  decodePositionHead,
  decodePositionOwner,
  decodePositionTail,
  positionLbPairFilter,
  positionOwnerFilter,
  positionV2Filter,
} from "../../position-layout.js";
import {
  ATA_RECLAIM_SETTLEMENT_LANDING_GRACE_MS,
  DELTA_SNAPSHOT_RATE_LIMIT_BASE_DELAY_MS,
  DELTA_SNAPSHOT_RATE_LIMIT_MAX_DELAY_MS,
  DELTA_SNAPSHOT_RATE_LIMIT_MAX_RETRIES,
  FILL_VERIFY_MAX_READS,
  FILL_VERIFY_RETRY_DELAYS_MS,
  MINT_DECIMALS_BATCH_SIZE,
  RPC_REQUEST_TIMEOUT_MS,
  TOKEN_ACCOUNT_BASE64_CONFIG,
  TOKEN_ACCOUNT_HEADER_CONFIG,
  type MeteoraDlmmClient,
  type MeteoraDlmmPosition,
} from "../types-and-constants.js";
import {
  accumulateHoldingRow,
  classifyFilledAmounts,
  parseHoldingRow,
  type FilledAmounts,
  type FillVerdict,
} from "../entry-planning.js";
import {
  addWalletUsd,
  depositAtomicNormalizesToZero,
  priceWalletHolding,
  priceWalletSol,
  recordUnpricedWalletSnapshot,
} from "../withdrawal-settlement.js";
import { isRateLimitError } from "../../adapter-retry.js";
import { assertTransactionProgramsAllowed } from "../../tx-program-allowlist.js";
import {
  buildCloseAccountBatches,
  decodeReclaimTokenAccount,
  normalizeAtaReclaimBatchSize,
  selectReclaimableAtas,
  totalLamports,
  type ReclaimableAta,
  type WalletTokenAccountForReclaim,
} from "../../ata-rent-reclaim.js";
import type { AdapterApi, AtaRentReclaimOptions, AtaRentReclaimResult } from "../../services.js";

import type { AdapterRuntimeContext } from "./context.js";
import { KNOWN_MINT_DECIMALS, type PricesRuntime } from "./prices-and-metadata.js";
import { resolveMarkLegDecimals } from "./mark-decimals.js";
import { slicedBytes, type BinSlicesRuntime } from "./bin-slices.js";
import { fetchProgramAccountsWithContextOn } from "./program-accounts.js";

/**
 * Wallet balances/valuation, SPL holdings, on-chain position discovery and
 * reads, wallet-delta settlement snapshots, and ATA rent reclaim.
 *
 * Move-only extraction from `engine/adapter-service.ts` (Phase 4).
 */

const logger = createLogger("adapter-service");

/** BR17: local decode/validation failure that may degrade to parsed accounts. */
class WalletHoldingsDecodeError extends Error {
  override readonly name = "WalletHoldingsDecodeError";
}

// Known mint decimals (avoids network roundtrips for common SPL tokens).
// If a mint is missing here and the RPC doesn't expose decimals via the
// standard SPL Token program (or via Helius DAS getAsset), getTokenMeta
// fails with Effect.fail, so callers must handle the error. For
// non-Helius RPCs we use the SPL Token program (parsed account info),
// which returns decimals for any valid SPL mint.

export interface PositionHeadRow {
  readonly pubkey: PublicKey;
  readonly poolAddress: string;
  /** Decoded only on the ownerless (pool-wide) crawl; undefined otherwise. */
  readonly owner?: string | undefined;
}

export interface PositionHeadRead {
  readonly slot: number;
  readonly rows: ReadonlyArray<PositionHeadRow>;
}

export interface PositionSliceRow {
  readonly pubkey: string;
  readonly poolAddress: string;
  readonly owner: string | null;
  readonly lowerBinId: number | null;
  readonly upperBinId: number | null;
}

export interface DeltaMint {
  readonly mint: string;
  readonly decimals: number;
}

export interface WalletDeltaSnapshot {
  readonly held: ReadonlyMap<
    string,
    { readonly amountAtomic: bigint; readonly decimals: number }
  > | null;
  readonly nativeSol: bigint | null;
}

export interface FillVerification {
  readonly verdict: "filled" | "zero-fill" | "top-up-missing" | "unverified";
  readonly amounts: { readonly amountXAtomic: bigint; readonly amountYAtomic: bigint } | null;
  readonly position: MeteoraDlmmPosition | null;
}

export type PositionRead =
  | { readonly kind: "filled"; readonly position: MeteoraDlmmPosition }
  | { readonly kind: "missing" }
  | { readonly kind: "unreadable" };

export interface WalletAndPositionsRuntime extends Pick<
  AdapterApi,
  | "hasWallet"
  | "getWalletAddress"
  | "getWalletBalanceUsd"
  | "getWalletValuation"
  | "getWalletHoldings"
  | "getNativeSolBalance"
  | "getTokenBalance"
  | "getWalletPositionHeads"
  | "getPositions"
  | "getPositionValueUsd"
  | "getPositionTokenAmounts"
  | "getPositionAccountExists"
  | "getAllWalletPositions"
  | "listPoolPositions"
  | "getPositionDetail"
  | "getWalletPositionsFromDatapi"
  | "reclaimAtaRent"
> {
  readonly readTokenBalance: (mintAddress: string) => Effect.Effect<bigint, Error>;
  readonly readNativeSolBalance: (opts?: {
    readonly force?: boolean;
  }) => Effect.Effect<bigint, Error>;
  readonly getPositionCached: (
    dlmm: MeteoraDlmmClient,
    poolAddress: string,
    positionPubKey: string,
  ) => Effect.Effect<MeteoraDlmmPosition, Error>;
  readonly readWalletDeltaSnapshot: (
    mints: ReadonlyArray<DeltaMint>,
  ) => Effect.Effect<WalletDeltaSnapshot, never>;
  readonly entrySnapshotMints: (input: {
    readonly tokenXMint: string;
    readonly tokenYMint: string;
    readonly decimalsX: number;
    readonly decimalsY: number;
    readonly depositXAtomic: string;
    readonly depositYAtomic: string;
  }) => DeltaMint[];
  readonly exitSnapshotMints: (
    tokenXMint: string,
    tokenYMint: string,
    decimalsX: number,
    decimalsY: number,
  ) => DeltaMint[];
  readonly reapEmptyPosition: (
    dlmm: MeteoraDlmmClient,
    position: MeteoraDlmmPosition,
    positionPubKey: string,
  ) => Effect.Effect<string, Error>;
  readonly verifyFilledAmounts: (args: {
    readonly dlmm: MeteoraDlmmClient;
    readonly positionPubkey: PublicKey;
    readonly poolAddress: string;
    readonly preAmounts?: FilledAmounts | undefined;
    readonly topUp?: FilledAmounts | undefined;
  }) => Effect.Effect<FillVerification, never>;
}

export function createWalletAndPositions(
  ctx: AdapterRuntimeContext,
  prices: PricesRuntime,
  bins: BinSlicesRuntime,
): Effect.Effect<WalletAndPositionsRuntime, never> {
  const {
    config,
    db,
    wallet,
    rpcCall,
    sendRawTransaction,
    confirmSignatureOrFail,
    applyLegacyTransactionGuards,
    legacyTransactionWireSizeOrNull,
    invalidateBalanceCaches,
    getDlmm,
    getPoolImmutableMeta,
    registerCacheInvalidator,
  } = ctx;
  const { fetchTokenPrices, lastKnownWalletPrice, cachedTokenDecimals } = prices;
  const { fetchPositionMarkSlices } = bins;
  return Effect.gen(function* () {
    // ─── Sliced position discovery (BR3) ───────────────────────────────────
    // web3 returns account.data as a Buffer for base64+sliced reads at
    // runtime, but its typings widen it to ParsedAccountData; normalize
    // both shapes defensively (Buffer subarray vs [base64, "base64"]).
    // Wallet-wide position discovery is read by three paths in the same scan
    // cycle: reconcilePositions (getAllWalletPositions), per-pool external-close
    // reconcile (getWalletPositionHeads), and the ATA rent-reclaim exclusion
    // check (getAllWalletPositions). They used to pay 3 x getProgramAccounts +
    // 2 x position-tail getMultipleAccounts every cycle. Share one wallet-wide
    // snapshot for half the scan interval (capped at 4 min, invalidated
    // immediately on any mutating tx) so all three read the same chain state
    // and pay one discovery read per cycle. The TTL never crosses into a normal
    // next cycle even with a slow fetch, while covering the current cycle's
    // reconcile -> valuation -> post-cycle ATA-reclaim span at long cadences.
    const WALLET_POSITION_SNAPSHOT_CACHE_MAX_TTL_MS = 240_000;
    const WALLET_POSITION_SNAPSHOT_CACHE_MIN_TTL_MS = 2_000;
    function resolveWalletPositionSnapshotCacheTtlMs(): number {
      const scanIntervalMs = config.scanIntervalMs;
      const scan =
        scanIntervalMs !== undefined && Number.isFinite(scanIntervalMs) && scanIntervalMs > 0
          ? scanIntervalMs
          : 60_000;
      return Math.min(
        WALLET_POSITION_SNAPSHOT_CACHE_MAX_TTL_MS,
        Math.max(WALLET_POSITION_SNAPSHOT_CACHE_MIN_TTL_MS, Math.floor(scan * 0.5)),
      );
    }
    interface WalletPositionSnapshotCacheEntry {
      readonly walletAddress: string;
      readonly fetchedAt: number;
      readonly slot: number;
      readonly heads: ReadonlyArray<PositionHeadRow>;
      readonly slices: ReadonlyArray<PositionSliceRow>;
    }
    interface WalletPositionHeadsCacheEntry {
      readonly walletAddress: string;
      readonly fetchedAt: number;
      readonly slot: number;
      readonly heads: ReadonlyArray<PositionHeadRow>;
    }
    let walletPositionSnapshotCache: WalletPositionSnapshotCacheEntry | undefined;
    let walletPositionHeadsCache: WalletPositionHeadsCacheEntry | undefined;
    let walletPositionSnapshotGeneration = 0;

    function freshWalletPositionSnapshot(
      walletAddress: string,
    ): WalletPositionSnapshotCacheEntry | null {
      const entry = walletPositionSnapshotCache;
      if (entry === undefined || entry.walletAddress !== walletAddress) return null;
      if (Date.now() - entry.fetchedAt >= resolveWalletPositionSnapshotCacheTtlMs()) return null;
      return entry;
    }

    function freshWalletPositionHeads(walletAddress: string): PositionHeadRead | null {
      const snapshot = freshWalletPositionSnapshot(walletAddress);
      if (snapshot !== null) return { slot: snapshot.slot, rows: snapshot.heads };
      const entry = walletPositionHeadsCache;
      if (entry === undefined || entry.walletAddress !== walletAddress) return null;
      if (Date.now() - entry.fetchedAt >= resolveWalletPositionSnapshotCacheTtlMs()) return null;
      return { slot: entry.slot, rows: entry.heads };
    }

    /**
     * Identity-only reconcile reads use the head slice alone. Range reads
     * pair that contextual head with a tail read pinned to its slot on the
     * SAME RPC connection: head and tail fetched through separate `rpcCall`
     * rotations could land on different endpoints, and a lagging tail
     * endpoint rejected every `minContextSlot` with "Minimum context slot
     * has not been reached" (field noise + lost range sync 2026-12-14/15).
     * An unavailable or older tail preserves the identity with an unknown
     * range so it cannot be mistaken for an absent position or range 0-0.
     */
    function fetchPositionHeads(
      walletAddress: string | null,
      lbPairAddress?: string,
    ): Effect.Effect<PositionHeadRead, Error> {
      const cacheable = walletAddress !== null && lbPairAddress === undefined;
      if (walletAddress !== null && cacheable) {
        const cached = freshWalletPositionHeads(walletAddress);
        if (cached !== null) return Effect.succeed(cached);
      }
      const generation = walletPositionSnapshotGeneration;
      return rpcCall((conn) => fetchPositionHeadsOn(conn, walletAddress, lbPairAddress)).pipe(
        Effect.tap((read) =>
          Effect.sync(() => {
            if (!cacheable || walletAddress === null) return;
            if (generation !== walletPositionSnapshotGeneration) return;
            walletPositionHeadsCache = {
              walletAddress,
              fetchedAt: Date.now(),
              slot: read.slot,
              heads: read.rows,
            };
          }),
        ),
      );
    }

    async function fetchPositionHeadsOn(
      conn: Connection,
      walletAddress: string | null,
      lbPairAddress?: string,
    ): Promise<PositionHeadRead> {
      // Ownerless (null wallet) is the explorer's pool-wide crawl: no
      // owner memcmp, and a 72 B slice so `owner@40` decodes locally.
      const filters = [positionV2Filter()];
      if (walletAddress !== null) {
        filters.push(positionOwnerFilter(new PublicKey(walletAddress)));
      }
      if (lbPairAddress !== undefined) {
        filters.push(positionLbPairFilter(new PublicKey(lbPairAddress)));
      }
      const response = await fetchProgramAccountsWithContextOn(conn, {
        programId: DLMM_PROGRAM_ID,
        filters,
        dataSlice: walletAddress === null ? { offset: 0, length: 72 } : { ...POSITION_HEAD_SLICE },
      });
      const rows: PositionHeadRow[] = [];
      for (const head of response.rows) {
        // SAFETY: encoding:"base64" returns Buffer data at runtime
        // (verified live); slicedBytes also handles the [b64,enc] tuple.
        const bytes = slicedBytes(head.data as Buffer);
        const pool = decodePositionHead(bytes);
        if (pool !== null) {
          const owner = walletAddress === null ? decodePositionOwner(bytes) : null;
          rows.push({
            pubkey: new PublicKey(head.pubkey),
            poolAddress: pool.toBase58(),
            owner: owner?.toBase58(),
          });
        }
      }
      return { slot: response.slot, rows };
    }

    async function fetchPositionTailsOn(
      conn: Connection,
      slot: number,
      headRows: ReadonlyArray<PositionHeadRow>,
    ): Promise<Map<string, { lowerBinId: number; upperBinId: number }>> {
      const tails = new Map<string, { lowerBinId: number; upperBinId: number }>();
      for (let i = 0; i < headRows.length; i += 100) {
        const chunk = headRows.slice(i, i + 100);
        let response: Awaited<ReturnType<Connection["getMultipleAccountsInfoAndContext"]>> | null;
        try {
          response = await conn.getMultipleAccountsInfoAndContext(
            chunk.map((row) => row.pubkey),
            {
              dataSlice: { ...POSITION_TAIL_SLICE },
              minContextSlot: slot,
            },
          );
        } catch (err) {
          logger.warn("Position range tail unavailable; preserving identity without range", {
            headSlot: slot,
            err: String(err),
          });
          continue;
        }
        if (response.context.slot < slot) {
          logger.warn("Position range tail is older than its head; preserving unknown range", {
            headSlot: slot,
            tailSlot: response.context.slot,
          });
          continue;
        }
        response.value.forEach((info, idx) => {
          const row = chunk[idx];
          if (info === null || row === undefined || !info.owner.equals(DLMM_PROGRAM_ID)) return;
          // SAFETY: same base64+slice runtime shape as heads above.
          const decoded = decodePositionTail(slicedBytes(info.data as Buffer));
          if (decoded !== null) tails.set(row.pubkey.toBase58(), decoded);
        });
      }
      return tails;
    }

    interface PositionSlicesRead {
      readonly slot: number;
      readonly heads: ReadonlyArray<PositionHeadRow>;
      readonly slices: ReadonlyArray<PositionSliceRow>;
    }

    function fetchPositionSlices(
      walletAddress: string | null,
      lbPairAddress?: string,
    ): Effect.Effect<{ slot: number; rows: ReadonlyArray<PositionSliceRow> }, Error> {
      const cacheable = walletAddress !== null && lbPairAddress === undefined;
      if (walletAddress !== null && cacheable) {
        const cached = freshWalletPositionSnapshot(walletAddress);
        if (cached !== null) return Effect.succeed({ slot: cached.slot, rows: cached.slices });
      }
      const generation = walletPositionSnapshotGeneration;
      return rpcCall(async (conn): Promise<PositionSlicesRead> => {
        const { slot, rows: headRows } = await fetchPositionHeadsOn(
          conn,
          walletAddress,
          lbPairAddress,
        );
        const tails = await fetchPositionTailsOn(conn, slot, headRows);
        return {
          slot,
          heads: headRows,
          slices: headRows.map((row) => {
            const tail = tails.get(row.pubkey.toBase58());
            return {
              pubkey: row.pubkey.toBase58(),
              poolAddress: row.poolAddress,
              owner: row.owner ?? null,
              lowerBinId: tail?.lowerBinId ?? null,
              upperBinId: tail?.upperBinId ?? null,
            };
          }),
        };
      }).pipe(
        Effect.tap((read) =>
          Effect.sync(() => {
            if (!cacheable || walletAddress === null) return;
            if (generation !== walletPositionSnapshotGeneration) return;
            walletPositionSnapshotCache = {
              walletAddress,
              fetchedAt: Date.now(),
              slot: read.slot,
              heads: read.heads,
              slices: read.slices,
            };
            walletPositionHeadsCache = undefined;
          }),
        ),
        Effect.map((read) => ({ slot: read.slot, rows: read.slices })),
      );
    }
    const WALLET_BALANCE_CACHE_TTL_MS = 30_000;
    const tokenBalanceCache = new Map<string, { value: bigint; expiresAt: number }>();
    let nativeSolBalanceCache: { value: bigint; expiresAt: number } | undefined;
    // BR17: wallet holdings snapshot marker for snapshot-backed
    // readTokenBalance. Written only after a successful snapshot read whose
    // SPL enumeration succeeded (`holdingsKnown`), cleared on invalidation.
    let walletSnapshotMarker:
      | {
          readonly fetchedAt: number;
          readonly holdingsKnown: boolean;
          readonly held: ReadonlyMap<
            string,
            { readonly amountAtomic: bigint; readonly decimals: number }
          >;
        }
      | undefined;
    let walletSnapshotGeneration = 0;
    let warnedUnparsedWalletFallback = false;
    // Mint decimals are immutable; cache resolved decimals across snapshots
    // so the base64 token-account path never repeats mint reads.
    const walletMintDecimalsCache = new Map<string, number>();

    // Real position mark cache (getPositionValueUsd): short TTL so the
    // per-cycle value loop and the claim path share one position read.
    const POSITION_VALUE_CACHE_TTL_MS = 60_000;
    const positionValueCache = new Map<string, { value: number; fetchedAt: number }>();
    // BR5: one shared position-account read for the value/claim readers.
    // dlmm.getPosition costs ~40 KB wire (account + clock + covering bin
    // arrays); a claim pass previously paid it 4-5x for the same account
    // (harvest gate + claimFees + claimRewards + TA reads). 15 s TTL —
    // claim builders tolerate seconds-stale pending amounts (the on-chain
    // instruction claims actuals; cached data only picks bins). Exit and
    // rebalance paths deliberately bypass this cache (freshness-critical)
    // and every mutation clears it via invalidateBalanceCaches.
    const POSITION_DATA_CACHE_TTL_MS = 15_000;
    const positionDataCache = new Map<
      string,
      { position: MeteoraDlmmPosition; fetchedAt: number }
    >();
    // Generation guard (BR5 review): a read that STARTED before a mutation
    // must not resurrect pre-mutation data when it completes after the
    // invalidation cleared the cache. Bumped in invalidateBalanceCaches.
    let positionDataGeneration = 0;

    function readPositionTotals(
      dlmm: MeteoraDlmmClient,
      poolAddress: string,
      positionPubKey: string,
      slicedTotals: { readonly totalX: bigint; readonly totalY: bigint } | null,
      bypassCache: boolean,
    ): Effect.Effect<{ readonly totalXAmount: string; readonly totalYAmount: string }, Error> {
      if (slicedTotals !== null) {
        return Effect.succeed({
          totalXAmount: slicedTotals.totalX.toString(),
          totalYAmount: slicedTotals.totalY.toString(),
        });
      }
      const positionEffect = bypassCache
        ? Effect.tryPromise(() => dlmm.getPosition(new PublicKey(positionPubKey)))
        : getPositionCached(dlmm, poolAddress, positionPubKey);
      return Effect.map(positionEffect, (position) => ({
        totalXAmount: position.positionData.totalXAmount.toString(),
        totalYAmount: position.positionData.totalYAmount.toString(),
      }));
    }

    function getPositionCached(
      dlmm: MeteoraDlmmClient,
      poolAddress: string,
      positionPubKey: string,
    ): Effect.Effect<MeteoraDlmmPosition, Error> {
      const cacheKey = `${poolAddress}:${positionPubKey}`;
      const now = Date.now();
      // Opportunistic prune bounds the map by positions touched per TTL.
      for (const [key, entry] of positionDataCache) {
        if (now - entry.fetchedAt >= POSITION_DATA_CACHE_TTL_MS) {
          positionDataCache.delete(key);
        }
      }
      const cached = positionDataCache.get(cacheKey);
      if (cached !== undefined) return Effect.succeed(cached.position);
      return Effect.gen(function* () {
        const startedGeneration = positionDataGeneration;
        const position = yield* Effect.tryPromise(() =>
          dlmm.getPosition(new PublicKey(positionPubKey)),
        );
        if (positionDataGeneration === startedGeneration) {
          positionDataCache.set(cacheKey, { position, fetchedAt: Date.now() });
          trimOldestCacheEntries(positionDataCache, 5000);
        }
        return position;
      });
    }
    const datapiPositionCache = new PositionCrawlCache(90_000);
    function freshSnapshotTokenBalance(mintAddress: string): bigint | undefined {
      const snapshot = walletSnapshotMarker;
      if (snapshot === undefined || !snapshot.holdingsKnown) return undefined;
      if (Date.now() - snapshot.fetchedAt >= WALLET_BALANCE_CACHE_TTL_MS) return undefined;
      return snapshot.held.get(mintAddress)?.amountAtomic ?? 0n;
    }

    /**
     * Fresh point-in-time SPL balance for one mint across BOTH token
     * programs. Deliberately bypasses the snapshot/balance caches: mutation
     * accounting needs the chain value at this exact instant (a stale
     * pre-tx value served again post-tx measures an exact-zero delta).
     */
    function readTokenBalanceOnChain(
      mint: PublicKey,
      deltaRetry = false,
    ): Effect.Effect<bigint, Error> {
      // oxlint-disable-next-line complexity -- mint-filtered fast path + per-program fallback.
      return Effect.gen(function* () {
        const activeWallet = wallet;
        if (!activeWallet) return 0n;
        const rpcOpts = deltaRetry
          ? { allowRateLimitedEndpoints: true, skipBackoffRetry: true }
          : undefined;
        // BR5: unparsed read + local unpack (165 B/account on the wire vs
        // ~0.5 KB parsed JSON). Amount-only consumer — no decimals needed.
        // One mint-filtered read resolves the mint's owning program on the
        // node and returns only that mint's accounts (~0.3 KB instead of two
        // program-wide scans of every wallet ATA). Accounts are deduped by
        // pubkey and owner-checked so a misbehaving RPC cannot double-count.
        const single = yield* Effect.result(
          rpcCall(
            (conn) =>
              conn.getTokenAccountsByOwner(
                activeWallet.publicKey,
                { mint },
                TOKEN_ACCOUNT_HEADER_CONFIG,
              ),
            rpcOpts,
          ),
        );
        if (single._tag === "Success") {
          const seen = new Set<string>();
          let total = 0n;
          for (const account of single.success.value) {
            const key = account.pubkey.toBase58();
            if (seen.has(key)) continue;
            seen.add(key);
            const owner = account.account.owner;
            if (!owner.equals(TOKEN_PROGRAM_ID) && !owner.equals(TOKEN_2022_PROGRAM_ID)) {
              continue;
            }
            const decoded = decodeSplTokenAccount(account.pubkey, account.account, owner);
            if (decoded !== null && decoded.mint.equals(mint)) total += decoded.amount;
          }
          return total;
        }
        // Fall back to the per-program scans when the filtered read errors
        // (an RPC that rejects mint filters or reports the mint missing).
        let total = 0n;
        for (const programId of [TOKEN_PROGRAM_ID, TOKEN_2022_PROGRAM_ID]) {
          const accounts = yield* rpcCall(
            (conn) =>
              conn.getTokenAccountsByOwner(
                activeWallet.publicKey,
                { programId },
                TOKEN_ACCOUNT_HEADER_CONFIG,
              ),
            rpcOpts,
          );
          for (const account of accounts.value) {
            if (!account.account.owner.equals(programId)) continue;
            const decoded = decodeSplTokenAccount(
              account.pubkey,
              account.account,
              account.account.owner,
            );
            if (decoded !== null && decoded.mint.equals(mint)) total += decoded.amount;
          }
        }
        return total;
      });
    }

    function readTokenBalance(mintAddress: string): Effect.Effect<bigint, Error> {
      return Effect.gen(function* () {
        if (!wallet) return 0n;
        // Validate the mint before the snapshot shortcut: an absent mint in
        // a fresh snapshot is a real zero balance only for a valid pubkey;
        // malformed strings must still fail like the RPC path did.
        const mint = new PublicKey(mintAddress);
        // BR17: a fresh, complete wallet holdings snapshot already contains
        // every positive SPL balance across both token programs (and an
        // absent mint means a zero balance), so serve it with zero RPCs.
        const fromSnapshot = freshSnapshotTokenBalance(mintAddress);
        if (fromSnapshot !== undefined) return fromSnapshot;
        const cached = tokenBalanceCache.get(mintAddress);
        if (cached && cached.expiresAt > Date.now()) return cached.value;
        const total = yield* readTokenBalanceOnChain(mint);
        tokenBalanceCache.set(mintAddress, {
          value: total,
          expiresAt: Date.now() + WALLET_BALANCE_CACHE_TTL_MS,
        });
        trimOldestCacheEntries(tokenBalanceCache, 5000);
        return total;
      });
    }

    function readNativeSolBalance(opts?: {
      readonly force?: boolean;
      readonly deltaRetry?: boolean;
    }): Effect.Effect<bigint, Error> {
      return Effect.gen(function* () {
        if (!wallet) return 0n;
        if (!opts?.force && nativeSolBalanceCache && nativeSolBalanceCache.expiresAt > Date.now()) {
          return nativeSolBalanceCache.value;
        }
        const rpcOpts =
          opts?.deltaRetry === true
            ? { allowRateLimitedEndpoints: true, skipBackoffRetry: true }
            : undefined;
        const value = BigInt(yield* rpcCall((conn) => conn.getBalance(wallet.publicKey), rpcOpts));
        nativeSolBalanceCache = {
          value,
          expiresAt: Date.now() + WALLET_BALANCE_CACHE_TTL_MS,
        };
        return value;
      });
    }

    function cachedMintDecimals(mint: string): number | undefined {
      const known = KNOWN_MINT_DECIMALS.get(mint);
      if (known !== undefined) return known.decimals;
      const walletCached = walletMintDecimalsCache.get(mint);
      if (walletCached !== undefined) return walletCached;
      const metaDecimals = cachedTokenDecimals(mint);
      if (
        metaDecimals !== undefined &&
        Number.isInteger(metaDecimals) &&
        metaDecimals >= 0 &&
        metaDecimals <= 255
      ) {
        return metaDecimals;
      }
      return undefined;
    }

    /** Legacy parsed all-accounts reader: fallback only when base64 decode fails. */
    function readWalletHoldingsParsed(): Effect.Effect<
      Map<string, { amountAtomic: bigint; decimals: number }>,
      Error
    > {
      return Effect.gen(function* () {
        const held = new Map<string, { amountAtomic: bigint; decimals: number }>();
        const activeWallet = wallet;
        if (!activeWallet) return held;
        for (const programId of [TOKEN_PROGRAM_ID, TOKEN_2022_PROGRAM_ID]) {
          const accounts = yield* rpcCall((conn) =>
            conn.getParsedTokenAccountsByOwner(activeWallet.publicKey, { programId }),
          );
          for (const account of accounts.value) {
            const row = parseHoldingRow(account.account.data);
            if (row === null) continue;
            accumulateHoldingRow(held, row);
          }
        }
        return held;
      });
    }

    interface RawWalletHolding {
      readonly mint: string;
      readonly amountAtomic: bigint;
    }

    function decodeRawWalletHoldings(
      accounts: ReadonlyArray<{
        readonly pubkey: PublicKey;
        readonly account: AccountInfo<Buffer>;
      }>,
      programId: PublicKey,
    ): RawWalletHolding[] | null {
      const rows: RawWalletHolding[] = [];
      for (const account of accounts) {
        const decoded = decodeSplTokenAccount(account.pubkey, account.account, programId);
        if (decoded === null) return null;
        if (decoded.amount <= 0n) continue; // skip empty / rent-only ATAs
        rows.push({ mint: decoded.mint.toBase58(), amountAtomic: decoded.amount });
      }
      return rows;
    }

    function readMintDecimalsFromInfo(info: AccountInfo<Buffer> | null | undefined): number | null {
      if (info === null || info === undefined) return null;
      if (!info.owner.equals(TOKEN_PROGRAM_ID) && !info.owner.equals(TOKEN_2022_PROGRAM_ID)) {
        return null;
      }
      return decodeMintDecimals(info.data);
    }

    function resolveMissingMintDecimals(
      rawRows: ReadonlyArray<RawWalletHolding>,
    ): Effect.Effect<void, Error> {
      return Effect.gen(function* () {
        const missingMints = [
          ...new Set(
            rawRows.map((row) => row.mint).filter((mint) => cachedMintDecimals(mint) === undefined),
          ),
        ];
        if (missingMints.length === 0) return;
        for (let start = 0; start < missingMints.length; start += MINT_DECIMALS_BATCH_SIZE) {
          const chunk = missingMints.slice(start, start + MINT_DECIMALS_BATCH_SIZE);
          const infos = yield* rpcCall((conn) =>
            conn.getMultipleAccountsInfo(
              chunk.map((mint) => new PublicKey(mint)),
              { dataSlice: { offset: SPL_MINT_DECIMALS_OFFSET, length: 1 } },
            ),
          );
          if (infos.length !== chunk.length) {
            return yield* Effect.fail(
              new WalletHoldingsDecodeError(
                `Mint decimals batch returned ${infos.length} accounts for ${chunk.length} mints`,
              ),
            );
          }
          for (let index = 0; index < chunk.length; index += 1) {
            const mint = chunk[index]!;
            const decimals = readMintDecimalsFromInfo(infos[index]);
            if (decimals === null) {
              return yield* Effect.fail(
                new WalletHoldingsDecodeError(`Mint decimals unavailable for ${mint}`),
              );
            }
            walletMintDecimalsCache.set(mint, decimals);
            trimOldestCacheEntries(walletMintDecimalsCache, 5000);
          }
        }
      });
    }

    /**
     * BR17: unparsed base64 all-accounts reader + local SPL layout decode.
     * Decimals are immutable so known/cached mints pay zero extra calls; any
     * missing mint decimals are resolved in one batched `getMultipleAccounts`
     * dataSlice (byte 44) read. Fails (triggering parsed fallback) on any
     * malformed account, wrong program owner, uninitialized state, or
     * unreadable mint decimals so malformed data can never corrupt balances.
     */
    function readWalletHoldingsUnparsed(): Effect.Effect<
      Map<string, { amountAtomic: bigint; decimals: number }>,
      Error
    > {
      return Effect.gen(function* () {
        const held = new Map<string, { amountAtomic: bigint; decimals: number }>();
        const activeWallet = wallet;
        if (!activeWallet) return held;
        const rawRows: RawWalletHolding[] = [];
        for (const programId of [TOKEN_PROGRAM_ID, TOKEN_2022_PROGRAM_ID]) {
          const accounts = yield* rpcCall((conn) =>
            conn.getTokenAccountsByOwner(
              activeWallet.publicKey,
              { programId },
              TOKEN_ACCOUNT_HEADER_CONFIG,
            ),
          );
          const rows = decodeRawWalletHoldings(accounts.value, programId);
          if (rows === null) {
            return yield* Effect.fail(
              new WalletHoldingsDecodeError(
                `Malformed SPL token accounts for program ${programId.toBase58()}`,
              ),
            );
          }
          rawRows.push(...rows);
        }
        if (rawRows.length === 0) return held;
        yield* resolveMissingMintDecimals(rawRows);

        for (const row of rawRows) {
          const decimals = cachedMintDecimals(row.mint);
          if (decimals === undefined) {
            return yield* Effect.fail(
              new WalletHoldingsDecodeError(
                `Unresolved mint decimals for wallet holding ${row.mint}`,
              ),
            );
          }
          accumulateHoldingRow(held, {
            mint: row.mint,
            amountAtomic: row.amountAtomic,
            decimals,
          });
        }
        return held;
      });
    }

    /**
     * Raw per-mint SPL holdings across Token Program + Token-2022, WITHOUT
     * USD pricing. Two unfiltered reads capture all ATAs (pool residues,
     * reward mints, wSOL); amounts accumulate per mint. Used by
     * readWalletSnapshot (which adds pricing) and by the exit path's
     * before/after withdrawal-delta measurement (issue #205 — the delta only
     * needs amounts, and pricing must not delay broadcasting an exit).
     *
     * BR17: base64 responses decoded locally; decoded-failure degrades to the
     * legacy parsed reader so semantics/error surfaces stay unchanged.
     */
    function readWalletHoldingsRaw(): Effect.Effect<
      ReadonlyMap<string, { readonly amountAtomic: bigint; readonly decimals: number }>,
      Error
    > {
      return readWalletHoldingsUnparsed().pipe(
        Effect.catch((err) => {
          if (!(err instanceof WalletHoldingsDecodeError)) {
            return Effect.fail(err);
          }
          if (!warnedUnparsedWalletFallback) {
            warnedUnparsedWalletFallback = true;
            logger.warn(
              "Unparsed wallet holdings decode failed — falling back to parsed token accounts",
              { error: underlyingErrorMessage(err) },
            );
          }
          return readWalletHoldingsParsed();
        }),
      );
    }

    /**
     * One chain reconciliation of the wallet: the aggregate USD balance AND
     * the per-mint SPL holdings it is computed from. Both are served from the
     * SAME cached snapshot (same TTL, same invalidation after every mutating
     * tx), so a balance read and a holdings read can never disagree, and a
     * holdings read never triggers an extra RPC round. Paper mode / walletless
     * live returns 0 + an empty map. A failed read FAILS the Effect (mirroring
     * the balance semantics); consumers of getWalletHoldings degrade
     * fail-open (treat it as "no idle capital" for the cycle). Never return a
     * native-SOL-only snapshot when SPL enumeration fails — the caller needs
     * the error so stale wallet valuation is reused instead of fabricating a
     * portfolio collapse.
     */
    function liveSolPriceFromSnapshotPrices(prices: Record<string, number>): number | null {
      const price = prices[SOL_MINT];
      return price !== undefined && Number.isFinite(price) && price > 0 ? price : null;
    }

    function readWalletSnapshot(): Effect.Effect<
      {
        totalUsd: number;
        held: ReadonlyMap<string, { readonly amountAtomic: bigint; readonly decimals: number }>;
        solPriceUsd: number | null;
        walletSolUsd: number | null;
        walletUsdcUsd: number | null;
        walletTokenUsd: number | null;
      },
      Error
    > {
      return Effect.gen(function* () {
        if (!wallet) {
          recordUnpricedWalletSnapshot(new Set());
          return {
            totalUsd: 0,
            held: new Map<string, { readonly amountAtomic: bigint; readonly decimals: number }>(),
            solPriceUsd: null,
            walletSolUsd: null,
            walletUsdcUsd: null,
            walletTokenUsd: null,
          };
        }
        const startedGeneration = walletSnapshotGeneration;

        // Native SOL lamports — the system account, read separately from any
        // wrapped-SOL (wSOL) token accounts below. The two live in distinct
        // storage, so they never double-count.
        const lamports = Number(yield* readNativeSolBalance());

        // Reconcile EVERY SPL token account the wallet holds, across both the
        // legacy Token Program and Token-2022 (see readWalletHoldingsRaw).
        // Failure MUST propagate: a native-SOL-only "balance" would silently
        // under-report the portfolio, fabricate huge daily drawdowns, and trip
        // safety pauses. The cycle already reuses its last measured wallet
        // value when this read fails and keeps unmeasured wallets out of
        // drawdown/sizing decisions; never cache or return a partial total.
        const held = yield* readWalletHoldingsRaw();
        const holdingsKnown = true;

        // Price every discovered mint plus native SOL in ONE batched call.
        // useFallback: false — an unresolvable price becomes 0 below (never a
        // hardcoded fallback), so the valuation can skip it fail-closed.
        const allMints = [...new Set([...held.keys(), SOL_MINT])];
        const priceProvenance = new Map<string, string>();
        const prices = yield* fetchTokenPrices(allMints, {
          useFallback: false,
          provenanceOut: priceProvenance,
        });
        // Coherent SOL-equity denominator: capture the live SOL price from
        // this snapshot's price batch BEFORE the 1h last-known rescue below
        // (the rescue is valid for wallet USD marks but must never feed SOL
        // conversion — a stale denominator would fabricate SOL drawdown).
        const liveSolPriceUsd = liveSolPriceFromSnapshotPrices(prices);
        // Transient price-provider miss rescue: a mint this adapter saw
        // with a live finite price within the last hour keeps that last
        // observed price rather than collapsing to $0 for the snapshot (a
        // one-cycle provider outage must not fabricate a drawdown). Never-
        // priced mints and prices older than the grace window stay excluded.
        const valuationNow = Date.now();
        for (const mint of allMints) {
          const livePrice = prices[mint];
          if (livePrice !== undefined && Number.isFinite(livePrice) && livePrice > 0) continue;
          const fallbackPrice = lastKnownWalletPrice(mint, valuationNow);
          if (fallbackPrice === undefined) continue;
          prices[mint] = fallbackPrice;
          priceProvenance.set(mint, "last-known");
        }

        // FAIL-CLOSED valuation: there is deliberately NO hardcoded fallback
        // price here. The old path valued unresolved SOL at a hardcoded $165,
        // which is how a SOL-heavy wallet over-reported by ~$27. A token with
        // no finite USD valuation (including any whose last-known price is
        // older than the grace window) is skipped: shrinking the measured
        // portfolio only pauses new entries — EXITs stay free, so capital is
        // protected, and sizing keeps its own min floor.
        let totalUsd = 0;
        // F6 diagnostic split of the same snapshot into SOL / USDC / other
        // tokens. Purely additive: `totalUsd` remains the single valuation
        // every decision path reads.
        const walletSolUsdTotal = { value: 0 };
        const walletUsdcUsdTotal = { value: 0 };
        const walletTokenUsdTotal = { value: 0 };
        const addToWalletBreakdown = (mint: string, amountUsd: number | null): void => {
          if (amountUsd === null || !Number.isFinite(amountUsd)) return;
          if (mint === SOL_MINT) walletSolUsdTotal.value += amountUsd;
          else if (mint === USDC_MINT) walletUsdcUsdTotal.value += amountUsd;
          else walletTokenUsdTotal.value += amountUsd;
        };
        const unpricedWalletMints = new Set<string>();
        const solAmountAtomic = BigInt(lamports);
        const solUsd = priceWalletSol(
          lamports,
          prices[SOL_MINT],
          priceProvenance.get(SOL_MINT),
          unpricedWalletMints,
        );
        addToWalletBreakdown(SOL_MINT, solUsd);
        totalUsd = addWalletUsd(
          totalUsd,
          solUsd,
          SOL_MINT,
          solAmountAtomic,
          9,
          priceProvenance.get(SOL_MINT),
          unpricedWalletMints,
        );

        for (const [mint, balance] of held) {
          const amountUsd = priceWalletHolding(
            mint,
            balance,
            prices[mint],
            priceProvenance.get(mint),
            unpricedWalletMints,
          );
          addToWalletBreakdown(mint, amountUsd);
          totalUsd = addWalletUsd(
            totalUsd,
            amountUsd,
            mint,
            balance.amountAtomic,
            balance.decimals,
            priceProvenance.get(mint),
            unpricedWalletMints,
          );
        }

        recordUnpricedWalletSnapshot(unpricedWalletMints);
        if (startedGeneration === walletSnapshotGeneration) {
          walletSnapshotMarker = { fetchedAt: Date.now(), holdingsKnown, held };
        }
        return {
          totalUsd,
          held,
          solPriceUsd: liveSolPriceUsd,
          walletSolUsd: walletSolUsdTotal.value,
          walletUsdcUsd: walletUsdcUsdTotal.value,
          walletTokenUsd: walletTokenUsdTotal.value,
        };
      });
    }

    const [cachedWalletSnapshot, invalidateWalletSnapshot] = yield* Effect.cachedInvalidateWithTTL(
      readWalletSnapshot(),
      WALLET_BALANCE_CACHE_TTL_MS,
    );
    const cachedWalletBalance = Effect.map(cachedWalletSnapshot, (snapshot) => snapshot.totalUsd);
    const cachedWalletValuation = Effect.map(cachedWalletSnapshot, (snapshot) => ({
      walletBalanceUsd: snapshot.totalUsd,
      solPriceUsd: snapshot.solPriceUsd,
      walletSolUsd: snapshot.walletSolUsd,
      walletUsdcUsd: snapshot.walletUsdcUsd,
      walletTokenUsd: snapshot.walletTokenUsd,
    }));
    const cachedWalletHoldings = Effect.map(cachedWalletSnapshot, (snapshot) => snapshot.held);
    function reapEmptyPosition(
      dlmm: MeteoraDlmmClient,
      position: MeteoraDlmmPosition,
      positionPubkeyStr: string,
    ) {
      return Effect.gen(function* () {
        const owner = wallet!.publicKey;
        const closeTx = yield* Effect.tryPromise(() =>
          dlmm.closePositionIfEmpty({ owner, position }),
        ).pipe(Effect.catch(() => Effect.succeed(null)));
        if (closeTx === null) return "empty-reap";
        try {
          const { blockhash, lastValidBlockHeight } = yield* rpcCall((conn) =>
            conn.getLatestBlockhash(),
          );
          closeTx.feePayer = owner;
          closeTx.recentBlockhash = blockhash;
          yield* Effect.tryPromise({
            try: () => applyLegacyTransactionGuards(closeTx, true, true),
            catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
          });
          assertTransactionProgramsAllowed(closeTx, { context: "reclaim" });
          closeTx.sign(wallet!);
          const signature = yield* sendRawTransaction(closeTx.serialize(), {
            skipPreflight: false,
            preflightCommitment: "confirmed",
          });
          yield* confirmSignatureOrFail(signature, lastValidBlockHeight);
          return signature;
        } catch (err) {
          // Rent reclaim is best-effort: the ledger reap must proceed
          // regardless. A failed close leaves the empty account on-chain
          // (rent-locked but inert); it carries no value, so subsequent
          // passes keep reaping without booking anything.
          logger.warn(
            `[exit] empty position ${positionPubkeyStr} — ledger reaped, account close failed: ${String(err)}`,
          );
          return "empty-reap";
        }
      });
    }

    interface FillVerification {
      readonly verdict: FillVerdict;
      readonly position: MeteoraDlmmPosition | null;
      readonly amounts: FilledAmounts | null;
    }

    type PositionRead =
      | {
          readonly position: MeteoraDlmmPosition;
          readonly amounts: FilledAmounts;
        }
      | { readonly error: string };

    function readPositionOnce(
      dlmm: MeteoraDlmmClient,
      positionPubkey: PublicKey,
    ): Effect.Effect<PositionRead, never> {
      return Effect.tryPromise(() => dlmm.getPosition(positionPubkey)).pipe(
        Effect.map((position) => ({
          position,
          amounts: {
            amountXAtomic: BigInt(position.positionData.totalXAmount.toString()),
            amountYAtomic: BigInt(position.positionData.totalYAmount.toString()),
          },
        })),
        Effect.catch((err) =>
          Effect.succeed({
            error: err instanceof Error ? err.message : String(err),
          }),
        ),
        Effect.timeoutOrElse({
          duration: RPC_REQUEST_TIMEOUT_MS,
          orElse: () => Effect.succeed({ error: "position read timeout" }),
        }),
      );
    }

    /**
     * Fresh-read fill proof after a confirmed entry/rebalance. A "filled"
     * verdict returns on the first good read; zero-fill / top-up-missing
     * verdicts repeat across the bounded attempts; reads that never succeed
     * return "unverified" and the caller proceeds fail-open with a warn.
     *
     * Attempts are spaced with backoff (field incident 2026-12-15): three
     * back-to-back reads inside ~100ms all hit the same post-confirm RPC
     * visibility lag, returned null, and booked a phantom 0/0 position
     * fail-open. Spacing the reads lets the freshly created account become
     * readable so zero-fill is proven and reaped immediately instead.
     */
    function verifyFilledAmounts(args: {
      readonly dlmm: MeteoraDlmmClient;
      readonly positionPubkey: PublicKey;
      readonly poolAddress: string;
      readonly preAmounts?: FilledAmounts | undefined;
      readonly topUp?: FilledAmounts | undefined;
    }): Effect.Effect<FillVerification, never> {
      return Effect.gen(function* () {
        let last: FillVerification = { verdict: "unverified", position: null, amounts: null };
        let lastError: string | null = null;
        for (let attempt = 0; attempt < FILL_VERIFY_MAX_READS; attempt += 1) {
          const read = yield* readPositionOnce(args.dlmm, args.positionPubkey);
          if ("error" in read) {
            lastError = read.error;
          } else {
            const verdict = classifyFilledAmounts({
              actual: read.amounts,
              preAmounts: args.preAmounts,
              topUp: args.topUp,
            });
            last = { verdict, position: read.position, amounts: read.amounts };
            if (verdict === "filled") return last;
          }
          const delayMs = FILL_VERIFY_RETRY_DELAYS_MS[attempt];
          if (delayMs !== undefined && attempt < FILL_VERIFY_MAX_READS - 1) {
            yield* Effect.sleep(delayMs);
          }
        }
        if (last.verdict === "unverified") {
          logger.warn(
            "[fill-verify] post-mutation position read unverified after retries — proceeding fail-open",
            {
              pool: args.poolAddress,
              position: args.positionPubkey.toBase58(),
              attempts: FILL_VERIFY_MAX_READS,
              lastError: lastError ?? "unknown",
            },
          );
        }
        return last;
      });
    }

    /**
     * Mints needed to measure one mutation's wallet delta. Native SOL is
     * always read (rent/fee); an SPL leg with a zero deposit cannot spend
     * that mint so the entry path does not touch its holdings.
     */
    function entrySnapshotMints(input: {
      readonly tokenXMint: string;
      readonly tokenYMint: string;
      readonly decimalsX: number;
      readonly decimalsY: number;
      readonly depositXAtomic: string;
      readonly depositYAtomic: string;
    }): DeltaMint[] {
      const mints: DeltaMint[] = [];
      if (input.tokenXMint !== SOL_MINT && !depositAtomicNormalizesToZero(input.depositXAtomic)) {
        mints.push({ mint: input.tokenXMint, decimals: input.decimalsX });
      }
      if (input.tokenYMint !== SOL_MINT && !depositAtomicNormalizesToZero(input.depositYAtomic)) {
        mints.push({ mint: input.tokenYMint, decimals: input.decimalsY });
      }
      return mints;
    }

    function exitSnapshotMints(
      tokenXMint: string,
      tokenYMint: string,
      decimalsX: number,
      decimalsY: number,
    ): DeltaMint[] {
      const mints: DeltaMint[] = [];
      if (tokenXMint !== SOL_MINT) mints.push({ mint: tokenXMint, decimals: decimalsX });
      if (tokenYMint !== SOL_MINT && tokenYMint !== tokenXMint) {
        mints.push({ mint: tokenYMint, decimals: decimalsY });
      }
      return mints;
    }

    /**
     * Bounded extra retry for post-close wallet-delta reads when a burst of
     * 429s outlasts the single inner RPC retry. Deliberately retries ONLY
     * rate-limit errors (not generic timeouts/transport failures): a dead
     * endpoint must fail open once without burning the circuit breaker.
     */
    function retryDeltaReadOnRateLimit<T>(
      effect: Effect.Effect<T, Error>,
    ): Effect.Effect<T, Error> {
      const attempt = (attemptNumber: number): Effect.Effect<T, Error> =>
        effect.pipe(
          Effect.catch((err) => {
            if (attemptNumber >= DELTA_SNAPSHOT_RATE_LIMIT_MAX_RETRIES || !isRateLimitError(err)) {
              return Effect.fail(err);
            }
            const delay = Math.min(
              DELTA_SNAPSHOT_RATE_LIMIT_MAX_DELAY_MS,
              DELTA_SNAPSHOT_RATE_LIMIT_BASE_DELAY_MS * 2 ** attemptNumber,
            );
            return Effect.sleep(delay).pipe(
              Effect.andThen(Effect.suspend(() => attempt(attemptNumber + 1))),
            );
          }),
        );
      return Effect.suspend(() => attempt(0));
    }

    /**
     * Fresh wallet delta snapshot for entry/exit accounting: ONLY the
     * relevant non-SOL pool mints (both token programs) + a FORCED native
     * SOL read. Each branch has its own deadline and failure fallback so a
     * slow SPL/mint read can never null out a native-SOL delta (and vice
     * versa). It never serves the cached wallet snapshot, balance caches,
     * or the degraded SOL-only holdings map — a pre-tx cache value served
     * post-tx would measure an exact-zero delta (field FAUCAT/SOL) and new
     * mint decimals / full-holdings failures previously timed out inside
     * the old 2s pre-close wrapper, nulling single-sided-Y entry overhead.
     */
    function readWalletDeltaSnapshot(
      mints: ReadonlyArray<DeltaMint>,
    ): Effect.Effect<WalletDeltaSnapshot, never> {
      const uniqueMints = mints.filter(
        (entry, index) => mints.findIndex((other) => other.mint === entry.mint) === index,
      );
      const nativeSolEffect = retryDeltaReadOnRateLimit(
        readNativeSolBalance({ force: true, deltaRetry: true }),
      ).pipe(
        Effect.map((value): bigint | null => value),
        Effect.catch(() => Effect.succeed(null)),
        Effect.timeoutOrElse({
          duration: 20_000,
          orElse: () => Effect.succeed(null),
        }),
      );
      const heldEffect: Effect.Effect<
        ReadonlyMap<string, { readonly amountAtomic: bigint; readonly decimals: number }> | null,
        never
      > =
        uniqueMints.length === 0
          ? Effect.succeed(
              new Map<string, { readonly amountAtomic: bigint; readonly decimals: number }>(),
            )
          : Effect.all(
              uniqueMints.map((entry) =>
                retryDeltaReadOnRateLimit(
                  readTokenBalanceOnChain(new PublicKey(entry.mint), true),
                ).pipe(
                  Effect.map(
                    (amountAtomic) =>
                      [entry.mint, { amountAtomic, decimals: entry.decimals }] as const,
                  ),
                ),
              ),
              { concurrency: "unbounded" },
            ).pipe(
              Effect.map(
                (entries) =>
                  new Map<string, { readonly amountAtomic: bigint; readonly decimals: number }>(
                    entries,
                  ),
              ),
              Effect.catch(() => Effect.succeed(null)),
              Effect.timeoutOrElse({
                duration: 20_000,
                orElse: () => Effect.succeed(null),
              }),
            );
      return Effect.all(
        { held: heldEffect, nativeSol: nativeSolEffect },
        { concurrency: "unbounded" },
      );
    }

    // Empty-ATA rent reclaim runs once per scan cycle, but the wallet's token
    // account set changes only on transactions. Cache the enumerated accounts
    // across multiple scan cycles (invalidated on every mutating tx, and each
    // selected ATA is still re-checked on-chain before any close transaction)
    // so two getTokenAccountsByOwner calls are not paid every cycle for an
    // unchanged wallet.
    const ATA_RECLAIM_WALLET_ACCOUNTS_CACHE_TTL_MS = Math.max(
      30 * 60_000,
      config.scanIntervalMs ?? 600_000,
    );
    let ataReclaimWalletAccountsCache:
      | {
          readonly walletAddress: string;
          readonly fetchedAt: number;
          readonly accounts: ReadonlyArray<WalletTokenAccountForReclaim>;
        }
      | undefined;
    let ataReclaimWalletAccountsGeneration = 0;

    function readAtaReclaimWalletAccounts(
      walletPubkey: PublicKey,
    ): Effect.Effect<ReadonlyArray<WalletTokenAccountForReclaim>, Error> {
      return Effect.gen(function* () {
        const walletAddress = walletPubkey.toBase58();
        const cached = ataReclaimWalletAccountsCache;
        if (
          cached !== undefined &&
          cached.walletAddress === walletAddress &&
          Date.now() - cached.fetchedAt < ATA_RECLAIM_WALLET_ACCOUNTS_CACHE_TTL_MS
        ) {
          return cached.accounts;
        }
        const generation = ataReclaimWalletAccountsGeneration;
        const byAddress = new Map<string, WalletTokenAccountForReclaim>();
        for (const programId of [TOKEN_PROGRAM_ID, TOKEN_2022_PROGRAM_ID]) {
          const response = yield* rpcCall((conn) =>
            conn.getTokenAccountsByOwner(walletPubkey, { programId }, TOKEN_ACCOUNT_BASE64_CONFIG),
          );
          for (const entry of response.value) {
            if (!entry.account.owner.equals(programId)) continue;
            const decoded = decodeReclaimTokenAccount({
              pubkey: entry.pubkey,
              account: entry.account,
              expectedProgramId: programId,
            });
            if (decoded !== null) byAddress.set(decoded.address, decoded);
          }
        }
        const accounts = [...byAddress.values()];
        if (generation === ataReclaimWalletAccountsGeneration) {
          ataReclaimWalletAccountsCache = {
            walletAddress,
            fetchedAt: Date.now(),
            accounts,
          };
        }
        return accounts;
      });
    }

    function poolMintsForAtaReclaim(
      poolAddress: string,
    ): Effect.Effect<readonly [string, string], Error> {
      return Effect.gen(function* () {
        const meta = yield* getPoolImmutableMeta(poolAddress);
        return [meta.tokenXMint, meta.tokenYMint] as const;
      });
    }

    function collectAtaReclaimExclusions(walletAddress: string): Effect.Effect<
      {
        readonly stablecoinMints: ReadonlySet<string>;
        readonly openPositionMints: ReadonlySet<string>;
        readonly settlementMints: ReadonlySet<string>;
        readonly activeEntryMints: ReadonlySet<string>;
      },
      Error
    > {
      // oxlint-disable-next-line complexity -- ordered DB + fresh-chain exclusion gathering.
      return Effect.gen(function* () {
        const agentInstanceId = config.agentInstanceId ?? "primary";
        const openPositionMints = new Set<string>();
        const poolsNeedingMintLookup = new Set<string>();
        const openPositions = yield* db.getAllPositions();
        for (const pos of openPositions) {
          if (pos.tokenXMint) openPositionMints.add(pos.tokenXMint);
          if (pos.tokenYMint) openPositionMints.add(pos.tokenYMint);
          if (!pos.tokenXMint || !pos.tokenYMint) poolsNeedingMintLookup.add(pos.poolAddress);
        }
        const pendingCloseIds = yield* db.getPendingCloseVerificationPositions();
        for (const positionId of pendingCloseIds) {
          const pos = yield* db.getPosition(positionId);
          if (pos === null) continue;
          if (pos.tokenXMint) openPositionMints.add(pos.tokenXMint);
          if (pos.tokenYMint) openPositionMints.add(pos.tokenYMint);
          if (!pos.tokenXMint || !pos.tokenYMint) poolsNeedingMintLookup.add(pos.poolAddress);
        }
        // Fresh on-chain positions: read the whole wallet position set so a
        // position opened outside Prism protects its pool-leg ATAs too.
        const chainPositions = yield* fetchPositionSlices(walletAddress);
        for (const row of chainPositions.rows) {
          poolsNeedingMintLookup.add(row.poolAddress);
        }
        for (const poolAddress of poolsNeedingMintLookup) {
          const [tokenX, tokenY] = yield* poolMintsForAtaReclaim(poolAddress);
          openPositionMints.add(tokenX);
          openPositionMints.add(tokenY);
        }
        const settlementMints = new Set<string>();
        const now = Date.now();
        const settlementJobs = yield* db.listSettlementJobs(walletAddress, agentInstanceId);
        for (const job of settlementJobs) {
          const nonTerminal = job.status !== "confirmed" && job.status !== "terminal";
          const recentlyBroadcast =
            job.txSignature !== null &&
            now - job.updatedAt <= ATA_RECLAIM_SETTLEMENT_LANDING_GRACE_MS;
          if (nonTerminal || recentlyBroadcast) settlementMints.add(job.tokenMint);
        }
        const activeEntryMints = new Set<string>();
        const operations = yield* db.listExecutionOperations(walletAddress, agentInstanceId);
        for (const operation of operations) {
          if (operation.operationType !== "entry") continue;
          const age = now - operation.updatedAt;
          const active =
            ((operation.status === "planned" ||
              operation.status === "prepared" ||
              operation.status === "retryable") &&
              age <= ACTIVE_ENTRY_OPERATION_MAX_AGE_MS) ||
            (operation.status === "submitted" && age <= SUBMITTED_ENTRY_OPERATION_MAX_AGE_MS);
          if (active) activeEntryMints.add(operation.tokenMint);
        }
        return {
          stablecoinMints: config.stablecoinMints ?? new Set<string>(),
          openPositionMints,
          settlementMints,
          activeEntryMints,
        };
      });
    }

    function emptyAtaReclaimResult(
      options: AtaRentReclaimOptions | undefined,
      skipped: boolean,
      reason: string | null,
    ): AtaRentReclaimResult {
      return {
        skipped,
        reason,
        dryRun: options?.dryRun === true,
        includeWsol: options?.includeWsol === true,
        candidateCount: 0,
        reclaimedAccounts: [],
        skippedAccounts: [],
        batchCount: 0,
        txSignatures: [],
        reclaimedLamports: 0,
      };
    }

    function reclaimAtaRentImpl(
      options?: AtaRentReclaimOptions,
    ): Effect.Effect<AtaRentReclaimResult, Error> {
      // oxlint-disable-next-line complexity -- enumeration, exclusions, re-check, batching and send branches.
      return Effect.gen(function* () {
        const dryRun = options?.dryRun === true;
        const includeWsol = options?.includeWsol === true;
        if (config.paperTrading === true) {
          return emptyAtaReclaimResult(options, true, "paper-trading");
        }
        const activeWallet = wallet;
        if (!activeWallet) {
          return emptyAtaReclaimResult(options, true, "no-wallet");
        }
        const walletAddress = activeWallet.publicKey.toBase58();
        const walletAccounts = yield* readAtaReclaimWalletAccounts(activeWallet.publicKey);
        const exclusions = yield* collectAtaReclaimExclusions(walletAddress);
        const selection = selectReclaimableAtas(walletAccounts, {
          walletAddress,
          stablecoinMints: exclusions.stablecoinMints,
          openPositionMints: exclusions.openPositionMints,
          settlementMints: exclusions.settlementMints,
          activeEntryMints: exclusions.activeEntryMints,
          includeWsol,
        });
        const batchSize = normalizeAtaReclaimBatchSize(options?.batchSize);
        const initialPlans = buildCloseAccountBatches({
          wallet: activeWallet.publicKey,
          accounts: selection.eligible,
          batchSize,
        });
        if (dryRun) {
          return {
            skipped: false,
            reason: null,
            dryRun: true,
            includeWsol,
            candidateCount: selection.eligible.length,
            reclaimedAccounts: selection.eligible.map((account) => ({
              address: account.address,
              mint: account.mint,
              programId: account.programId,
              lamports: account.lamports,
            })),
            skippedAccounts: selection.skipped,
            batchCount: initialPlans.length,
            txSignatures: [],
            reclaimedLamports: totalLamports(selection.eligible),
          };
        }
        const reclaimed: ReclaimableAta[] = [];
        const txSignatures: string[] = [];
        const skippedAfterRecheck: Array<{
          readonly address: string;
          readonly mint: string;
          readonly programId: "token" | "token-2022";
          readonly reason: string;
        }> = [];
        for (const plan of initialPlans) {
          const pubkeys = plan.accounts.map((account) => new PublicKey(account.address));
          const infos = yield* rpcCall((conn) => conn.getMultipleAccountsInfo(pubkeys));
          const freshAccounts: ReclaimableAta[] = [];
          for (let index = 0; index < plan.accounts.length; index += 1) {
            const account = plan.accounts[index]!;
            const info = infos[index] ?? null;
            if (info === null) {
              skippedAfterRecheck.push({
                address: account.address,
                mint: account.mint,
                programId: account.programId,
                reason: "account-closed-before-send",
              });
              continue;
            }
            const expectedProgramId =
              account.programId === "token-2022" ? TOKEN_2022_PROGRAM_ID : TOKEN_PROGRAM_ID;
            const decoded = decodeReclaimTokenAccount({
              pubkey: pubkeys[index]!,
              account: info,
              expectedProgramId,
            });
            if (
              decoded === null ||
              decoded.address !== account.address ||
              decoded.mint !== account.mint ||
              decoded.state !== "initialized" ||
              decoded.owner !== walletAddress
            ) {
              skippedAfterRecheck.push({
                address: account.address,
                mint: account.mint,
                programId: account.programId,
                reason: "account-state-changed-before-send",
              });
              continue;
            }
            const isWsolUnwrap = decoded.mint === SOL_MINT && includeWsol;
            if (!isWsolUnwrap && decoded.amountAtomic !== 0n) {
              skippedAfterRecheck.push({
                address: account.address,
                mint: account.mint,
                programId: account.programId,
                reason: "non-zero-balance-before-send",
              });
              continue;
            }
            freshAccounts.push({
              address: decoded.address,
              mint: decoded.mint,
              programId: decoded.programId,
              lamports: info.lamports,
              amountAtomic: decoded.amountAtomic,
            });
          }
          if (freshAccounts.length === 0) continue;
          const freshPlans = buildCloseAccountBatches({
            wallet: activeWallet.publicKey,
            accounts: freshAccounts,
            batchSize: freshAccounts.length,
          });
          const freshPlan = freshPlans[0];
          if (!freshPlan) continue;
          const sendResult = yield* Effect.gen(function* () {
            const { blockhash, lastValidBlockHeight } = yield* rpcCall((conn) =>
              conn.getLatestBlockhash(),
            );
            const tx = new Transaction({
              feePayer: activeWallet.publicKey,
              recentBlockhash: blockhash,
            });
            tx.add(...freshPlan.instructions);
            yield* Effect.tryPromise({
              try: () => applyLegacyTransactionGuards(tx, false, false),
              catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
            });
            const wireSize = legacyTransactionWireSizeOrNull(tx);
            if (wireSize === null || wireSize > PACKET_DATA_SIZE) {
              const sizeText = wireSize === null ? `>${PACKET_DATA_SIZE}` : String(wireSize);
              const message = `[tx-size] ATA rent reclaim transaction is ${sizeText} bytes > ${PACKET_DATA_SIZE}-byte Solana limit — refusing to broadcast`;
              logger.error(message, { wireSize, limit: PACKET_DATA_SIZE });
              return yield* Effect.fail(new AdapterError({ message }));
            }
            yield* Effect.try({
              try: () => assertTransactionProgramsAllowed(tx, { context: "reclaim" }),
              catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
            });
            tx.sign(activeWallet);
            const signature = yield* sendRawTransaction(tx.serialize(), {
              skipPreflight: false,
              preflightCommitment: "confirmed",
            });
            yield* confirmSignatureOrFail(signature, lastValidBlockHeight);
            return { signature, accounts: freshAccounts, wireSize };
          }).pipe(Effect.result);
          if (sendResult._tag === "Failure") {
            logger.warn("ATA rent reclaim batch failed", {
              error: underlyingErrorMessage(sendResult.failure),
              accounts: freshAccounts.map((account) => account.address),
            });
            for (const account of freshAccounts) {
              skippedAfterRecheck.push({
                address: account.address,
                mint: account.mint,
                programId: account.programId,
                reason: "close-failed",
              });
            }
            continue;
          }
          txSignatures.push(sendResult.success.signature);
          reclaimed.push(...freshAccounts);
          logger.info("rent_reclaim", {
            event: "rent_reclaim",
            wallet: walletAddress,
            signature: sendResult.success.signature,
            accounts: freshAccounts.map((account) => ({
              address: account.address,
              mint: account.mint,
              programId: account.programId,
              lamports: account.lamports,
              amountAtomic: account.amountAtomic.toString(),
            })),
            count: freshAccounts.length,
            lamportsReclaimed: totalLamports(freshAccounts),
          });
          yield* invalidateBalanceCaches;
        }
        return {
          skipped: false,
          reason: null,
          dryRun: false,
          includeWsol,
          candidateCount: selection.eligible.length,
          reclaimedAccounts: reclaimed.map((account) => ({
            address: account.address,
            mint: account.mint,
            programId: account.programId,
            lamports: account.lamports,
          })),
          skippedAccounts: [...selection.skipped, ...skippedAfterRecheck],
          batchCount: txSignatures.length,
          txSignatures,
          reclaimedLamports: totalLamports(reclaimed),
        };
      });
    }
    /**
     * Wallet/token-balance caches + the persisted-valuation marker. Cleared by
     * the shared post-transaction invalidation and by the cached wallet snapshot
     * invalidation below.
     */
    registerCacheInvalidator(
      Effect.sync(() => {
        tokenBalanceCache.clear();
        walletSnapshotMarker = undefined;
        walletSnapshotGeneration += 1;
        nativeSolBalanceCache = undefined;
      }).pipe(Effect.andThen(invalidateWalletSnapshot)),
    );

    registerCacheInvalidator(
      Effect.sync(() => {
        // Position marks read the same on-chain accounts a mutation rewrites:
        // a rebalance preserves positionPubKey, so without clearing this cache
        // the next valuation would serve a pre-mutation mark (up to 60s) into
        // trailing-stop / IL / dust decisions.
        positionValueCache.clear();
        positionDataCache.clear();
        positionDataGeneration += 1;
        walletPositionSnapshotCache = undefined;
        walletPositionHeadsCache = undefined;
        walletPositionSnapshotGeneration += 1;
        ataReclaimWalletAccountsCache = undefined;
        ataReclaimWalletAccountsGeneration += 1;
      }),
    );

    return {
      hasWallet: () => wallet !== null,

      getWalletAddress: () => wallet?.publicKey.toBase58() ?? null,

      getWalletBalanceUsd: () => cachedWalletBalance,

      getWalletValuation: () => cachedWalletValuation,

      getWalletHoldings: () => cachedWalletHoldings,

      getNativeSolBalance: () =>
        Effect.gen(function* () {
          if (!wallet) return 0n;
          return yield* readNativeSolBalance();
        }),

      getTokenBalance: (mintAddress: string) => readTokenBalance(mintAddress),

      getWalletPositionHeads: (walletAddress) =>
        Effect.gen(function* () {
          const { rows } = yield* fetchPositionHeads(walletAddress);
          return rows.map((row) => ({
            poolAddress: row.poolAddress,
            positionPubKey: row.pubkey.toBase58(),
          }));
        }),

      getPositions: (poolAddress, walletAddress) =>
        Effect.gen(function* () {
          const { rows } = yield* fetchPositionHeads(walletAddress, poolAddress);
          return rows.map((row) => ({ id: row.pubkey.toBase58() }));
        }),

      getPositionValueUsd: (poolAddress, positionPubKey, options) => {
        const bypassCache = options?.bypassCache === true;
        const cacheKey = `posval:${poolAddress}:${positionPubKey}`;
        if (!bypassCache) {
          const cached = positionValueCache.get(cacheKey);
          if (cached !== undefined && Date.now() - cached.fetchedAt < POSITION_VALUE_CACHE_TTL_MS) {
            return Effect.succeed(cached.value);
          }
        }
        return Effect.gen(function* () {
          const dlmm = yield* getDlmm(poolAddress);
          const tokenXMint = dlmm.lbPair.tokenXMint.toBase58();
          const tokenYMint = dlmm.lbPair.tokenYMint.toBase58();
          // BR23: sliced mark read first; any anomaly/missing slice falls
          // back to the full SDK getPosition read (fail-closed). A cache
          // bypass also skips the cached ±20-bin window and the shared
          // position-account cache so the mark reflects current chain state.
          const slicedTotals = yield* fetchPositionMarkSlices(
            poolAddress,
            positionPubKey,
            options,
          ).pipe(Effect.catch(() => Effect.succeed(null)));
          const { totalXAmount, totalYAmount } = yield* readPositionTotals(
            dlmm,
            poolAddress,
            positionPubKey,
            slicedTotals,
            bypassCache,
          );
          // No static fallback prices: a fabricated mark would skip the
          // HODL-anchored fallback in the decision loop and could drive
          // trailing-stop / IL / dust decisions on made-up numbers. Live
          // prices only; any missing or non-positive leg fails open to null.
          // A cache bypass also skips the 60 s token-price cache layers so
          // fresh holdings are never multiplied by a stale price (a falling
          // price + growing base-token holdings would inflate the mark).
          const prices = yield* fetchTokenPrices([tokenXMint, tokenYMint], {
            useFallback: false,
            bypassCache,
          });
          const priceX = prices[tokenXMint];
          const priceY = prices[tokenYMint];
          if (priceX === undefined || priceX <= 0 || priceY === undefined || priceY <= 0) {
            return null;
          }
          // Decimals come from address-keyed metadata, never the mutable
          // client mint objects alone: a post-rebalance `refetchStates`
          // desync swapped TAPP/SOL 6/9 decimals and inflated a $47 mark
          // 1,000× (2026-12-27). A leg whose pin no longer matches lbPair
          // fails closed to null (unknown mark) instead of pricing garbage.
          const decimals = resolveMarkLegDecimals({
            poolAddress,
            dlmm,
            tokenXMint,
            tokenYMint,
            cachedMintDecimals: cachedTokenDecimals,
          });
          if (decimals === null) return null;
          const xUsd = (Number(totalXAmount) / 10 ** decimals.decimalsX) * priceX;
          const yUsd = (Number(totalYAmount) / 10 ** decimals.decimalsY) * priceY;
          const valueUsd = xUsd + yUsd;
          if (!Number.isFinite(valueUsd) || valueUsd <= 0) return null;
          positionValueCache.set(cacheKey, { fetchedAt: Date.now(), value: valueUsd });
          trimOldestCacheEntries(positionValueCache, 5000);
          return valueUsd;
        }).pipe(
          Effect.catch(() => {
            return Effect.succeed(null);
          }),
        );
      },

      getPositionTokenAmounts: (poolAddress, positionPubKey) =>
        Effect.gen(function* () {
          const dlmm = yield* getDlmm(poolAddress);
          const position = yield* Effect.tryPromise(() =>
            dlmm.getPosition(new PublicKey(positionPubKey)),
          );
          const positionData = position.positionData;
          return {
            amountXAtomic: BigInt(positionData.totalXAmount.toString()),
            amountYAtomic: BigInt(positionData.totalYAmount.toString()),
          };
        }).pipe(
          Effect.catch(() => Effect.succeed(null)),
          Effect.timeoutOrElse({
            duration: RPC_REQUEST_TIMEOUT_MS,
            orElse: () => Effect.succeed(null),
          }),
        ),

      getPositionAccountExists: (positionPubKey) =>
        rpcCall((conn) =>
          conn
            .getAccountInfo(new PublicKey(positionPubKey), {
              dataSlice: { offset: 0, length: 1 },
            })
            .then((info) => info !== null && info.owner.equals(DLMM_PROGRAM_ID)),
        ),

      getAllWalletPositions: (walletAddress) =>
        Effect.gen(function* () {
          const { rows } = yield* fetchPositionSlices(walletAddress);
          const result: Array<{
            poolAddress: string;
            positionPubKey: string;
            lowerBinId: number | null;
            upperBinId: number | null;
          }> = [];
          for (const row of rows) {
            result.push({
              poolAddress: row.poolAddress,
              positionPubKey: row.pubkey,
              lowerBinId: row.lowerBinId,
              upperBinId: row.upperBinId,
            });
          }
          return result;
        }),

      listPoolPositions: (poolAddress) =>
        Effect.gen(function* () {
          const { slot, rows } = yield* fetchPositionSlices(null, poolAddress);
          return {
            fetchedSlot: slot,
            discovered: rows.length,
            positions: rows.map((row) => ({
              positionPubKey: row.pubkey,
              owner: row.owner,
              lowerBinId: row.lowerBinId,
              upperBinId: row.upperBinId,
            })),
          };
        }),

      getPositionDetail: (poolAddress, positionPubKey) =>
        Effect.gen(function* () {
          const dlmm = yield* getDlmm(poolAddress);
          const position = yield* getPositionCached(dlmm, poolAddress, positionPubKey);
          const data = position.positionData;
          return {
            positionPubKey,
            poolAddress,
            owner: data.owner?.toBase58() ?? null,
            feeOwner: data.feeOwner?.toBase58() ?? null,
            lowerBinId: data.lowerBinId,
            upperBinId: data.upperBinId,
            tokenXMint: dlmm.lbPair.tokenXMint.toBase58(),
            tokenYMint: dlmm.lbPair.tokenYMint.toBase58(),
            decimalsX: dlmm.tokenX.mint.decimals,
            decimalsY: dlmm.tokenY.mint.decimals,
            totalXAtomic: data.totalXAmount.toString(),
            totalYAtomic: data.totalYAmount.toString(),
            pendingFeeXAtomic: data.feeX.toString(),
            pendingFeeYAtomic: data.feeY.toString(),
            claimedFeeXAtomic: data.totalClaimedFeeXAmount?.toString() ?? null,
            claimedFeeYAtomic: data.totalClaimedFeeYAmount?.toString() ?? null,
            bins: (data.positionBinData ?? []).map((bin) => ({
              binId: bin.binId,
              positionXAtomic: bin.positionXAmount,
              positionYAtomic: bin.positionYAmount,
              positionLiquidity: bin.positionLiquidity,
              binLiquidity: bin.binLiquidity,
            })),
          };
        }).pipe(
          Effect.catch(() => Effect.succeed(null)),
          Effect.timeoutOrElse({
            duration: RPC_REQUEST_TIMEOUT_MS,
            orElse: () => Effect.succeed(null),
          }),
        ),

      getWalletPositionsFromDatapi: (walletAddress) =>
        Effect.gen(function* () {
          const baseUrl = config.meteoraDatapiBaseUrl;
          // 90s TTL caps duplicate /portfolio/open crawls within a scan cycle
          // (the wallet is reconciled once per cycle) without serving data so
          // stale that it outraces on-chain state on a fallback read.
          const positions = yield* effectGetOpenPositions(
            baseUrl,
            walletAddress,
            datapiPositionCache,
          );
          return positions
            .filter(
              (p) =>
                p.poolAddress !== undefined && p.lowerBin !== undefined && p.upperBin !== undefined,
            )
            .map((p) => ({
              // The Data API positionId is the on-chain position pubkey for
              // open DLMM positions; the SDK reconcile matches on this.
              // SAFETY: The surrounding runtime boundary establishes the asserted contract before this value is consumed.
              poolAddress: (p as OpenPosition & { poolAddress: string }).poolAddress,
              positionPubKey: p.positionId,
              lowerBinId: p.lowerBin!,
              upperBinId: p.upperBin!,
            }));
        }).pipe(
          Effect.catch((err) =>
            Effect.fail(
              new AdapterError({
                message: `Failed to crawl Data API positions: ${underlyingErrorMessage(err)}`,
                cause: err,
              }),
            ),
          ),
        ),

      reclaimAtaRent: (options) =>
        reclaimAtaRentImpl(options).pipe(
          Effect.catch((err) =>
            Effect.fail(
              new AdapterError({
                message: `Failed to reclaim ATA rent: ${String(err)}`,
                cause: err,
              }),
            ),
          ),
        ),

      readTokenBalance,
      readNativeSolBalance,
      getPositionCached,
      readWalletDeltaSnapshot,
      entrySnapshotMints,
      exitSnapshotMints,
      reapEmptyPosition,
      verifyFilledAmounts,
    };
  });
}
