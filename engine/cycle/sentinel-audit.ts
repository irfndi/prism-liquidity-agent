/** Dedupe for the per-cycle sentinel audit rows (`[capital-policy]`,
 *  `[derived-money]`, `[market-stage]`). When the formatted row is unchanged
 *  from the last written one (ignoring the cycle id embedded in the text), the
 *  DB row is skipped until the heartbeat window elapses — the info log line
 *  still fires every cycle as the heartbeat. */
const SENTINEL_AUDIT_HEARTBEAT_MS = 60 * 60 * 1000;

export function sentinelAuditSignature(cycleId: string, reasoning: string): string {
  return reasoning.split(cycleId).join("<cycle>");
}

/** True when an unchanged row was written recently enough to skip this cycle. */
export function shouldSkipUnchangedSentinelAuditRow(
  rt: {
    readonly sentinelAuditLastRows?:
      | Map<string, { signature: string; writtenAt: number }>
      | undefined;
  },
  key: string,
  signature: string,
  nowMs: number,
): boolean {
  const last = rt.sentinelAuditLastRows?.get(key);
  if (last === undefined) return false;
  return (
    last.signature === signature &&
    nowMs >= last.writtenAt &&
    nowMs - last.writtenAt < SENTINEL_AUDIT_HEARTBEAT_MS
  );
}

/** Records a successful write so the next unchanged cycles may skip. */
export function noteSentinelAuditRowWritten(
  rt: {
    readonly sentinelAuditLastRows?:
      | Map<string, { signature: string; writtenAt: number }>
      | undefined;
  },
  key: string,
  signature: string,
  nowMs: number,
): void {
  rt.sentinelAuditLastRows?.set(key, { signature, writtenAt: nowMs });
}
