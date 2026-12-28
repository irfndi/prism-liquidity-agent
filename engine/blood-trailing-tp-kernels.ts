/**
 * Blood-primary dispatch for the `trailing-tp` kernel family
 * (`trailing_tp_armed` + `trailing_tp_fires`, positive-PnL-floored trailing
 * take-profit).
 *
 * The live exit evaluation and the 30 s position-risk watchdog quantize their
 * float inputs once at the edge: USD to integer micro-USD (1e-6 USD) and
 * activation/drop fractions to integer basis points (activation rounds up,
 * drop rounds down so configuration-valid bands stay enabled), with the
 * kernel's hard profit floor fixed at 10 bps. The kernel comparisons are
 * homogeneous in money units, so feeding micro-USD through the integer money
 * fields preserves fractional-cent thresholds that whole-cent rounding would
 * flip. The decision itself dispatches through the shared primary batch path
 * (`runBloodKernelBatchPrimary`) regardless of the opt-in worker/shadow flags
 * and carries no TypeScript twin; the display P&L fields and the
 * `[trailing-tp]` reasoning string are host projections over the original
 * float inputs.
 *
 * Failure policy: fail SAFE (no EXIT). Worker absence, crash/timeout,
 * malformed response, an out-of-grid projection or an invalid trail band
 * leaves the gate inert, so an unavailable kernel never liquidates a position
 * or mislabels a loss as a take-profit. After a worker timeout a short shared
 * cooldown skips trailing-TP dispatch so repeated hangs cannot stack 2 s waits
 * ahead of later positions' protective checks in the serial watchdog poll.
 */
import { z } from "zod";
import {
  BloodKernelWorkerError,
  runBloodKernelBatchPrimary,
  type BloodKernelWorker,
} from "./blood-kernels-worker.js";
import { createLogger } from "./logger.js";
import type { JsonValue } from "./types.js";

const FAMILY = "trailing-tp";
const ROW_NAME = "trailing-tp";
const logger = createLogger("blood-trailing-tp-kernels");

/**
 * Hard floor above the cost basis: the trailing take-profit never fires at or
 * below break-even, even after a gap-down through the trail trigger. Losses
 * are owned by the stop-loss / loss-cap exits, so the trailing TP can never
 * mislabel a loss as a take-profit.
 */
export const TRAILING_TP_MIN_PROFIT_FLOOR_PCT = 0.001;

export interface TrailingTakeProfitInput {
  /** Cost basis (deposited USD). Unknown/non-positive disables the gate. */
  readonly depositedUsd: number;
  /** Current equity (mark + banked fees/rewards), only from a verified mark. */
  readonly currentEquityUsd: number;
  /** Persisted equity peak (highestValueUsd). */
  readonly peakEquityUsd: number;
  /** Fraction above basis at which the trail arms (e.g. 0.05 = +5%). 0 = off. */
  readonly activationPct: number;
  /** Fraction below the peak PnL at which the trail fires (0 < drop < activation). */
  readonly dropPct: number;
  /** Optional net-USD profit floor (e.g. TAKE_PROFIT_MIN_NET_USD; 0 = off). */
  readonly minNetUsd?: number | undefined;
}

export interface TrailingTakeProfitVerdict {
  readonly exit: boolean;
  readonly armed: boolean;
  readonly currentPnlPct: number | null;
  readonly peakPnlPct: number | null;
  readonly trailTriggerPnlPct: number | null;
  readonly reasoning: string | null;
}

export interface TrailingTpKernelDeps {
  readonly worker?: BloodKernelWorker | undefined;
  readonly env?: Readonly<Record<string, string | undefined>> | undefined;
}

const INACTIVE_TRAILING_TP: TrailingTakeProfitVerdict = {
  exit: false,
  armed: false,
  currentPnlPct: null,
  peakPnlPct: null,
  trailTriggerPnlPct: null,
  reasoning: null,
};

const rowSchema = z
  .tuple([
    z.object({
      name: z.string(),
      armed: z.boolean(),
      exit: z.boolean(),
    }),
  ])
  .transform(([row]) => row);

const USD_UNIT_SCALE = 1_000_000;
const TIMEOUT_COOLDOWN_MS = 60_000;
let timeoutCooldownUntilMs = 0;

function usableUsd(value: number): boolean {
  return Number.isFinite(value) && value > 0;
}

/**
 * Money in integer micro-USD. The kernel's threshold comparisons are
 * homogeneous in money units; micro-USD preserves fractional-cent thresholds
 * that whole-cent rounding would change.
 */
function moneyUnitsOf(value: number): number | null {
  if (!Number.isFinite(value)) return null;
  const units = Math.round(value * USD_UNIT_SCALE);
  return Number.isSafeInteger(units) && units >= 0 ? units : null;
}

/** Activation rounds UP so a fractional bps keeps the arm threshold. */
function activationBpsOf(value: number): number | null {
  if (!Number.isFinite(value)) return null;
  const bps = Math.ceil(value * 10_000 - 1e-9);
  return Number.isSafeInteger(bps) && bps >= 0 ? bps : null;
}

/** Drop rounds DOWN, then up to 1 bp, so a tiny positive drop stays active. */
function dropBpsOf(value: number): number | null {
  if (!Number.isFinite(value)) return null;
  const floored = Math.floor(value * 10_000 + 1e-9);
  return Number.isSafeInteger(floored) && floored >= 0 ? floored : null;
}

/**
 * The trail only exists with a positive activation and a drop strictly inside
 * `(0, activationPct)`: a 0 (off), a negative, a non-finite, a drop equal to
 * the activation, or a drop that never retraces all leave the gate inert
 * instead of arming a degenerate trail.
 */
function validTrailBand(activationPct: number, dropPct: number): boolean {
  if (!Number.isFinite(activationPct) || activationPct <= 0) return false;
  return Number.isFinite(dropPct) && dropPct > 0 && dropPct < activationPct;
}

function activeVerdict(
  input: TrailingTakeProfitInput,
  armed: boolean,
  exit: boolean,
): TrailingTakeProfitVerdict {
  const { depositedUsd, currentEquityUsd } = input;
  const currentPnlPct = (currentEquityUsd - depositedUsd) / depositedUsd;
  // The peak always counts the current observation: a position that gaps UP
  // past the stored peak still arms from this verified mark.
  const peakPnlPct = Math.max(currentPnlPct, (input.peakEquityUsd - depositedUsd) / depositedUsd);
  const trailTriggerPnlPct = Math.max(TRAILING_TP_MIN_PROFIT_FLOOR_PCT, peakPnlPct - input.dropPct);
  const netPnlUsd = currentEquityUsd - depositedUsd;
  const reasoning = exit
    ? `[trailing-tp] PnL ${(currentPnlPct * 100).toFixed(2)}% fell to the trail trigger ${(trailTriggerPnlPct * 100).toFixed(2)}% (peak ${(peakPnlPct * 100).toFixed(2)}%, trail ${(input.dropPct * 100).toFixed(2)}pp) at net $${netPnlUsd.toFixed(2)} — take profit (hard floor +${(TRAILING_TP_MIN_PROFIT_FLOOR_PCT * 100).toFixed(1)}%)`
    : null;
  return {
    exit,
    armed,
    currentPnlPct,
    peakPnlPct,
    trailTriggerPnlPct,
    reasoning,
  };
}

/** Clear the post-timeout dispatch cooldown (tests only). */
export function resetTrailingTpKernelCooldownForTest(): void {
  timeoutCooldownUntilMs = 0;
}

async function dispatch(
  args: JsonValue,
  deps: TrailingTpKernelDeps,
): Promise<{ readonly armed: boolean; readonly exit: boolean } | null> {
  if (Date.now() < timeoutCooldownUntilMs) return null;
  try {
    const [row] = await runBloodKernelBatchPrimary(
      [{ family: FAMILY, args, schema: rowSchema }] as const,
      { worker: deps.worker, env: deps.env },
    );
    return row;
  } catch (error) {
    const code = error instanceof BloodKernelWorkerError ? error.code : "worker_crashed";
    const message = error instanceof Error ? error.message : String(error);
    if (code === "timeout") {
      timeoutCooldownUntilMs = Date.now() + TIMEOUT_COOLDOWN_MS;
    }
    logger.warn(
      `[${FAMILY}] Blood trailing-tp kernel unavailable (${code}: ${message}) — failing safe (no EXIT)`,
    );
    return null;
  }
}

/**
 * Pure verdict for the trailing take-profit, dispatched through the Blood
 * primary kernel over integer money units (micro-USD) and basis points. Every
 * unusable input fails safe (`exit: false`) instead of fabricating a profit:
 * an unknown basis, equity or peak, a disabled activation, an invalid trail
 * band, an out-of-grid projection or an unavailable worker leaves the gate
 * inert.
 */
// oxlint-disable-next-line complexity -- integer money/bps projection + fail-safe validation guards.
export async function evaluateTrailingTakeProfit(
  input: TrailingTakeProfitInput,
  deps: TrailingTpKernelDeps = {},
): Promise<TrailingTakeProfitVerdict> {
  if (
    !usableUsd(input.depositedUsd) ||
    !usableUsd(input.currentEquityUsd) ||
    !usableUsd(input.peakEquityUsd)
  ) {
    return INACTIVE_TRAILING_TP;
  }
  if (!validTrailBand(input.activationPct, input.dropPct)) return INACTIVE_TRAILING_TP;
  const minNetUsd = input.minNetUsd ?? 0;
  if (!Number.isFinite(minNetUsd)) return INACTIVE_TRAILING_TP;

  const depositedUnits = moneyUnitsOf(input.depositedUsd);
  const currentUnits = moneyUnitsOf(input.currentEquityUsd);
  const peakUnits = moneyUnitsOf(input.peakEquityUsd);
  const minNetUnits = moneyUnitsOf(Math.max(0, minNetUsd));
  const activationBps = activationBpsOf(input.activationPct);
  const dropFloorBps = dropBpsOf(input.dropPct);
  if (
    depositedUnits === null ||
    currentUnits === null ||
    peakUnits === null ||
    minNetUnits === null ||
    activationBps === null ||
    dropFloorBps === null
  ) {
    return INACTIVE_TRAILING_TP;
  }
  if (depositedUnits <= 0 || currentUnits <= 0 || peakUnits <= 0) {
    return INACTIVE_TRAILING_TP;
  }
  const dropBps = dropFloorBps === 0 ? 1 : dropFloorBps;
  if (activationBps === 0 || dropBps >= activationBps) {
    return INACTIVE_TRAILING_TP;
  }

  const row = await dispatch(
    {
      cases: [
        {
          name: ROW_NAME,
          basis_usable: true,
          min_net_known: true,
          deposited_cents: depositedUnits,
          current_cents: currentUnits,
          peak_cents: peakUnits,
          activation_bps: activationBps,
          drop_bps: dropBps,
          min_net_cents: minNetUnits,
          expected_armed: false,
          expected_exit: false,
        },
      ],
    },
    deps,
  );
  if (row === null) return INACTIVE_TRAILING_TP;
  return activeVerdict(input, row.armed, row.exit);
}
