import { isEnvOnlyConfigKey } from "./config/fields.js";
import { DB_CONFIG_KEYS } from "./db-config.js";

/**
 * Companion chat command authorization + mutation guard (pure, integer-exact).
 *
 * A companion bot (Telegram, Discord, Slack, a dashboard, an AI harness) reads
 * Prism through the read-only surfaces (CLI `--json`, the loopback `/v1` API,
 * MCP reads) and may relay operator commands from chat. Chat is untrusted
 * input: every command must pass this guard BEFORE the bot touches a read, a
 * proposal write, a config write, or a confirmation flow. The policy is
 * fail-closed and has no side effects; the bot transport owns signatures,
 * tokens, and delivery.
 *
 * The same decision table is ported 1:1 to Lean 4
 * (`companion_cmd_guard` in `native/lean/PrismFormal/Kernels.lean`, laws in
 * `Laws.lean`) and Blood (`native/blood/companion_guard_kernels.blood`) with
 * differential fixtures (`native/blood/fixtures/companion-guard-cases.json`).
 * Command codes, verdict codes and the evaluation order are a frozen integer
 * contract: change them in all three lanes together.
 *
 * Failure modes guarded (enumerated before coding):
 *   - an unknown / unallowlisted chat: DENY every command, including reads
 *     (a leaked loopback URL must not become an unauthenticated read API).
 *   - every mutation while mutations are disabled (the default): DENY.
 *   - `config-set` aimed at a blocked/sensitive key: DENY even when mutations
 *     are enabled and the chat is allowlisted — chat can never write wallet
 *     keys, RPC URLs, trading-mode flags, live-execution gates, signer policy
 *     or auth tokens.
 *   - `approve` / `reject` / `close` without a fresh confirmation: REQUIRE a
 *     confirmation; an expired confirmation (or a non-positive TTL) is a hard
 *     DENY, never a prompt loop.
 *   - unknown command codes: DENY (a typo must not fall through to a read).
 *   - non-integer / non-finite clock or TTL input on an approval command:
 *     fail closed as expired (the guard cannot prove the confirmation is
 *     fresh).
 */

/** The companion command surface. Read commands never mutate; mutation commands never sign. */
export const COMPANION_COMMAND_CODES = {
  open: 1,
  scan: 2,
  status: 3,
  pnl: 4,
  audit: 5,
  "config-show": 6,
  proposals: 7,
  issue: 8,
  propose: 9,
  approve: 10,
  reject: 11,
  close: 12,
  pause: 13,
  resume: 14,
  "config-set": 15,
} as const;

export type CompanionCommand = keyof typeof COMPANION_COMMAND_CODES;

/** Canonical command order (codes above stay the frozen wire contract). */
export const COMPANION_COMMANDS: ReadonlyArray<CompanionCommand> = [
  "open",
  "scan",
  "status",
  "pnl",
  "audit",
  "config-show",
  "proposals",
  "issue",
  "propose",
  "approve",
  "reject",
  "close",
  "pause",
  "resume",
  "config-set",
];

/** Command class: reads are always allowed for an allowlisted chat; mutations need the opt-in. */
type CompanionCommandClass = "read" | "mutation";

/**
 * Frozen command-code ranges (mirrored in the Lean/Blood kernels): 1..8 are
 * reads, 9..15 are mutations, everything else is an unknown command.
 */
const FIRST_READ_CODE = 1;
const LAST_READ_CODE = 8;
const FIRST_MUTATION_CODE = 9;
const LAST_MUTATION_CODE = 15;

/** Approval commands need an explicit, fresh confirmation before they execute. */
export const COMPANION_APPROVAL_COMMANDS: ReadonlyArray<CompanionCommand> = [
  "approve",
  "reject",
  "close",
];

/** Guard verdict codes: frozen contract shared by TS, Lean and Blood. */
export const COMPANION_GUARD_VERDICT_CODES = {
  "allowed-read": 0,
  "allowed-mutation": 1,
  "confirmation-required": 2,
  "unallowlisted-chat": 3,
  "mutations-disabled": 4,
  "sensitive-key-blocked": 5,
  "confirmation-expired": 6,
  "unknown-command": 7,
} as const;

export type CompanionGuardVerdict = keyof typeof COMPANION_GUARD_VERDICT_CODES;

/** The verdict as its Wire code (the integer the kernels emit). */
type CompanionGuardVerdictCode = (typeof COMPANION_GUARD_VERDICT_CODES)[CompanionGuardVerdict];

/**
 * Keys chat can never write, regardless of allowlist or mutation opt-in. Most
 * are already excluded by the DB-config allowlist and the env-only classifier;
 * this named set makes the security boundary explicit and pins it in tests.
 */
export const COMPANION_HARD_BLOCKED_CONFIG_KEYS: ReadonlySet<string> = new Set([
  "WALLET_PRIVATE_KEY",
  "SOLANA_RPC_URL",
  "SOLANA_RPC_FALLBACK_URL",
  "PAPER_TRADING",
  "DLMM_PRO_LIVE_ENABLED",
  "RAYDIUM_LIVE_ENABLED",
  "PRISM_CREDENTIALS_FILE",
  "PRISM_CONFIG_DIR",
  "TELEGRAM_BOT_TOKEN",
  "BOT_API_SECRET",
]);

/**
 * Chat-writable config class. `safe-hot-reloadable` means the key is on the
 * engine's DB-sidecar allowlist (`DB_CONFIG_KEYS`) and is not env-only: it is
 * an ordinary tuning knob that takes effect at the next start/reload boundary.
 * `blocked-sensitive` is everything else — secrets, RPC URLs, wallet/signing
 * material, trading-mode and live-execution flags, trust anchors, unknown keys.
 */
export type CompanionConfigKeyClass = "safe-hot-reloadable" | "blocked-sensitive";

const DB_SETTABLE_CONFIG_KEYS: ReadonlySet<string> = new Set(
  DB_CONFIG_KEYS.map((spec) => spec.envKey),
);

/** Classify a config key for chat `config-set` authorization (fail-closed on unknown keys). */
export function classifyCompanionConfigKey(key: string): CompanionConfigKeyClass {
  const normalized = key.trim().toUpperCase();
  if (normalized.length === 0) return "blocked-sensitive";
  if (COMPANION_HARD_BLOCKED_CONFIG_KEYS.has(normalized)) return "blocked-sensitive";
  if (isEnvOnlyConfigKey(normalized)) return "blocked-sensitive";
  if (!DB_SETTABLE_CONFIG_KEYS.has(normalized)) return "blocked-sensitive";
  return "safe-hot-reloadable";
}

const COMMAND_CODE_BY_NAME: ReadonlyMap<string, number> = new Map(
  Object.entries(COMPANION_COMMAND_CODES),
);

/** Command code for a command name; 0 (unknown) for anything not in the frozen table. */
export function companionCommandCode(command: string): number {
  return COMMAND_CODE_BY_NAME.get(command) ?? 0;
}

/** Command name for a code, or null when the code is not a known command. */
export function companionCommandName(code: number): CompanionCommand | null {
  for (const command of COMPANION_COMMANDS) {
    if (COMPANION_COMMAND_CODES[command] === code) return command;
  }
  return null;
}

function commandClassOfCode(code: number): CompanionCommandClass | null {
  if (code >= FIRST_READ_CODE && code <= LAST_READ_CODE) return "read";
  if (code >= FIRST_MUTATION_CODE && code <= LAST_MUTATION_CODE) return "mutation";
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

/** Integer kernel input: the projection the Lean/Blood kernels consume. */
export interface CompanionGuardKernelInput {
  /** The chat id is on the operator's allowlist (evaluated by the host). */
  readonly chatAllowlisted: boolean;
  /** Frozen command code; 0 or out-of-range is an unknown command. */
  readonly commandCode: number;
  /** Operator opt-in that turns mutation commands on (default false). */
  readonly mutationsEnabled: boolean;
  /** `config-set` only: the target key class is blocked/sensitive. */
  readonly sensitiveKey: boolean;
  /** Approval commands only: the operator explicitly confirmed this attempt. */
  readonly confirmed: boolean;
  /** Approval commands only: current wall-clock milliseconds. */
  readonly nowMs: number;
  /** Approval commands only: deadline carried by the confirmation prompt. */
  readonly expiresAtMs: number;
  /** Approval commands only: remaining TTL at issue time; <= 0 is expired. */
  readonly ttlMs: number;
}

export interface CompanionGuardDecision {
  readonly verdict: CompanionGuardVerdict;
  readonly code: CompanionGuardVerdictCode;
  /** True for `allowed-read` and `allowed-mutation` only. */
  readonly allowed: boolean;
  /** True only for `confirmation-required` (an interactive prompt may follow). */
  readonly requiresConfirmation: boolean;
  /** The command's class, or null for an unknown command code. */
  readonly commandClass: CompanionCommandClass | null;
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

/**
 * The authorization kernel. Evaluation order is the contract:
 * chat allowlist → command class → mutation opt-in → sensitive key →
 * approval expiry → approval confirmation → allow.
 */
function mutationVerdict(
  input: CompanionGuardKernelInput,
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

export function evaluateCompanionCommandGuard(
  input: CompanionGuardKernelInput,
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

/** Host-facing request: chat identity, command name, and the optional key/confirmation. */
export interface CompanionCommandRequest {
  readonly chatId: string;
  readonly allowlistedChatIds: ReadonlyArray<string>;
  readonly command: string;
  readonly mutationsEnabled: boolean;
  /** `config-set` only: the env-style key the command would write. */
  readonly configKey?: string | null;
  /** Approval commands only; absent means unconfirmed. */
  readonly confirmed?: boolean;
  /** Approval commands only: current wall-clock milliseconds. */
  readonly nowMs: number;
  /** Approval commands only; absent (with ttlMs) fails closed as expired. */
  readonly expiresAtMs?: number | null;
  /** Approval commands only; absent (with expiresAtMs) fails closed as expired. */
  readonly ttlMs?: number | null;
}

/**
 * Authorize one chat command end to end: allowlist membership, command code,
 * key classification, and confirmation freshness feed the same kernel.
 */
export function authorizeCompanionCommand(
  request: CompanionCommandRequest,
): CompanionGuardDecision {
  const chatAllowlisted =
    request.chatId.trim().length > 0 && request.allowlistedChatIds.includes(request.chatId);
  const commandCode = companionCommandCode(request.command);
  const sensitiveKey =
    request.command === "config-set" &&
    request.configKey !== null &&
    request.configKey !== undefined &&
    classifyCompanionConfigKey(request.configKey) === "blocked-sensitive";
  return evaluateCompanionCommandGuard({
    chatAllowlisted,
    commandCode,
    mutationsEnabled: request.mutationsEnabled,
    sensitiveKey,
    confirmed: request.confirmed === true,
    nowMs: request.nowMs,
    // Missing confirmation fields become NaN so the kernel fails closed as
    // expired for approval commands; non-approval commands never read them.
    expiresAtMs: request.expiresAtMs ?? Number.NaN,
    ttlMs: request.ttlMs ?? Number.NaN,
  });
}
