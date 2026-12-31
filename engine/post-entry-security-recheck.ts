/**
 * Issue #554 Track 1 — continuous post-entry security re-check for held
 * positions (pure, zero IO).
 *
 * Mirrors the pre-entry safety screening semantics in
 * `engine/cycle/live-pool-safety-screening.ts` for pools that are already
 * held: once a position is open, a token/pool that is newly blacklisted,
 * flagged suspicious / contract-level risk, or left with an untrusted
 * freeze authority must not wait for a stop-loss.
 *
 * Precedence (same as pre-entry):
 *   1. Blacklist — Meteora Data API `is_blacklisted` and the local/deployer
 *      blacklist. NEVER exempted by the stablecoin allowlist or verified flags.
 *   2. Token-risk positive hard flags — Jupiter `audit.isSus` and GoPlus
 *      contract-level hard risk. Checked BEFORE any verified exemption so a
 *      spoofed positive cannot cancel a hard reject.
 *   3. Untrusted freeze authority — only on a POSITIVE freeze signal
 *      (`freezeSignal === "enabled"`), never on disabled/unknown. A leg is
 *      exempt when `stablecoin` is true, either verification source is
 *      `"verified"`, or `freezeSmartScreening` is enabled (the exact set of
 *      pools the pre-entry screen admits: when FREEZE_SMART_SCREENING=true
 *      pre-entry passes unknown freeze legs to the quality pipeline, so
 *      post-entry must not immediately force-exit them). Verification is
 *      tri-state: a provider outage or missing Data API stats reports
 *      `"unknown"` and defers freeze-only liquidation (fail-safe); only a leg
 *      with BOTH sources confirmed `"unverified"` forces `untrusted-freeze`.
 *   4. Transport / missing data fails SAFE: unknown inputs never force
 *      liquidate a held position.
 */

/** Forward-leg reason prefix that tags a post-entry security EXIT. */
export const POST_ENTRY_SECURITY_TAG = "[post-entry-security]";

/** Provider verification outcome (tri-state so outages defer, never liquidate). */
export type VerificationStatus = "verified" | "unverified" | "unknown";

/** Normalized freeze-authority signal for one leg. */
export type FreezeSignal = "enabled" | "disabled" | "unknown";

export type PostEntrySecuritySignalKind =
  | "datapi-blacklisted"
  | "blacklist-hit"
  | "jupiter-sus"
  | "goplus-hard-risk"
  | "untrusted-freeze";

export interface PostEntrySecurityInput {
  /** Meteora Data API `is_blacklisted` for the held pool (null/undefined = unknown). */
  readonly datapiBlacklisted?: boolean | null | undefined;
  /** Non-empty reason from `blacklist.checkPool` (null = no hit / check failed). */
  readonly blacklistHitReason?: string | null | undefined;
  /** Non-empty leg labels (symbol/mint) when Jupiter `audit.isSus === true`. */
  readonly jupiterSusLegs?: readonly string[] | undefined;
  /** Non-empty leg labels (symbol/mint) when GoPlus hard-risk is present. */
  readonly goPlusHardRiskLegs?: readonly string[] | undefined;
  /** Freeze-authority evaluation, or `null` when authority/freeze is unknown. */
  readonly freeze: PostEntrySecurityFreezeInput | null;
}

/** One pool leg for the untrusted-freeze check (see `classifyFreezeLegs`). */
export interface PostEntrySecurityFreezeLeg {
  /** Human label (`symbol (mint)`) for the leg. */
  readonly label: string;
  /** `true` when the mint is in `STABLECOIN_MINTS` (allowlist exemption). */
  readonly stablecoin: boolean;
  /** Normalized freeze-authority state (`enabled` is the only positive signal). */
  readonly freezeSignal: FreezeSignal;
  /** Data API `is_verified` tri-state for this leg. */
  readonly datapiVerification: VerificationStatus;
  /** Jupiter `isVerified` tri-state for this leg (via the token-risk overlay). */
  readonly jupiterVerification: VerificationStatus;
}

interface PostEntrySecurityFreezeInput {
  readonly legs: readonly PostEntrySecurityFreezeLeg[];
  /** True when FREEZE_SMART_SCREENING passed unknown freeze legs pre-entry. */
  readonly freezeSmartScreening?: boolean | undefined;
}

export type PostEntrySecurityVerdict =
  | { readonly shouldExit: false; readonly signal: null; readonly reason: null }
  | {
      readonly shouldExit: true;
      readonly signal: PostEntrySecuritySignalKind;
      readonly reason: string;
    };

const NO_EXIT: PostEntrySecurityVerdict = {
  shouldExit: false,
  signal: null,
  reason: null,
};

function trimLabel(value: string | null | undefined): string | null {
  if (value == null) return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function cleanLegLabels(labels: readonly string[] | undefined): string[] {
  if (labels === undefined) return [];
  const cleaned: string[] = [];
  for (const raw of labels) {
    const trimmed = trimLabel(raw);
    if (trimmed !== null) cleaned.push(trimmed);
  }
  return cleaned;
}

function exitVerdict(
  signal: PostEntrySecuritySignalKind,
  detail: string,
): PostEntrySecurityVerdict {
  return {
    shouldExit: true,
    signal,
    reason: `${POST_ENTRY_SECURITY_TAG} ${detail}`,
  };
}

function evaluateFreeze(input: PostEntrySecurityFreezeInput): PostEntrySecurityVerdict {
  // Pre-entry FREEZE_SMART_SCREENING=true admits untrusted non-verified freeze
  // legs (resolveUnknownFreezeLegs), so post-entry must not immediately
  // force-exit the same pool.
  if (input.freezeSmartScreening === true) return NO_EXIT;
  const untrusted: string[] = [];
  for (const leg of input.legs) {
    // Only a POSITIVE freeze signal may force an exit: disabled/unknown fails safe.
    if (leg.freezeSignal !== "enabled") continue;
    // Stablecoin allowlist / verified exemptions mirror pre-entry screening.
    if (leg.stablecoin) continue;
    if (leg.datapiVerification === "verified" || leg.jupiterVerification === "verified") continue;
    // Provider outage / missing Data API stats: verification is unavailable,
    // so freeze-only liquidation is DEFERRED (fail-safe — never liquidate a
    // previously verified token because a provider is down).
    if (leg.datapiVerification === "unknown" || leg.jupiterVerification === "unknown") continue;
    // Both sources are confirmed "unverified" here.
    untrusted.push(leg.label);
  }
  if (untrusted.length === 0) return NO_EXIT;
  return exitVerdict(
    "untrusted-freeze",
    `freeze authority enabled on ${untrusted.join(" and ")} (untrusted non-stablecoin leg; add to STABLECOIN_MINTS or verify to exempt)`,
  );
}

/**
 * Evaluate the post-entry security verdict for a held position.
 *
 * `freeze` lives inside the input: `null` explicitly documents that freeze
 * authority is unknown (fail-safe — no `untrusted-freeze` exit).
 */
export function evaluatePostEntrySecurityRecheck(
  input: PostEntrySecurityInput,
): PostEntrySecurityVerdict {
  // 1. Blacklist (never exempted).
  if (input.datapiBlacklisted === true) {
    return exitVerdict("datapi-blacklisted", "Meteora Data API flags the held pool as blacklisted");
  }
  const blacklistHit = trimLabel(input.blacklistHitReason);
  if (blacklistHit !== null) {
    return exitVerdict("blacklist-hit", `local/deployer blacklist hit: ${blacklistHit}`);
  }
  // 2. Token-risk hard flags BEFORE any verified exemption.
  const susLegs = cleanLegLabels(input.jupiterSusLegs);
  if (susLegs.length > 0) {
    return exitVerdict(
      "jupiter-sus",
      `Jupiter token audit flags ${susLegs.join(", ")} as suspicious (isSus)`,
    );
  }
  const goPlusLegs = cleanLegLabels(input.goPlusHardRiskLegs);
  if (goPlusLegs.length > 0) {
    return exitVerdict(
      "goplus-hard-risk",
      `GoPlus token security flags ${goPlusLegs.join(", ")} as a contract-level hard risk`,
    );
  }
  // 3. Untrusted freeze authority — only on a positive freeze signal.
  if (input.freeze !== null) return evaluateFreeze(input.freeze);
  return NO_EXIT;
}
