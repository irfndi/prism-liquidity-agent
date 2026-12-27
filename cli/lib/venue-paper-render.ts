import { requireBloodFrame } from "../../engine/blood-binary.js";

type VenuePaperKind = "summary" | "list" | "history";

interface VenuePaperSummary {
  readonly openPositions: number;
  readonly closedPositions: number;
  readonly openDepositedUsd: number;
  readonly openValueUsd: number;
  readonly openFeesUsd: number;
  readonly openUnrealizedPnlUsd: number;
  readonly realizedPnlUsd: number;
}

interface VenuePaperPosition {
  readonly positionId: string;
  readonly poolAddress: string;
  readonly venue: string;
  readonly pairName: string;
  readonly entryPriceNative: number;
  readonly lowerPrice: number;
  readonly upperPrice: number;
  readonly depositedUsd: number;
  readonly currentValueUsd: number;
  readonly cumulativeFeesUsd: number;
  readonly entryFeeAprPct: number | null;
  readonly openedAt: number;
  readonly closedAt: number | null;
  readonly closeReason: string | null;
  readonly realizedPnlUsd: number | null;
}

interface VenuePaperDocument {
  readonly venue: string;
  readonly kind: VenuePaperKind;
  readonly summary: VenuePaperSummary | null;
  readonly positions: ReadonlyArray<VenuePaperPosition>;
}

/**
 * The venue paper-book reports: rendered in Blood (`native/blood/venue_paper_frame.blood`)
 * from the venue-paper document. Missing or failing Blood binaries fail with an actionable
 * message pointing at `--json` (which needs no binary).
 */
export function renderVenuePaperReport(
  command: string,
  document: VenuePaperDocument,
  env: Readonly<Record<string, string | undefined>> = process.env,
): string {
  return requireBloodFrame(
    command,
    "venue-paper",
    JSON.stringify(document),
    `Run \`${command} --json\` to emit the JSON document without the renderer.`,
    env,
  );
}
