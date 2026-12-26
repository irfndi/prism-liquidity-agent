import type { ArraySliceWindow } from "../../bin-layout.js";
import type { MeteoraDlmmBinsAround } from "../types-and-constants.js";

export interface BinsPrefetchTarget {
  readonly poolAddress: string;
  readonly activeId: number;
  readonly binStep: number;
  readonly windows: ReadonlyArray<ArraySliceWindow>;
}

export interface BinsPrefetchCandidate {
  readonly target: BinsPrefetchTarget;
  readonly bins: MeteoraDlmmBinsAround["bins"];
}

/** Decode the prefetched window bytes for each target, skipping a target whose
 *  windows fail to decode while still advancing past all of its windows so the
 *  next target reads its own bytes. */
export function decodeBinsPrefetchCandidates(
  targets: ReadonlyArray<BinsPrefetchTarget>,
  bytesByQuery: ReadonlyArray<Uint8Array | null>,
  decodeWindow: (
    bytes: Uint8Array | null,
    window: ArraySliceWindow,
    activeId: number,
  ) => MeteoraDlmmBinsAround["bins"] | null,
  onBins: (poolAddress: string, bins: MeteoraDlmmBinsAround["bins"]) => void,
): ReadonlyArray<BinsPrefetchCandidate> {
  const candidates: BinsPrefetchCandidate[] = [];
  let queryIndex = 0;
  for (const target of targets) {
    const allBins: MeteoraDlmmBinsAround["bins"] = [];
    let valid = true;
    for (const window of target.windows) {
      const bytes = bytesByQuery[queryIndex] ?? null;
      queryIndex += 1;
      if (!valid) continue;
      const bins = decodeWindow(bytes, window, target.activeId);
      if (bins === null) {
        valid = false;
        continue;
      }
      onBins(target.poolAddress, bins);
      allBins.push(...bins);
    }
    if (valid) candidates.push({ target, bins: allBins });
  }
  return candidates;
}
