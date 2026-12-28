// Shared projection for the W16 companion-guard parity family.
//
// `scripts/blood/gen-companion-guard-fixtures.ts` writes the fixture rows and
// `scripts/blood/parity-companion-guard.ts` re-derives every projected value
// and expected verdict on each gate run, so the fixture cannot drift from the
// frozen TypeScript oracle (`scripts/blood/oracle-companion-guard.ts`; the
// production twin was retired in Phase 4 batch 13 when the family went Blood
// primary).
import {
  classifyCompanionConfigKey,
  companionCommandCode,
  type CompanionGuardDecision,
  type CompanionGuardVerdict,
} from "../../engine/companion-guard.js";
import {
  authorizeCompanionCommand,
  evaluateCompanionCommandGuard,
} from "./oracle-companion-guard.js";

export interface CompanionGuardCaseInput {
  readonly name: string;
  readonly chat_id: string;
  readonly allowlisted_chat_ids: ReadonlyArray<string>;
  /** Known command name, or null with an explicit `command_code_override` (synthetic code). */
  readonly command: string | null;
  readonly command_code_override: number | null;
  readonly mutations_enabled: boolean;
  /** `config-set` target key; null for every other command. */
  readonly config_key: string | null;
  readonly confirmed: boolean;
  readonly now_ms: number;
  readonly expires_at_ms: number;
  readonly ttl_ms: number;
}

export interface CompanionGuardProjection {
  readonly chatAllowlisted: boolean;
  readonly commandCode: number;
  readonly sensitiveKey: boolean;
}

export interface CompanionGuardExpectation {
  readonly verdict: CompanionGuardVerdict;
  readonly code: number;
}

export interface CompanionGuardCaseRow extends CompanionGuardCaseInput {
  readonly chat_allowlisted: boolean;
  readonly command_code: number;
  readonly sensitive_key: boolean;
  readonly expected_verdict: CompanionGuardVerdict;
  readonly expected_code: number;
}

/** The kernel projection: chat allowlist membership, command code, key class. */
export function projectCompanionGuardRow(row: CompanionGuardCaseInput): CompanionGuardProjection {
  const chatAllowlisted =
    row.chat_id.trim().length > 0 && row.allowlisted_chat_ids.includes(row.chat_id);
  let commandCode: number;
  if (row.command_code_override !== null) {
    commandCode = row.command_code_override;
  } else if (row.command === null) {
    commandCode = 0;
  } else {
    commandCode = companionCommandCode(row.command);
  }
  const sensitiveKey =
    row.command === "config-set" &&
    row.config_key !== null &&
    classifyCompanionConfigKey(row.config_key) === "blocked-sensitive";
  return { chatAllowlisted, commandCode, sensitiveKey };
}

/** The TS oracle's decision for the row's projection. */
export function companionGuardExpectation(row: CompanionGuardCaseInput): CompanionGuardExpectation {
  const projection = projectCompanionGuardRow(row);
  const decision = evaluateCompanionCommandGuard({
    chatAllowlisted: projection.chatAllowlisted,
    commandCode: projection.commandCode,
    mutationsEnabled: row.mutations_enabled,
    sensitiveKey: projection.sensitiveKey,
    confirmed: row.confirmed,
    nowMs: row.now_ms,
    expiresAtMs: row.expires_at_ms,
    ttlMs: row.ttl_ms,
  });
  return { verdict: decision.verdict, code: decision.code };
}

/**
 * The bot-facing API's decision for known command rows. Returns null for the
 * synthetic-code rows that have no command name to authorize.
 */
export function authorizeKnownCommandRow(
  row: CompanionGuardCaseInput,
): CompanionGuardDecision | null {
  if (row.command_code_override !== null || row.command === null) return null;
  return authorizeCompanionCommand({
    chatId: row.chat_id,
    allowlistedChatIds: row.allowlisted_chat_ids,
    command: row.command,
    mutationsEnabled: row.mutations_enabled,
    configKey: row.config_key,
    confirmed: row.confirmed,
    nowMs: row.now_ms,
    expiresAtMs: row.expires_at_ms,
    ttlMs: row.ttl_ms,
  });
}

/** Fill the stored projections and expected verdict for one fixture row. */
export function companionGuardCaseRow(row: CompanionGuardCaseInput): CompanionGuardCaseRow {
  const projection = projectCompanionGuardRow(row);
  const expected = companionGuardExpectation(row);
  return {
    ...row,
    chat_allowlisted: projection.chatAllowlisted,
    command_code: projection.commandCode,
    sensitive_key: projection.sensitiveKey,
    expected_verdict: expected.verdict,
    expected_code: expected.code,
  };
}
