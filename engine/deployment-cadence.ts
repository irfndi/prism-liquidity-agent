/**
 * Read-only deployment-cadence analysis for the idle-book question: how much
 * of a window was the book flat (zero open positions), and which ENTER gate
 * rejected candidates while it was flat?
 *
 * Pure, deterministic arithmetic over caller-supplied ledger rows — no DB,
 * clock, environment, or network reads. `scripts/idle-book-report.ts` feeds it
 * from a prism SQLite ledger; tests feed it fixtures. It is diagnostic only:
 * nothing here changes sizing, entry gates, exits, or live defaults.
 *
 * Gate classification keeps the question honest:
 *   - "quality"  — entry-quality / economics gates (expected-profit, fee-il,
 *                  candidate, drift, range-width, overextension, ...)
 *   - "cadence"  — tunable re-entry pacing (win/churn re-entry cooldown,
 *                  entry-backoff, churn-guard)
 *   - "safety"   — cooldowns a policy must not shorten to chase deployment
 *                  (pool PnL kill switch, loss-cap exit, OOR exit, low-yield
 *                  exit)
 *   - "capacity" — slot / lane caps (e.g. lane-cap)
 *   - "sizing"   — ticket / reserve bounds (min-ticket, wallet-reserve)
 */

export type DeploymentGateCategory = "quality" | "cadence" | "safety" | "capacity" | "sizing";

const GATE_CATEGORIES: readonly DeploymentGateCategory[] = [
  "quality",
  "cadence",
  "safety",
  "capacity",
  "sizing",
];

/** Named owner contract for per-gate / per-category rejection counts. */
interface DeploymentGateCounts {
  readonly [key: string]: number;
}

export interface DeploymentPositionInterval {
  readonly positionId: string;
  readonly poolAddress: string | null;
  readonly openedAtMs: number;
  readonly closedAtMs: number | null;
  readonly realizedPnlUsd: number | null;
  readonly symbol: string | null;
}

export interface DeploymentEnterRejection {
  readonly timestampMs: number;
  readonly poolAddress: string | null;
  readonly reasoning: string;
}

interface ClassifiedRejection {
  readonly timestampMs: number;
  readonly poolAddress: string | null;
  readonly gate: string;
  readonly category: DeploymentGateCategory;
}

interface IdleBookGap {
  readonly startMs: number;
  readonly endMs: number;
  readonly durationHours: number;
  readonly rejections: number;
  readonly byGate: DeploymentGateCounts;
  readonly byCategory: DeploymentGateCounts;
  readonly dominantGate: string | null;
  readonly dominantCategory: DeploymentGateCategory | null;
  readonly cadenceBlockedPools: number;
  readonly cadenceOnlyBlockedPools: number;
}

export interface IdleBookReport {
  readonly windowStartMs: number;
  readonly windowEndMs: number;
  readonly windowHours: number;
  readonly flatHours: number;
  readonly flatSharePct: number;
  readonly occupancyPct: Readonly<Record<"flat" | "one" | "twoPlus", number>>;
  readonly gaps: readonly IdleBookGap[];
  readonly gapCount: number;
  readonly medianGapHours: number;
  readonly rejectionsTotal: number;
  readonly rejectionsByGate: DeploymentGateCounts;
  readonly rejectionsByCategory: DeploymentGateCounts;
  readonly flatRejectionsByGate: DeploymentGateCounts;
  readonly flatRejectionsByCategory: DeploymentGateCounts;
  readonly cadenceDominatedGapCount: number;
  readonly cadenceDominatedGapHours: number;
}

const HOUR_MS = 3_600_000;

/** First `[gate]` bracket of an ENTER rejection reasoning line, e.g. "fee-il-gate". */
export function parseEntryGate(reasoning: string | null | undefined): string | null {
  if (!reasoning) return null;
  const match = /^\[([a-z0-9-]+)\]/.exec(reasoning);
  return match?.[1] ?? null;
}

/**
 * Category for one rejected ENTER row. `null` gate = "quality" (an unparsed
 * rejection is still a blocked entry; do not credit it to cadence).
 */
export function classifyDeploymentGate(
  gate: string | null,
  reasoning: string,
): DeploymentGateCategory {
  if (gate === null) return "quality";
  if (gate === "cooldown-gate") {
    // Only the generic post-exit re-entry cooldown is tuning surface; the
    // kill-switch / loss-cap / OOR / low-yield cooldowns are loss protection.
    return /Re-entry cooldown after exit/.test(reasoning) ? "cadence" : "safety";
  }
  if (gate === "entry-backoff" || gate === "churn-guard") return "cadence";
  if (gate === "lane-cap" || gate === "max-positions") return "capacity";
  if (gate === "min-ticket" || gate === "wallet-reserve") return "sizing";
  return "quality";
}

function classifyRejection(
  row: DeploymentEnterRejection,
  windowStartMs: number,
  windowEndMs: number,
): ClassifiedRejection | null {
  if (row.timestampMs < windowStartMs || row.timestampMs >= windowEndMs) return null;
  const gate = parseEntryGate(row.reasoning);
  return {
    timestampMs: row.timestampMs,
    poolAddress: row.poolAddress,
    gate: gate ?? "unparsed",
    category: classifyDeploymentGate(gate, row.reasoning),
  };
}

function toCategory(value: string | null): DeploymentGateCategory | null {
  if (value === null) return null;
  return GATE_CATEGORIES.find((category) => category === value) ?? null;
}

function bump(map: Map<string, number>, key: string): void {
  map.set(key, (map.get(key) ?? 0) + 1);
}

function sortedCounts(counts: Map<string, number>): DeploymentGateCounts {
  const entries = [...counts.entries()]
    .filter(([, value]) => value > 0)
    .sort((a, b) => a[0].localeCompare(b[0]));
  return Object.fromEntries(entries);
}

function dominant(counts: DeploymentGateCounts): string | null {
  let best: string | null = null;
  let bestCount = 0;
  for (const [key, value] of Object.entries(counts)) {
    if (value > bestCount || (value === bestCount && best !== null && key < best)) {
      best = key;
      bestCount = value;
    }
  }
  return best;
}

interface TimelineSegment {
  readonly startMs: number;
  readonly endMs: number;
  readonly openCount: number;
}

interface OccupancyEvent {
  readonly atMs: number;
  readonly delta: number;
}

function positionEvents(
  positions: readonly DeploymentPositionInterval[],
  windowStartMs: number,
  windowEndMs: number,
): OccupancyEvent[] {
  const events: OccupancyEvent[] = [];
  for (const position of positions) {
    const start = Math.max(windowStartMs, position.openedAtMs);
    const end = Math.min(windowEndMs, position.closedAtMs ?? windowEndMs);
    if (end > start) events.push({ atMs: start, delta: 1 }, { atMs: end, delta: -1 });
  }
  events.sort((a, b) => a.atMs - b.atMs || a.delta - b.delta);
  return events;
}

function buildOccupancySegments(
  positions: readonly DeploymentPositionInterval[],
  windowStartMs: number,
  windowEndMs: number,
): TimelineSegment[] {
  const events = positionEvents(positions, windowStartMs, windowEndMs);
  const segments: TimelineSegment[] = [];
  let openCount = 0;
  let cursor = windowStartMs;
  let index = 0;
  while (index < events.length) {
    const event = events[index];
    if (event === undefined) break;
    const atMs = event.atMs;
    if (atMs > cursor) segments.push({ startMs: cursor, endMs: atMs, openCount });
    let delta = 0;
    let next = events[index];
    while (next !== undefined && next.atMs === atMs) {
      delta += next.delta;
      index += 1;
      next = events[index];
    }
    openCount += delta;
    cursor = atMs;
  }
  if (windowEndMs > cursor) {
    segments.push({ startMs: cursor, endMs: windowEndMs, openCount });
  }
  return segments;
}

interface OccupancySummary {
  readonly flatMs: number;
  readonly oneMs: number;
  readonly twoPlusMs: number;
  readonly gapSpans: readonly { readonly startMs: number; readonly endMs: number }[];
}

function summarizeOccupancy(segments: readonly TimelineSegment[]): OccupancySummary {
  let flatMs = 0;
  let oneMs = 0;
  let twoPlusMs = 0;
  const gapSpans: { startMs: number; endMs: number }[] = [];
  for (const segment of segments) {
    const ms = segment.endMs - segment.startMs;
    if (segment.openCount <= 0) {
      flatMs += ms;
      const last = gapSpans[gapSpans.length - 1];
      if (last && last.endMs === segment.startMs) {
        gapSpans[gapSpans.length - 1] = { startMs: last.startMs, endMs: segment.endMs };
      } else {
        gapSpans.push({ startMs: segment.startMs, endMs: segment.endMs });
      }
    } else if (segment.openCount === 1) {
      oneMs += ms;
    } else {
      twoPlusMs += ms;
    }
  }
  return { flatMs, oneMs, twoPlusMs, gapSpans };
}

function inSpan(row: ClassifiedRejection, span: { startMs: number; endMs: number }): boolean {
  return row.timestampMs >= span.startMs && row.timestampMs < span.endMs;
}

function buildGap(
  span: { startMs: number; endMs: number },
  rejections: readonly ClassifiedRejection[],
): IdleBookGap {
  const byGate = new Map<string, number>();
  const byCategory = new Map<string, number>();
  const cadencePools = new Set<string>();
  const nonCadencePools = new Set<string>();
  let gapRejections = 0;
  for (const row of rejections) {
    if (!inSpan(row, span)) continue;
    gapRejections += 1;
    bump(byGate, row.gate);
    bump(byCategory, row.category);
    if (!row.poolAddress) continue;
    if (row.category === "cadence") cadencePools.add(row.poolAddress);
    else nonCadencePools.add(row.poolAddress);
  }
  const byGateCounts = sortedCounts(byGate);
  const byCategoryCounts = sortedCounts(byCategory);
  return {
    startMs: span.startMs,
    endMs: span.endMs,
    durationHours: (span.endMs - span.startMs) / HOUR_MS,
    rejections: gapRejections,
    byGate: byGateCounts,
    byCategory: byCategoryCounts,
    dominantGate: dominant(byGateCounts),
    dominantCategory: toCategory(dominant(byCategoryCounts)),
    cadenceBlockedPools: cadencePools.size,
    cadenceOnlyBlockedPools: [...cadencePools].filter((pool) => !nonCadencePools.has(pool)).length,
  };
}

function median(values: readonly number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  if (sorted.length % 2 === 1) return sorted[mid] ?? 0;
  return ((sorted[mid - 1] ?? 0) + (sorted[mid] ?? 0)) / 2;
}

function accumulate(
  targetGate: Map<string, number>,
  targetCategory: Map<string, number>,
  gap: IdleBookGap,
): void {
  for (const [gate, count] of Object.entries(gap.byGate)) {
    targetGate.set(gate, (targetGate.get(gate) ?? 0) + count);
  }
  for (const [category, count] of Object.entries(gap.byCategory)) {
    targetCategory.set(category, (targetCategory.get(category) ?? 0) + count);
  }
}

/**
 * Build the idle-book report over `[windowStartMs, windowEndMs)` from position
 * intervals and ENTER rejection rows (already filtered or not; rows outside the
 * window are ignored).
 */
export function buildIdleBookReport(input: {
  readonly positions: readonly DeploymentPositionInterval[];
  readonly rejections: readonly DeploymentEnterRejection[];
  readonly windowStartMs: number;
  readonly windowEndMs: number;
}): IdleBookReport {
  const { positions, rejections, windowStartMs, windowEndMs } = input;
  const windowMs = Math.max(0, windowEndMs - windowStartMs);
  const segments = buildOccupancySegments(positions, windowStartMs, windowEndMs);
  const occupancy = summarizeOccupancy(segments);

  const classified = rejections
    .map((row) => classifyRejection(row, windowStartMs, windowEndMs))
    .filter((row): row is ClassifiedRejection => row !== null);

  const rejectionsByGate = new Map<string, number>();
  const rejectionsByCategory = new Map<string, number>();
  for (const row of classified) {
    bump(rejectionsByGate, row.gate);
    bump(rejectionsByCategory, row.category);
  }

  const gaps = occupancy.gapSpans
    .map((span) => buildGap(span, classified))
    .sort((a, b) => b.durationHours - a.durationHours || a.startMs - b.startMs);

  const flatRejectionsByGate = new Map<string, number>();
  const flatRejectionsByCategory = new Map<string, number>();
  for (const gap of gaps) accumulate(flatRejectionsByGate, flatRejectionsByCategory, gap);

  const cadenceDominatedGaps = gaps.filter((gap) => gap.dominantCategory === "cadence");

  return {
    windowStartMs,
    windowEndMs,
    windowHours: windowMs / HOUR_MS,
    flatHours: occupancy.flatMs / HOUR_MS,
    flatSharePct: windowMs > 0 ? (occupancy.flatMs / windowMs) * 100 : 0,
    occupancyPct: {
      flat: windowMs > 0 ? (occupancy.flatMs / windowMs) * 100 : 0,
      one: windowMs > 0 ? (occupancy.oneMs / windowMs) * 100 : 0,
      twoPlus: windowMs > 0 ? (occupancy.twoPlusMs / windowMs) * 100 : 0,
    },
    gaps,
    gapCount: gaps.length,
    medianGapHours: median(gaps.map((gap) => gap.durationHours)),
    rejectionsTotal: classified.length,
    rejectionsByGate: sortedCounts(rejectionsByGate),
    rejectionsByCategory: sortedCounts(rejectionsByCategory),
    flatRejectionsByGate: sortedCounts(flatRejectionsByGate),
    flatRejectionsByCategory: sortedCounts(flatRejectionsByCategory),
    cadenceDominatedGapCount: cadenceDominatedGaps.length,
    cadenceDominatedGapHours: cadenceDominatedGaps.reduce((sum, gap) => sum + gap.durationHours, 0),
  };
}
