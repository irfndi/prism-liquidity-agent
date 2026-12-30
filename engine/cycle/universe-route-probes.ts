/**
 * Fresh Jupiter route-probe budgeting and cache sweeps for autonomous
 * candidate route availability (extracted from scan-universe.ts so the
 * 2,000-line file cap stays clear of #889's helper-factory conversions).
 */

import { setBoundedMap } from "../bounded-collections.js";
import { SOL_MINT } from "../constants.js";
import { isDefinitiveUnroutableQuoteError, routeProbeAmountAtomic } from "../route-probe.js";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { logger } from "./cycle-support.js";
import {
  pruneRouteProbeCache,
  readRouteProbeCache,
  writeRouteProbeCache,
} from "./route-probe-cache-stage.js";
import { collectRoutableMints } from "./program-policy.js";
import type { LiveProgramRuntime } from "./live-program-types.js";

/** Fresh Jupiter route-probe budget per autonomous-candidate refresh. */
const MAX_FRESH_ROUTE_PROBES_PER_CYCLE = 2;
/** Bound the per-mint probe-freshness map to active/recent candidate mints. */
const MAX_TRACKED_ROUTE_PROBE_MINTS = 5000;

type RouteProbeQuoteSwap = NonNullable<LiveProgramRuntime["adapter"]["quoteSwap"]>;

interface CachedRouteProbeDirections {
  readonly solToToken: boolean | null;
  readonly tokenToSol: boolean | null;
}

function readCachedRouteProbeDirections(
  rt: LiveProgramRuntime,
  nonSolMints: ReadonlyArray<string>,
) {
  const cachedByDirection = new Map<string, CachedRouteProbeDirections>();
  const pendingMints: string[] = [];
  for (const mint of nonSolMints) {
    const cached = {
      solToToken: readRouteProbeCache(rt, `sol-to-token:${mint}`),
      tokenToSol: readRouteProbeCache(rt, `token-to-sol:${mint}`),
    };
    cachedByDirection.set(mint, cached);
    const knownFalse = cached.solToToken === false || cached.tokenToSol === false;
    const knownTrue = cached.solToToken === true && cached.tokenToSol === true;
    if (!knownFalse && !knownTrue) pendingMints.push(mint);
  }
  return { cachedByDirection, pendingMints };
}

function selectFreshRouteProbeMints(
  rt: LiveProgramRuntime,
  eligibleForProbe: ReadonlySet<string>,
): ReadonlyArray<string> {
  if (eligibleForProbe.size === 0) return [];
  // Fairness keyed by mint identity, not candidate position: reordering the
  // candidate list (or an early return on missing decimals) can never starve
  // a mint. Never-probed mints (-1) come first, ties break on mint address.
  const candidates = [...eligibleForProbe]
    .map((mint) => ({
      mint,
      lastSelected: rt.routeProbeLastSelectedSequence.get(mint) ?? -1,
    }))
    .sort((a, b) => a.lastSelected - b.lastSelected || a.mint.localeCompare(b.mint));
  const selectedMints = candidates
    .slice(0, MAX_FRESH_ROUTE_PROBES_PER_CYCLE)
    .map((candidate) => candidate.mint);
  for (const mint of selectedMints) {
    rt.routeProbeSelectionSequence += 1;
    setBoundedMap(
      rt.routeProbeLastSelectedSequence,
      mint,
      rt.routeProbeSelectionSequence,
      MAX_TRACKED_ROUTE_PROBE_MINTS,
    );
  }
  return selectedMints;
}

interface RouteDirectionProbeOutcome {
  readonly available: boolean;
  /** True only when this verdict is safe to cache (always for success; only definitive unroutable for failure). */
  readonly cacheable: boolean;
}

function probeRouteDirection(
  rt: LiveProgramRuntime,
  direction: "sol-to-token" | "token-to-sol",
  mint: string,
  cachedValue: boolean | null,
  quote: Effect.Effect<unknown, Error>,
): Effect.Effect<RouteDirectionProbeOutcome, never> {
  if (cachedValue !== null) return Effect.succeed({ available: cachedValue, cacheable: false });
  // catchCause, not catch: a defect (e.g. a sync throw from a malformed mint
  // in the quote path) must degrade to "route unavailable" for this probe,
  // never fail the whole refresh. Transient failures (429/5xx/network/timeout)
  // return unavailable for THIS cycle without writing a negative cache entry,
  // so a healthy mint recovers on the very next cycle; only definitive
  // unroutable verdicts are negatively cached.
  return quote.pipe(
    Effect.as<RouteDirectionProbeOutcome>({ available: true, cacheable: true }),
    Effect.catchCause((cause) => {
      const error = Option.getOrNull(Cause.findErrorOption(cause));
      return Effect.succeed<RouteDirectionProbeOutcome>({
        available: false,
        cacheable: error !== null && isDefinitiveUnroutableQuoteError(error),
      });
    }),
    Effect.tap((outcome) =>
      Effect.sync(() => {
        if (outcome.cacheable) writeRouteProbeCache(rt, `${direction}:${mint}`, outcome.available);
      }),
    ),
  );
}

function probeFreshMintRoutes(
  rt: LiveProgramRuntime,
  quoteSwap: RouteProbeQuoteSwap,
  mint: string,
  input: {
    readonly solAtomic: bigint;
    readonly tokenPrice: number;
    readonly decimals: number | undefined;
    readonly cached: CachedRouteProbeDirections | undefined;
  },
): Effect.Effect<boolean, never> {
  // Deliberately NOT forMeasurementOnly: an impact-capped $1 probe only withholds a candidate (fail-closed).
  const tokenAtomic =
    input.decimals === undefined ? 0n : routeProbeAmountAtomic(input.tokenPrice, input.decimals);
  if (input.solAtomic === 0n || tokenAtomic === 0n) return Effect.succeed(false);
  const slippageBps = rt.config.maxSwapSlippageBps;
  return Effect.all(
    [
      probeRouteDirection(
        rt,
        "sol-to-token",
        mint,
        input.cached?.solToToken ?? null,
        quoteSwap({
          inputMint: SOL_MINT,
          outputMint: mint,
          amountAtomic: input.solAtomic,
          slippageBps,
          jupiterLane: "advisory",
        }),
      ),
      probeRouteDirection(
        rt,
        "token-to-sol",
        mint,
        input.cached?.tokenToSol ?? null,
        quoteSwap({
          inputMint: mint,
          outputMint: SOL_MINT,
          amountAtomic: tokenAtomic,
          slippageBps,
          jupiterLane: "advisory",
        }),
      ),
    ],
    { concurrency: 4 },
  ).pipe(Effect.map(([solToToken, tokenToSol]) => solToToken.available && tokenToSol.available));
}

export interface CandidateRouteAvailability {
  readonly routableMints: ReadonlySet<string>;
  /** Pending mints deferred past this cycle's fresh-probe cap (not a negative verdict). */
  readonly deferredMints: ReadonlySet<string>;
}

export function refreshCandidateRouteAvailability(args: {
  readonly rt: LiveProgramRuntime;
  readonly quoteSwap: RouteProbeQuoteSwap;
  readonly nonSolMints: ReadonlyArray<string>;
  readonly tokenPrices: ReadonlyMap<string, number>;
  readonly fetchSolPriceUsd: () => Effect.Effect<number, never>;
  readonly fetchProbeDecimals: (
    mints: ReadonlyArray<string>,
  ) => Effect.Effect<ReadonlyMap<string, number>, never>;
}): Effect.Effect<CandidateRouteAvailability, never> {
  return Effect.gen(function* () {
    const { rt, quoteSwap, nonSolMints, tokenPrices } = args;
    // Sweep expired route-probe cache entries once per refresh: discovery
    // keeps finding new mints, so without pruning expired keys would
    // accumulate for the process lifetime.
    pruneRouteProbeCache(rt);
    // Read cached route verdicts synchronously for EVERY candidate mint:
    // both directions cached resolves without any Jupiter quote, and a
    // cached negative (either direction unavailable) resolves false.
    const { cachedByDirection, pendingMints } = readCachedRouteProbeDirections(rt, nonSolMints);
    // Bound FRESH Jupiter quotes per cycle: uncached mints beyond the cap
    // defer to later cycles instead of serializing 16-19 probes through
    // Jupiter's FIFO gate and starving the scan budget. Rotate through the
    // full candidate order so every pending mint is probed fairly.
    const eligibleForProbe = new Set(
      pendingMints.filter((mint) => (tokenPrices.get(mint) ?? 0) > 0),
    );
    const selectedMints = selectFreshRouteProbeMints(rt, eligibleForProbe);
    const selectedMintSet = new Set(selectedMints);
    const deferredMints = new Set(
      [...eligibleForProbe].filter((mint) => !selectedMintSet.has(mint)),
    );
    if (deferredMints.size > 0) {
      logger.info("Route probes deferred to next cycle", {
        deferredMints: deferredMints.size,
        probedMints: selectedMints,
        perCycleCap: MAX_FRESH_ROUTE_PROBES_PER_CYCLE,
        pendingMints: eligibleForProbe.size,
      });
    }
    const selectedResults = new Map<string, boolean>();
    if (selectedMints.length > 0) {
      const solPrice = yield* args.fetchSolPriceUsd();
      const solAtomic = routeProbeAmountAtomic(solPrice, 9);
      const probeCandidates =
        solAtomic === 0n ? [] : selectedMints.filter((mint) => (tokenPrices.get(mint) ?? 0) > 0);
      const decimalsByMint = yield* args.fetchProbeDecimals(probeCandidates);
      yield* Effect.all(
        probeCandidates.map((mint) =>
          probeFreshMintRoutes(rt, quoteSwap, mint, {
            solAtomic,
            tokenPrice: tokenPrices.get(mint) ?? 0,
            decimals: decimalsByMint.get(mint),
            cached: cachedByDirection.get(mint),
          }).pipe(
            Effect.tap((available) => Effect.sync(() => selectedResults.set(mint, available))),
          ),
        ),
        { concurrency: 4 },
      );
    }
    const routeAvailableResults = nonSolMints.map((mint) => {
      const selected = selectedResults.get(mint);
      if (selected !== undefined) return selected;
      const cached = cachedByDirection.get(mint);
      return cached?.solToToken === true && cached?.tokenToSol === true;
    });
    return {
      routableMints: collectRoutableMints(nonSolMints, routeAvailableResults),
      deferredMints,
    };
  });
}
