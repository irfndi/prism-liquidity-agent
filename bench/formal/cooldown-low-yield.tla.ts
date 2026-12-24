/**
 * TLA-ts model for the low-yield cooldown interpolation
 * (docs/money-float-audit.md F9, bench/cooldown-density.test.ts).
 *
 * Rule under test (from engine/cooldown.ts): for a low-yield exit the
 * duration is clamped to [minMs, staticMs]; density at/above the high band
 * returns the floor, at/below the low band returns the static duration, and
 * inside the band it is the linear interpolation rounded UP to the next
 * millisecond: `staticMs - floor((d - low) * (staticMs - minMs) / (high - low))`.
 */
import { computeCooldownForExit, type ExitCooldownConfig } from "../../engine/cooldown.js";

let mode = "init";
let staticMs = 7200;
let minMs = 1800;
let lowPpm = 1000;
let highPpm = 10000;
let densityPpm = 0;
let duration = 0;
let firstDuration = 0;
let secondDuration = 0;

export const lowYield = (
  oorMs: 3600 | 7200,
  floorMs: 900 | 1800,
  low: 1000 | 2000,
  high: 5000 | 10000,
  density: 0 | 500 | 1000 | 2000 | 3500 | 5500 | 8000 | 10000 | 12000,
) => {
  staticMs = oorMs;
  minMs = floorMs;
  lowPpm = low;
  highPpm = high;
  densityPpm = density;
  const config: ExitCooldownConfig = {
    oorCooldownMs: oorMs,
    repeatOorCooldownMs: oorMs * 2,
    maxOorCooldownExits: 3,
    feeDensityCooldowns: true,
    feeDensityCooldownMinMs: floorMs,
    feeDensityHighPct: high / 1_000_000,
    feeDensityLowPct: low / 1_000_000,
  };
  duration = computeCooldownForExit({
    trigger: "low-yield",
    consecutiveOorExits: 0,
    config,
    feeDensityPpmPerDay: density,
  });
  firstDuration = 0;
  secondDuration = 0;
  mode = "one";
};

export const monotonePair = (
  oorMs: 3600 | 7200,
  floorMs: 900 | 1800,
  low: 1000,
  high: 10000,
  densityLow: 0 | 2000 | 5500,
  densityHigh: 7500 | 10000 | 12000,
) => {
  staticMs = oorMs;
  minMs = floorMs;
  lowPpm = low;
  highPpm = high;
  densityPpm = 0;
  duration = 0;
  const config: ExitCooldownConfig = {
    oorCooldownMs: oorMs,
    repeatOorCooldownMs: oorMs * 2,
    maxOorCooldownExits: 3,
    feeDensityCooldowns: true,
    feeDensityCooldownMinMs: floorMs,
    feeDensityHighPct: high / 1_000_000,
    feeDensityLowPct: low / 1_000_000,
  };
  firstDuration = computeCooldownForExit({
    trigger: "low-yield",
    consecutiveOorExits: 0,
    config,
    feeDensityPpmPerDay: densityLow,
  });
  secondDuration = computeCooldownForExit({
    trigger: "low-yield",
    consecutiveOorExits: 0,
    config,
    feeDensityPpmPerDay: densityHigh,
  });
  mode = "pair";
};

/** Clamped to [floor, static]. */
export const clampedToBand = () => mode !== "one" || (duration >= minMs && duration <= staticMs);

/** At/above the high band → floor; at/below the low band → static. */
export const endpoints = () =>
  mode !== "one" ||
  ((densityPpm >= highPpm ? duration === minMs : true) &&
    (densityPpm <= lowPpm ? duration === staticMs : true));

/** Inside the band the reduction is the floor of the exact rational. */
export const interpolationIsFloor = () => {
  if (mode !== "one") return true;
  if (densityPpm <= lowPpm || densityPpm >= highPpm) return true;
  const band = highPpm - lowPpm;
  const span = staticMs - minMs;
  const q = staticMs - duration;
  const num = (densityPpm - lowPpm) * span;
  return q * band <= num && num < (q + 1) * band;
};

/** Duration never increases as density rises. */
export const monotoneNonIncreasing = () => mode !== "pair" || firstDuration >= secondDuration;
