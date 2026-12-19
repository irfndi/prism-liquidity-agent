/**
 * Zero-dependency terminal renderers (R24 B3/B4). Pure string builders for the
 * CLI/TUI/report surfaces:
 *
 * - bin distribution with the active-bin marker (`▲`) and position span (`[...]`);
 * - price-position bar with entry (`E`) and current (`C`) markers;
 * - PnL sparkline over Unicode blocks (`▁▂▃▄▅▆▇█`);
 * - daily PnL calendar heatmap (`░▒▓█`).
 *
 * No ANSI colour: callers own styling, and plain text keeps snapshots diffable.
 * Degenerate/empty inputs render an empty string rather than a misleading bar.
 */

const BLOCKS = ["▁", "▂", "▃", "▄", "▅", "▆", "▇", "█"] as const;
const HEAT = ["·", "░", "▒", "▓", "█"] as const;
const MIN_BAR_WIDTH = 8;
const MAX_BAR_WIDTH = 120;
const DEFAULT_BAR_WIDTH = 40;
const DAY_MS = 24 * 60 * 60 * 1000;

export interface BinDistributionBin {
  readonly binId: number;
  readonly usd: number;
}

export interface BinRange {
  readonly lowerBinId: number;
  readonly upperBinId: number;
}

function clampWidth(width: number): number {
  if (!Number.isFinite(width)) return DEFAULT_BAR_WIDTH;
  return Math.min(MAX_BAR_WIDTH, Math.max(MIN_BAR_WIDTH, Math.floor(width)));
}

function usableBins(bins: ReadonlyArray<BinDistributionBin>): BinDistributionBin[] {
  return bins.filter(
    (bin) => Number.isInteger(bin.binId) && Number.isFinite(bin.usd) && bin.usd >= 0,
  );
}

function bucketOf(binId: number, minBin: number, span: number, width: number): number {
  if (span <= 0) return 0;
  const index = Math.floor(((binId - minBin) / span) * width);
  return Math.min(width - 1, Math.max(0, index));
}

interface BinBounds {
  readonly minBin: number;
  readonly maxBin: number;
}

function binBounds(usable: ReadonlyArray<BinDistributionBin>): BinBounds {
  let minBin = usable[0]?.binId ?? 0;
  let maxBin = minBin;
  for (const bin of usable) {
    if (bin.binId < minBin) minBin = bin.binId;
    if (bin.binId > maxBin) maxBin = bin.binId;
  }
  return { minBin, maxBin };
}

function bucketTotals(
  usable: ReadonlyArray<BinDistributionBin>,
  minBin: number,
  maxBin: number,
  width: number,
): number[] {
  const span = maxBin - minBin;
  const totals = Array.from({ length: width }, () => 0);
  for (const bin of usable) {
    const bucket = bucketOf(bin.binId, minBin, span, width);
    totals[bucket] = (totals[bucket] ?? 0) + bin.usd;
  }
  return totals;
}

function distributionBars(
  bins: ReadonlyArray<BinDistributionBin>,
  activeBinId: number,
  width: number,
): { readonly bars: string; readonly minBin: number; readonly maxBin: number } | null {
  const usable = usableBins(bins);
  if (usable.length === 0) return null;
  const { minBin, maxBin } = binBounds(usable);
  const totals = bucketTotals(usable, minBin, maxBin, width);
  const max = Math.max(...totals);
  const chars: string[] = totals.map((total) => {
    if (max <= 0 || total <= 0) return " ";
    const level = Math.min(8, Math.max(1, Math.ceil((total / max) * 8))) - 1;
    return BLOCKS[level] ?? "█";
  });
  if (Number.isInteger(activeBinId) && activeBinId >= minBin && activeBinId <= maxBin) {
    const activeBucket = bucketOf(activeBinId, minBin, maxBin - minBin, width);
    chars[activeBucket] = "▲";
  }
  return { bars: chars.join(""), minBin, maxBin };
}

function spanRow(range: BinRange, minBin: number, maxBin: number, width: number): string {
  const span = maxBin - minBin;
  const cells = Array.from({ length: width }, () => " ");
  const start = bucketOf(range.lowerBinId, minBin, span, width);
  const rawEnd = bucketOf(range.upperBinId, minBin, span, width);
  const end = Math.max(start + 1, rawEnd);
  cells[start] = "[";
  if (end < width) cells[end] = "]";
  for (let index = start + 1; index < end && index < width; index += 1) {
    cells[index] = "─";
  }
  return cells.join("");
}

/**
 * Two-line bin distribution:
 *   line 1 — per-bucket liquidity bars with `▲` on the active bin's bucket;
 *   line 2 — the position span as `[───]` under the same bucket grid.
 * Empty/degenerate bins return "".
 */
export function renderBinDistributionBar(
  bins: ReadonlyArray<BinDistributionBin>,
  activeBinId: number,
  positionRange: BinRange,
  width: number = DEFAULT_BAR_WIDTH,
): string {
  const resolvedWidth = clampWidth(width);
  const distribution = distributionBars(bins, activeBinId, resolvedWidth);
  if (distribution === null) return "";
  const span = spanRow(positionRange, distribution.minBin, distribution.maxBin, resolvedWidth);
  return `${distribution.bars}\n${span}`;
}

function priceIndex(value: number, min: number, max: number, width: number): number {
  if (!(max > min)) return Math.floor((width - 1) / 2);
  const ratio = (value - min) / (max - min);
  return Math.min(width - 1, Math.max(0, Math.round(ratio * (width - 1))));
}

/**
 * Price-position bar across the union of range/entry/current prices:
 * `[───E──C─]` with range brackets, `E` entry and `C` current. Current wins a
 * cell collision (it is the live fact). Empty string when any price is invalid.
 */
export function renderPositionRangeBar(
  entryPrice: number,
  currentPrice: number,
  lowerPrice: number,
  upperPrice: number,
  width: number = DEFAULT_BAR_WIDTH,
): string {
  const prices = [entryPrice, currentPrice, lowerPrice, upperPrice];
  if (prices.some((price) => !Number.isFinite(price) || price <= 0)) return "";
  if (lowerPrice > upperPrice) return "";
  const resolvedWidth = clampWidth(width);
  const min = Math.min(...prices);
  const max = Math.max(...prices);
  const cells = Array.from({ length: resolvedWidth }, () => " ");
  const lowerIndex = priceIndex(lowerPrice, min, max, resolvedWidth);
  const upperIndex = priceIndex(upperPrice, min, max, resolvedWidth);
  const end = Math.max(lowerIndex + 1, upperIndex);
  cells[lowerIndex] = "[";
  if (end < resolvedWidth) cells[end] = "]";
  for (let index = lowerIndex + 1; index < end && index < resolvedWidth; index += 1) {
    cells[index] = "─";
  }
  cells[priceIndex(entryPrice, min, max, resolvedWidth)] = "E";
  cells[priceIndex(currentPrice, min, max, resolvedWidth)] = "C";
  return cells.join("");
}

/**
 * Unicode-block sparkline. Non-finite samples are skipped; an empty/all-invalid
 * series returns "". A flat series renders the middle block for every point.
 */
export function renderPnlSparkline(values: ReadonlyArray<number>): string {
  const usable = values.filter((value) => Number.isFinite(value));
  if (usable.length === 0) return "";
  const min = Math.min(...usable);
  const max = Math.max(...usable);
  if (max === min) return usable.map(() => BLOCKS[3] ?? "▄").join("");
  const span = max - min;
  return usable
    .map((value) => {
      const level = Math.floor(((value - min) / span) * 7);
      return BLOCKS[Math.min(7, Math.max(0, level))] ?? "▄";
    })
    .join("");
}

export interface DailyPnlRow {
  /** ISO date `YYYY-MM-DD` (UTC). */
  readonly date: string;
  readonly pnlUsd: number;
}

function parseIsoDay(date: string): number | null {
  const parsed = Date.parse(`${date}T00:00:00Z`);
  if (!Number.isFinite(parsed)) return null;
  // Date.parse normalizes impossible calendar dates (2026-02-30 → 2026-03-02);
  // reject a row that would silently move to another day.
  return new Date(parsed).toISOString().slice(0, 10) === date ? parsed : null;
}

function weekStartMs(dayMs: number): number {
  const weekday = new Date(dayMs).getUTCDay();
  const offset = (weekday + 6) % 7; // Monday = 0 … Sunday = 6
  return dayMs - offset * DAY_MS;
}

function isoDay(dayMs: number): string {
  return new Date(dayMs).toISOString().slice(0, 10);
}

interface HeatCell {
  readonly hasValue: boolean;
  readonly level: number;
}

/**
 * Daily calendar heatmap: one row per ISO week (Monday-first), Monday label and
 * seven cells. Intensity is |pnlUsd| relative to the strongest day:
 * `░▒▓█`; a flat-but-present day is `░`, a missing day is `·`.
 */
export function renderDailyCalendarHeatmap(dailyRows: ReadonlyArray<DailyPnlRow>): string {
  const usable = dailyRows
    .map((row) => ({ ...row, dayMs: parseIsoDay(row.date) }))
    .filter(
      (row): row is DailyPnlRow & { readonly dayMs: number } =>
        row.dayMs !== null && Number.isFinite(row.pnlUsd),
    );
  if (usable.length === 0) return "";
  const maxAbs = Math.max(...usable.map((row) => Math.abs(row.pnlUsd)));
  const weeks = new Map<number, Array<HeatCell>>();
  for (const row of usable) {
    const start = weekStartMs(row.dayMs);
    const cellIndex = Math.round((row.dayMs - start) / DAY_MS);
    const week =
      weeks.get(start) ?? Array.from({ length: 7 }, () => ({ hasValue: false, level: 0 }));
    const ratio = maxAbs > 0 ? Math.abs(row.pnlUsd) / maxAbs : 0;
    week[cellIndex] = {
      hasValue: true,
      level: maxAbs > 0 ? Math.min(4, Math.max(1, Math.ceil(ratio * 4))) : 1,
    };
    weeks.set(start, week);
  }
  return [...weeks.entries()]
    .sort(([left], [right]) => left - right)
    .map(([start, week]) => {
      const cells = week.map((cell) =>
        cell.hasValue ? (HEAT[cell.level] ?? "█") : (HEAT[0] ?? "·"),
      );
      return `${isoDay(start)}  ${cells.join("")}`;
    })
    .join("\n");
}
