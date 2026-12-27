import { SOL_MINT } from "./constants.js";

/**
 * Pure wallet-dust classifier for `prism wallet --dust`.
 *
 * The classifier never reads chain state and never fabricates a USD value: a
 * balance with no finite `usdValue` stays `null` and is reported as UNPRICED
 * dust instead of being valued at zero or at a guessed price. It also never
 * proposes an action on:
 *   - SOL (native or wrapped),
 *   - a stablecoin mint,
 *   - a token held by an active open LP position,
 *   - any mint the caller marks as major.
 *
 * Closeable empty ATAs are the only source of rent-reclaim SOL; a positive
 * balance must be swept first, so its rent is not counted until then.
 */

/** Default USD cutoff below which a leftover token is reported as dust. */
const DEFAULT_DUST_MAX_USD = 5;

/** Rent per empty SPL/Token-2022 token account (lamports: 2_039_280). */
const ATA_RENT_SOL = 0.00203928;

export interface WalletDustBalance {
  readonly mint: string;
  readonly symbol: string | null;
  /** UI (decimal-adjusted) amount; `0` marks a closeable empty ATA. */
  readonly uiAmount: number;
  /** `null` = unpriced/unknown (never coerced to 0). */
  readonly usdValue: number | null;
  readonly isMajor?: boolean | undefined;
  readonly inActivePosition?: boolean | undefined;
}

interface WalletDustInput {
  readonly balances: ReadonlyArray<WalletDustBalance>;
  readonly stablecoinMints?: ReadonlySet<string> | undefined;
  readonly dustMaxUsd?: number | undefined;
}

type WalletDustCoreReason = "sol" | "stablecoin" | "major" | "active-position";

interface WalletDustCoreHolding {
  readonly mint: string;
  readonly symbol: string | null;
  readonly uiAmount: number;
  readonly usdValue: number | null;
  readonly reason: WalletDustCoreReason;
}

type WalletDustDustReason = "below-threshold" | "unpriced";

interface WalletDustToken {
  readonly mint: string;
  readonly symbol: string | null;
  readonly uiAmount: number;
  readonly usdValue: number | null;
  readonly dust: boolean;
  readonly dustReason: WalletDustDustReason | null;
}

type WalletDustAction = "sweep_to_sol" | "close_empty_ata";

interface WalletDustSweepCandidate {
  readonly mint: string;
  readonly symbol: string | null;
  readonly uiAmount: number;
  readonly usdValue: number | null;
  readonly action: WalletDustAction;
  readonly reason: "leftover" | "dust" | "empty-ata";
  readonly hint: string;
  readonly estimatedRentReclaimSol: number;
}

export interface WalletDustReport {
  readonly dustMaxUsd: number;
  readonly rentPerAtaSol: number;
  readonly coreHoldings: ReadonlyArray<WalletDustCoreHolding>;
  readonly leftoverTokens: ReadonlyArray<WalletDustToken>;
  readonly dustTokens: ReadonlyArray<WalletDustToken>;
  readonly sweepCandidates: ReadonlyArray<WalletDustSweepCandidate>;
  readonly estimatedRentReclaimSol: number;
  readonly totals: {
    readonly coreCount: number;
    readonly leftoverCount: number;
    readonly dustCount: number;
    readonly closeableAtaCount: number;
    /** `null` when any positive leftover is unpriced (never a partial sum). */
    readonly pricedLeftoverUsd: number | null;
    readonly unpricedLeftoverCount: number;
  };
}

const SWEEP_HINT =
  "Swap to SOL via Jupiter (https://jup.ag) — manual and non-custodial; Prism submits no transaction.";
const CLOSE_ATA_HINT = "prism reclaim-rent --dry-run (preview), then prism reclaim-rent";

function resolveDustMaxUsd(value: number | undefined): number {
  if (value === undefined || !Number.isFinite(value) || value < 0) return DEFAULT_DUST_MAX_USD;
  return value;
}

function finiteOrNull(value: number | null | undefined): number | null {
  return value != null && Number.isFinite(value) ? value : null;
}

function coreReasonFor(
  balance: WalletDustBalance,
  stablecoinMints: ReadonlySet<string>,
): WalletDustCoreReason | null {
  if (balance.inActivePosition === true) return "active-position";
  if (balance.mint === SOL_MINT) return "sol";
  if (stablecoinMints.has(balance.mint)) return "stablecoin";
  if (balance.isMajor === true) return "major";
  return null;
}

function tokenFor(balance: WalletDustBalance, dustMaxUsd: number): WalletDustToken {
  const usdValue = finiteOrNull(balance.usdValue);
  if (usdValue === null) {
    return {
      mint: balance.mint,
      symbol: balance.symbol,
      uiAmount: balance.uiAmount,
      usdValue: null,
      dust: true,
      dustReason: "unpriced",
    };
  }
  const dust = usdValue < dustMaxUsd;
  return {
    mint: balance.mint,
    symbol: balance.symbol,
    uiAmount: balance.uiAmount,
    usdValue,
    dust,
    dustReason: dust ? "below-threshold" : null,
  };
}

function emptyAtaCandidate(balance: WalletDustBalance): WalletDustSweepCandidate {
  return {
    mint: balance.mint,
    symbol: balance.symbol,
    uiAmount: 0,
    usdValue: finiteOrNull(balance.usdValue),
    action: "close_empty_ata",
    reason: "empty-ata",
    hint: CLOSE_ATA_HINT,
    estimatedRentReclaimSol: ATA_RENT_SOL,
  };
}

function sweepCandidateFor(
  balance: WalletDustBalance,
  token: WalletDustToken,
): WalletDustSweepCandidate {
  return {
    mint: balance.mint,
    symbol: balance.symbol,
    uiAmount: balance.uiAmount,
    usdValue: token.usdValue,
    action: "sweep_to_sol",
    reason: token.dust ? "dust" : "leftover",
    hint: SWEEP_HINT,
    estimatedRentReclaimSol: 0,
  };
}

type BalanceClassification =
  | { readonly kind: "ignored" }
  | { readonly kind: "core"; readonly holding: WalletDustCoreHolding }
  | { readonly kind: "empty-ata"; readonly candidate: WalletDustSweepCandidate }
  | {
      readonly kind: "leftover";
      readonly token: WalletDustToken;
      readonly candidate: WalletDustSweepCandidate;
    };

function classifyBalance(
  balance: WalletDustBalance,
  stablecoinMints: ReadonlySet<string>,
  dustMaxUsd: number,
): BalanceClassification {
  if (!Number.isFinite(balance.uiAmount) || balance.uiAmount < 0) return { kind: "ignored" };
  const coreReason = coreReasonFor(balance, stablecoinMints);
  if (balance.uiAmount === 0) {
    // A zero-balance core ATA stays untouched (stablecoins/SOL/active legs
    // are deliberately not swept by `prism reclaim-rent`), while any other
    // empty ATA is pure rent.
    return coreReason === null
      ? { kind: "empty-ata", candidate: emptyAtaCandidate(balance) }
      : { kind: "ignored" };
  }
  if (coreReason !== null) {
    return {
      kind: "core",
      holding: {
        mint: balance.mint,
        symbol: balance.symbol,
        uiAmount: balance.uiAmount,
        usdValue: finiteOrNull(balance.usdValue),
        reason: coreReason,
      },
    };
  }
  const token = tokenFor(balance, dustMaxUsd);
  return { kind: "leftover", token, candidate: sweepCandidateFor(balance, token) };
}

interface LeftoverTotals {
  readonly pricedLeftoverUsd: number | null;
  readonly unpricedLeftoverCount: number;
}

function summarizeLeftoverTotals(leftoverTokens: ReadonlyArray<WalletDustToken>): LeftoverTotals {
  let pricedLeftoverUsd: number | null = null;
  let unpricedLeftoverCount = 0;
  for (const token of leftoverTokens) {
    if (token.usdValue === null) {
      unpricedLeftoverCount += 1;
      continue;
    }
    if (pricedLeftoverUsd === null) pricedLeftoverUsd = 0;
    pricedLeftoverUsd += token.usdValue;
  }
  return {
    pricedLeftoverUsd: unpricedLeftoverCount > 0 ? null : pricedLeftoverUsd,
    unpricedLeftoverCount,
  };
}

export function classifyWalletDust(input: WalletDustInput): WalletDustReport {
  const dustMaxUsd = resolveDustMaxUsd(input.dustMaxUsd);
  const stablecoinMints = input.stablecoinMints ?? new Set<string>();
  const coreHoldings: WalletDustCoreHolding[] = [];
  const leftoverTokens: WalletDustToken[] = [];
  const dustTokens: WalletDustToken[] = [];
  const sweepCandidates: WalletDustSweepCandidate[] = [];
  let closeableAtaCount = 0;

  for (const balance of input.balances) {
    const classification = classifyBalance(balance, stablecoinMints, dustMaxUsd);
    switch (classification.kind) {
      case "core":
        coreHoldings.push(classification.holding);
        break;
      case "empty-ata":
        closeableAtaCount += 1;
        sweepCandidates.push(classification.candidate);
        break;
      case "leftover":
        leftoverTokens.push(classification.token);
        if (classification.token.dust) dustTokens.push(classification.token);
        sweepCandidates.push(classification.candidate);
        break;
      case "ignored":
        break;
    }
  }

  const leftoverTotals = summarizeLeftoverTotals(leftoverTokens);
  return {
    dustMaxUsd,
    rentPerAtaSol: ATA_RENT_SOL,
    coreHoldings,
    leftoverTokens,
    dustTokens,
    sweepCandidates,
    estimatedRentReclaimSol: ATA_RENT_SOL * closeableAtaCount,
    totals: {
      coreCount: coreHoldings.length,
      leftoverCount: leftoverTokens.length,
      dustCount: dustTokens.length,
      closeableAtaCount,
      pricedLeftoverUsd: leftoverTotals.pricedLeftoverUsd,
      unpricedLeftoverCount: leftoverTotals.unpricedLeftoverCount,
    },
  };
}
