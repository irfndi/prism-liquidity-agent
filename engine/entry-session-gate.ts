/**
 * UTC session ENTER gate (PRIS-18 ledger proposal 1, opt-in default off).
 *
 * Refuses new ENTERs whose open time falls inside a configurable UTC
 * hour-of-day window. The default window is 00:00-08:00 UTC: the 178-close
 * ledger showed n=63 closes opened in that window net -$32.77 against +$11.45
 * outside (cluster-bootstrap CI [+0.79, +71.04]). This module is pure; the
 * gate wiring lives in `cycle/live-entry-gates.ts`.
 */

import { z } from "zod";
import { runBloodKernelPrimary, type BloodKernelWorker } from "./blood-kernels-worker.js";
import { createLogger } from "./logger.js";

const logger = createLogger("small-predicates");

export interface UtcSessionWindow {
  readonly startHourUtc: number;
  readonly endHourUtc: number;
}

const HOUR_MS = 3_600_000;

/** Clamp a configured window: start in [0,23], end in [0,24], integers. */
function normalizeUtcSessionWindow(startHourUtc: number, endHourUtc: number): UtcSessionWindow {
  const start = Number.isFinite(startHourUtc)
    ? Math.min(23, Math.max(0, Math.floor(startHourUtc)))
    : 0;
  const end = Number.isFinite(endHourUtc) ? Math.min(24, Math.max(0, Math.floor(endHourUtc))) : 8;
  return { startHourUtc: start, endHourUtc: end };
}

export interface UtcSessionDeps {
  readonly worker?: BloodKernelWorker | undefined;
  readonly env?: Readonly<Record<string, string | undefined>> | undefined;
}

const FAMILY = "small-predicates";

const sessionRowSchema = z
  .array(
    z.object({
      family: z.literal("session_window"),
      name: z.string(),
      in_window: z.boolean(),
    }),
  )
  .length(1)
  .transform((rows) => rows[0]?.in_window ?? false);

export interface UtcSessionWindowVerdict {
  readonly available: boolean;
  readonly inWindow: boolean;
}

/**
 * Evaluate the UTC session window, Blood primary (`small-predicates`
 * `session_window`). A window crossing midnight (start > end, e.g. 22 -> 6)
 * wraps; an empty window never blocks; end = 24 runs to midnight.
 * Worker-unavailable failure policy: fail CLOSED (`inWindow: true`,
 * `available: false`) so an enabled session gate blocks ENTER without claiming
 * the clock was verified inside the window.
 */
export async function checkUtcSessionWindow(
  nowMs: number,
  window: UtcSessionWindow,
  deps: UtcSessionDeps = {},
): Promise<UtcSessionWindowVerdict> {
  if (!Number.isFinite(nowMs)) return { available: true, inWindow: false };
  const { startHourUtc: start, endHourUtc: end } = normalizeUtcSessionWindow(
    window.startHourUtc,
    window.endHourUtc,
  );
  if (start === end) return { available: true, inWindow: false };
  const now = Math.floor(nowMs);
  if (!Number.isSafeInteger(now) || now < 0) return { available: true, inWindow: false };
  const outcome = await runBloodKernelPrimary<boolean>({
    family: FAMILY,
    args: {
      max_age: [],
      fee_starved: [],
      single_sided_oor: [],
      per_token_cap: [],
      session_window: [
        {
          name: "session-window",
          now_ms: now,
          start_hour: start,
          end_hour: end,
          expected_in_window: false,
        },
      ],
      consec_loss: [],
      risk_reward: [],
      severe_loss_cap: [],
      confirm_loss_cap: [],
      watchdog_cache: [],
      quote_impact: [],
    },
    schema: sessionRowSchema,
    worker: deps.worker,
    env: deps.env,
  });
  if (!outcome.ok) {
    logger.warn(
      `[small-predicates] Blood session_window unavailable (${outcome.code}: ${outcome.message}) — fail-closed: treating as in-window`,
    );
    return { available: false, inWindow: true };
  }
  return { available: true, inWindow: outcome.value };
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
