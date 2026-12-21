import { existsSync, writeFileSync } from "node:fs";
import { Database } from "bun:sqlite";
import { Command } from "commander";
import {
  repairChainLedgerFromEvidence,
  type ChainLedgerRepairChain,
} from "../engine/chain-ledger-repair.js";
import { getGeckoPoolOhlcv } from "../engine/gecko-ohlcv-service.js";
import { resolveHeliusEnhancedHost } from "../engine/helius-host.js";
import {
  computeWalletTransactionDelta,
  type EnhancedTransaction,
  type FetchLike,
  type WalletTransactionDelta,
} from "../engine/helius-transactions.js";
import { repairClosedOverheadsFromChain } from "../engine/overhead-repair.js";
import { getPrismDbPath } from "../engine/paths.js";
import { createPythHistoricalPriceBook } from "../engine/pyth-historical-price.js";
import {
  createHttpTxHistoryChain,
  resolveTxHistoryRpcUrls,
  type RawWalletTransaction,
} from "../engine/tx-history-reconcile.js";
import { resolveReconcileWallet } from "./forensics.js";

/**
 * `prism ledger-repair` — all-user chain-evidence ledger cleanup.
 *
 * Preview by default; `--apply` mutates after a `VACUUM INTO` backup.
 * Evidence order per signature: keyless standard-RPC `getTransaction`
 * pre/post balances first (any Solana RPC, no key), Helius enhanced only
 * as a fallback for signatures the RPC path could not decode. Prices are
 * event-time: Pyth historical (SOL/USDC/USDT), then GeckoTerminal pool
 * OHLCV for the candidate pool's base token (minute bars, then hourly,
 * then the containing daily bar as a disclosed last resort). Anything
 * unpriceable stays NULL with a reason — never fabricated, and never the
 * Meteora Data API gross figure (that is gross LP PnL, not net realized).
 */

export interface LedgerRepairOptions {
  readonly dbPath: string;
  readonly apply: boolean;
  readonly wallet?: string | undefined;
  readonly outPath?: string | undefined;
}

export interface LedgerRepairDeps {
  readonly chain?: ChainLedgerRepairChain;
  readonly walletAddress?: string;
  readonly now?: number;
  readonly fetchImpl?: FetchLike;
}

function rawTransactionToDelta(raw: RawWalletTransaction): WalletTransactionDelta | null {
  if (raw.tokenDeltas === undefined || raw.nativeDeltaLamports === undefined) return null;
  if (raw.blockTimeSec === null || raw.failed === true) return null;
  let tokenDeltas: WalletTransactionDelta["tokenDeltas"];
  try {
    tokenDeltas = raw.tokenDeltas.map((delta) => ({
      mint: delta.mint,
      amountAtomic: BigInt(delta.amountAtomic),
      decimals: delta.decimals,
    }));
    const nativeDeltaLamports = BigInt(raw.nativeDeltaLamports);
    const feeLamports = BigInt(raw.feeLamports ?? "0");
    return {
      signature: raw.signature,
      timestampMs: raw.blockTimeSec * 1000,
      feeLamports,
      nativeDeltaLamports,
      tokenDeltas,
      complete: true,
      tokenComplete: true,
      reasons: [],
    };
  } catch {
    return null;
  }
}

const GECKO_TIMEFRAMES = [
  { timeframe: "minute", limit: 1000, spanSec: 60 },
  { timeframe: "hour", limit: 1000, spanSec: 3600 },
  { timeframe: "day", limit: 1000, spanSec: 86_400 },
] as const;

/**
 * GeckoTerminal pool-OHLCV price for the pool's base token at an instant:
 * the bar containing the timestamp (close print). Quote-token legs are not
 * derivable from USD bars and fail closed (Pyth covers SOL/stable quotes).
 */
async function geckoPoolPriceUsd(
  mint: string,
  timestampMs: number,
  poolAddress: string,
  fetchImpl: FetchLike | undefined,
): Promise<number | null> {
  const timestampSec = Math.floor(timestampMs / 1000);
  for (const { timeframe, limit, spanSec } of GECKO_TIMEFRAMES) {
    const signals = await getGeckoPoolOhlcv(poolAddress, {
      timeframe,
      limit,
      ...fetchOption(fetchImpl),
    });
    if (signals === null || signals.baseTokenAddress !== mint) continue;
    const bars = [...signals.bars].sort((a, b) => a.timestampSec - b.timestampSec);
    for (const bar of bars) {
      if (timestampSec >= bar.timestampSec && timestampSec < bar.timestampSec + spanSec) {
        return bar.close > 0 && Number.isFinite(bar.close) ? bar.close : null;
      }
    }
    // No containing bar at this granularity (e.g. event older than the
    // minute window): fall through to the coarser timeframe.
  }
  return null;
}

async function fetchKeylessWalletDeltas(
  httpChain: ReturnType<typeof createHttpTxHistoryChain>,
  walletAddress: string,
  signatures: readonly string[],
): Promise<ReadonlyMap<string, WalletTransactionDelta>> {
  const deltas = new Map<string, WalletTransactionDelta>();
  const missing: string[] = [];
  for (const signature of signatures) {
    let delta: WalletTransactionDelta | null = null;
    try {
      const raw = await httpChain.fetchRawTransaction(signature, walletAddress);
      delta = raw === null ? null : rawTransactionToDelta(raw);
    } catch {
      delta = null;
    }
    if (delta === null) missing.push(signature);
    else deltas.set(signature, delta);
  }
  // Helius enhanced only as fallback for signatures the keyless path missed.
  if (missing.length > 0 && httpChain.fetchEnhanced !== undefined) {
    try {
      const transactions = await httpChain.fetchEnhanced(missing);
      for (const transaction of transactions) {
        if (!deltas.has(transaction.signature)) {
          deltas.set(
            transaction.signature,
            computeWalletTransactionDelta(transaction, walletAddress),
          );
        }
      }
    } catch {
      // Enhanced is optional: missing stay missing and rows skip fail-closed.
    }
  }
  return deltas;
}

function trimmedEnv(name: string): string {
  return process.env[name]?.trim() ?? "";
}

interface RepairRpcConfig {
  readonly effectiveRpcUrls: readonly string[];
  readonly enhancedHost: string | null;
  readonly heliusApiKey: string;
}

function resolveRepairRpcConfig(): RepairRpcConfig {
  const rpcUrls = resolveTxHistoryRpcUrls([
    trimmedEnv("SOLANA_RPC_URL"),
    trimmedEnv("SOLANA_RPC_FALLBACK_URL"),
  ]);
  const effectiveRpcUrls = rpcUrls.length > 0 ? rpcUrls : ["https://api.mainnet-beta.solana.com"];
  const heliusApiKey = trimmedEnv("HELIUS_API_KEY");
  const enhancedHost =
    resolveHeliusEnhancedHost(effectiveRpcUrls[0] ?? "") ??
    (heliusApiKey ? "api-mainnet.helius-rpc.com" : null);
  return { effectiveRpcUrls, enhancedHost, heliusApiKey };
}

function fetchOption(fetchImpl: FetchLike | undefined): { readonly fetchImpl?: FetchLike } {
  return fetchImpl === undefined ? {} : { fetchImpl };
}

export function productionLedgerRepairChain(
  walletAddress: string,
  fetchImpl?: FetchLike,
): ChainLedgerRepairChain & {
  readonly fetchTransactions: (
    signatures: readonly string[],
  ) => Promise<readonly EnhancedTransaction[]>;
} {
  const { effectiveRpcUrls, enhancedHost, heliusApiKey } = resolveRepairRpcConfig();
  const httpChain = createHttpTxHistoryChain({
    rpcUrls: effectiveRpcUrls,
    walletAddress,
    enhancedHost,
    heliusApiKey,
    ...fetchOption(fetchImpl),
    resolvePool: async () => null,
  });
  const pyth = createPythHistoricalPriceBook({
    apiKey: trimmedEnv("PYTH_API_KEY"),
    baseUrl: process.env.PYTH_BASE_URL,
    ...fetchOption(fetchImpl),
  });
  return {
    fetchWalletDeltas: (signatures) =>
      fetchKeylessWalletDeltas(httpChain, walletAddress, signatures),
    fetchTransactions: async (signatures) => {
      if (httpChain.fetchEnhanced === undefined) return [];
      return httpChain.fetchEnhanced(signatures);
    },
    getPriceUsd: async (mint, timestampMs, poolAddress) => {
      const pythPrice = await pyth.getPriceUsd(mint, timestampMs);
      if (pythPrice !== null) return pythPrice.priceUsd;
      return geckoPoolPriceUsd(mint, timestampMs, poolAddress, fetchImpl);
    },
  };
}

function backupDatabase(db: Database, dbPath: string, nowMs: number): string {
  let backupPath = `${dbPath}.bak-ledger-repair-${nowMs}`;
  let attempt = 0;
  while (existsSync(backupPath)) {
    attempt += 1;
    backupPath = `${dbPath}.bak-ledger-repair-${nowMs}-${attempt}`;
  }
  const escaped = backupPath.replaceAll("'", "''");
  db.query(`VACUUM INTO '${escaped}'`).run();
  return backupPath;
}

export async function runLedgerRepair(
  options: LedgerRepairOptions,
  deps: LedgerRepairDeps = {},
): Promise<number> {
  if (!existsSync(options.dbPath)) {
    throw new Error(`Database not found: ${options.dbPath}`);
  }
  const now = deps.now ?? Date.now();
  const walletAddress = deps.walletAddress ?? resolveReconcileWallet(options.wallet);
  const chain = deps.chain ?? productionLedgerRepairChain(walletAddress, deps.fetchImpl);
  const db = new Database(options.dbPath, { readonly: !options.apply });
  try {
    const backupPath = options.apply ? backupDatabase(db, options.dbPath, now) : null;
    const overheadRepair = await repairClosedOverheadsFromChain({
      db,
      chain: {
        fetchTransactions: async () => [],
        fetchWalletDeltas: (signatures) => chain.fetchWalletDeltas(signatures),
      },
      walletAddress,
      apply: options.apply,
    });
    const chainLedgerRepair = await repairChainLedgerFromEvidence({
      db,
      chain,
      apply: options.apply,
    });
    const report = {
      kind: "prism.ledger-repair",
      schemaVersion: 1,
      generatedAt: now,
      mode: options.apply ? "apply" : "preview",
      backupPath,
      overheadRepair,
      chainLedgerRepair,
    };
    const json = JSON.stringify(report, null, 2);
    if (options.outPath !== undefined) {
      writeFileSync(options.outPath, `${json}\n`, { mode: 0o600 });
    }
    console.log(json);
    return 0;
  } finally {
    db.close();
  }
}

interface LedgerRepairCommandOptions {
  readonly db?: string;
  readonly apply?: boolean;
  readonly wallet?: string;
  readonly out?: string;
}

export const ledgerRepairCommand = new Command("ledger-repair")
  .description(
    "Reconstruct missing realized PnL on unpriced/legacy closed rows from chain evidence + event-time prices (preview unless --apply; backs up before applying)",
  )
  .option("-d, --db <path>", "SQLite database path")
  .option("--apply", "Apply repairs (default: preview only). A VACUUM INTO backup is written first")
  .option(
    "--wallet <pubkey>",
    "Wallet whose transactions are evidence (defaults to the configured wallet)",
  )
  .option("--out <path>", "Also write the JSON report artifact to a file")
  .action(async (opts: LedgerRepairCommandOptions) => {
    const dbPath = opts.db ?? process.env.SQLITE_DB_PATH ?? getPrismDbPath();
    try {
      process.exitCode = await runLedgerRepair({
        dbPath,
        apply: opts.apply === true,
        wallet: opts.wallet,
        outPath: opts.out,
      });
    } catch (error) {
      console.error(
        `ledger-repair failed: ${error instanceof Error ? error.message : String(error)}`,
      );
      process.exitCode = 1;
    }
  });
