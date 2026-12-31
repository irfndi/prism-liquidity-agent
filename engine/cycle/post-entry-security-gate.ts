/**
 * Thin cycle adapter for the post-entry security re-check (Issue #554 Track 1).
 *
 * Runs ONLY for pools that actually hold open positions (`poolPositions.length
 * > 0`), so there is zero HTTP/RPC cost for positionless pools.
 *
 * Data reuse:
 *   - `datapiStats?.isBlacklisted` is ALREADY fetched by the scan cycle — zero
 *     extra Data API calls.
 *   - `blacklist.checkPool` is a local/deployer file lookup (no network); mint
 *     authorities feed the documented deployer fallback and come from the
 *     adapter's 1h mint-authority cache (already warmed for held pools).
 *   - `consultTokenRisks` is consulted lazily ONLY when the token-risk overlay
 *     is enabled AND the pool has a non-major leg (excludes stablecoins and
 *     native SOL; the mint-global TTL cache + cycle-start prefetch make this
 *     one TTL-bounded consult per held mint — typically 1–3 open positions).
 *     This catches a mid-position Jupiter `isSus` / GoPlus hard-risk even on a
 *     renounced-freeze token. Stablecoin/SOL-only pairs incur zero token-risk
 *     calls.
 *
 * Failure policy: EVERY transport/IO failure (blacklist, mint authority,
 * token-risk consult) fails SAFE — the verdict stays `shouldExit: false`,
 * never force-liquidating a held position on unknown data.
 */
import * as Effect from "effect/Effect";

import { BlacklistError } from "../errors.js";
import { isStableOrSol } from "../market-gate.js";
import { consultTokenRisks, type TokenRiskSignal } from "../token-risk-service.js";
import {
  evaluatePostEntrySecurityRecheck,
  type PostEntrySecurityFreezeLeg,
  type PostEntrySecuritySignalKind,
  type PostEntrySecurityVerdict,
} from "../post-entry-security-recheck.js";
import { logger } from "./cycle-support.js";
import {
  isFreezeAuthorityEnabled,
  resolveMintAuthority,
  tokenRiskScreeningEnabled,
} from "./program-policy.js";
import type { LiveProgramRuntime } from "./live-program-types.js";
import type { MeteoraPoolStats } from "../services.js";

export interface PostEntrySecurityPoolView {
  readonly address: string;
  readonly tokenX: string;
  readonly tokenY: string;
  readonly tokenXSymbol: string;
  readonly tokenYSymbol: string;
}

export interface PostEntrySecurityRuntimeView {
  readonly blacklist: LiveProgramRuntime["blacklist"];
  readonly adapter: Pick<LiveProgramRuntime["adapter"], "getMintAuthorities">;
  readonly config: Parameters<typeof tokenRiskScreeningEnabled>[0] & {
    readonly stablecoinMints?: ReadonlySet<string> | undefined;
    readonly freezeSmartScreening?: boolean | undefined;
  };
}

type MintAuthorities = Effect.Success<
  ReturnType<LiveProgramRuntime["adapter"]["getMintAuthorities"]>
>;

function emptyRiskMap(): ReadonlyMap<string, TokenRiskSignal> {
  return new Map<string, TokenRiskSignal>();
}

/** `blacklist.checkPool` fail-safe: a BlacklistError is a hit; IO errors are no-hit. */
function checkPoolHit(
  rt: PostEntrySecurityRuntimeView,
  pool: PostEntrySecurityPoolView,
  authX: MintAuthorities | null,
  authY: MintAuthorities | null,
): Effect.Effect<string | null, never> {
  return rt.blacklist
    .checkPool(
      pool.address,
      pool.tokenX,
      pool.tokenY,
      resolveMintAuthority(authX),
      resolveMintAuthority(authY),
    )
    .pipe(
      Effect.as<string | null>(null),
      Effect.catchIf(
        (err): err is BlacklistError => err instanceof BlacklistError,
        (err) => Effect.succeed(err.message),
      ),
      Effect.catch((err) => {
        logger.warn("Post-entry blacklist check failed — failing safe (no exit)", {
          pool: pool.address,
          err: String(err),
        });
        return Effect.succeed(null);
      }),
    );
}

function readMintAuthoritiesFailSafe(
  rt: PostEntrySecurityRuntimeView,
  pool: PostEntrySecurityPoolView,
  mint: string,
): Effect.Effect<MintAuthorities | null, never> {
  return rt.adapter.getMintAuthorities(mint).pipe(
    Effect.map((auth): MintAuthorities | null => auth),
    Effect.catch((err) => {
      logger.warn("Post-entry mint authority read failed — failing safe (no exit)", {
        pool: pool.address,
        mint,
        err: String(err),
      });
      return Effect.succeed(null);
    }),
  );
}

function readMintAuthoritiesForPoolFailSafe(
  rt: PostEntrySecurityRuntimeView,
  pool: PostEntrySecurityPoolView,
): Effect.Effect<readonly [MintAuthorities | null, MintAuthorities | null], never> {
  return Effect.all(
    [
      readMintAuthoritiesFailSafe(rt, pool, pool.tokenX),
      readMintAuthoritiesFailSafe(rt, pool, pool.tokenY),
    ],
    { concurrency: 2 },
  );
}

function readTokenRisksFailSafe(
  rt: PostEntrySecurityRuntimeView,
  pool: PostEntrySecurityPoolView,
  mints: ReadonlyArray<string>,
): Effect.Effect<ReadonlyMap<string, TokenRiskSignal>, never> {
  return Effect.tryPromise({
    try: () => consultTokenRisks(mints, rt.config),
    catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
  }).pipe(
    Effect.catch((err) => {
      logger.warn("Post-entry token-risk consult failed — failing safe (no exit)", {
        pool: pool.address,
        err: String(err),
      });
      return Effect.succeed(emptyRiskMap());
    }),
  );
}

function freezeLegsFor(
  pool: PostEntrySecurityPoolView,
  datapiStats: MeteoraPoolStats | null,
  authX: MintAuthorities | null,
  authY: MintAuthorities | null,
  riskByMint: ReadonlyMap<string, TokenRiskSignal>,
  stablecoins: ReadonlySet<string>,
): ReadonlyArray<PostEntrySecurityFreezeLeg> {
  const leg = (
    symbol: string,
    mint: string,
    freezeDisabled: boolean | null | undefined,
    auth: MintAuthorities | null,
    verified: boolean | null | undefined,
  ): PostEntrySecurityFreezeLeg => ({
    label: `${symbol} (${mint})`,
    stablecoin: stablecoins.has(mint),
    // Exact pre-entry positivity: Data API false OR on-chain authority set.
    freezeAuthorityDisabled: freezeDisabled,
    freezeAuthorityEnabled: isFreezeAuthorityEnabled(freezeDisabled, auth?.freezeAuthority),
    datapiVerified: verified,
    jupiterVerified: riskByMint.get(mint)?.isVerified === true,
  });
  return [
    leg(
      pool.tokenXSymbol,
      pool.tokenX,
      datapiStats?.tokenXFreezeAuthorityDisabled,
      authX,
      datapiStats?.tokenXVerified,
    ),
    leg(
      pool.tokenYSymbol,
      pool.tokenY,
      datapiStats?.tokenYFreezeAuthorityDisabled,
      authY,
      datapiStats?.tokenYVerified,
    ),
  ];
}

function hardRiskLegLabel(
  pool: PostEntrySecurityPoolView,
  riskByMint: ReadonlyMap<string, TokenRiskSignal>,
  kind: Extract<PostEntrySecuritySignalKind, "jupiter-sus" | "goplus-hard-risk">,
): string | null {
  const legs = [
    { symbol: pool.tokenXSymbol, mint: pool.tokenX },
    { symbol: pool.tokenYSymbol, mint: pool.tokenY },
  ];
  for (const leg of legs) {
    const signal = riskByMint.get(leg.mint);
    if (signal === undefined) continue;
    if (kind === "jupiter-sus" && signal.isSus) return `${leg.symbol} (${leg.mint})`;
    if (kind === "goplus-hard-risk" && signal.goPlusHardRisk != null) {
      return `${leg.symbol} (${leg.mint})`;
    }
  }
  return null;
}

/**
 * Evaluate the post-entry security exit verdict for a held pool.
 *
 * Caller must only invoke this when `poolPositions.length > 0`.
 */
export function evaluatePostEntrySecurityExit(
  rt: PostEntrySecurityRuntimeView,
  pool: PostEntrySecurityPoolView,
  datapiStats: MeteoraPoolStats | null,
): Effect.Effect<PostEntrySecurityVerdict, never> {
  return Effect.gen(function* () {
    // 1. Data API blacklist flag — already fetched by the cycle, zero extra IO.
    // A positive flag exits immediately; no other check can override it.
    if (datapiStats?.isBlacklisted === true) {
      return evaluatePostEntrySecurityRecheck({ datapiBlacklisted: true });
    }
    // 2. Local/deployer blacklist — local file lookup, no network. Mint
    // authorities feed the deployer fallback; a read failure fails SAFE.
    const [authX, authY] = yield* readMintAuthoritiesForPoolFailSafe(rt, pool);
    const blacklistHitReason = yield* checkPoolHit(rt, pool, authX, authY);
    // 3. Lazy token-risk consult: only when the overlay is enabled and at
    //    least one leg is a non-major mint (exclude stablecoins AND native
    //    SOL). Mint-global TTL cache makes held-position consults cheap;
    //    failure fails SAFE (empty map).
    const stablecoins = rt.config.stablecoinMints ?? new Set<string>();
    const riskQueryMints = [pool.tokenX, pool.tokenY].filter(
      (mint) => !isStableOrSol(mint, stablecoins),
    );
    const consultRisk = tokenRiskScreeningEnabled(rt.config) && riskQueryMints.length > 0;
    const riskByMint = consultRisk
      ? yield* readTokenRisksFailSafe(rt, pool, riskQueryMints)
      : emptyRiskMap();

    return evaluatePostEntrySecurityRecheck(
      {
        datapiBlacklisted: datapiStats?.isBlacklisted,
        blacklistHitReason,
        jupiterSusLeg: hardRiskLegLabel(pool, riskByMint, "jupiter-sus"),
        goPlusHardRiskLeg: hardRiskLegLabel(pool, riskByMint, "goplus-hard-risk"),
      },
      {
        legs: freezeLegsFor(pool, datapiStats, authX, authY, riskByMint, stablecoins),
        freezeSmartScreening: rt.config.freezeSmartScreening === true,
      },
    );
  });
}
