/**
 * TLA-ts model for the integer-milli volume-authenticity floor
 * (docs/money-float-audit.md F6, bench/volume-auth-floor-milli.test.ts).
 *
 * Rule under test: `volumeAuthFloorMilli(threshold)` returns the smallest
 * integer milli score m for which `m / 1000 >= threshold` holds, with
 * `threshold <= 0` mapping to 0 and `threshold > 1` / NaN mapping to 1001
 * (no reachable score passes). `volumeAuthMeetsFloor` is the inclusive `>=`
 * and `volumeAuthBelowFloor` its strict complement `<`.
 */
import { volumeAuthFloorMilli } from "../../engine/volume-auth-floor.js";

// Frozen reference predicates: the production comparison lives in Blood.
const volumeAuthMeetsFloor = (authMilli: number, floorMilli: number): boolean =>
  authMilli >= floorMilli;
const volumeAuthBelowFloor = (authMilli: number, floorMilli: number): boolean =>
  authMilli < floorMilli;

type Mode = "init" | "grid" | "special";

let mode: Mode = "init";
let scoreMilli = 0;
let floorMilli = 0;
let expectedFloor = 0;
let meets = false;
let below = false;

export const gridFloor = (
  thresholdMilli: 0 | 1 | 300 | 650 | 700 | 849 | 850 | 900 | 999 | 1000,
  score: 0 | 1 | 300 | 650 | 700 | 849 | 850 | 851 | 900 | 999 | 1000,
) => {
  scoreMilli = score;
  expectedFloor = thresholdMilli;
  floorMilli = volumeAuthFloorMilli(thresholdMilli / 1000);
  meets = volumeAuthMeetsFloor(score, floorMilli);
  below = volumeAuthBelowFloor(score, floorMilli);
  mode = "grid";
};

export const specialFloor = (code: 0 | 1 | 2, score: 0 | 850 | 1000) => {
  scoreMilli = score;
  let threshold = 0;
  if (code === 0) {
    threshold = -0.1;
    expectedFloor = 0;
  } else if (code === 1) {
    threshold = 1.0000000000000002;
    expectedFloor = 1001;
  } else {
    threshold = Number.NaN;
    expectedFloor = 1001;
  }
  floorMilli = volumeAuthFloorMilli(threshold);
  meets = volumeAuthMeetsFloor(score, floorMilli);
  below = volumeAuthBelowFloor(score, floorMilli);
  mode = "special";
};

/** The floor is the smallest passing integer milli score. */
export const floorIsMinimal = () => mode === "init" || floorMilli === expectedFloor;

/** ENTER pass == score at or above the floor; below is its complement. */
export const meetsAgreesWithFloor = () => mode === "init" || meets === scoreMilli >= expectedFloor;

export const belowAgreesWithFloor = () => mode === "init" || below === scoreMilli < expectedFloor;

export const meetsAndBelowComplement = () => mode === "init" || meets !== below;
