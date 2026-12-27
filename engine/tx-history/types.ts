import type { PositionRecord } from "../db/position-types.js";
import type { EnhancedTransaction } from "../helius-transactions.js";
import type { JsonValue } from "../types.js";

export const TX_HISTORY_LAST_SIGNATURE_KEY = "tx_history_last_signature";
export const TX_HISTORY_LAST_TS_KEY = "tx_history_last_ts";

// ─── Config / deps ───────────────────────────────────────────────────────────

export interface TxHistorySweepConfig {
  readonly enabled: boolean;
  readonly lookbackDays: number;
  readonly intervalMs: number;
  readonly maxSigsPerSweep: number;
}

/** True when a sweep is due: enabled, live, and the interval has elapsed. */
export function shouldRunTxHistorySweep(
  config: TxHistorySweepConfig,
  paperTrading: boolean,
  lastRunAtMs: number,
  nowMs: number,
): boolean {
  if (!config.enabled || paperTrading) return false;
  return nowMs - lastRunAtMs >= config.intervalMs;
}

export interface SerializedTokenDelta {
  readonly mint: string;
  readonly amountAtomic: string;
  readonly decimals: number;
}

export interface TxHistoryPositionEvent {
  readonly id: string;
  readonly poolAddress: string;
  readonly positionPubKey: string | null;
  readonly positionId: string | null;
  readonly event: "ENTER" | "EXIT";
  readonly valueUsd: number | null;
  readonly feesUsd: number | null;
  readonly price: number | null;
  readonly metadata: { readonly [key: string]: JsonValue };
  readonly createdAt: number;
}

export interface TxHistoryDb {
  getPosition: (positionId: string) => Promise<PositionRecord | null>;
  getMetadata: (key: string) => Promise<string | null>;
  setMetadata: (key: string, value: string) => Promise<void>;
  /** Optional metadata delete; when absent, callers clear counters to "0". */
  deleteMetadata?: (key: string) => Promise<void>;
  savePosition: (pos: PositionRecord) => Promise<void>;
  savePositionEvent: (event: TxHistoryPositionEvent) => Promise<void>;
  /** Existing events for a position; enables repairing a partial backfill. */
  getPositionEventsByPosition?: (
    positionId: string,
  ) => Promise<ReadonlyArray<{ readonly event: string }>>;
}

export interface TxHistoryPoolInfo {
  readonly tokenX: string;
  readonly tokenY: string;
  readonly tokenXSymbol: string;
  readonly tokenYSymbol: string;
  readonly activeBinId: number;
}

/** One raw instruction (top-level or inner, pre-flattened by the caller). */
export interface RawInstruction {
  readonly programId: string;
  readonly accounts: readonly string[];
  readonly dataBase58?: string;
  readonly parsedType?: string;
}

export interface RawWalletTransaction {
  readonly signature: string;
  readonly blockTimeSec: number | null;
  /** Top-level + inner instructions, flattened in execution order. */
  readonly instructions: readonly RawInstruction[];
  /**
   * Wallet token deltas computed from standard-RPC
   * `meta.preTokenBalances`/`postTokenBalances` (keyless path). Present only
   * when the chain knew the wallet and the RPC returned both balance lists;
   * `undefined` means "unknown here" (the enhanced path supplies deltas
   * separately) — never a fabricated empty list.
   */
  readonly tokenDeltas?: readonly SerializedTokenDelta[] | undefined;
  /**
   * Wallet native-lamport delta (post − pre balance for the wallet account)
   * and the fee the wallet paid, as decimal strings — present only when the
   * standard-RPC `meta.pre/postBalances`/`fee` were returned for a known
   * wallet. `undefined` means unknown here, never a fabricated zero. The
   * chain-ledger repair reads the entry-tx native spend (rent + fee + SOL
   * leg) from this; the sweep ignores it.
   */
  readonly nativeDeltaLamports?: string | undefined;
  readonly feeLamports?: string | undefined;
  /**
   * True when the transaction failed on-chain (`meta.err` non-null in the
   * standard-RPC response): its instructions executed nothing, so the sweep
   * must not decode lifecycle events from it. Absent when unknown (fake
   * chains, enhanced-only reads, or a null meta).
   */
  readonly failed?: boolean | undefined;
}

/** One `getSignaturesForAddress` page plus the endpoint that served it. */
export interface SignaturePage {
  readonly signatures: readonly SignatureRef[];
  /**
   * Identity of the serving RPC endpoint (pool index in the HTTP chain).
   * Lets the sweep detect a mid-scan endpoint switch — different endpoints
   * retain different history depths, so a switch restarts the window
   * instead of trusting the new endpoint's end-of-history.
   */
  readonly endpointId?: string | undefined;
}

export interface SignatureRef {
  readonly signature: string;
  readonly blockTimeSec: number | null;
}

export interface TxHistoryChain {
  getSignaturesForAddress: (
    wallet: string,
    opts: {
      readonly before?: string | undefined;
      readonly until?: string | undefined;
      readonly limit: number;
    },
  ) => Promise<SignaturePage>;
  /**
   * Helius enhanced transactions. OPTIONAL: production chains omit it when
   * no Helius host/key is configured (keyless operation), and the sweep
   * falls back to the standard-RPC scan (`fetchRawTransaction`) whenever it
   * is absent or throws.
   */
  fetchEnhanced?:
    | ((signatures: readonly string[]) => Promise<readonly EnhancedTransaction[]>)
    | undefined;
  fetchRawTransaction: (
    signature: string,
    walletAddress?: string,
  ) => Promise<RawWalletTransaction | null>;
  /**
   * Resolve pool display metadata. Resolves `null` ONLY for a genuinely
   * non-existent/invalid pool account; transient RPC/network failures must
   * reject so the sweep stays partial without burning the unresolved-pool
   * retry budget or dropping the close.
   */
  resolvePool: (poolAddress: string) => Promise<TxHistoryPoolInfo | null>;
}

export interface TxHistorySweepDeps {
  readonly config: TxHistorySweepConfig;
  readonly walletAddress: string | null;
  readonly paperTrading: boolean;
  readonly adoptExternalPositions: boolean;
  readonly scanSetPools: ReadonlySet<string>;
  readonly db: TxHistoryDb;
  readonly chain: TxHistoryChain;
  readonly nowMs?: number;
}

export type TxHistorySweepStatus = "complete" | "partial" | "failed" | "disabled";

export interface TxHistorySweepResult {
  readonly status: TxHistorySweepStatus;
  readonly reason?: string;
  readonly signaturesSeen: number;
  readonly candidates: number;
  readonly inserted: number;
  readonly skippedKnown: number;
  readonly skippedPolicy: number;
  readonly skippedTombstone: number;
  /** Permanently pruned transactions skipped without blocking the watermark. */
  readonly skippedPruned: number;
  /**
   * Deterministically undecodable transactions quarantined after bounded
   * retries (audited in metadata) and skipped without blocking the watermark.
   */
  readonly skippedUndecodable: number;
  /** Pools that stayed unresolvable past the bounded retry budget. */
  readonly skippedUnresolved: number;
  readonly unresolved: number;
  readonly closeOnly: number;
  readonly watermarkAdvanced: boolean;
  readonly newestSignature: string | null;
}
