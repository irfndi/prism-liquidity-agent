/**
 * Deterministic recorded chain receipts for the SIGKILL chaos drills.
 *
 * The state file is the fake chain: positions, wallet balances, pending fees,
 * swap receipts and an append-only broadcast log. Every adapter mutation is
 * persisted synchronously before returning so a SIGKILL leaves a coherent
 * chain-side record for the restarted process to reconcile against.
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { ComputeBudgetInstruction } from "@solana/web3.js";
import * as Effect from "effect/Effect";
import { SOL_MINT } from "../../engine/constants.js";
import { PositionEnterError } from "../../engine/errors.js";
import type { AdapterApi, SwapQuote } from "../../engine/services.js";
import { selectedPriorityFeeInstruction } from "../../engine/tx-priority.js";
// oxlint-disable-next-line anti-slop-effect/no-service-constructor-imports -- bench chaos fixture adapter, not runtime code.
import { makeAdapter, makeBinArray, makePool } from "../helpers.js";

export const CHAOS_WALLET = "WalletChaos1111111111111111111111111111111";
export const CHAOS_POOL = "E2ERestartPool1111111111111111111111111111111";
export const CHAOS_TOKEN_Y = "E2ERestartToken11111111111111111111111111111";
export const CHAOS_POSITION_PK = "E2ERestartPosition111111111111111111111111111";
export const CHAOS_AGENT = "primary";
export const CHAOS_FULL_AMOUNT_ATOMIC = 10_000_000n; // 10.0 TOKEN_Y (6dp) = $10
export const CHAOS_SOL_PRICE_USD = 150;
const CHAOS_TOKEN_Y_PRICE_USD = 1;
export const CHAOS_ENTRY_SIZE_USD = 20;
export const CHAOS_ENTRY_OVERHEAD_USD = 2.96;

interface ChainPosition {
  readonly poolAddress: string;
  readonly positionPubKey: string;
  readonly lowerBinId: number;
  readonly upperBinId: number;
}

interface ChainSwapReceipt {
  readonly status: "confirmed" | "failed" | "processed";
  readonly outputAtomic: string;
  readonly feeAtomic: string;
  readonly inputMint: string;
  readonly outputMint: string;
  readonly amountInAtomic: string;
}

interface ChainBroadcast {
  readonly kind: "entry" | "exit" | "claim" | "settlement-swap";
  readonly signature: string;
  readonly detail?: Readonly<Record<string, string>>;
}

interface ExitBroadcastDetail {
  recentBlockhash: string;
  [key: string]: string;
}

export interface ChainPendingFees {
  feeX: number;
  feeY: number;
  netFeeX: number;
  netFeeY: number;
  netFeesUsd: number;
  pendingUsd: number;
}

/** Deterministic RPC/chain faults injected by the fault-injection drills. */
interface ChainFaults {
  /** Pre-broadcast exit failures consumed in order (429 storm, stale blockhash). */
  readonly exitFailures?: ReadonlyArray<"rpc-429" | "stale-blockhash">;
  /** Number of initial getAllWalletPositions reads that fail (split-brain outage). */
  readonly walletPositionReadFailures?: number;
  /**
   * Direct close-verification presence probes consumed in order. A string is a
   * primary-leg RPC error; a boolean is the authoritative chain presence.
   */
  readonly presenceProbes?: ReadonlyArray<boolean | "rpc-429" | "rpc-timeout">;
  /** Simulated priority-fee spike (micro-lamports/CU) during an exit. */
  readonly priorityFeeMicroLamports?: number;
}

interface ChainFaultLogEntry {
  readonly kind:
    | "rpc-429"
    | "stale-blockhash"
    | "wallet-positions-read-failure"
    | "presence-rpc-429"
    | "presence-rpc-timeout";
  readonly operation: "exit" | "getAllWalletPositions" | "getPositionAccountExists";
  readonly blockhash?: string;
}

interface ChainFaultUsage {
  exitFailures: number;
  walletPositionReadFailures: number;
  presenceProbes: number;
}

export interface ChainState {
  walletAddress: string;
  nativeLamports: string;
  tokenBalances: Record<string, string>;
  positions: ChainPosition[];
  positionValuesUsd: Record<string, number>;
  pendingFees: Record<string, ChainPendingFees>;
  swapReceipts: Record<string, ChainSwapReceipt>;
  broadcasts: ChainBroadcast[];
  counters: { entry: number; exit: number; claim: number; swap: number };
  activeBinId?: number;
  currentPrice?: number;
  faults?: ChainFaults;
  faultUsage?: ChainFaultUsage;
  faultLog?: ChainFaultLogEntry[];
}

export function initialChainState(): ChainState {
  return {
    walletAddress: CHAOS_WALLET,
    nativeLamports: "50000000000", // 50 SOL
    tokenBalances: {},
    positions: [],
    positionValuesUsd: {},
    pendingFees: {},
    swapReceipts: {},
    broadcasts: [],
    counters: { entry: 0, exit: 0, claim: 0, swap: 0 },
    activeBinId: 5000,
    currentPrice: CHAOS_SOL_PRICE_USD,
    faults: {},
    faultUsage: { exitFailures: 0, walletPositionReadFailures: 0, presenceProbes: 0 },
    faultLog: [],
  };
}

export function writeChainState(path: string, state: ChainState): void {
  mkdirSync(dirname(path), { recursive: true });
  const temp = `${path}.tmp-${process.pid}`;
  writeFileSync(temp, `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600 });
  renameSync(temp, path);
}

function loadChainState(path: string): ChainState {
  if (!existsSync(path)) {
    const state = initialChainState();
    writeChainState(path, state);
    return state;
  }
  // SAFETY: the state file is written only by this harness with ChainState's shape.
  return JSON.parse(readFileSync(path, "utf8")) as ChainState;
}

export function readChainState(path: string): ChainState {
  // SAFETY: the state file is written only by this harness with ChainState's shape.
  return JSON.parse(readFileSync(path, "utf8")) as ChainState;
}

export function addPendingFee(
  state: ChainState,
  positionPubKey: string,
  fees: ChainPendingFees,
): void {
  state.pendingFees[positionPubKey] = fees;
}

function shortfallForAmount(amountAtomic: bigint): number {
  // Full-size sale breaches the 5% settlement impact cap (20% shortfall);
  // the 1/2 prefix quote lands inside the cap (2% shortfall).
  return amountAtomic >= CHAOS_FULL_AMOUNT_ATOMIC ? 0.2 : 0.02;
}

function quoteOutputAtomic(amountAtomic: bigint): bigint {
  const inputUsd = (Number(amountAtomic) / 1_000_000) * CHAOS_TOKEN_Y_PRICE_USD;
  const outputUsd = inputUsd * (1 - shortfallForAmount(amountAtomic));
  return BigInt(Math.floor((outputUsd / CHAOS_SOL_PRICE_USD) * 1_000_000_000));
}

function settlementQuote(request: {
  readonly inputMint: string;
  readonly outputMint: string;
  readonly amountAtomic: bigint;
  readonly slippageBps: number;
}): SwapQuote {
  const outAmountAtomic = quoteOutputAtomic(request.amountAtomic);
  return {
    request,
    outAmountAtomic,
    minimumOutAmountAtomic: outAmountAtomic,
    priceImpactBps: 10,
    quotedAt: Date.now(),
    route: [{ inputMint: request.inputMint, outputMint: request.outputMint }],
    rawQuote: {},
  };
}

interface PreparedPayload {
  readonly inputMint: string;
  readonly outputMint: string;
  readonly amountAtomic: string;
  readonly outAmountAtomic: string;
}

function parsePreparedPayload(transactionBase64: string): PreparedPayload {
  // SAFETY: prepareSwap encodes exactly PreparedPayload into transactionBase64.
  return JSON.parse(transactionBase64) as PreparedPayload;
}

function clonePosition(position: ChainPosition): ChainPosition {
  return { ...position };
}

export function createChaosAdapter(statePath: string): AdapterApi {
  const state = loadChainState(statePath);
  const persist = (): void => writeChainState(statePath, state);
  const pool = makePool({
    address: CHAOS_POOL,
    tokenX: SOL_MINT,
    tokenY: CHAOS_TOKEN_Y,
    tokenXSymbol: "SOL",
    tokenYSymbol: "TOKEN",
    activeBinId: 5000,
    currentPrice: CHAOS_SOL_PRICE_USD,
    tvlUsd: 100_000,
    volume24hUsd: 150_000,
    fees24hUsd: 1_500,
  });
  const holdings = () => {
    const map = new Map<string, { amountAtomic: bigint; decimals: number }>();
    for (const [mint, amount] of Object.entries(state.tokenBalances)) {
      if (mint === SOL_MINT) continue;
      const atomic = BigInt(amount);
      if (atomic > 0n) map.set(mint, { amountAtomic: atomic, decimals: 6 });
    }
    return map;
  };
  const faultUsage = (): ChainFaultUsage => {
    if (state.faultUsage === undefined) {
      state.faultUsage = { exitFailures: 0, walletPositionReadFailures: 0, presenceProbes: 0 };
    }
    return state.faultUsage;
  };
  const logFault = (entry: ChainFaultLogEntry): void => {
    if (state.faultLog === undefined) state.faultLog = [];
    state.faultLog.push(entry);
  };
  const takeExitFailure = (): "rpc-429" | "stale-blockhash" | null => {
    const failures = state.faults?.exitFailures;
    const used = faultUsage().exitFailures;
    const nextFailure = failures?.[used];
    if (nextFailure === undefined) return null;
    faultUsage().exitFailures += 1;
    logFault({
      kind: nextFailure,
      operation: "exit",
      ...(nextFailure === "stale-blockhash" ? { blockhash: "stale-blockhash" } : undefined),
    });
    persist();
    return nextFailure;
  };
  const clampedExitPriorityFee = (spike: number): Effect.Effect<number, Error> =>
    Effect.tryPromise({
      try: () =>
        selectedPriorityFeeInstruction(200_000, {
          dynamicMicroLamports: spike,
          microLamports: 0,
          exitMicroLamports: 0,
          maxFeeLamports: 100_000,
        }),
      catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
    }).pipe(
      Effect.map((instruction) =>
        instruction === undefined
          ? 0
          : Number(ComputeBudgetInstruction.decodeSetComputeUnitPrice(instruction).microLamports),
      ),
    );
  const overrides: Partial<AdapterApi> = {
    hasWallet: () => true,
    getWalletAddress: () => state.walletAddress,
    getWalletBalanceUsd: () => Effect.succeed(10_000),
    getWalletHoldings: () => Effect.succeed(holdings()),
    getNativeSolBalance: () => Effect.succeed(BigInt(state.nativeLamports)),
    getTokenBalance: (mint) => Effect.succeed(BigInt(state.tokenBalances[mint] ?? "0")),
    getTokenPrices: (mints) =>
      Effect.succeed(
        Object.fromEntries(
          mints.map((mint) => [
            mint,
            mint === SOL_MINT ? CHAOS_SOL_PRICE_USD : CHAOS_TOKEN_Y_PRICE_USD,
          ]),
        ),
      ),
    getTokenDecimals: (mint) => Effect.succeed(mint === SOL_MINT ? 9 : 6),
    getMintAuthorities: () => Effect.succeed({ mintAuthority: null, freezeAuthority: null }),
    getPoolState: () =>
      Effect.succeed({
        ...pool,
        activeBinId: state.activeBinId ?? 5000,
        currentPrice: state.currentPrice ?? CHAOS_SOL_PRICE_USD,
        timestamp: Date.now(),
      }),
    getBinArray: () => Effect.succeed(makeBinArray(state.activeBinId ?? 5000)),
    getPositions: (poolAddress) =>
      Effect.succeed(
        state.positions
          .filter((position) => position.poolAddress === poolAddress)
          .map((position) => ({ id: position.positionPubKey })),
      ),
    getAllWalletPositions: () => {
      const failures = state.faults?.walletPositionReadFailures ?? 0;
      const used = faultUsage().walletPositionReadFailures;
      if (used < failures) {
        faultUsage().walletPositionReadFailures += 1;
        logFault({ kind: "wallet-positions-read-failure", operation: "getAllWalletPositions" });
        persist();
        return Effect.fail(new Error("HTTP 429 Too Many Requests"));
      }
      return Effect.succeed(state.positions.map(clonePosition));
    },
    getPositionAccountExists: (pubkey) => {
      const probes = state.faults?.presenceProbes;
      const used = faultUsage().presenceProbes;
      const nextProbe = probes?.[used];
      if (nextProbe === undefined) {
        return Effect.succeed(
          state.positions.some((position) => position.positionPubKey === pubkey),
        );
      }
      faultUsage().presenceProbes += 1;
      persist();
      if (nextProbe === "rpc-429" || nextProbe === "rpc-timeout") {
        logFault({
          kind: nextProbe === "rpc-429" ? "presence-rpc-429" : "presence-rpc-timeout",
          operation: "getPositionAccountExists",
        });
        return Effect.fail(
          new Error(
            nextProbe === "rpc-429"
              ? "HTTP 429 Too Many Requests"
              : "RPC request timeout after 15s",
          ),
        );
      }
      return Effect.succeed(nextProbe);
    },
    getPositionValueUsd: (_poolAddress, pubkey) =>
      Effect.succeed(state.positionValuesUsd[pubkey] ?? null),
    enterPosition: (_poolAddress, lowerBinId, upperBinId) =>
      Effect.sync(() => {
        state.counters.entry += 1;
        const signature = `entry-tx-${state.counters.entry}`;
        state.positions = [
          ...state.positions.filter((p) => p.positionPubKey !== CHAOS_POSITION_PK),
          {
            poolAddress: CHAOS_POOL,
            positionPubKey: CHAOS_POSITION_PK,
            lowerBinId,
            upperBinId,
          },
        ];
        state.broadcasts.push({ kind: "entry", signature });
        persist();
      }).pipe(
        Effect.andThen(
          Effect.fail(
            new PositionEnterError({
              message: "Transaction entry-tx-1 unresolved — confirmation timed out",
              poolAddress: CHAOS_POOL,
              positionPubKey: CHAOS_POSITION_PK,
              outcome: "unknown",
              stage: "post_broadcast",
              submittedTxSignature: "entry-tx-1",
            }),
          ),
        ),
      ),
    exitPosition: () =>
      Effect.gen(function* () {
        const failure = takeExitFailure();
        if (failure !== null) {
          return yield* Effect.fail(
            new Error(
              failure === "rpc-429"
                ? "HTTP 429 Too Many Requests"
                : "Transaction simulation failed: Blockhash not found",
            ),
          );
        }
        const spike = state.faults?.priorityFeeMicroLamports;
        const effectivePriorityFee =
          spike === undefined ? null : yield* clampedExitPriorityFee(spike);
        state.counters.exit += 1;
        const signature = `exit-tx-${state.counters.exit}`;
        state.positions = state.positions.filter(
          (position) => position.positionPubKey !== CHAOS_POSITION_PK,
        );
        const detail: ExitBroadcastDetail = {
          recentBlockhash: `fresh-blockhash-${state.counters.exit}`,
        };
        if (effectivePriorityFee !== null && spike !== undefined) {
          detail.priorityFeeMicroLamports = String(effectivePriorityFee);
          detail.priorityFeeSpikeMicroLamports = String(spike);
          detail.activeBinId = String(state.activeBinId ?? 5000);
        }
        state.broadcasts.push({ kind: "exit", signature, detail });
        persist();
        return {
          txSignature: signature,
          txSignatures: [signature],
          withdrawnXAtomic: "10000000",
          withdrawnYAtomic: "0",
          withdrawnUsd: 12.04,
          grossWithdrawnUsd: 15,
          entryOverheadUsd: CHAOS_ENTRY_OVERHEAD_USD,
          tokenXMint: SOL_MINT,
          tokenYMint: CHAOS_TOKEN_Y,
          directLegProceedsUsd: 5,
          pendingFeeXAtomic: "0",
          pendingFeeYAtomic: "0",
          pendingFeeUsd: 0,
          sweptRewards: [],
        };
      }),
    claimFees: (_poolAddress, positionPubKey) =>
      Effect.sync(() => {
        const pending = state.pendingFees[positionPubKey];
        if (pending === undefined || pending.pendingUsd <= 0) {
          return {
            txSignature: "noop-claim",
            feeX: 0,
            feeY: 0,
            platformFeeX: 0,
            platformFeeY: 0,
            netFeeX: 0,
            netFeeY: 0,
            netFeesUsd: 0,
          };
        }
        state.counters.claim += 1;
        const signature = `claim-tx-${state.counters.claim}`;
        state.pendingFees[positionPubKey] = {
          feeX: 0,
          feeY: 0,
          netFeeX: 0,
          netFeeY: 0,
          netFeesUsd: 0,
          pendingUsd: 0,
        };
        state.broadcasts.push({ kind: "claim", signature });
        persist();
        return {
          txSignature: signature,
          feeX: pending.feeX,
          feeY: pending.feeY,
          platformFeeX: 0,
          platformFeeY: 0,
          netFeeX: pending.netFeeX,
          netFeeY: pending.netFeeY,
          netFeesUsd: pending.netFeesUsd,
        };
      }),
    getClaimableFeesUsd: (_poolAddress, positionPubKey) =>
      Effect.succeed(state.pendingFees[positionPubKey]?.pendingUsd ?? 0),
    claimRewards: () =>
      Effect.succeed({
        skipped: true,
        skipReason: "no pending rewards",
        txSignatures: [],
        rewards: [],
      }),
    quoteSwap: (request) => Effect.succeed(settlementQuote(request)),
    prepareSwap: (quote) =>
      Effect.succeed({
        quote,
        transactionBase64: JSON.stringify({
          inputMint: quote.request.inputMint,
          outputMint: quote.request.outputMint,
          amountAtomic: quote.request.amountAtomic.toString(),
          outAmountAtomic: quote.outAmountAtomic.toString(),
        }),
        transactionFormat: "versioned",
        preparedAt: Date.now(),
      }),
    simulateSwap: () => Effect.succeed({ successful: true, logs: [], unitsConsumed: null }),
    submitSwap: (prepared, onBroadcast) =>
      Effect.gen(function* () {
        const payload = parsePreparedPayload(prepared.transactionBase64);
        state.counters.swap += 1;
        const signature = `swap-tx-${state.counters.swap}`;
        const amountAtomic = BigInt(payload.amountAtomic);
        const outAmountAtomic = BigInt(payload.outAmountAtomic);
        const balance = BigInt(state.tokenBalances[payload.inputMint] ?? "0");
        const nextBalance = balance > amountAtomic ? balance - amountAtomic : 0n;
        state.tokenBalances[payload.inputMint] = nextBalance.toString();
        state.nativeLamports = (BigInt(state.nativeLamports) + outAmountAtomic).toString();
        state.swapReceipts[signature] = {
          status: "confirmed",
          outputAtomic: payload.outAmountAtomic,
          feeAtomic: "0",
          inputMint: payload.inputMint,
          outputMint: payload.outputMint,
          amountInAtomic: payload.amountAtomic,
        };
        state.broadcasts.push({
          kind: "settlement-swap",
          signature,
          detail: { amountAtomic: payload.amountAtomic },
        });
        persist();
        if (onBroadcast !== undefined) yield* onBroadcast(signature);
        return signature;
      }),
    getSwapStatus: (signature) => {
      const receipt = state.swapReceipts[signature];
      if (receipt === undefined)
        return Effect.succeed({ state: "not_found" as const, error: null });
      return Effect.succeed({
        state: receipt.status,
        error: receipt.status === "failed" ? "failed" : null,
      });
    },
    getConfirmedSwapOutput: (signature) => {
      const receipt = state.swapReceipts[signature];
      if (receipt === undefined || receipt.status !== "confirmed") {
        return Effect.succeed(null);
      }
      return Effect.succeed({
        outputAtomic: BigInt(receipt.outputAtomic),
        feeAtomic: BigInt(receipt.feeAtomic),
      });
    },
  };
  return makeAdapter({ [CHAOS_POOL]: pool }, overrides);
}
