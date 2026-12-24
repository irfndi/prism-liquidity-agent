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
 * skip in program.ts). Every unavailable input — no quote seam, no
 * price, no decimals, a failed quote — resolves to "unavailable" and
 * the caller proceeds fail-open: an infra outage must not halt the lane.
 */
import { Effect } from "effect";
import { positivePriceOrNull } from "./types.js";
import { routeProbeAmountAtomic } from "./route-probe.js";
import type { AdapterApi, SwapQuote } from "./services.js";

/** Lanes the exit-impact probe applies to. Everything else never probes. */
type ExitImpactLane = "hot-window" | "launch" | "normal";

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
  if (lane === "normal" || lane === undefined) return normalLaneEnabled === true;
  return false;
}

function legPrice(
  input: ExitImpactProbeInput,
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
function pickSellLeg(input: ExitImpactProbeInput): { sell: "x" | "y"; buy: "x" | "y" } | null {
  const xMajor = input.majorMints.has(input.tokenXMint);
  const yMajor = input.majorMints.has(input.tokenYMint);
  if (!xMajor) return { sell: "x", buy: "y" };
  if (!yMajor) return { sell: "y", buy: "x" };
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

/** USD scale for the integer guard: 1e-12 USD units (docs/money-float-audit.md). */
const USD_FIXED_SCALE = 1_000_000_000_000;

/** Atomic amount at a quantized price, as integer USD (1e-12 USD units). Null
 *  when priceable inputs are missing — the guard is then blind (fail open). */
function atomicFixedUsd(amountAtomic: bigint, decimals: number, priceUsd: number): bigint | null {
  if (!Number.isInteger(decimals) || decimals < 0 || decimals > 24) return null;
  if (!(priceUsd > 0) || !Number.isFinite(priceUsd)) return null;
  if (amountAtomic < 0n) return null;
  const priceFixed = BigInt(Math.round(priceUsd * USD_FIXED_SCALE));
  if (priceFixed <= 0n) return null;
  const scale = 10n ** BigInt(decimals);
  return (amountAtomic * priceFixed + scale / 2n) / scale;
}

/** A USD amount as integer 1e-12 USD units. Null when non-positive/non-finite. */
function fixedUsdFromUsd(usd: number): bigint | null {
  if (!(usd > 0) || !Number.isFinite(usd)) return null;
  const fixed = BigInt(Math.round(usd * USD_FIXED_SCALE));
  return fixed > 0n ? fixed : null;
}

export interface ExitImpactFixedLegs {
  readonly spot: bigint | null;
  readonly quoted: bigint | null;
}

/**
 * Quantized integer USD legs (1e-12 USD units) the exit-impact guard
 * compares: spot from the worst-case sell value, quoted from the probe's
 * buy-leg output. Each leg is null when unpriceable (the guard is then
 * blind and fails open). Exported as the oracle for the Blood parity
 * fixture so the quantization has one implementation.
 */
export function exitImpactLegsFixedUsd(input: {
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

/**
 * Integer-exact exit-impact gate: skips when the quoted output sits strictly
 * more than `maxPct` below the spot value, comparing both legs as integer USD
 * (1e-12 USD units). The BigInt inequality is the Lean/Blood twin
 * `exit_impact_blocks` (`max_bps * spot < (spot - quoted) * 10000`). A
 * premium (`quoted >= spot`), an unpriceable leg, a disabled gate, or a
 * missing/non-finite ceiling never blocks — the same fail-open semantics as
 * `exceedsExitImpactPct`.
 */
export function exceedsExitImpactFixedUsd(input: {
  readonly quotedOutputAtomic: bigint;
  readonly buyDecimals: number;
  readonly buyPriceUsd: number;
  readonly spotValueUsd: number;
  readonly maxPct: number | undefined;
  readonly enabled: boolean | undefined;
}): boolean {
  if (input.enabled === false) return false;
  if (input.maxPct === undefined || !Number.isFinite(input.maxPct)) return false;
  const maxBps = Math.round(input.maxPct * 10_000);
  if (!Number.isFinite(maxBps) || maxBps < 0) return false;
  const { spot, quoted } = exitImpactLegsFixedUsd(input);
  if (spot === null || spot <= 0n) return false;
  if (quoted === null || quoted >= spot) return false;
  return BigInt(maxBps) * spot < (spot - quoted) * 10_000n;
}

interface ExitImpactQuoteDeps {
  readonly quoteSwap: AdapterApi["quoteSwap"];
  readonly getTokenDecimals: AdapterApi["getTokenDecimals"];
  readonly maxSwapSlippageBps: number;
}

type ExitImpactProbeOutcome =
  | { readonly status: "exceeds"; readonly impactPct: number; readonly quotedOutputUsd: number }
  | { readonly status: "within"; readonly impactPct: number; readonly quotedOutputUsd: number }
  | { readonly status: "unavailable"; readonly reason: string };

function unavailable(reason: string): ExitImpactProbeOutcome {
  return { status: "unavailable", reason };
}

function describeCause(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}

/** Typed null for catchCause recovery (avoids assertion widening). */
function succeedNull<A>(): Effect.Effect<A | null, never> {
  return Effect.succeed(null);
}

/** Quote the worst-case sell and classify it. Fails open on every error. */
export function probeExitImpactQuote(
  deps: ExitImpactQuoteDeps,
  probe: ExitImpactProbe,
  maxPct: number | undefined,
): Effect.Effect<ExitImpactProbeOutcome, never> {
  return Effect.gen(function* () {
    if (deps.quoteSwap === undefined) return unavailable("no Jupiter quote seam on the adapter");
    if (probe.buyPriceUsd === null) return unavailable("buy-leg spot price unknown");
    const quoteSwap = deps.quoteSwap;
    const sellDecimals = yield* deps
      .getTokenDecimals(probe.sellMint)
      .pipe(Effect.catchCause(() => succeedNull<number>()));
    if (sellDecimals === null) return unavailable("sell-leg decimals unavailable");
    const amountAtomic = routeProbeAmountAtomic(
      probe.sellPriceUsd,
      sellDecimals,
      probe.sellAmountUsd,
    );
    if (amountAtomic <= 0n) return unavailable("worst-case sell amount rounds to zero atomic");
    const quote: SwapQuote | null = yield* quoteSwap({
      inputMint: probe.sellMint,
      outputMint: probe.buyMint,
      amountAtomic,
      slippageBps: deps.maxSwapSlippageBps,
    }).pipe(Effect.catchCause(() => succeedNull<SwapQuote>()));
    if (quote === null) return unavailable("Jupiter sell quote failed");
    const buyDecimals = yield* deps
      .getTokenDecimals(probe.buyMint)
      .pipe(Effect.catchCause(() => succeedNull<number>()));
    if (buyDecimals === null) return unavailable("buy-leg decimals unavailable");
    const quotedOutputUsd = atomicAmountToUsd(
      quote.outAmountAtomic,
      buyDecimals,
      probe.buyPriceUsd,
    );
    const impactPct = computeExitImpactPct(quotedOutputUsd, probe.sellAmountUsd);
    if (impactPct === null || quotedOutputUsd === null) {
      return unavailable("quoted output unpriceable");
    }
    const exceeds = exceedsExitImpactFixedUsd({
      quotedOutputAtomic: quote.outAmountAtomic,
      buyDecimals,
      buyPriceUsd: probe.buyPriceUsd,
      spotValueUsd: probe.sellAmountUsd,
      maxPct,
      enabled: true,
    });
    return exceeds
      ? { status: "exceeds" as const, impactPct, quotedOutputUsd }
      : { status: "within" as const, impactPct, quotedOutputUsd };
  }).pipe(Effect.catchCause((cause) => Effect.succeed(unavailable(describeCause(cause)))));
}
