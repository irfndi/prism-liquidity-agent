/**
 * UTC session ENTER gate (PRIS-18 ledger proposal 1, opt-in default off).
 *
 * Refuses new ENTERs whose open time falls inside a configurable UTC
 * hour-of-day window. The default window is 00:00-08:00 UTC: the 178-close
 * ledger showed n=63 closes opened in that window net -$32.77 against +$11.45
 * outside (cluster-bootstrap CI [+0.79, +71.04]). This module is pure; the
 * gate wiring lives in `cycle/live-entry-gates.ts`.
 */

export interface UtcSessionWindow {
  readonly startHourUtc: number;
  readonly endHourUtc: number;
}

const HOUR_MS = 3_600_000;

/** Clamp a configured window: start in [0,23], end in [0,24], integers. */
export function normalizeUtcSessionWindow(
  startHourUtc: number,
  endHourUtc: number,
): UtcSessionWindow {
  const start = Number.isFinite(startHourUtc)
    ? Math.min(23, Math.max(0, Math.floor(startHourUtc)))
    : 0;
  const end = Number.isFinite(endHourUtc) ? Math.min(24, Math.max(0, Math.floor(endHourUtc))) : 8;
  return { startHourUtc: start, endHourUtc: end };
}

/**
 * True when the UTC hour of `nowMs` falls inside `[startHourUtc, endHourUtc)`.
 * A window crossing midnight (start > end, e.g. 22 -> 6) wraps. An empty
 * window (start === end) never blocks; end = 24 runs to midnight.
 */
export function isWithinUtcSessionWindow(nowMs: number, window: UtcSessionWindow): boolean {
  if (!Number.isFinite(nowMs)) return false;
  const { startHourUtc: start, endHourUtc: end } = normalizeUtcSessionWindow(
    window.startHourUtc,
    window.endHourUtc,
  );
  if (start === end) return false;
  const hour = Math.floor((((nowMs % 86_400_000) + 86_400_000) % 86_400_000) / HOUR_MS);
  if (end === 24) return hour >= start;
  if (start < end) return hour >= start && hour < end;
  return hour >= start || hour < end;
}

function pad2(value: number): string {
  return String(value).padStart(2, "0");
}

/** "00:00-08:00 UTC" — the audit-row window label. */
export function formatUtcSessionWindow(window: UtcSessionWindow): string {
  const { startHourUtc: start, endHourUtc: end } = normalizeUtcSessionWindow(
    window.startHourUtc,
    window.endHourUtc,
  );
  return `${pad2(start)}:00-${pad2(end)}:00 UTC`;
}

/** "03:17 UTC" — the clock reading stamped on the audit row. */
export function formatUtcClock(nowMs: number): string {
  const dayMs = ((nowMs % 86_400_000) + 86_400_000) % 86_400_000;
  const hours = Math.floor(dayMs / HOUR_MS);
  const minutes = Math.floor((dayMs % HOUR_MS) / 60_000);
  return `${pad2(hours)}:${pad2(minutes)} UTC`;
}
