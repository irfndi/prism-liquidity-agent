/**
 * TLA-ts model for the pending sweep remainder (engine/scan-set.ts
 * `nextPendingTail`; AGENTS.md "Active set").
 *
 * Rules under test:
 *   - when the budget did not truncate the sweep (`budgetSkipped === 0`) the
 *     remainder is empty;
 *   - otherwise it is exactly the scan-order pools that are neither held nor
 *     evaluated, in scan order, with no duplicates.
 */
import { nextPendingTail } from "../../engine/scan-set.js";

type Pool = "p1" | "p2";

let mode = "init";
let scanIn: string[] = [];
let heldIn: string[] = [];
let evaluatedIn: string[] = [];
let budgetSkipped = 0;
let tailOut: string[] = [];

const list = (has1: boolean, has2: boolean): Pool[] => {
  const out: Pool[] = [];
  if (has1) out.push("p1");
  if (has2) out.push("p2");
  return out;
};

const at = (items: string[], index: number): string => items[index] ?? "p1";

export const pendingTail = (
  scan1: boolean,
  scan2: boolean,
  held1: boolean,
  held2: boolean,
  evaluated1: boolean,
  evaluated2: boolean,
  didSkip: boolean,
) => {
  const scan = list(scan1, scan2);
  const held = list(held1, held2);
  const evaluated = list(evaluated1, evaluated2);
  scanIn = scan;
  heldIn = held;
  evaluatedIn = evaluated;
  budgetSkipped = didSkip ? 1 : 0;
  tailOut = nextPendingTail({
    scanOrder: scan,
    heldPoolAddresses: new Set(held),
    evaluatedPoolAddresses: new Set(evaluated),
    budgetSkipped: didSkip ? 1 : 0,
  });
  mode = "pending";
};

const remainderHas = (p: Pool): boolean =>
  scanIn.includes(p) && !heldIn.includes(p) && !evaluatedIn.includes(p);

/** A truncated sweep carries exactly the unheld, unevaluated scan pools. */
export const pendingIsExactRemainder = () => {
  if (mode !== "pending") return true;
  if (budgetSkipped === 0) return tailOut.length === 0;
  if (tailOut.includes("p1") !== remainderHas("p1")) return false;
  if (tailOut.includes("p2") !== remainderHas("p2")) return false;
  return true;
};

/** The pending tail has no duplicates. */
export const pendingNoDuplicates = () =>
  mode !== "pending" || tailOut.length < 2 || at(tailOut, 0) !== at(tailOut, 1);

/** The remainder preserves scan order. */
export const pendingPreservesOrder = () => {
  if (mode !== "pending") return true;
  if (tailOut.length > 1 && at(tailOut, 0) === "p2" && at(tailOut, 1) === "p1") return false;
  return true;
};
