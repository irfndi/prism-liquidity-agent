// Frozen oracle for the `dev-blocklist` Blood kernel family (auto-learning
// deployer quarantine on a confirmed rug). The TS source of truth is
// `evaluateDevBlocklistQuarantine` in `engine/dev-blocklist.ts`; this copy
// backs fixture generation, parity and the test-only serve shim. Lean twins:
// `dev_blocklist_quarantines` / `dev_blocklist_new_expiry`.

export interface DevBlocklistKernelCase {
  readonly name: string;
  readonly enabled: boolean;
  readonly confirmed_rug: boolean;
  readonly deployer_known: boolean;
  readonly manually_allowlisted: boolean;
  readonly is_major_or_system: boolean;
  readonly now_ms: number;
  readonly ttl_ms: number;
  readonly existing_expires_at_ms: number;
}

export interface DevBlocklistKernelRow {
  readonly name: string;
  readonly quarantine: boolean;
  readonly newExpiresAtMs: number;
}

function nonNegative(value: number): bigint {
  if (!Number.isFinite(value) || value <= 0) return 0n;
  return BigInt(Math.trunc(value));
}

export function devBlocklistKernelRow(c: DevBlocklistKernelCase): DevBlocklistKernelRow {
  const quarantine =
    c.enabled &&
    c.confirmed_rug &&
    c.deployer_known &&
    !c.manually_allowlisted &&
    !c.is_major_or_system;
  const existing = nonNegative(c.existing_expires_at_ms);
  const proposed = nonNegative(c.now_ms) + nonNegative(c.ttl_ms);
  const newExpiresAtMs = quarantine ? (existing > proposed ? existing : proposed) : existing;
  return { name: c.name, quarantine, newExpiresAtMs: Number(newExpiresAtMs) };
}
