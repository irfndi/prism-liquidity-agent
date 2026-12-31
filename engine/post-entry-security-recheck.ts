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
 *      (`freezeAuthorityDisabled === false`), never on null/unknown. A leg is
 *      exempt when `stablecoin` is true, `datapiVerified` is true,
 *      `jupiterVerified` is true, or `freezeSmartScreening` is enabled (the
 *      exact set of pools the pre-entry screen admits: when
 *      FREEZE_SMART_SCREENING=true pre-entry passes unknown freeze legs to the
 *      quality pipeline, so post-entry must not immediately force-exit them).
 *   4. Transport / missing data fails SAFE: unknown inputs never force
 *      liquidate a held position.
 */

/** Forward-leg reason prefix that tags a post-entry security EXIT. */
export const POST_ENTRY_SECURITY_TAG = "[post-entry-security]";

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
  /** Non-empty leg label (symbol/mint) when Jupiter `audit.isSus === true`. */
  readonly jupiterSusLeg?: string | null | undefined;
  /** Non-empty leg label (symbol/mint) when GoPlus hard-risk is present. */
  readonly goPlusHardRiskLeg?: string | null | undefined;
}

/** One pool leg for the untrusted-freeze check (see `classifyFreezeLegs`). */
export interface PostEntrySecurityFreezeLeg {
  /** Human label (`symbol (mint)`) for the leg. */
  readonly label: string;
  /** `true` when the mint is in `STABLECOIN_MINTS` (allowlist exemption). */
  readonly stablecoin: boolean;
  /** Explicit Data API freeze flag: `false` means freeze authority enabled. */
  readonly freezeAuthorityDisabled: boolean | null | undefined;
  /** True when the on-chain freeze authority is set (or the Data API flag is false). */
  readonly freezeAuthorityEnabled: boolean | null | undefined;
  /** Data API `is_verified` for this leg. */
  readonly datapiVerified?: boolean | null | undefined;
  /** Jupiter `isVerified` for this leg (via the token-risk overlay). */
  readonly jupiterVerified?: boolean | null | undefined;
}

export interface PostEntrySecurityFreezeInput {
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
    // Only a POSITIVE freeze signal may force an exit: null/unknown fails safe.
    const freezeEnabled =
      leg.freezeAuthorityEnabled === true || leg.freezeAuthorityDisabled === false;
    if (!freezeEnabled) continue;
    // Stablecoin allowlist / verified exemptions mirror pre-entry screening.
    if (leg.stablecoin) continue;
    if (leg.datapiVerified === true) continue;
    if (leg.jupiterVerified === true) continue;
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
 * `freeze` is optional: when omitted, freeze authority is evaluated as
 * unknown (fail-safe — no `untrusted-freeze` exit from missing data).
 */
export function evaluatePostEntrySecurityRecheck(
  input: PostEntrySecurityInput,
  freeze?: PostEntrySecurityFreezeInput | null,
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
  const susLeg = trimLabel(input.jupiterSusLeg);
  if (susLeg !== null) {
    return exitVerdict("jupiter-sus", `Jupiter token audit flags ${susLeg} as suspicious (isSus)`);
  }
  const goPlusLeg = trimLabel(input.goPlusHardRiskLeg);
  if (goPlusLeg !== null) {
    return exitVerdict(
      "goplus-hard-risk",
      `GoPlus token security flags ${goPlusLeg} as a contract-level hard risk`,
    );
  }
  // 3. Untrusted freeze authority — only on a positive freeze signal.
  if (freeze != null) return evaluateFreeze(freeze);
  return NO_EXIT;
}
