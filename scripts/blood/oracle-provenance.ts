// Frozen oracle for the provenance Blood kernel family (used by the fixture
// generator, the parity gate and the Lean parity test). Production consumes
// the Blood kernel directly; this copy keeps the frozen expectations honest.
import type { StatsSource } from "../../engine/types.js";

/** Source ids per the Lean host encoding: 1 datapi, 2 geckoterminal, 0 unmeasured. */
export const PROVENANCE_SOURCES: ReadonlyArray<{
  readonly id: number;
  readonly source: StatsSource | undefined;
}> = [
  { id: 1, source: "datapi" },
  { id: 2, source: "geckoterminal" },
  { id: 0, source: "heuristic" },
  { id: 0, source: undefined },
];

/** Unknown ids collapse to the unmeasured heuristic tag. */
export function provenanceSourceNameOf(id: number): StatsSource {
  return PROVENANCE_SOURCES.find((entry) => entry.id === id)?.source ?? "heuristic";
}

export function isMeasuredStatsSourceOracle(source: StatsSource | undefined): boolean {
  return source === "datapi" || source === "geckoterminal";
}

export interface MeasuredStatsProvenanceOracle {
  readonly source: StatsSource | undefined;
  readonly provider?: string | undefined;
}

export function hasCompatibleMeasuredStatsSourceOracle(
  current: MeasuredStatsProvenanceOracle,
  reference: MeasuredStatsProvenanceOracle,
): boolean {
  if (
    !isMeasuredStatsSourceOracle(current.source) ||
    !isMeasuredStatsSourceOracle(reference.source)
  ) {
    return false;
  }
  if (current.source !== reference.source) return false;
  if (current.provider !== undefined && reference.provider !== undefined) {
    return current.provider === reference.provider;
  }
  return true;
}
