/**
 * Pure integer eligibility kernel for the auto-learning dev-blocklist.
 *
 * Three implementations must agree:
 *   - TS projection here (`evaluateDevBlocklistQuarantine`)
 *   - Lean twin `dev_blocklist_quarantines` / `dev_blocklist_new_expiry` in
 *     `native/lean/PrismFormal/Kernels.lean` (laws in `Laws.lean`)
 *   - Blood `native/blood/dev_blocklist_kernels.blood` (parity fixture
 *     `native/blood/fixtures/dev-blocklist-cases.json`)
 *
 * The persistence and ENTER-admission wiring lives in `engine/dev-blocklist.ts`;
 * this file stays pure so the parity harness and unit tests can import it
 * without a database, Effect layer or adapter.
 */
import { SOL_MINT } from "./constants.js";
import { SPL_TOKEN_2022_PROGRAM_ID, SPL_TOKEN_PROGRAM_ID } from "./tx-program-allowlist.js";

const DEV_BLOCKLIST_METADATA_PREFIX = "dev_blocklist:deployer:";

/** The system-owned addresses a mint authority can legitimately hold without
 *  being a deployer an operator would want quarantined. */
const SYSTEM_OR_MAJOR_ADDRESSES: ReadonlySet<string> = new Set([
  // System Program, SPL Token program, Token-2022 program and wrapped SOL.
  "11111111111111111111111111111111",
  SPL_TOKEN_PROGRAM_ID,
  SPL_TOKEN_2022_PROGRAM_ID,
  SOL_MINT,
]);

/**
 * Integer eligibility inputs. `existingExpiresAtMs` uses 0 for "no row"; the
 * kernel preserves a later existing expiry so a re-learn never shortens a
 * longer quarantine. All timestamps are epoch milliseconds.
 */
export interface DevBlocklistQuarantineInput {
  readonly enabled: boolean;
  readonly confirmedRug: boolean;
  readonly deployerKnown: boolean;
  readonly manuallyAllowlisted: boolean;
  readonly isMajorOrSystem: boolean;
  readonly nowMs: number;
  readonly ttlMs: number;
  readonly existingExpiresAtMs: number;
}

export interface DevBlocklistQuarantineVerdict {
  /** QUARANTINE when true, SKIP when false. */
  readonly quarantine: boolean;
  /**
   * Expiry to persist: `max(existing, now + ttl)` when quarantining, else the
   * existing value unchanged. Never shortens an existing longer quarantine.
   */
  readonly newExpiresAtMs: number;
}

function nonNegativeInteger(value: number): bigint {
  if (!Number.isFinite(value) || value <= 0) return 0n;
  return BigInt(Math.trunc(value));
}

/**
 * TS source of truth for the integer kernel. Quarantine iff every gate is on:
 * auto-learn enabled, a confirmed rug, a known deployer, not manually
 * allowlisted, and not a major/system address. TTL monotonicity: a quarantined
 * verdict persists at least `now + ttl` and never shortens an existing expiry.
 */
export function evaluateDevBlocklistQuarantine(
  input: DevBlocklistQuarantineInput,
): DevBlocklistQuarantineVerdict {
  const nowMs = nonNegativeInteger(input.nowMs);
  const ttlMs = nonNegativeInteger(input.ttlMs);
  const existing = nonNegativeInteger(input.existingExpiresAtMs);
  const quarantine =
    input.enabled &&
    input.confirmedRug &&
    input.deployerKnown &&
    !input.manuallyAllowlisted &&
    !input.isMajorOrSystem;
  const proposed = nowMs + ttlMs;
  const newExpiresAtMs = quarantine ? (existing > proposed ? existing : proposed) : existing;
  return { quarantine, newExpiresAtMs: Number(newExpiresAtMs) };
}

/** Active quarantine read: strict `now < expires`, an absent/expired row never blocks. */
export function isDevBlocklistActive(expiresAtMs: number, nowMs: number): boolean {
  if (!Number.isFinite(expiresAtMs) || !Number.isFinite(nowMs)) return false;
  return expiresAtMs > 0 && nowMs < expiresAtMs;
}

/** True for the System Program / token programs / wSOL and operator-declared
 *  stablecoin mints: a quarantine must never target these shared addresses. */
export function isDevBlocklistMajorOrSystem(
  address: string,
  stablecoinMints?: ReadonlySet<string>,
): boolean {
  if (SYSTEM_OR_MAJOR_ADDRESSES.has(address)) return true;
  return stablecoinMints?.has(address) === true;
}

export function devBlocklistMetadataKey(deployer: string): string {
  return `${DEV_BLOCKLIST_METADATA_PREFIX}${deployer}`;
}

/** Parse a stored expiry. Null/invalid/non-positive values mean "no active row". */
export function parseDevBlocklistExpiry(raw: string | null | undefined): number {
  if (raw == null || raw.trim() === "") return 0;
  const value = Number(raw);
  if (!Number.isFinite(value) || value <= 0) return 0;
  return Math.trunc(value);
}
