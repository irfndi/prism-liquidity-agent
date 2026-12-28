// Retired TypeScript oracle for the W16 companion chat command guard
// (`evaluateCompanionCommandGuard` / `authorizeCompanionCommand` in
// `engine/companion-guard.ts`).
//
// Phase 4 batch 13 flipped the `companion-guard` kernel family to Blood
// primary and deleted the production TS twin. This copy stays as the frozen
// parity/test oracle for `scripts/blood/companion-guard-projection.ts`,
// `scripts/blood/gen-companion-guard-fixtures.ts`,
// `scripts/blood/parity-companion-guard.ts` and the Lean twin tests. The
// command-code/config-key projection stays in production
// (`engine/companion-guard.ts`).
import {
  COMPANION_COMMAND_CODES,
  COMPANION_GUARD_VERDICT_CODES,
  projectCompanionCommandRequest,
  type CompanionCommandClass,
  type CompanionCommandRequest,
  type CompanionGuardDecision,
  type CompanionGuardProjection,
  type CompanionGuardVerdict,
} from "../../engine/companion-guard.js";

function commandClassOfCode(code: number): CompanionCommandClass | null {
  if (code >= 1 && code <= 8) return "read";
  if (code >= 9 && code <= 15) return "mutation";
  return null;
}

function isApprovalCommandCode(code: number): boolean {
  return (
    code === COMPANION_COMMAND_CODES.approve ||
    code === COMPANION_COMMAND_CODES.reject ||
    code === COMPANION_COMMAND_CODES.close
  );
}

/**
 * Expiry is a hard deny: a non-positive TTL, a passed deadline, or a clock/TTL
 * value the guard cannot read as a safe integer all mean the confirmation can
 * no longer be proven fresh.
 */
function confirmationExpired(nowMs: number, expiresAtMs: number, ttlMs: number): boolean {
  if (
    !Number.isSafeInteger(nowMs) ||
    !Number.isSafeInteger(expiresAtMs) ||
    !Number.isSafeInteger(ttlMs)
  ) {
    return true;
  }
  return ttlMs <= 0 || nowMs > expiresAtMs;
}

function decisionOf(
  verdict: CompanionGuardVerdict,
  commandClass: CompanionCommandClass | null,
): CompanionGuardDecision {
  return {
    verdict,
    code: COMPANION_GUARD_VERDICT_CODES[verdict],
    allowed: verdict === "allowed-read" || verdict === "allowed-mutation",
    requiresConfirmation: verdict === "confirmation-required",
    commandClass,
  };
}

function mutationVerdict(
  input: CompanionGuardProjection,
  commandClass: CompanionCommandClass,
): CompanionGuardDecision {
  if (!input.mutationsEnabled) {
    return decisionOf("mutations-disabled", commandClass);
  }
  if (input.commandCode === COMPANION_COMMAND_CODES["config-set"] && input.sensitiveKey) {
    return decisionOf("sensitive-key-blocked", commandClass);
  }
  if (isApprovalCommandCode(input.commandCode)) {
    if (confirmationExpired(input.nowMs, input.expiresAtMs, input.ttlMs)) {
      return decisionOf("confirmation-expired", commandClass);
    }
    if (!input.confirmed) {
      return decisionOf("confirmation-required", commandClass);
    }
  }
  return decisionOf("allowed-mutation", commandClass);
}

/**
 * Frozen oracle for the companion command guard. Evaluation order is the
 * contract: chat allowlist → command class → mutation opt-in → sensitive key →
 * approval expiry → approval confirmation → allow.
 */
export function evaluateCompanionCommandGuard(
  input: CompanionGuardProjection,
): CompanionGuardDecision {
  const commandClass = Number.isInteger(input.commandCode)
    ? commandClassOfCode(input.commandCode)
    : null;
  if (!input.chatAllowlisted) {
    return decisionOf("unallowlisted-chat", commandClass);
  }
  if (commandClass === "read") {
    return decisionOf("allowed-read", commandClass);
  }
  if (commandClass === null) {
    return decisionOf("unknown-command", commandClass);
  }
  return mutationVerdict(input, commandClass);
}

/** Frozen oracle for one bot-facing request (projection + evaluation). */
export function authorizeCompanionCommand(
  request: CompanionCommandRequest,
): CompanionGuardDecision {
  return evaluateCompanionCommandGuard(projectCompanionCommandRequest(request));
}
