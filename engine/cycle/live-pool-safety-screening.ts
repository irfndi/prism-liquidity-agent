/**
 * Freeze/blacklist/token-risk safety screening and holder-cluster gating split
 * out of live-pool-screening.ts.
 */

import * as Effect from "effect/Effect";

import { BlacklistError } from "../errors.js";
import {
  isStableOrSol,
  isMintAuthorityRunnerExemptLeg,
  mintAuthorityRejectReason,
} from "../market-gate.js";
import { addBoundedSet } from "../bounded-collections.js";
import { classifyPoolStockExposure } from "../stock-lookalike.js";
import { evaluateQuoteAllowlist } from "../quote-allowlist.js";
import { MAX_TRACKED_POOL_STATE } from "./cycle-support.js";
import { failOpenPromise } from "../promise-seam.js";
import { devBlocklistPolicyFromConfig, findDevBlocklistedDeployer } from "../dev-blocklist.js";
import { consultTokenRisks } from "../token-risk-service.js";
import { AgentDecision, PoolState } from "../types.js";
import { logger } from "./cycle-support.js";
import { evaluateHolderClusterGate, holderClusterGateConfig } from "./holder-cluster-gate.js";
import {
  describeExemptedFreezeLegs,
  hasUntrustedFreeze,
  isFreezeAuthorityEnabled,
  isTrustedMint,
  resolveMintAuthority,
  tokenRiskScreeningEnabled,
} from "./program-policy.js";
import { currentEquityUsd, maxEntrySizeUsdFor } from "./runtime-capital.js";
import type { DiscoveredPool } from "../contracts/adapter-types.js";
import type { MeteoraPoolStats } from "../services.js";
import type { TokenRiskSignal } from "../token-risk-service.js";
import type {
  UniverseSafetyExclusion,
  UniverseSafetyExclusionKind,
} from "../universe-safety-exclusion.js";
import { buildUniverseSafetyExclusion } from "../universe-safety-exclusion.js";
import type { FreezeLegStatus, FreezeTrustClassification } from "./live-program-model.js";
import type { LiveProgramRuntime } from "./live-program-types.js";

type SafetyScreeningHelpers = Pick<
  LiveProgramRuntime,
  | "classifyFreezeTrust"
  | "screenPoolSafety"
  | "screenHolderClusters"
  | "recordHolderClusterRejection"
  | "screenFreezeAuthority"
  | "classifyFreezeLegs"
  | "describeFreezeLegs"
  | "resolveUnknownFreezeLegs"
>;

type SafetyScreeningRuntime = Pick<
  LiveProgramRuntime,
  | "config"
  | "adapter"
  | "audit"
  | "db"
  | "memory"
  | "blacklist"
  | "strategy"
  | "launchScanPools"
  | "marketScanPools"
  | "launchRankedByAddress"
  | "marketRankedByAddress"
  | "stockLookalikeWarnedPools"
  | "rejectCandidatesForPool"
  | "paperCashUsd"
  | "paperRentLockedUsd"
  | "lastWalletBalanceUsd"
  | "trackedPositions"
  | "entrySolPriceUsd"
  | "liveCycleSolPriceUsd"
  | "classifyFreezeTrust"
  | "screenHolderClusters"
  | "recordHolderClusterRejection"
  | "screenFreezeAuthority"
  | "classifyFreezeLegs"
  | "describeFreezeLegs"
  | "resolveUnknownFreezeLegs"
>;

export function createSafetyScreeningHelpers(rt: SafetyScreeningRuntime): SafetyScreeningHelpers {
  function classifyFreezeTrust(
    pool: PoolState,
    datapiStats: MeteoraPoolStats | null,
    authX: Effect.Success<ReturnType<typeof rt.adapter.getMintAuthorities>> | null,
    authY: Effect.Success<ReturnType<typeof rt.adapter.getMintAuthorities>> | null,
  ): FreezeTrustClassification {
    const freezeEnabledX = isFreezeAuthorityEnabled(
      datapiStats?.tokenXFreezeAuthorityDisabled,
      authX?.freezeAuthority,
    );
    const freezeEnabledY = isFreezeAuthorityEnabled(
      datapiStats?.tokenYFreezeAuthorityDisabled,
      authY?.freezeAuthority,
    );
    const trustedX = isTrustedMint(rt.config.stablecoinMints, pool.tokenX);
    const trustedY = isTrustedMint(rt.config.stablecoinMints, pool.tokenY);
    return {
      freezeEnabledX,
      freezeEnabledY,
      trustedX,
      trustedY,
      untrustedFreezeX: hasUntrustedFreeze(freezeEnabledX, trustedX),
      untrustedFreezeY: hasUntrustedFreeze(freezeEnabledY, trustedY),
    };
  }
  // Safety screening (fail-closed on positive signals, fail-open on
  // transport errors): Data-API flags, on-chain authorities, blacklists,
  // freeze-authority screening via the token-risk overlay. Returns a
  // rejected HOLD decision, or null when the pool passes.
  // oxlint-disable-next-line complexity -- ordered safety gate chain (blacklist, authorities, Token-2022, mint, freeze).
  function screenPoolSafety(
    poolAddress: string,
    cycleId: string,
    pool: PoolState,
    datapiStats: MeteoraPoolStats | null,
    poolFeeAprPct: number,
    runnerConsecutiveCount: number,
    runnerAprOutlier: boolean,
    preservedDiscoveryFallback: boolean,
    preRunnerOnly = false,
  ): Effect.Effect<
    {
      rejections: ReadonlyArray<AgentDecision> | null;
      mintAuthorityRunnerExempt: boolean;
      /**
       * True only when rejection came from a deterministic pre-runner gate
       * (Token-2022 raw safety screen, transfer-fee screen, or the
       * config-driven stock-lookalike symbol screen). Used solely by
       * the positionless cached-rejection fast path to skip getPoolState;
       * runner-exemption-dependent gates never take it.
       */
      preRunnerRejection: boolean;
      /** #591: persistable exclusion for deterministic pre-runner rejections
       *  on successful mint reads; null otherwise (transient read failures
       *  and runner-dependent gates never persist an exclusion). */
      universeSafetyExclusion: UniverseSafetyExclusion | null;
    },
    never
  > {
    const recordSafetyWarning = (content: string) =>
      rt.memory
        .upsert({ category: "warning", content, poolAddress })
        .pipe(Effect.catch(() => Effect.void));
    const rejectForSafety = (reason: string): Effect.Effect<ReadonlyArray<AgentDecision>> =>
      Effect.gen(function* () {
        logger.warn("Pool rejected by safety screening", { pool: poolAddress, reason });
        yield* rt.audit
          .recordDecision({
            timestamp: Date.now(),
            cycleId,
            poolAddress,
            action: "HOLD",
            confidence: 0,
            reasoning: `[safety] ${reason}`,
            riskResult: { approved: false, reason: `[safety] ${reason}` },
            executed: false,
            paperTrading: rt.config.paperTrading,
          })
          .pipe(Effect.catch(() => Effect.void));
        yield* recordSafetyWarning(`Safety screening rejected ${poolAddress}: ${reason}`);
        return [];
      });
    // oxlint-disable-next-line complexity -- ordered safety gate chain (blacklist, authorities, Token-2022, mint, freeze).
    return Effect.gen(function* () {
      // #591: a persistable exclusion is built ONLY from a deterministic
      // pre-runner rejection on a successful mint read. The entry is
      // fingerprint-bound to the pool's mints + the transfer-fee flag, so a
      // config flip or changed pair re-screens instead of staying excluded.
      const exclusionFor = (
        kind: UniverseSafetyExclusionKind,
        reason: string,
      ): UniverseSafetyExclusion | null =>
        buildUniverseSafetyExclusion({
          poolAddress,
          tokenX: pool.tokenX,
          tokenY: pool.tokenY,
          kind,
          reason,
          allowTransferFeeTokens: rt.config.allowTransferFeeTokens === true,
          nowMs: Date.now(),
        });
      // 1. Meteora Data API flags: is_blacklisted, freeze_authority_disabled.
      // The positionless cached-safety probe deliberately starts at the mint
      // screen so a non-pre-runner rejection is never audited twice.
      if (!preRunnerOnly && datapiStats !== null && datapiStats.isBlacklisted !== false) {
        const isBlacklisted = datapiStats.isBlacklisted === true;
        const blacklistReason = isBlacklisted
          ? "Meteora Data API flags pool as blacklisted"
          : "Meteora Data API blacklist flag is missing or invalid";
        // The only verdict quarantined on the candidate: a third-party
        // blacklist that is never exempted by any config flag, so there is no
        // operator action that could legitimately rehabilitate it. A verdict
        // preserved from a DISCOVERY fallback (an unexpired universe row, or a
        // suspicious cached row kept after a FAILED detail refresh) blocks entry
        // but is NOT terminal — a later successful detail response with explicit
        // false clears it. A cache hit on a real detail response is current
        // verdict provenance and DOES quarantine.
        if (isBlacklisted && !preservedDiscoveryFallback) {
          yield* rt.rejectCandidatesForPool(poolAddress, blacklistReason);
        }
        return {
          rejections: yield* rejectForSafety(blacklistReason),
          mintAuthorityRunnerExempt: false,
          preRunnerRejection: false,
          universeSafetyExclusion: null,
        };
      }
      // 1a. Quote-token allowlist: the quote leg (token Y) must be an
      //     allowlisted quote mint (default SOL + USDC + USDT + PYUSD + EURC). Rejects
      //     exotic quote pools (SOL/HYPE, memecoin/SPCX, meme/meme) with an audited
      //     `[quote-allowlist]` decision before any capital is risked. An
      //     explicit empty allowlist disables the gate (legacy compatibility).
      //     Config-dependent (never a persisted universe exclusion).
      const quoteAllowlist = evaluateQuoteAllowlist({
        tokenX: pool.tokenX,
        tokenY: pool.tokenY,
        tokenXSymbol: pool.tokenXSymbol,
        tokenYSymbol: pool.tokenYSymbol,
        allowedQuoteMints: rt.config.allowedQuoteMints,
      });
      if (!quoteAllowlist.allowed) {
        return {
          rejections: yield* rejectForSafety(
            quoteAllowlist.reason ??
              "[quote-allowlist] quote leg (token Y) is not an allowlisted quote mint",
          ),
          mintAuthorityRunnerExempt: false,
          preRunnerRejection: true,
          universeSafetyExclusion: null,
        };
      }
      // 1b. Stock-lookalike screen: a leg symbol imitating a curated US
      //     equity ticker (TSLA, $TSLA, TSLAx, SPYx, ...) on a mint that is
      //     NOT operator-curated in RWA_MINTS. Opt-in: with the flag off this
      //     is a session-once warning and admission is byte-identical.
      const stockExposure = classifyPoolStockExposure({
        tokenXSymbol: pool.tokenXSymbol,
        tokenXMint: pool.tokenX,
        tokenYSymbol: pool.tokenYSymbol,
        tokenYMint: pool.tokenY,
        rwaMints: rt.config.rwaMints,
      });
      if (stockExposure.isStockLookalike) {
        const symbol = stockExposure.lookalikeSymbol ?? "unknown";
        const ticker = stockExposure.matchedTicker ?? "unknown";
        const reason =
          `[stock-lookalike] ${symbol} imitates the US equity ticker ${ticker}, but its mint is not in RWA_MINTS ` +
          "— add the mint to RWA_MINTS if it is a legitimate tokenized equity, or set " +
          "BLOCK_STOCK_LOOKALIKES=false to admit lookalikes";
        if (rt.config.blockStockLookalikes === true) {
          return {
            rejections: yield* rejectForSafety(reason),
            mintAuthorityRunnerExempt: false,
            preRunnerRejection: true,
            universeSafetyExclusion: null,
          };
        }
        const warned = (rt.stockLookalikeWarnedPools ??= new Set<string>());
        if (!warned.has(poolAddress)) {
          logger.warn("Stock lookalike admitted (BLOCK_STOCK_LOOKALIKES is off)", {
            pool: poolAddress,
            symbol,
            matchedTicker: ticker,
            hint: "add the mint to RWA_MINTS if it is a legitimate tokenized equity, or set BLOCK_STOCK_LOOKALIKES=true to reject lookalikes",
          });
          addBoundedSet(warned, poolAddress, MAX_TRACKED_POOL_STATE);
        }
      }
      // 2. On-chain mint accounts: mint authority doubles as the documented
      //    deployer fallback for the deployer blacklist.
      type MintAuthorityOutcome =
        | {
            readonly ok: true;
            readonly auth: Effect.Success<ReturnType<typeof rt.adapter.getMintAuthorities>>;
          }
        | { readonly ok: false; readonly error: string };
      const fetchAuthorities = (mint: string): Effect.Effect<MintAuthorityOutcome, never> =>
        rt.adapter.getMintAuthorities(mint).pipe(
          Effect.map((auth) => ({ ok: true as const, auth })),
          Effect.catch((err) => {
            const error = err instanceof Error ? err.message : String(err);
            logger.warn(
              "Mint authority fetch failed — skipping on-chain authority screening (fail-open in paper; live Token-2022 fails closed)",
              { pool: poolAddress, mint, err: String(err) },
            );
            return Effect.succeed({ ok: false as const, error });
          }),
        );
      const [authorityOutcomeX, authorityOutcomeY] = yield* Effect.all(
        [fetchAuthorities(pool.tokenX), fetchAuthorities(pool.tokenY)],
        { concurrency: 2 },
      );
      const authX = authorityOutcomeX.ok ? authorityOutcomeX.auth : null;
      const authY = authorityOutcomeY.ok ? authorityOutcomeY.auth : null;
      // Deterministic Token-2022 raw-TLV safety screen (both legs). Dangerous
      // extensions are hard-rejected in live AND paper; RPC/decode failures
      // fail CLOSED on live ENTER (paper keeps its fail-open resilience).
      function checkToken2022Safety() {
        const failures: string[] = [];
        // #591: only a successful read that found unsafe extensions is a
        // deterministic, persistable rejection. A failed read (transient
        // RPC outage) still rejects fail-closed below, but must never be
        // persisted as an exclusion — it re-screens next cycle instead.
        const deterministicFailures: string[] = [];
        const legs = [
          { mint: pool.tokenX, symbol: pool.tokenXSymbol, auth: authX, outcome: authorityOutcomeX },
          { mint: pool.tokenY, symbol: pool.tokenYSymbol, auth: authY, outcome: authorityOutcomeY },
        ];
        for (const leg of legs) {
          if (!leg.outcome.ok) {
            if (rt.config.paperTrading !== true) {
              failures.push(
                `${leg.symbol} (${leg.mint}): mint safety read failed — ${leg.outcome.error} (fail-closed on live ENTER)`,
              );
            }
            continue;
          }
          if (leg.auth?.token2022Safe === false) {
            const reasons =
              leg.auth.token2022RejectReasons !== undefined &&
              leg.auth.token2022RejectReasons.length > 0
                ? leg.auth.token2022RejectReasons.join("; ")
                : "unsafe Token-2022 mint extension";
            const failure = `${leg.symbol} (${leg.mint}): ${reasons}`;
            failures.push(failure);
            deterministicFailures.push(failure);
          }
        }
        if (failures.length === 0) return { reject: null, deterministicReject: null };
        return {
          reject: `[token2022-screen] ${failures.join("; ")}`,
          deterministicReject:
            deterministicFailures.length > 0
              ? `[token2022-screen] ${deterministicFailures.join("; ")}`
              : null,
        };
      }

      const token2022Screen = checkToken2022Safety();
      if (token2022Screen.reject !== null) {
        return {
          rejections: yield* rejectForSafety(token2022Screen.reject),
          mintAuthorityRunnerExempt: false,
          preRunnerRejection: true,
          universeSafetyExclusion:
            token2022Screen.deterministicReject !== null
              ? exclusionFor("token2022", token2022Screen.deterministicReject)
              : null,
        };
      }
      // G5 transfer-tax screen (rule: abnormal transfer taxes are
      // inadmissible — high fees never override a failed safety gate).
      function checkTransferFeeLegs(): Effect.Effect<string | null, never> {
        if (rt.config.allowTransferFeeTokens === true) return Effect.succeed(null);
        const feeLegs = [
          { mint: pool.tokenX, symbol: pool.tokenXSymbol, auth: authX },
          { mint: pool.tokenY, symbol: pool.tokenYSymbol, auth: authY },
        ];
        const feeChargingLegs = feeLegs.filter((leg) => leg.auth?.transferFeeEnabled === true);
        if (feeChargingLegs.length === 0) return Effect.succeed(null);
        return Effect.succeed(
          `leg ${feeChargingLegs
            .map((leg) => leg.symbol)
            .join(", ")} charges a transfer fee (ALLOW_TRANSFER_FEE_TOKENS not enabled)`,
        );
      }

      const feeReject = yield* checkTransferFeeLegs();
      if (feeReject) {
        // NOT a candidate quarantine: whether a transfer-fee leg is allowed is
        // config-dependent (ALLOW_TRANSFER_FEE_TOKENS), so the verdict must stay
        // re-evaluable. `rejected` has no outgoing edge.
        return {
          rejections: yield* rejectForSafety(feeReject),
          mintAuthorityRunnerExempt: false,
          preRunnerRejection: true,
          // Successful mint read(s) proved a charging fee leg and fees are
          // disallowed right now; the fingerprint carries the flag, so
          // ALLOW_TRANSFER_FEE_TOKENS=true re-screens instead of excluding.
          universeSafetyExclusion: exclusionFor("transfer-fee", feeReject),
        };
      }
      if (preRunnerOnly) {
        return {
          rejections: null,
          mintAuthorityRunnerExempt: false,
          preRunnerRejection: false,
          universeSafetyExclusion: null,
        };
      }
      // ─── Hot-lane rug precondition — mint authority (market-scan/runner) ──
      // A non-trusted leg with a live mint authority (not renounced) lets the
      // dev mint+dump. Trusted legs (stables + SOL) are exempt.
      // AX-R: a runner-classified pool (datapi APR at/above the runner floor,
      // persistence-confirmed) whose minted leg has freeze disabled and a real
      // holder base is exempted by `isMintAuthorityRunnerExemptLeg`; the entry
      // is then size-capped at launch sizing via the threaded flag. Holders
      // come from the ranked universe row (PoolState/datapiStats carry none);
      // unknown holders fail closed inside the predicate.
      function runnerExemptMintSet(): ReadonlySet<string> {
        const discovered = rt.marketRankedByAddress.get(poolAddress)?.pool;
        const holdersFor = (mint: string): number | undefined =>
          discovered === undefined
            ? undefined
            : mint === discovered.tokenX
              ? discovered.tokenXHolders
              : mint === discovered.tokenY
                ? discovered.tokenYHolders
                : undefined;
        const legParams = (
          mint: string,
          auth: { mintAuthority: string | null; freezeAuthority: string | null } | null,
        ) => ({
          allowMintAuthorityRunner: rt.config.marketScanAllowMintAuthorityRunner,
          runnerEnabled: rt.config.marketScanRunnerEnabled,
          statsSource: pool.statsSource,
          feeAprPct: poolFeeAprPct,
          runnerMinFeeApr: rt.config.marketScanRunnerMinFeeApr,
          consecutiveAboveFloor: runnerConsecutiveCount,
          confirmCycles: rt.config.marketScanRunnerConfirmCycles,
          aprOutlier: runnerAprOutlier,
          // Screening only asks whether the exemption's size cap is ENABLED
          // (nonzero); the equity-scaled clamp is applied at entry sizing via
          // rt.runnerMaxSizeUsdFor.
          maxSizeUsd: rt.config.marketScanMintAuthorityRunnerMaxSizeUsd,
          freezeDisabled: auth !== null && auth.freezeAuthority === null,
          holders: holdersFor(mint),
          minHolders: rt.config.marketScanMinHolders ?? 1000,
        });
        const stablecoinMints = rt.config.stablecoinMints ?? new Set<string>();
        const legExempt = (
          mint: string,
          auth: { mintAuthority: string | null; freezeAuthority: string | null } | null,
        ): boolean => {
          if (auth?.mintAuthority == null) return false;
          if (isStableOrSol(mint, stablecoinMints)) return false;
          return isMintAuthorityRunnerExemptLeg(legParams(mint, auth));
        };
        const exempt = new Set<string>();
        if (legExempt(pool.tokenX, authX)) exempt.add(pool.tokenX);
        if (legExempt(pool.tokenY, authY)) exempt.add(pool.tokenY);
        return exempt;
      }
      function checkMintAuthorityGate(): Effect.Effect<
        { reject: string | null; runnerExempt: boolean },
        never
      > {
        if (!rt.marketScanPools.has(poolAddress)) {
          // The renounce REJECT stays market-scan-only (watchlist/launch
          // pools were never renounce-gated), but a runner-classified pool
          // admitted via any managed path still carries the AX-R size cap
          // when the exemption conditions hold — the cap is a launch-dispatch
          // safeguard, not a market-membership perk.
          return Effect.succeed({
            reject: null,
            runnerExempt: runnerExemptMintSet().size > 0,
          });
        }
        const exemptMints = runnerExemptMintSet();
        const reject = mintAuthorityRejectReason(
          [
            {
              symbol: pool.tokenXSymbol,
              mint: pool.tokenX,
              mintAuthority: authX?.mintAuthority,
              verified: datapiStats?.tokenXVerified ?? undefined,
            },
            {
              symbol: pool.tokenYSymbol,
              mint: pool.tokenY,
              mintAuthority: authY?.mintAuthority,
              verified: datapiStats?.tokenYVerified ?? undefined,
            },
          ],
          rt.config.stablecoinMints ?? new Set<string>(),
          rt.config.marketScanRequireRenouncedMint,
          rt.config.marketScanVerifiedExemptMinTvlUsd,
          pool.tvlUsd,
          exemptMints,
        );
        return Effect.succeed({
          reject,
          runnerExempt: reject === null && exemptMints.size > 0,
        });
      }

      const mintGate = yield* checkMintAuthorityGate();
      if (mintGate.reject) {
        // Runner-exemption-dependent (AX-R): never persisted as an exclusion —
        // a later runner classification could legitimately exempt this leg.
        return {
          rejections: yield* rejectForSafety(mintGate.reject),
          mintAuthorityRunnerExempt: false,
          preRunnerRejection: false,
          universeSafetyExclusion: null,
        };
      }
      const mintAuthorityRunnerExempt = mintGate.runnerExempt;
      if (mintAuthorityRunnerExempt) {
        logger.info(
          "[mint-authority-runner] Live mint authority exempted for runner pool — entry will be size-capped",
          { pool: poolAddress },
        );
      }
      // 2b. Auto-learned dev-blocklist (opt-in, default OFF): a confirmed rug
      //     quarantines the rugged token's on-chain mint authority, the
      //     documented deployer fallback. ENTER-only — EXIT, settlement and
      //     claims never consult this gate, and a manual allowlist entry wins
      //     over every learned row. Disabled policy performs no metadata read.
      const devBlocklistRejection = yield* findDevBlocklistedDeployer(
        rt.db,
        devBlocklistPolicyFromConfig(rt.config),
        {
          deployers: [resolveMintAuthority(authX) ?? null, resolveMintAuthority(authY) ?? null],
          nowMs: Date.now(),
        },
      );
      if (devBlocklistRejection !== null) {
        return {
          rejections: yield* rejectForSafety(
            `[dev-blocklist] deployer ${devBlocklistRejection.deployer} quarantined from a confirmed rug until ${new Date(devBlocklistRejection.expiresAtMs).toISOString()} — ENTER rejected (DEV_BLOCKLIST_ALLOWLIST exempts)`,
          ),
          mintAuthorityRunnerExempt: false,
          preRunnerRejection: false,
          universeSafetyExclusion: null,
        };
      }
      // Deterministic local rejection precedes any network lookup: a pool
      // whose token or deployer is already in the loaded blacklist rejects
      // here, without consuming the token-risk overlay's fetch budget/timeout.
      const blacklistRejection = yield* rt.blacklist
        .checkPool(
          poolAddress,
          pool.tokenX,
          pool.tokenY,
          resolveMintAuthority(authX),
          resolveMintAuthority(authY),
        )
        .pipe(
          // SAFETY: The preceding branch or fixture establishes the asserted contract before this operation.
          Effect.as(null as string | null),
          Effect.catchIf(
            (err): err is BlacklistError => err instanceof BlacklistError,
            (err) => Effect.succeed(err.message),
          ),
          Effect.catch((err) => {
            logger.warn("Blacklist check failed — proceeding (fail-open)", {
              pool: poolAddress,
              err: String(err),
            });
            return Effect.succeed(null);
          }),
        );
      if (blacklistRejection !== null) {
        // NOT a candidate quarantine: the token/deployer blacklist is
        // operator-maintained, so a later correction must be able to recover
        // the candidate. `rejected` has no outgoing edge.
        return {
          rejections: yield* rejectForSafety(blacklistRejection),
          mintAuthorityRunnerExempt: false,
          preRunnerRejection: false,
          universeSafetyExclusion: null,
        };
      }

      // 4. Freeze authority screening: a freeze-enabled untrusted leg is
      //    adjudicated by the lazy Jupiter/Data-API token-risk overlay.
      const freezeRejections = yield* rt.screenFreezeAuthority(
        poolAddress,
        cycleId,
        pool,
        datapiStats,
        authX,
        authY,
      );
      if (freezeRejections !== null) {
        return {
          rejections: freezeRejections,
          mintAuthorityRunnerExempt,
          preRunnerRejection: false,
          universeSafetyExclusion: null,
        };
      }
      // 5. Holder-cluster / thin-LP screen (opt-in): reads one RugCheck report
      //    for the non-major leg. Major pairs skip; a transport failure fails
      //    open outside operator-listed strict lanes.
      return {
        rejections: yield* rt.screenHolderClusters(poolAddress, cycleId, pool),
        mintAuthorityRunnerExempt,
        preRunnerRejection: false,
        universeSafetyExclusion: null,
      };
    });
  }
  function positiveMarketCap(value: number | undefined): number | null {
    return value !== undefined && Number.isFinite(value) && value > 0 ? value : null;
  }
  function legMarketCap(discovered: DiscoveredPool, mint: string): number | null {
    if (discovered.tokenX === mint) return positiveMarketCap(discovered.tokenXMarketCapUsd);
    if (discovered.tokenY === mint) return positiveMarketCap(discovered.tokenYMarketCapUsd);
    return null;
  }
  /**
   * Worst-case base-token market cap for the holder screen, from the Data API
   * discovered row (market or launch radar). Major legs are excluded: a
   * memecoin/SOL pool's dump risk is the memecoin's mcap, never SOL's. With
   * both legs non-major the LARGER mcap is returned — a thinner pool relative
   * to mcap produces the larger single-block dump impact. Unknown → null
   * (the whale-impact gate stays fail-open).
   */
  function holderClusterMarketCapUsd(poolAddress: string, pool: PoolState): number | null {
    const discovered =
      rt.marketRankedByAddress.get(poolAddress)?.pool ??
      rt.launchRankedByAddress.get(poolAddress)?.pool;
    if (discovered === undefined) return null;
    const stablecoins = rt.config.stablecoinMints ?? new Set<string>();
    const caps = [pool.tokenX, pool.tokenY]
      .filter((mint) => !isStableOrSol(mint, stablecoins))
      .map((mint) => legMarketCap(discovered, mint))
      .filter((cap): cap is number => cap !== null);
    return caps.length > 0 ? Math.max(...caps) : null;
  }
  /**
   * Holder-cluster ENTER screen after the blacklist/freeze gates. The ticket
   * used for the LP-provider materiality test is the configured MAX entry size
   * (an upper bound: a smaller ticket can only be less material). Lane identity
   * is the managed path visible at screening time (launch radar vs market scan).
   */
  function screenHolderClusters(
    poolAddress: string,
    cycleId: string,
    pool: PoolState,
  ): Effect.Effect<ReadonlyArray<AgentDecision> | null, never> {
    if (rt.config.holderClusterScreeningEnabled !== true) return Effect.succeed(null);
    return Effect.gen(function* () {
      const lane = rt.launchScanPools.has(poolAddress)
        ? "launch"
        : rt.marketScanPools.has(poolAddress)
          ? "market"
          : undefined;
      const rugcheckBaseUrl =
        rt.config.rugcheckApiUrl !== undefined && rt.config.rugcheckApiUrl.length > 0
          ? rt.config.rugcheckApiUrl
          : undefined;
      const ticketUsd = yield* failOpenPromise(
        "cycle.entry-cap-blood",
        () => maxEntrySizeUsdFor(rt, currentEquityUsd(rt)),
        () => rt.config.maxEntrySizeUsd,
      );
      return yield* Effect.tryPromise(() =>
        evaluateHolderClusterGate({
          config: holderClusterGateConfig(rt.config),
          pool: {
            tokenX: pool.tokenX,
            tokenY: pool.tokenY,
            tokenXSymbol: pool.tokenXSymbol,
            tokenYSymbol: pool.tokenYSymbol,
            tvlUsd: pool.tvlUsd,
            marketCapUsd: holderClusterMarketCapUsd(poolAddress, pool),
          },
          stablecoinMints: rt.config.stablecoinMints ?? new Set<string>(),
          ticketUsd,
          lane,
          rugcheckBaseUrl,
        }),
      ).pipe(
        Effect.catch((err) => {
          logger.warn("Holder-cluster gate failed — screening fails open", {
            pool: poolAddress,
            err: String(err),
          });
          return Effect.succeed(null);
        }),
        Effect.flatMap((gate) => rt.recordHolderClusterRejection(poolAddress, cycleId, gate)),
      );
    });
  }
  function recordHolderClusterRejection(
    poolAddress: string,
    cycleId: string,
    gate: Awaited<ReturnType<typeof evaluateHolderClusterGate>> | null,
  ): Effect.Effect<ReadonlyArray<AgentDecision> | null, never> {
    if (gate === null || !gate.blocked) return Effect.succeed(null);
    return Effect.gen(function* () {
      logger.warn("[holder-cluster] pool rejected by holder-cluster screening", {
        pool: poolAddress,
        reason: gate.reason,
      });
      yield* rt.audit
        .recordDecision({
          timestamp: Date.now(),
          cycleId,
          poolAddress,
          action: "HOLD",
          confidence: 0,
          reasoning: gate.reason,
          riskResult: { approved: false, reason: gate.reason },
          executed: false,
          paperTrading: rt.config.paperTrading,
        })
        .pipe(Effect.catch(() => Effect.void));
      yield* rt.memory
        .upsert({
          category: "warning",
          content: `Holder-cluster screening rejected ${poolAddress}: ${gate.reason}`,
          poolAddress,
        })
        .pipe(Effect.catch(() => Effect.void));
      return yield* Effect.succeed<ReadonlyArray<AgentDecision>>([]);
    });
  }
  // Per-leg trust exemption: a freeze-enabled leg is exempt when its mint is
  // on the trusted stablecoin allowlist (STABLECOIN_MINTS). The pool is
  // rejected only when a NON-trusted leg has freeze authority enabled. Data
  // API blacklisting above stays fail-closed — the allowlist never exempts it.
  function screenFreezeAuthority(
    poolAddress: string,
    cycleId: string,
    pool: PoolState,
    datapiStats: MeteoraPoolStats | null,
    authX: Effect.Success<ReturnType<typeof rt.adapter.getMintAuthorities>> | null,
    authY: Effect.Success<ReturnType<typeof rt.adapter.getMintAuthorities>> | null,
  ): Effect.Effect<ReadonlyArray<AgentDecision> | null, never> {
    const recordSafetyWarning = (content: string) =>
      rt.memory
        .upsert({ category: "warning", content, poolAddress })
        .pipe(Effect.catch(() => Effect.void));
    const rejectForSafety = (reason: string): Effect.Effect<ReadonlyArray<AgentDecision>> =>
      Effect.gen(function* () {
        logger.warn("Pool rejected by safety screening", { pool: poolAddress, reason });
        yield* rt.audit
          .recordDecision({
            timestamp: Date.now(),
            cycleId,
            poolAddress,
            action: "HOLD",
            confidence: 0,
            reasoning: `[safety] ${reason}`,
            riskResult: { approved: false, reason: `[safety] ${reason}` },
            executed: false,
            paperTrading: rt.config.paperTrading,
          })
          .pipe(Effect.catch(() => Effect.void));
        yield* recordSafetyWarning(`Safety screening rejected ${poolAddress}: ${reason}`);
        return [];
      });
    return Effect.gen(function* () {
      const {
        freezeEnabledX,
        freezeEnabledY,
        trustedX,
        trustedY,
        untrustedFreezeX,
        untrustedFreezeY,
      } = rt.classifyFreezeTrust(pool, datapiStats, authX, authY);
      if (!(freezeEnabledX || freezeEnabledY)) return null;
      if (!untrustedFreezeX && !untrustedFreezeY) {
        // Every freeze-enabled leg is a trusted stablecoin — exempt.
        const exempted = describeExemptedFreezeLegs(
          pool,
          freezeEnabledX,
          trustedX,
          freezeEnabledY,
          trustedY,
        );
        logger.info("Freeze authority exempted via trusted stablecoin allowlist", {
          pool: poolAddress,
          exempted,
        });
        return null;
      }
      // Token-risk overlay (Wave 18): smart detection for UNTRUSTED
      // freeze-enabled legs. LAZY — Jupiter is consulted only when the
      // overlay is enabled AND an untrusted leg is freeze-enabled.
      function consultFreezeRiskOverlay(): Effect.Effect<
        ReadonlyMap<string, TokenRiskSignal>,
        never
      > {
        if (!tokenRiskScreeningEnabled(rt.config)) {
          return Effect.succeed(new Map<string, TokenRiskSignal>());
        }
        // A failed consult fails OPEN (no signals, decision unchanged) — the
        // overlay is advisory, so a transport failure must never reject into a
        // defect that would abort the cycle.
        return Effect.tryPromise(() =>
          consultTokenRisks([pool.tokenX, pool.tokenY], rt.config),
        ).pipe(
          Effect.catch((err) => {
            logger.warn("Token-risk consult failed — freeze overlay fails open", {
              pool: pool.address,
              err: String(err),
            });
            return Effect.succeed(new Map<string, TokenRiskSignal>());
          }),
        );
      }

      const riskByMint = yield* consultFreezeRiskOverlay();
      const flaggedLegs = rt.classifyFreezeLegs(
        pool,
        datapiStats,
        untrustedFreezeX,
        untrustedFreezeY,
        riskByMint,
      );
      const susLegs = flaggedLegs.filter((leg) => leg.status === "sus");
      if (susLegs.length > 0) {
        return yield* rejectForSafety(
          `Jupiter token audit flags ${rt.describeFreezeLegs(susLegs)} as suspicious (isSus) with freeze authority enabled`,
        );
      }
      const goPlusLegs = flaggedLegs.filter((leg) => leg.status === "goPlusRisk");
      if (goPlusLegs.length > 0) {
        return yield* rejectForSafety(
          `GoPlus token security flags ${rt.describeFreezeLegs(goPlusLegs)} as a contract-level risk with freeze authority enabled`,
        );
      }
      return yield* rt.resolveUnknownFreezeLegs(poolAddress, cycleId, flaggedLegs);
    });
  }
  /** Adjudicate untrusted freeze-enabled legs (isSus first — no exemption cancels it). */
  function classifyFreezeLegs(
    pool: PoolState,
    datapiStats: MeteoraPoolStats | null,
    untrustedFreezeX: boolean,
    untrustedFreezeY: boolean,
    riskByMint: ReadonlyMap<string, TokenRiskSignal>,
  ): Array<{ symbol: string; mint: string; status: FreezeLegStatus }> {
    // isSus and GoPlus hard-risk are checked BEFORE any exemption: a
    // flagged token is rejected even if the Data API marks it verified —
    // one spoofed positive must not cancel the only hard rejects.
    const classifyLeg = (
      flagged: boolean,
      datapiVerified: boolean,
      mint: string,
    ): FreezeLegStatus | null => {
      if (!flagged) return null;
      const signal = riskByMint.get(mint);
      if (signal?.isSus === true) return "sus";
      if (signal?.goPlusHardRisk != null) return "goPlusRisk";
      if (datapiVerified) return "datapiVerified";
      if (signal?.isVerified === true) return "jupiterVerified";
      return "unknown";
    };
    const flaggedLegs: Array<{ symbol: string; mint: string; status: FreezeLegStatus }> = [];
    const legXStatus = classifyLeg(
      untrustedFreezeX,
      datapiStats?.tokenXVerified === true,
      pool.tokenX,
    );
    if (legXStatus !== null) {
      flaggedLegs.push({ symbol: pool.tokenXSymbol, mint: pool.tokenX, status: legXStatus });
    }
    const legYStatus = classifyLeg(
      untrustedFreezeY,
      datapiStats?.tokenYVerified === true,
      pool.tokenY,
    );
    if (legYStatus !== null) {
      flaggedLegs.push({ symbol: pool.tokenYSymbol, mint: pool.tokenY, status: legYStatus });
    }
    return flaggedLegs;
  }
  /** Describe flagged legs for audit strings. */
  function describeFreezeLegs(legs: ReadonlyArray<{ symbol: string; mint: string }>): string {
    return legs.map((leg) => `${leg.symbol} (${leg.mint})`).join(" and ");
  }
  /** Verified legs pass with provenance; unknown legs smart-screen or strictly reject. */
  function resolveUnknownFreezeLegs(
    poolAddress: string,
    cycleId: string,
    flaggedLegs: Array<{ symbol: string; mint: string; status: FreezeLegStatus }>,
  ): Effect.Effect<ReadonlyArray<AgentDecision> | null, never> {
    const recordSafetyWarning = (content: string) =>
      rt.memory
        .upsert({ category: "warning", content, poolAddress })
        .pipe(Effect.catch(() => Effect.void));
    const rejectForSafety = (reason: string): Effect.Effect<ReadonlyArray<AgentDecision>> =>
      Effect.gen(function* () {
        logger.warn("Pool rejected by safety screening", { pool: poolAddress, reason });
        yield* rt.audit
          .recordDecision({
            timestamp: Date.now(),
            cycleId,
            poolAddress,
            action: "HOLD",
            confidence: 0,
            reasoning: `[safety] ${reason}`,
            riskResult: { approved: false, reason: `[safety] ${reason}` },
            executed: false,
            paperTrading: rt.config.paperTrading,
          })
          .pipe(Effect.catch(() => Effect.void));
        yield* recordSafetyWarning(`Safety screening rejected ${poolAddress}: ${reason}`);
        return [];
      });
    return Effect.gen(function* () {
      for (const leg of flaggedLegs) {
        if (leg.status === "datapiVerified") {
          logger.warn("Freeze authority exempted via Data API verification", {
            pool: poolAddress,
            token: `${leg.symbol} (${leg.mint})`,
          });
          yield* recordSafetyWarning(
            `${leg.symbol} (${leg.mint}) is a verified token (Meteora Data API) with freeze authority — exempted`,
          );
        } else if (leg.status === "jupiterVerified") {
          logger.warn("Freeze authority passed via Jupiter verification", {
            pool: poolAddress,
            token: `${leg.symbol} (${leg.mint})`,
          });
          yield* recordSafetyWarning(
            `${leg.symbol} (${leg.mint}) is a Jupiter Verified token with freeze authority — passed by risk overlay`,
          );
        }
      }
      const unknownLegs = flaggedLegs.filter((leg) => leg.status === "unknown");
      if (unknownLegs.length > 0) {
        if (rt.config.freezeSmartScreening === true) {
          // Smart screening: pass the untrusted freeze-enabled pool through to
          // the quality pipeline (pre-filters / confidence / risk gates remain
          // the backstop). No rejected [safety] HOLD audit — the pool genuinely
          // continues processing.
          logger.warn("Freeze authority passed to quality pipeline (smart screening)", {
            pool: poolAddress,
            freezeEnabled: rt.describeFreezeLegs(unknownLegs),
          });
          yield* recordSafetyWarning(
            `Freeze authority enabled on ${rt.describeFreezeLegs(unknownLegs)} for ${poolAddress}; FREEZE_SMART_SCREENING active — quality pipeline decides`,
          );
        } else {
          return yield* rejectForSafety(
            `Freeze authority enabled on ${rt.describeFreezeLegs(unknownLegs)}; add trusted stablecoin mints to STABLECOIN_MINTS to exempt, or set FREEZE_SMART_SCREENING=true`,
          );
        }
      }
      return null;
    });
  }
  /** Entry pre-filter + memory recall (null = positionless pool skipped). Metrics
   * are computed inline by the caller so the hot-window lane keeps its
   * original position between the metric warning and the pre-filter. */
  return {
    classifyFreezeTrust,
    screenPoolSafety,
    screenHolderClusters,
    recordHolderClusterRejection,
    screenFreezeAuthority,
    classifyFreezeLegs,
    describeFreezeLegs,
    resolveUnknownFreezeLegs,
  };
}
