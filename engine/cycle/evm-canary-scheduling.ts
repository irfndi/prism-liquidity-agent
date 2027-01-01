/**
 * Autonomous EVM micro-canary lane scheduling.
 *
 * Forked from the PROGRAM fiber (not the initial Solana cycle) exactly like the
 * venue paper refresh loops, so it survives past cycle one and is interrupted
 * on shutdown. The loop is sequential — a tick can never overlap the next —
 * and it never touches the Solana scan loop or its state.
 *
 * The lane is idle (and does not fork) when:
 *  - Solana `PAPER_TRADING=true` (the EVM live lane is a live surface);
 *  - neither `EVM_LIVE_ENABLED` nor a configured pool allowlist is present;
 *  - the configured chain has no RPC URL or no local signer;
 *  - `EVM_LIVE_NATIVE_PRICE_USD` is unset (gas cannot be priced honestly).
 * Every idle reason is logged once with actionable text.
 */
import type { Database } from "bun:sqlite";
import * as Effect from "effect/Effect";
import type * as Fiber from "effect/Fiber";
import type { AppConfig } from "../config-service.js";
import { EVM_LIVE_DEFAULTS } from "../config/evm-live-defaults.js";
import { createEvmCanaryLedger } from "../evm-canary-ledger.js";
import { loadEvmLocalAccount } from "../evm-wallet-keystore.js";
import { createLogger } from "../logger.js";
import type { DbApi } from "../services.js";
import type { EvmCanaryPolicy } from "../venues/evm-canary-decision.js";
import { runEvmCanaryTick } from "../venues/evm-canary-lane.js";
import {
  EVM_LIVE_DEFAULT_MAX_GAS_USD,
  EVM_LIVE_HARD_MAX_SIZE_USD,
  EVM_LIVE_SETTLEMENT_TOKENS,
  createSequentialNonceManager,
} from "../venues/evm-live-guardrails.js";
import { createViemEvmExecutionPort } from "../venues/evm-viem-port.js";

const logger = createLogger("evm-canary-lane");

export interface EvmCanarySchedulingRuntime {
  readonly config: AppConfig;
  readonly db: DbApi;
  readonly shuttingDown: boolean;
  evmCanaryLaneFiber: Fiber.Fiber<void, never> | null;
}

/** Map the resolved AppConfig onto the pure decision policy. */
// oxlint-disable-next-line complexity -- config-to-policy fallback mapping.
function evmCanaryPolicyFromConfig(config: AppConfig): EvmCanaryPolicy {
  return {
    enabled: config.evmLiveEnabled === true,
    paperTrading: config.paperTrading === true,
    chain: config.evmLiveChain === "bsc" ? "bsc" : "base",
    pools: config.evmLivePools ?? [],
    maxSizeUsd: config.evmLiveMaxSizeUsd ?? EVM_LIVE_HARD_MAX_SIZE_USD,
    maxGasUsd: config.evmLiveMaxGasUsd ?? EVM_LIVE_DEFAULT_MAX_GAS_USD,
    maxHoldMs: config.evmLiveMaxHoldMs ?? EVM_LIVE_DEFAULTS.maxHoldMs,
    entryCooldownMs: config.evmLiveEntryCooldownMs ?? EVM_LIVE_DEFAULTS.entryCooldownMs,
    maxDailyEntries: config.evmLiveMaxDailyEntries ?? EVM_LIVE_DEFAULTS.maxDailyEntries,
    maxDailyLossUsd: config.evmLiveMaxDailyLossUsd ?? EVM_LIVE_DEFAULTS.maxDailyLossUsd,
    maxDailyGasUsd: config.evmLiveMaxDailyGasUsd ?? EVM_LIVE_DEFAULTS.maxDailyGasUsd,
    exitLossPct: config.evmLiveExitLossPct ?? EVM_LIVE_DEFAULTS.exitLossPct,
    lowerDropPct: config.evmLiveRangeLowerDropPct ?? EVM_LIVE_DEFAULTS.rangeLowerDropPct,
    upperDropPct: config.evmLiveRangeUpperDropPct ?? EVM_LIVE_DEFAULTS.rangeUpperDropPct,
    nativePriceUsd: config.evmLiveNativePriceUsd ?? EVM_LIVE_DEFAULTS.nativePriceUsd,
  };
}

interface EvmCanaryRpcConfig {
  readonly envKey: string;
  readonly url: string | null;
}

function rpcUrlFor(chain: EvmCanaryPolicy["chain"]): EvmCanaryRpcConfig {
  const envKey = chain === "base" ? "BASE_RPC_URL" : "BSC_RPC_URL";
  const raw = process.env[envKey]?.trim() ?? "";
  return { envKey, url: raw.length === 0 ? null : raw };
}

function runLoop(
  deps: Parameters<typeof runEvmCanaryTick>[0],
  intervalMs: number,
  isShuttingDown: () => boolean,
  hasWork: () => Effect.Effect<boolean, never>,
): Effect.Effect<void, never> {
  return Effect.gen(function* () {
    while (!isShuttingDown()) {
      if (!(yield* hasWork())) return;
      yield* runEvmCanaryTick(deps, Date.now());
      if (isShuttingDown()) return;
      yield* Effect.sleep(intervalMs);
    }
  });
}

/**
 * Resolve the lane's dependencies and fork its loop. Returns without forking
 * (after one actionable log line) whenever the environment cannot run it.
 */
export function forkEvmCanaryLane(rt: EvmCanarySchedulingRuntime): Effect.Effect<void, never> {
  // oxlint-disable-next-line complexity -- startup gate: ledger rows, paper/disabled, RPC/signer readiness.
  return Effect.gen(function* () {
    const policy = evmCanaryPolicyFromConfig(rt.config);
    // SAFETY: DbApi.db is the bun:sqlite Database opened by DbLive (the
    // service contract always exposes it); the lane owns no connection and
    // never closes it.
    const ledger = createEvmCanaryLedger(rt.db.db as Database);
    // An open/pending row must be reconciled even when the lane is disabled,
    // in paper mode, pool-less or missing a gas price: exit sovereignty comes
    // before every ENTER gate.
    const open = yield* readLedgerRows(() => ledger.listOpenEvmCanaryTrades(policy.chain));
    const pending = yield* readLedgerRows(() => ledger.listPendingEvmCanaryTrades(policy.chain));
    if (!open.ok || !pending.ok) {
      logger.warn("[evm-lane] idle: ledger unavailable at startup", {
        error: open.ok ? (pending.ok ? "" : pending.error) : open.error,
      });
      return;
    }
    const hasActive = open.value.length + pending.value.length > 0;
    if (!hasActive) {
      if (policy.paperTrading) {
        logger.info("[evm-lane] idle: PAPER_TRADING=true (no open position to exit)", {
          chain: policy.chain,
        });
        return;
      }
      if (!policy.enabled || policy.pools.length === 0) return;
    }
    if (!hasActive && policy.nativePriceUsd <= 0) {
      logger.warn(
        "[evm-lane] idle: EVM_LIVE_NATIVE_PRICE_USD is unset; gas cannot be priced and no transaction is sent",
        { chain: policy.chain },
      );
      return;
    }
    const rpc = rpcUrlFor(policy.chain);
    if (rpc.url === null) {
      logger.warn("[evm-lane] idle: RPC URL is not configured (URL never logged)", {
        chain: policy.chain,
        envKey: rpc.envKey,
        hasActive,
      });
      return;
    }
    const loaded = loadEvmLocalAccount({ live: true });
    if (!loaded.ok) {
      logger.warn("[evm-lane] idle: local EVM signer unavailable", {
        error: loaded.error,
        hasActive,
      });
      return;
    }
    let port;
    try {
      port = createViemEvmExecutionPort({
        chain: policy.chain,
        rpcUrl: rpc.url,
        account: loaded.account,
      });
    } catch (cause) {
      logger.warn("[evm-lane] idle: EVM transport could not be created (URL never logged)", {
        error: cause instanceof Error ? cause.message : "non-Error",
      });
      return;
    }
    const chainId = EVM_LIVE_SETTLEMENT_TOKENS[policy.chain].chainId;
    const nonceManager = createSequentialNonceManager({
      chainId,
      ownerAddress: loaded.account.address,
      port,
    });
    const intervalMs = rt.config.evmLiveScanIntervalMs ?? EVM_LIVE_DEFAULTS.scanIntervalMs;
    logger.info("[evm-lane] started", {
      chain: policy.chain,
      chainId,
      enabled: policy.enabled,
      paperTrading: policy.paperTrading,
      pools: policy.pools.length,
      hasActive,
      scanIntervalMs: intervalMs,
      nativePriceUsd: policy.nativePriceUsd,
    });
    const hasWork = () =>
      policy.enabled && !policy.paperTrading && policy.pools.length > 0
        ? Effect.succeed(true)
        : Effect.gen(function* () {
            const rows = yield* readLedgerRows(() => ledger.listOpenEvmCanaryTrades(policy.chain));
            const pendingRows = yield* readLedgerRows(() =>
              ledger.listPendingEvmCanaryTrades(policy.chain),
            );
            if (!rows.ok || !pendingRows.ok) return true;
            return rows.value.length + pendingRows.value.length > 0;
          });
    rt.evmCanaryLaneFiber = yield* Effect.forkChild(
      runLoop(
        {
          policy,
          ledger,
          port,
          nonceManager,
          adverseStreak: new Map<string, number>(),
        },
        intervalMs,
        () => rt.shuttingDown,
        hasWork,
      ),
    );
  }).pipe(
    Effect.catchCause((cause) =>
      Effect.sync(() => {
        logger.warn("[evm-lane] scheduling failed (fail-open)", { error: String(cause) });
      }),
    ),
  );
}

function readLedgerRows<T>(
  run: () => Effect.Effect<T, Error>,
): Effect.Effect<
  { readonly ok: true; readonly value: T } | { readonly ok: false; readonly error: string },
  never
> {
  return run().pipe(
    Effect.map((value) => ({ ok: true as const, value })),
    Effect.catch((error) => Effect.succeed({ ok: false as const, error: error.message })),
  );
}
