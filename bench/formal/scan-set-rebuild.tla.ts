/**
 * TLA-ts model for the active scan-set rebuild (engine/scan-set.ts
 * `buildActiveScanSet`; AGENTS.md "Active set").
 *
 * Rules under test:
 *   - every held pool comes first (in held order) and never drops out of
 *     the scan set, even when it is not in the candidate inputs;
 *   - the positionless tail contains every approved pool exactly once and
 *     nothing outside the inputs;
 *   - the pending sweep remainder leads the positionless tail.
 */
import { buildActiveScanSet } from "../../engine/scan-set.js";

type Pool = "p1" | "p2";

let mode = "init";
let heldIn: string[] = [];
let approvedIn: string[] = [];
let pendingIn: string[] = [];
let result: string[] = [];

const list = (has1: boolean, has2: boolean): Pool[] => {
  const out: Pool[] = [];
  if (has1) out.push("p1");
  if (has2) out.push("p2");
  return out;
};

export const rebuild = (
  held1: boolean,
  held2: boolean,
  approved1: boolean,
  approved2: boolean,
  pending1: boolean,
  pending2: boolean,
) => {
  const held = list(held1, held2);
  const approved = list(approved1, approved2);
  const pending = list(pending1, pending2);
  // A pending tail is a filtered scan order: it can only contain approved
  // candidates (it never invents a pool outside the candidate set).
  if ((pending1 && !approved1) || (pending2 && !approved2)) return;
  heldIn = held;
  approvedIn = approved;
  pendingIn = pending;
  result = buildActiveScanSet({
    approvedPoolAddresses: approved,
    marketScanPools: new Set<string>(),
    autonomousCandidatePools: new Set<string>(),
    fallenAngelCandidatePools: new Set<string>(),
    launchScanPools: new Set<string>(),
    heldPoolAddresses: new Set(held),
    pendingTail: pending,
  });
  mode = "rebuild";
};

const at = (items: string[], index: number): string => items[index] ?? "p1";

/** No pool appears twice in the scan set. */
export const rebuildNoDuplicates = () => {
  if (mode !== "rebuild") return true;
  if (result.length > 1 && at(result, 0) === at(result, 1)) return false;
  if (result.length > 2 && (at(result, 0) === at(result, 2) || at(result, 1) === at(result, 2)))
    return false;
  return true;
};

/** Every held pool is present and occupies the front in held order. */
export const heldFirst = () => {
  if (mode !== "rebuild") return true;
  if (heldIn.length > result.length) return false;
  if (heldIn.length > 0 && at(result, 0) !== at(heldIn, 0)) return false;
  if (heldIn.length > 1 && at(result, 1) !== at(heldIn, 1)) return false;
  if (heldIn.length > 2 && at(result, 2) !== at(heldIn, 2)) return false;
  return true;
};

/** Every approved pool is present in the scan set. */
export const approvedPresent = () => {
  if (mode !== "rebuild") return true;
  if (approvedIn.includes("p1") && !result.includes("p1")) return false;
  if (approvedIn.includes("p2") && !result.includes("p2")) return false;
  return true;
};

/** No pool outside held/approved enters the scan set. */
export const resultWithinInputs = () => {
  if (mode !== "rebuild") return true;
  if (result.includes("p1") && !heldIn.includes("p1") && !approvedIn.includes("p1")) return false;
  if (result.includes("p2") && !heldIn.includes("p2") && !approvedIn.includes("p2")) return false;
  return true;
};

const pendingOrHeld = (p: string): boolean => pendingIn.includes(p) || heldIn.includes(p);

/** The pending sweep remainder leads the positionless tail. */
export const pendingLeadsTail = () => {
  if (mode !== "rebuild") return true;
  if (result.length > 1 && pendingIn.includes(at(result, 1)) && !pendingOrHeld(at(result, 0))) {
    return false;
  }
  if (
    result.length > 2 &&
    pendingIn.includes(at(result, 2)) &&
    (!pendingOrHeld(at(result, 0)) || !pendingOrHeld(at(result, 1)))
  ) {
    return false;
  }
  return true;
};
