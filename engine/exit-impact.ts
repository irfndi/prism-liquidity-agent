/**
 * Quote-based exit-impact entry gate (AX-X) for the hot-window and
 * runner/launch lanes.
 *
 * Field evidence (2026-12-14): WEIGHTS/SOL hot-window entries booked a
 * -$0.39 mark loss while the actual Jupiter settlement sale of the
 * converted WEIGHTS leg received 15.7% less than its spot value on a
 * binStep-100 illiquid pool. Settlement actualization made the ledger
 * truthful; this gate prevents entering at all when the worst-case exit
 * leg cannot be sold near spot.
 *
 * The probe applies to `hot-window` and `launch` (runner) ENTERs by default;
 * the normal lane is opt-in via `EXIT_IMPACT_NORMAL_LANE_ENABLED=true`
 * (default false). Sizing is already finalized when the
 * probe runs; the worst-case sellable amount is the token leg the entry
 * could be holding at exit:
 *   - single-sided shapes (forced single-sided dip band, or a SOL-funded
 *     quote deposit that entry-prep may deposit single-sided): up to 100%
 *     of the deposit converts to / is held in the non-major leg;
 *   - two-sided deposits: the non-major leg's entry share (half the
 *     deposit at spot USD value).
 * A Jupiter quote-only sell of that amount (the typed `quoteSwap` seam,
 * never submitted) is compared against spot:
 *   impact = 1 - quotedOutputUsd / spotValueUsd.
 * The comparison is integer-exact (docs/money-float-audit.md F5): the
 * quoted output (atomic at a quantized buy price) and the spot amount
 * become integer USD in 1e-12-USD units (BigInt), and the cap is integer
 * basis points, so the decision is the Lean/Blood cross-multiplied
 * inequality `maxBps * spot < (spot - quoted) * 10000`.
 * Impact above `EXIT_IMPACT_MAX_PCT` skips the entry (capacity-style
 * skip in program.ts). The quote is requested with
 * `forMeasurementOnly: true`: the probe must be able to MEASURE a thin
 * pool whose real Jupiter impact exceeds the execution hard cap
 * (`HARD_MAX_SWAP_PRICE_IMPACT_BPS`, 100bps) — asking for an
 * execution-grade quote silently returned "unavailable" for exactly the
 * pools this gate exists to block (paper HOT_WINDOW INFR 3.9% /
 * BCAT 5.9%). Every unavailable input — no quote seam, no price, no
 * decimals, a transport/HTTP/timeout quote failure — resolves to
 * "unavailable" and the caller proceeds fail-open: an infra outage must
 * not halt the lane. A CONFIRMED price-impact-cap refusal (an adapter
 * that still enforces the execution cap on a measurement request) is
 * never treated as infra: it resolves to "exceeds" so confirmed
 * excessive impact can never fail open. The refusal detector excludes
 * infrastructure failures (HTTP 429/5xx, timeouts, network errors) FIRST
 * and only then matches explicit impact-cap phrasing, so an outage body
 * that merely mentions price impact (e.g. "Price impact service
 * overloaded") stays fail-open, while malformed/missing impact data in
 * a quote is an adapter `malformed_payload`, never a cap refusal.
 */
import * as Effect from "effect/Effect";
import * as Cause from "effect/Cause";
import { isPriceImpactExceededError } from "./errors.js";
import { positivePriceOrNull } from "./types.js";
import { routeProbeAmountAtomic } from "./route-probe.js";
import type { AdapterApi } from "./services.js";
import { venueById, type VenueId, type VenueQuote } from "./venue.js";
import {
  evaluateExitImpactBlocksKernel,
  type ExitImpactKernelDeps,
} from "./blood-exit-impact-kernels.js";

/** Lanes the exit-impact probe applies to. Everything else never probes. */
type ExitImpactLane = "hot-window" | "launch" | "normal" | "normal-bidask";

export interface ExitImpactProbeInput {
  /** Decision lane (`AgentDecision.positionMode`, or "normal" for the normal lane). */
  readonly lane: string | undefined;
  /**
   * Opt-in normal-lane probe (`EXIT_IMPACT_NORMAL_LANE_ENABLED`, default
   * false): thin normal-lane alt pools can be probed too. Hot-window/launch
   * are always probed regardless of this flag.
   */
  readonly normalLaneEnabled?: boolean | undefined;
  /** Env-key-shaped alias for the same opt-in flag. */
  readonly exitImpactNormalLaneEnabled?: boolean | undefined;
  /** Alias for callers preferring an allow-style flag. */
  readonly allowNormalLane?: boolean | undefined;
  /** Probe even when BOTH legs are major (e.g. SOL/USDC): Net-EV needs a
   *  measured exit cost for those pools too. Default false preserves the
   *  exit-impact gate's "both-major needs no probe" behavior. */
  readonly probeBothMajor?: boolean | undefined;
  /** Finalized entry size in USD (post risk-cap / allocation / SOL resize). */
  readonly positionSizeUsd: number | undefined;
  /** Forced single-sided entry shape (runner dip / TA limit proxy). */
  readonly singleSided: boolean;
  /**
   * SOL-funded quote deposit: entry-prep may deposit the SOL leg
   * single-sided (native deposit precedence), so the whole deposit is
   * the worst-case sellable amount.
   */
  readonly solFundedQuoteDeposit: boolean;
  readonly tokenXMint: string;
  readonly tokenYMint: string;
  readonly tokenXPriceUsd: number | null | undefined;
  readonly tokenYPriceUsd: number | null | undefined;
  /** Major mints (SOL + stablecoins): legs in this set never need probing. */
  readonly majorMints: ReadonlySet<string>;
}

interface ExitImpactProbe {
  /** Non-major leg to sell at exit. */
  readonly sellMint: string;
  /** Major leg the quoted sell converts into. */
  readonly buyMint: string;
  /** Worst-case sellable amount, spot USD value. */
  readonly sellAmountUsd: number;
  /** Spot USD price of the sell leg (PoolState token prices). */
  readonly sellPriceUsd: number;
  /** Spot USD price of the buy leg, or null when unknown (fail-open). */
  readonly buyPriceUsd: number | null;
}

function isExitImpactLane(
  lane: string | undefined,
  normalLaneEnabled: boolean | undefined,
): lane is ExitImpactLane {
  if (lane === "hot-window" || lane === "launch") return true;
  if (lane === "normal" || lane === "normal-bidask" || lane === undefined) {
    return normalLaneEnabled === true;
  }
  return false;
}

interface ExitImpactLegsInput {
  readonly tokenXMint: string;
  readonly tokenYMint: string;
}

function legPrice(
  input: ExitImpactLegsInput & {
    readonly tokenXPriceUsd: number | null | undefined;
    readonly tokenYPriceUsd: number | null | undefined;
  },
  leg: "x" | "y",
): { mint: string; priceUsd: number | null } {
  return leg === "x"
    ? { mint: input.tokenXMint, priceUsd: positivePriceOrNull(input.tokenXPriceUsd) }
    : { mint: input.tokenYMint, priceUsd: positivePriceOrNull(input.tokenYPriceUsd) };
}

/**
 * Pick the leg an exit would have to sell: the non-major leg (tokenX
 * first when both legs are non-major — mirroring the tokenX-leg rule).
 * Both legs major (e.g. SOL/USDC) needs no probe: the exit leg is liquid
 * by construction.
 */
function pickSellLeg(
  input: ExitImpactLegsInput & {
    readonly majorMints: ReadonlySet<string>;
    readonly probeBothMajor?: boolean | undefined;
  },
): { sell: "x" | "y"; buy: "x" | "y" } | null {
  const xMajor = input.majorMints.has(input.tokenXMint);
  const yMajor = input.majorMints.has(input.tokenYMint);
  if (!xMajor) return { sell: "x", buy: "y" };
  if (!yMajor) return { sell: "y", buy: "x" };
  if (input.probeBothMajor === true) return { sell: "x", buy: "y" };
  return null;
}

function worstCaseSellUsd(input: ExitImpactProbeInput): number | null {
  const size = input.positionSizeUsd;
  if (size === undefined || !Number.isFinite(size) || size <= 0) return null;
  return input.singleSided || input.solFundedQuoteDeposit ? size : size / 2;
}

/**
 * Resolve the probe for an ENTER, or null when the gate does not apply
 * (normal/fallen-angel lane, both legs major, unpriceable sell leg, or
 * no positive finalized size). Null never means "blocked" — it means
 * "no probe", and the entry proceeds untouched.
 */
export function resolveExitImpactProbe(input: ExitImpactProbeInput): ExitImpactProbe | null {
  const normalLaneEnabled =
    input.normalLaneEnabled === true ||
    input.exitImpactNormalLaneEnabled === true ||
    input.allowNormalLane === true;
  if (!isExitImpactLane(input.lane, normalLaneEnabled)) return null;
  const legs = pickSellLeg(input);
  if (legs === null) return null;
  const sellLeg = legPrice(input, legs.sell);
  if (sellLeg.priceUsd === null) return null;
  const sellAmountUsd = worstCaseSellUsd(input);
  if (sellAmountUsd === null || sellAmountUsd <= 0) return null;
  const buyLeg = legPrice(input, legs.buy);
  return {
    sellMint: sellLeg.mint,
    buyMint: buyLeg.mint,
    sellAmountUsd,
    sellPriceUsd: sellLeg.priceUsd,
    buyPriceUsd: buyLeg.priceUsd,
  };
}

/** Atomic token amount -> USD at a spot price; null when unpriceable. */
export function atomicAmountToUsd(
  amountAtomic: bigint,
  decimals: number,
  priceUsd: number | null,
): number | null {
  if (!Number.isInteger(decimals) || decimals < 0 || decimals > 18) return null;
  if (priceUsd === null || !Number.isFinite(priceUsd) || priceUsd < 0) return null;
  if (amountAtomic < 0n) return null;
  const usd = (Number(amountAtomic) / 10 ** decimals) * priceUsd;
  return Number.isFinite(usd) && usd >= 0 ? usd : null;
}

/**
 * Estimated exit impact: `1 - quoted/spot`. Null (unknown) when either
 * side is unpriceable — unknown NEVER blocks (fail-open); a quoted zero
 * is a real priceable outcome and yields impact 1.
 */
export function computeExitImpactPct(
  quotedOutputUsd: number | null,
  spotValueUsd: number,
): number | null {
  if (quotedOutputUsd === null || !Number.isFinite(quotedOutputUsd) || quotedOutputUsd < 0) {
    return null;
  }
  if (!Number.isFinite(spotValueUsd) || spotValueUsd <= 0) return null;
  return 1 - quotedOutputUsd / spotValueUsd;
}

/**
 * The comparison itself: blocks only a known impact strictly above a
 * finite configured maximum while enabled. A missing/non-finite maximum
 * (including an operator-set infinity) disables the gate; an unknown
 * impact never blocks.
 */
export function exceedsExitImpactPct(
  impactPct: number | null,
  maxPct: number | undefined,
  enabled: boolean | undefined,
): boolean {
  if (enabled === false) return false;
  if (impactPct === null || !Number.isFinite(impactPct)) return false;
  if (maxPct === undefined || !Number.isFinite(maxPct)) return false;
  return impactPct > maxPct;
}

/**
 * Effective swap-cost fraction for the ENTER economic gates. A successful
 * exit-impact probe measured the real Jupiter exit shortfall for this ticket;
 * when that exceeds the static modeled `RUNNER_SWAP_COST_PCT`, the economic
 * model must price the real quote instead of assuming a liquid 0.5% exit.
 * Unknown / non-finite / negative (premium-quote) measurements leave the
 * static cost untouched.
 */
export function effectiveEntrySwapCostPct(
  staticSwapCostPct: number,
  measuredExitSlippagePct: number | null | undefined,
): number {
  const base = Number.isFinite(staticSwapCostPct) ? Math.max(0, staticSwapCostPct) : 0;
  if (
    measuredExitSlippagePct === null ||
    measuredExitSlippagePct === undefined ||
    !Number.isFinite(measuredExitSlippagePct)
  ) {
    return base;
  }
  return Math.max(base, Math.max(0, measuredExitSlippagePct));
}

/** USD scale for the integer guard: 1e-12 USD units (docs/money-float-audit.md). */
const USD_FIXED_SCALE_POW = 12;

/**
 * A finite positive JS number as an exact decimal `digits × 10^exponent`,
 * parsed from its shortest round-trip string (the JSON price the provider
 * sent). Keeps the full precision of the price instead of rounding it into
 * the fixed USD unit before multiplying — a 1.49e-12 unit price must value a
 * quote at 1.49e-12 per token, not at the rounded 1e-12 sentinel.
 */
function decimalOf(value: number): { readonly digits: bigint; readonly exponent: number } | null {
  if (!Number.isFinite(value) || value <= 0) return null;
  const match = /^(\d+)(?:\.(\d+))?(?:e([+-]?\d+))?$/i.exec(String(value));
  if (match === null) return null;
  const whole = match[1] ?? "";
  const frac = match[2] ?? "";
  const exp = match[3] === undefined ? 0 : Number(match[3]);
  const digits = BigInt(whole + frac);
  if (digits <= 0n) return null;
  return { digits, exponent: exp - frac.length };
}

/** Rounds `scaled × 10^shift` to the nearest integer (half up). */
function roundScaled(scaled: bigint, shift: number): bigint {
  if (shift >= 0) return scaled * 10n ** BigInt(shift);
  const divisor = 10n ** BigInt(-shift);
  return (scaled + divisor / 2n) / divisor;
}

/** Atomic amount at the full-precision price, as integer USD (1e-12 USD
 *  units): the total is rounded once, after multiplying. Null when
 *  priceable inputs are missing — the guard is then blind (fail open). */
function atomicFixedUsd(amountAtomic: bigint, decimals: number, priceUsd: number): bigint | null {
  if (!Number.isInteger(decimals) || decimals < 0 || decimals > 24) return null;
  if (amountAtomic < 0n) return null;
  const price = decimalOf(priceUsd);
  if (price === null) return null;
  return roundScaled(amountAtomic * price.digits, price.exponent + USD_FIXED_SCALE_POW - decimals);
}

/** A USD amount as integer 1e-12 USD units. Null when non-positive/non-finite
 *  or when it rounds to zero fixed units. */
function fixedUsdFromUsd(usd: number): bigint | null {
  const value = decimalOf(usd);
  if (value === null) return null;
  const fixed = roundScaled(value.digits, value.exponent + USD_FIXED_SCALE_POW);
  return fixed > 0n ? fixed : null;
}

interface ExitImpactFixedLegs {
  readonly spot: bigint | null;
  readonly quoted: bigint | null;
}

/**
 * Quantized integer USD legs (1e-12 USD units) the Blood `exit-impact`
 * kernel compares: spot from the worst-case sell value, quoted from the
 * probe's buy-leg output. Each leg is null when unpriceable (the guard is
 * then blind and fails open). The quantization stays TypeScript at the
 * ingestion edge; the comparison itself is Blood primary
 * (`engine/blood-exit-impact-kernels.ts`) and the frozen fixture oracle
 * lives in `scripts/blood/oracle-exit-impact.ts`.
 */
function exitImpactLegsFixedUsd(input: {
  readonly quotedOutputAtomic: bigint;
  readonly buyDecimals: number;
  readonly buyPriceUsd: number;
  readonly spotValueUsd: number;
}): ExitImpactFixedLegs {
  return {
    spot: fixedUsdFromUsd(input.spotValueUsd),
    quoted: atomicFixedUsd(input.quotedOutputAtomic, input.buyDecimals, input.buyPriceUsd),
  };
}

interface ExitImpactQuoteDeps extends ExitImpactKernelDeps {
  readonly quoteSwap: AdapterApi["quoteSwap"];
  readonly getTokenDecimals: AdapterApi["getTokenDecimals"];
  readonly maxSwapSlippageBps: number;
  /** Venue whose descriptor owns the exit quote (default Meteora DLMM). */
  readonly venue?: VenueId | undefined;
}

type ExitImpactProbeOutcome =
  | {
      readonly status: "exceeds";
      /**
       * Measured impact when a quote was obtained; null when an adapter
       * refused the measurement quote at its execution impact cap (the
       * refusal CONFIRMS excessive impact but the exact figure is unknown).
       */
      readonly impactPct: number | null;
      /** Quoted buy-leg output in USD, or null when unmeasured. */
      readonly quotedOutputUsd: number | null;
      /** Why the excess is confirmed when no quote could be measured. */
      readonly reason?: string;
    }
  | { readonly status: "within"; readonly impactPct: number; readonly quotedOutputUsd: number }
  | { readonly status: "unavailable"; readonly reason: string };

function unavailable(reason: string): ExitImpactProbeOutcome {
  return { status: "unavailable", reason };
}

const PRICE_IMPACT_TEXT_PATTERN = /price[ -]?impact/i;

/**
 * Explicit cap-refusal phrasing only. A bare "over" is deliberately absent:
 * "Price impact service overloaded" is an infrastructure failure, not a
 * confirmed cap refusal, and substring matches on generic words are how an
 * outage used to masquerade as a measured refusal.
 */
const PRICE_IMPACT_LIMIT_TEXT_PATTERN =
  /\b(?:exceed(?:s|ed|ing)?|too\s+(?:high|large|big)|above|greater|max(?:imum)?|limit|cap)\b/i;

/**
 * Infrastructure/transport failure phrasings (429/5xx bodies, timeouts,
 * network errors). These are never a cap refusal, whatever the body says.
 */
const INFRA_TEXT_PATTERN =
  /\b(?:fetch failed|network|timeout|timed out|abort(?:ed)?|socket hang up|econnreset|econnrefused|econnaborted|enotfound|eai_again|etimedout|ehostunreach|enettunreach|rate[ -]?limit(?:ed)?|too many requests|service unavailable|bad gateway|gateway timeout|overloaded|http\s+(?:429|5\d\d))\b/i;

/** Provider error codes sometimes carry a bare HTTP status ("429" / "503"). */
const HTTP_STATUS_TEXT_PATTERN = /^(?:429|5\d\d)$/;

/** Bounded walk depth for provider wrappers that nest errors. */
const MAX_ERROR_CHAIN_DEPTH = 8;

const TEXT_TAG = "[object String]";

/** Runtime string check for fields that arrive through error boundaries. */
function isTextValue(value: string | undefined): value is string {
  return value !== undefined && Object.prototype.toString.call(value) === TEXT_TAG;
}

/** Normalize provider code casing (`PRICE_IMPACT_EXCEEDED`) into words. */
function normalizeRefusalText(text: string): string {
  return text.replace(/_/g, " ").toLowerCase();
}

/** Provider-shaped code and human message evidence for an impact-cap refusal. */
function textIsPriceImpactRefusal(text: string): boolean {
  const normalized = normalizeRefusalText(text);
  return (
    PRICE_IMPACT_TEXT_PATTERN.test(normalized) && PRICE_IMPACT_LIMIT_TEXT_PATTERN.test(normalized)
  );
}

/** Object-typed views that carry error codes/messages across adapter wrappers. */
interface QuoteErrorSurface {
  readonly status?: number | undefined;
  readonly code?: string | undefined;
  readonly errorCode?: string | undefined;
  readonly reason?: string | undefined;
  readonly message?: string | undefined;
  readonly cause?: unknown;
}

/**
 * Error-boundary view: adapter/Effect wrappers attach optional status and
 * string fields to Error instances. The declared types are the adapter's
 * emitted contract; every consumer re-checks a value against its domain
 * (HTTP status range, known refusal phrasing) and never mutates the error.
 */
function quoteErrorSurface(error: Error): QuoteErrorSurface {
  // SAFETY: boundary view of adapter-emitted optional fields; consumers only
  // compare numbers against HTTP status ranges and strings against patterns.
  return error as QuoteErrorSurface;
}

/** HTTP 429 or 5xx — a transient provider/infrastructure status. */
function isInfraHttpStatus(status: number | undefined): boolean {
  return (
    status !== undefined &&
    Number.isFinite(status) &&
    (status === 429 || (status >= 500 && status < 600))
  );
}

/** A provider code that is literally a transient HTTP status. */
function isInfraStatusText(text: string | undefined): boolean {
  return isTextValue(text) && HTTP_STATUS_TEXT_PATTERN.test(text.trim());
}

function carriesInfraFailure(error: Error): boolean {
  const surface = quoteErrorSurface(error);
  return (
    isInfraHttpStatus(surface.status) ||
    isInfraStatusText(surface.code) ||
    isInfraStatusText(surface.errorCode) ||
    [surface.errorCode, surface.message].some(
      (text) => isTextValue(text) && text !== "" && INFRA_TEXT_PATTERN.test(text),
    )
  );
}

/** Bounded error + wrapped-cause chain (cycle safe). */
function errorChain(error: Error): ReadonlyArray<Error> {
  const chain: Error[] = [];
  const seen = new Set<Error>();
  let current: Error | null = error;
  for (let depth = 0; depth < MAX_ERROR_CHAIN_DEPTH && current !== null; depth += 1) {
    if (seen.has(current)) break;
    seen.add(current);
    chain.push(current);
    const cause: unknown = quoteErrorSurface(current).cause;
    current = cause instanceof Error ? cause : null;
  }
  return chain;
}

function carriesPriceImpactRefusal(error: Error): boolean {
  const surface = quoteErrorSurface(error);
  return [surface.code, surface.errorCode, surface.reason, surface.message].some(
    (text) => isTextValue(text) && text !== "" && textIsPriceImpactRefusal(text),
  );
}

/**
 * True when a quote failure is a CONFIRMED price-impact-cap refusal rather
 * than an infra failure. Infrastructure first: an HTTP 429/5xx, timeout,
 * network error, or `SwapQuoteError` carrying such a status anywhere in the
 * error and wrapped-cause chain ALWAYS returns false, so an outage can never
 * masquerade as measured excess. Only then does the adapter's typed
 * `price_impact_exceeded` reason (definitive), a provider-shaped
 * `PRICE_IMPACT_EXCEEDED` code, or an explicit impact-cap message count.
 */
function isPriceImpactCapRefusal(error: Error): boolean {
  const chain = errorChain(error);
  if (chain.some(carriesInfraFailure)) return false;
  return isPriceImpactExceededError(error) || chain.some(carriesPriceImpactRefusal);
}

function describeCause(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}

/** Typed null for catchCause recovery (avoids assertion widening). */
function succeedNull<A>(): Effect.Effect<A | null, never> {
  return Effect.succeed(null);
}

/** Classify a VenueQuote's exit output against the spot leg: the Blood
 *  `exit-impact` kernel is the primary comparison (fail-closed on kernel
 *  unavailability), with the display impact computed alongside. */
async function classifyExitImpactQuote(
  quote: VenueQuote,
  probe: ExitImpactProbe,
  maxPct: number | undefined,
  deps: ExitImpactKernelDeps,
): Promise<ExitImpactProbeOutcome> {
  const buyPriceUsd = quote.outputPriceUsd;
  if (buyPriceUsd === null) return unavailable("buy-leg spot price unknown");
  const quotedOutputUsd = atomicAmountToUsd(
    quote.outputAmountAtomic,
    quote.outputDecimals,
    buyPriceUsd,
  );
  const impactPct = computeExitImpactPct(quotedOutputUsd, probe.sellAmountUsd);
  if (impactPct === null || quotedOutputUsd === null) {
    return unavailable("quoted output unpriceable");
  }
  const legs = exitImpactLegsFixedUsd({
    quotedOutputAtomic: quote.outputAmountAtomic,
    buyDecimals: quote.outputDecimals,
    buyPriceUsd,
    spotValueUsd: probe.sellAmountUsd,
  });
  if (legs.spot === null || legs.spot <= 0n || legs.quoted === null) {
    return unavailable("exit-impact legs unpriceable in fixed USD");
  }
  const verdict = await evaluateExitImpactBlocksKernel(
    { spotFixed: legs.spot, quotedFixed: legs.quoted, maxPct, enabled: true },
    deps,
  );
  if (verdict.status === "unavailable") {
    return {
      status: "exceeds",
      impactPct,
      quotedOutputUsd,
      reason: `Blood exit-impact kernel unavailable (${verdict.code}: ${verdict.message}) — fail-closed`,
    };
  }
  return verdict.blocked
    ? { status: "exceeds" as const, impactPct, quotedOutputUsd }
    : { status: "within" as const, impactPct, quotedOutputUsd };
}

/** Quote one already-sized sell and classify it (decimals pre-resolved). */
function quoteExitImpactAmount(
  deps: ExitImpactQuoteDeps,
  quoteSwap: NonNullable<AdapterApi["quoteSwap"]>,
  probe: ExitImpactProbe,
  buyPriceUsd: number,
  sellDecimals: number,
  buyDecimals: number,
  maxPct: number | undefined,
): Effect.Effect<ExitImpactProbeOutcome, never> {
  return Effect.gen(function* () {
    const amountAtomic = routeProbeAmountAtomic(
      probe.sellPriceUsd,
      sellDecimals,
      probe.sellAmountUsd,
    );
    if (amountAtomic <= 0n) return unavailable("worst-case sell amount rounds to zero atomic");
    const venue = venueById(deps.venue ?? "meteora-dlmm");
    const quoteResult = yield* venue
      .quoteExit(
        { quoteSwap },
        {
          inputMint: probe.sellMint,
          outputMint: probe.buyMint,
          inputAmountAtomic: amountAtomic,
          inputDecimals: sellDecimals,
          outputDecimals: buyDecimals,
          inputPriceUsd: probe.sellPriceUsd,
          outputPriceUsd: buyPriceUsd,
          slippageBps: deps.maxSwapSlippageBps,
          // Diagnostic measurement, never execution: the adapter must return
          // the real quote even when its impact exceeds the execution cap.
          forMeasurementOnly: true,
        },
      )
      .pipe(
        Effect.map((quote) => ({ ok: true as const, quote })),
        Effect.catchCause((cause) =>
          Effect.succeed({ ok: false as const, error: Cause.squash(cause) }),
        ),
      );
    if (!quoteResult.ok) {
      const detail = describeCause(quoteResult.error);
      // Defense in depth: an adapter that ignores forMeasurementOnly refuses
      // the probe at its execution impact cap. That refusal CONFIRMS excessive
      // impact, so it must never be swallowed into the fail-open path.
      if (quoteResult.error instanceof Error && isPriceImpactCapRefusal(quoteResult.error)) {
        return {
          status: "exceeds" as const,
          impactPct: null,
          quotedOutputUsd: null,
          reason: `Jupiter sell quote refused above the execution price-impact cap: ${detail}`,
        };
      }
      return unavailable(`Jupiter sell quote failed: ${detail}`);
    }
    const classified = yield* Effect.tryPromise({
      try: () =>
        classifyExitImpactQuote(quoteResult.quote, probe, maxPct, {
          worker: deps.worker,
          env: deps.env,
          pool: deps.pool,
        }),
      catch: (error) => (error instanceof Error ? error : new Error(String(error))),
    });
    return classified;
  }).pipe(Effect.catchCause((cause) => Effect.succeed(unavailable(describeCause(cause)))));
}

/** Quote the worst-case sell and classify it. Fails open on every error. */
export function probeExitImpactQuote(
  deps: ExitImpactQuoteDeps,
  probe: ExitImpactProbe,
  maxPct: number | undefined,
): Effect.Effect<ExitImpactProbeOutcome, never> {
  return Effect.gen(function* () {
    if (deps.quoteSwap === undefined) return unavailable("no Jupiter quote seam on the adapter");
    const buyPriceUsd = probe.buyPriceUsd;
    if (buyPriceUsd === null) return unavailable("buy-leg spot price unknown");
    const quoteSwap = deps.quoteSwap;
    const sellDecimals = yield* deps
      .getTokenDecimals(probe.sellMint)
      .pipe(Effect.catchCause(() => succeedNull<number>()));
    if (sellDecimals === null) return unavailable("sell-leg decimals unavailable");
    const buyDecimals = yield* deps
      .getTokenDecimals(probe.buyMint)
      .pipe(Effect.catchCause(() => succeedNull<number>()));
    if (buyDecimals === null) return unavailable("buy-leg decimals unavailable");
    return yield* quoteExitImpactAmount(
      deps,
      quoteSwap,
      probe,
      buyPriceUsd,
      sellDecimals,
      buyDecimals,
      maxPct,
    );
  }).pipe(Effect.catchCause((cause) => Effect.succeed(unavailable(describeCause(cause)))));
}

// ─── F3: shadow exit-impact ladder (measurement only) ───────────────────────

/**
 * Fixed USD sell sizes the shadow ladder quotes on a probed ENTER. The ladder
 * answers "how much exit capacity does this pool actually have?" at the ticket
 * sizes a scaling book would consider — independent of the current ticket, and
 * never feeding any gate.
 */
const EXIT_IMPACT_SHADOW_LADDER_USD = [100, 250, 500, 1000] as const;

/** At most this many ladder probes per scan cycle (global, across pools). */
const EXIT_IMPACT_SHADOW_LADDER_MAX_RUNS_PER_CYCLE = 2;

/** Minimum wall-clock spacing between ladder probes (rate-limit safety). */
const EXIT_IMPACT_SHADOW_LADDER_MIN_INTERVAL_MS = 30_000;

export interface ExitImpactLadderProbeInput {
  readonly tokenXMint: string;
  readonly tokenYMint: string;
  readonly tokenXPriceUsd: number | null | undefined;
  readonly tokenYPriceUsd: number | null | undefined;
  readonly majorMints: ReadonlySet<string>;
}

/** Sell leg the ladder quotes: the same non-major leg the gate would sell. */
export interface ExitImpactLadderProbe {
  readonly sellMint: string;
  readonly buyMint: string;
  readonly sellPriceUsd: number;
  readonly buyPriceUsd: number;
}

/**
 * Resolve the ladder's sell quote target, or null when neither leg is a
 * non-major token (both-major pools have a liquid exit leg by construction).
 */
export function resolveExitImpactLadderProbe(
  input: ExitImpactLadderProbeInput,
): ExitImpactLadderProbe | null {
  const legs = pickSellLeg(input);
  if (legs === null) return null;
  const sellLeg = legPrice(input, legs.sell);
  if (sellLeg.priceUsd === null) return null;
  const buyLeg = legPrice(input, legs.buy);
  if (buyLeg.priceUsd === null) return null;
  return {
    sellMint: sellLeg.mint,
    buyMint: buyLeg.mint,
    sellPriceUsd: sellLeg.priceUsd,
    buyPriceUsd: buyLeg.priceUsd,
  };
}

/** One rung of the ladder: `impactBps = round(impact × 10_000)`. */
export interface ExitImpactLadderQuote {
  readonly sizeUsd: number;
  readonly status: "measured" | "refused" | "unavailable";
  readonly impactBps: number | null;
  readonly quotedOutputUsd: number | null;
  readonly reason?: string | undefined;
}

export interface ExitImpactLadderObservation {
  readonly observedAt: number;
  readonly poolAddress: string;
  readonly lane: string | null;
  readonly sellMint: string;
  readonly buyMint: string;
  readonly quotes: readonly ExitImpactLadderQuote[];
}

export interface ExitImpactLadderInput {
  readonly poolAddress: string;
  readonly lane: string | null;
  readonly probe: ExitImpactLadderProbe;
  /** Override for tests; production uses the fixed ladder. */
  readonly sizesUsd?: readonly number[] | undefined;
}

function impactPctToBps(impactPct: number | null): number | null {
  if (impactPct === null || !Number.isFinite(impactPct)) return null;
  return Math.round(impactPct * 10_000);
}

function ladderQuoteFromOutcome(
  sizeUsd: number,
  outcome: ExitImpactProbeOutcome,
): ExitImpactLadderQuote {
  if (outcome.status === "unavailable") {
    return {
      sizeUsd,
      status: "unavailable",
      impactBps: null,
      quotedOutputUsd: null,
      reason: outcome.reason,
    };
  }
  if (outcome.status === "exceeds" && outcome.impactPct === null) {
    return {
      sizeUsd,
      status: "refused",
      impactBps: null,
      quotedOutputUsd: null,
      reason: outcome.reason ?? "quoted output unmeasured",
    };
  }
  return {
    sizeUsd,
    status: "measured",
    impactBps: impactPctToBps(outcome.impactPct),
    quotedOutputUsd: outcome.quotedOutputUsd,
  };
}

function unavailableLadderObservation(
  input: ExitImpactLadderInput,
  reason: string,
  sizes: readonly number[],
  observedAt: number,
): ExitImpactLadderObservation {
  return {
    observedAt,
    poolAddress: input.poolAddress,
    lane: input.lane,
    sellMint: input.probe.sellMint,
    buyMint: input.probe.buyMint,
    quotes: sizes.map((sizeUsd) => ({
      sizeUsd,
      status: "unavailable" as const,
      impactBps: null,
      quotedOutputUsd: null,
      reason,
    })),
  };
}

/**
 * Quote every fixed ladder size for one entry observation. Strictly
 * measurement: callers fork this fire-and-forget, it never returns a failure,
 * and it never feeds a decision. A missing quote seam or leg price resolves to
 * a fully unavailable observation (fail-open), not an error.
 */
export function probeExitImpactLadder(
  deps: ExitImpactQuoteDeps,
  input: ExitImpactLadderInput,
): Effect.Effect<ExitImpactLadderObservation, never> {
  const sizes = input.sizesUsd ?? EXIT_IMPACT_SHADOW_LADDER_USD;
  const observedAt = Date.now();
  return Effect.gen(function* () {
    if (deps.quoteSwap === undefined) {
      return unavailableLadderObservation(
        input,
        "no Jupiter quote seam on the adapter",
        sizes,
        observedAt,
      );
    }
    const quoteSwap = deps.quoteSwap;
    const { probe } = input;
    const sellDecimals = yield* deps
      .getTokenDecimals(probe.sellMint)
      .pipe(Effect.catchCause(() => succeedNull<number>()));
    if (sellDecimals === null) {
      return unavailableLadderObservation(
        input,
        "sell-leg decimals unavailable",
        sizes,
        observedAt,
      );
    }
    const buyDecimals = yield* deps
      .getTokenDecimals(probe.buyMint)
      .pipe(Effect.catchCause(() => succeedNull<number>()));
    if (buyDecimals === null) {
      return unavailableLadderObservation(input, "buy-leg decimals unavailable", sizes, observedAt);
    }
    const quotes: ExitImpactLadderQuote[] = [];
    for (const sizeUsd of sizes) {
      const outcome = yield* quoteExitImpactAmount(
        deps,
        quoteSwap,
        {
          sellMint: probe.sellMint,
          buyMint: probe.buyMint,
          sellAmountUsd: sizeUsd,
          sellPriceUsd: probe.sellPriceUsd,
          buyPriceUsd: probe.buyPriceUsd,
        },
        probe.buyPriceUsd,
        sellDecimals,
        buyDecimals,
        undefined,
      );
      quotes.push(ladderQuoteFromOutcome(sizeUsd, outcome));
    }
    return {
      observedAt,
      poolAddress: input.poolAddress,
      lane: input.lane,
      sellMint: probe.sellMint,
      buyMint: probe.buyMint,
      quotes,
    };
  }).pipe(
    Effect.catchCause((cause) =>
      Effect.succeed(unavailableLadderObservation(input, describeCause(cause), sizes, observedAt)),
    ),
  );
}

/** Ladder-probe budget state carried on the cycle runtime. */
export interface ExitImpactLadderShadowBudget {
  readonly cycleId: string | null;
  readonly runsThisCycle: number;
  readonly lastRunAtMs: number;
}

export interface ExitImpactLadderShadowBudgetDecision {
  readonly allowed: boolean;
  readonly next: ExitImpactLadderShadowBudget;
}

/**
 * Rate-limit/budget gate for the shadow ladder: at most
 * `maxRunsPerCycle` probes per cycle and one probe per `minIntervalMs` across
 * cycles. Pure, so the entry path only commits the returned state when the
 * probe is actually launched. Unknown state (test doubles) reads as "no runs".
 */
export function takeExitImpactLadderShadowBudget(
  state: ExitImpactLadderShadowBudget,
  input: {
    readonly cycleId: string;
    readonly nowMs: number;
    readonly maxRunsPerCycle?: number | undefined;
    readonly minIntervalMs?: number | undefined;
  },
): ExitImpactLadderShadowBudgetDecision {
  const maxRuns = input.maxRunsPerCycle ?? EXIT_IMPACT_SHADOW_LADDER_MAX_RUNS_PER_CYCLE;
  const minInterval = input.minIntervalMs ?? EXIT_IMPACT_SHADOW_LADDER_MIN_INTERVAL_MS;
  const sameCycle = state.cycleId === input.cycleId;
  const runs = sameCycle && Number.isFinite(state.runsThisCycle) ? state.runsThisCycle : 0;
  const lastRunAtMs = Number.isFinite(state.lastRunAtMs) ? state.lastRunAtMs : 0;
  const spaced = lastRunAtMs <= 0 || input.nowMs - lastRunAtMs >= minInterval;
  if (runs >= maxRuns || !spaced) return { allowed: false, next: state };
  return {
    allowed: true,
    next: { cycleId: input.cycleId, runsThisCycle: runs + 1, lastRunAtMs: input.nowMs },
  };
}
