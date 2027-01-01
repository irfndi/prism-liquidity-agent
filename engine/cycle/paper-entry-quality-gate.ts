/**
 * Default-off, paper-only ENTRY quality gates derived from the live + paper
 * loss anatomy study (see `reports` in the captain artifacts).
 *
 * Both gates are opt-in env switches, off unless explicitly enabled, and apply
 * only while `paperTrading === true` — the live decision path never consults
 * them, and neither EXIT nor any risk/safety gate reads this module.
 *
 *   PAPER_ENTRY_FEE_IL_FLOOR_ENABLED      default false
 *   PAPER_ENTRY_FEE_IL_FLOOR_MIN          default 4.5 (measured fee/IL floor)
 *   PAPER_ENTRY_CONFIDENCE_FLOOR_ENABLED  default false
 *   PAPER_ENTRY_CONFIDENCE_FLOOR_MIN      default 0.70 (entry score floor)
 *
 * Historical counterfactual over 322 priced closes (236 live + 86 paper,
 * 2026-12-27..2027-01-01): fee/IL floor 4.5 blocks 56 closes (29 losers,
 * 27 winners) and lifts win rate 52.2% -> 53.0% (+126.50 USD PnL); confidence
 * floor 0.70 blocks 28 closes (17 losers, 11 winners) and lifts win rate
 * 52.2% -> 53.4% (+100.27 USD PnL). The fee/IL gate fails OPEN when fees are
 * unmeasured so modeled fee ratios can never block an entry.
 */
import { feesMeasuredOf } from "../fee-known-replay.js";
import type { PoolMetrics } from "../types.js";

const PAPER_ENTRY_FEE_IL_FLOOR_ENABLED_ENV = "PAPER_ENTRY_FEE_IL_FLOOR_ENABLED";
const PAPER_ENTRY_FEE_IL_FLOOR_MIN_ENV = "PAPER_ENTRY_FEE_IL_FLOOR_MIN";
const PAPER_ENTRY_CONFIDENCE_FLOOR_ENABLED_ENV = "PAPER_ENTRY_CONFIDENCE_FLOOR_ENABLED";
const PAPER_ENTRY_CONFIDENCE_FLOOR_MIN_ENV = "PAPER_ENTRY_CONFIDENCE_FLOOR_MIN";

const PAPER_ENTRY_FEE_IL_FLOOR_DEFAULT = 4.5;
const PAPER_ENTRY_CONFIDENCE_FLOOR_DEFAULT = 0.7;

interface PaperEntryQualityGateConfig {
  readonly feeIlFloorEnabled: boolean;
  readonly feeIlFloorMin: number;
  readonly confidenceFloorEnabled: boolean;
  readonly confidenceFloorMin: number;
}

interface PaperEntryQualityGateInput {
  readonly paperTrading: boolean;
  readonly confidence: number;
  readonly metrics: Pick<PoolMetrics, "feeIlRatio" | "provenance" | "feesMeasured">;
  readonly env?: NodeJS.ProcessEnv | undefined;
}

type PaperEntryQualityGateVerdict =
  | { readonly blocked: false }
  | { readonly blocked: true; readonly gate: "fee-il-floor" | "confidence-floor"; readonly reason: string };

function parseBooleanEnv(raw: string | undefined): boolean {
  if (raw === undefined) return false;
  const normalized = raw.trim().toLowerCase();
  return normalized === "1" || normalized === "true" || normalized === "yes" || normalized === "on";
}

function parsePositiveNumberEnv(raw: string | undefined, fallback: number): number {
  if (raw === undefined || raw.trim() === "") return fallback;
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

function resolvePaperEntryQualityGateConfig(
  env: NodeJS.ProcessEnv = process.env,
): PaperEntryQualityGateConfig {
  return {
    feeIlFloorEnabled: parseBooleanEnv(env[PAPER_ENTRY_FEE_IL_FLOOR_ENABLED_ENV]),
    feeIlFloorMin: parsePositiveNumberEnv(
      env[PAPER_ENTRY_FEE_IL_FLOOR_MIN_ENV],
      PAPER_ENTRY_FEE_IL_FLOOR_DEFAULT,
    ),
    confidenceFloorEnabled: parseBooleanEnv(env[PAPER_ENTRY_CONFIDENCE_FLOOR_ENABLED_ENV]),
    confidenceFloorMin: parsePositiveNumberEnv(
      env[PAPER_ENTRY_CONFIDENCE_FLOOR_MIN_ENV],
      PAPER_ENTRY_CONFIDENCE_FLOOR_DEFAULT,
    ),
  };
}

export function evaluatePaperEntryQualityGate(
  input: PaperEntryQualityGateInput,
): PaperEntryQualityGateVerdict {
  if (input.paperTrading !== true) return { blocked: false };
  const config = resolvePaperEntryQualityGateConfig(input.env ?? process.env);
  if (config.feeIlFloorEnabled) {
    const ratio = input.metrics.feeIlRatio;
    if (
      feesMeasuredOf(input.metrics) &&
      Number.isFinite(ratio) &&
      ratio < config.feeIlFloorMin
    ) {
      return {
        blocked: true,
        gate: "fee-il-floor",
        reason: `[paper-fee-il-floor] measured fee/IL ratio ${ratio.toFixed(2)} below floor ${config.feeIlFloorMin} — entry skipped`,
      };
    }
  }
  if (config.confidenceFloorEnabled) {
    const confidence = input.confidence;
    if (Number.isFinite(confidence) && confidence < config.confidenceFloorMin) {
      return {
        blocked: true,
        gate: "confidence-floor",
        reason: `[paper-confidence-floor] entry score ${confidence.toFixed(2)} below floor ${config.confidenceFloorMin} — entry skipped`,
      };
    }
  }
  return { blocked: false };
}
