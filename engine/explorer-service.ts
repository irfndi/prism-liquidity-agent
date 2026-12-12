import { createHash } from "node:crypto";

/**
 * Pool/LP explorer assembly (pure) + own-ledger daily PnL + share card.
 *
 * Honesty contract carried over from the ledger: unknown is NULL, never 0.
 * A position whose USD mark cannot be priced nulls its owner's total; a
 * close without a priced realized PnL counts as unknown, never breakeven.
 * Fee ownership is distinct from position ownership (`feeOwner` may differ
 * from `owner`); both are carried through, never conflated.
 */

export interface ExplorerBinPosition {
  readonly binId: number;
  readonly positionXAtomic: string;
  readonly positionYAtomic: string;
  readonly positionLiquidity: string;
  readonly binLiquidity: string;
}

export interface ExplorerPositionDetail {
  readonly positionPubKey: string;
  readonly poolAddress: string;
  readonly owner: string | null;
  readonly feeOwner: string | null;
  readonly lowerBinId: number | null;
  readonly upperBinId: number | null;
  readonly tokenXMint: string;
  readonly tokenYMint: string;
  readonly decimalsX: number;
  readonly decimalsY: number;
  readonly totalXAtomic: string;
  readonly totalYAtomic: string;
  readonly pendingFeeXAtomic: string;
  readonly pendingFeeYAtomic: string;
  /** Lifetime claimed fees; null when the read did not carry them. */
  readonly claimedFeeXAtomic: string | null;
  readonly claimedFeeYAtomic: string | null;
  readonly bins: ReadonlyArray<ExplorerBinPosition>;
}

export interface PoolPositionSlice {
  readonly positionPubKey: string;
  readonly owner: string | null;
  readonly lowerBinId: number | null;
  readonly upperBinId: number | null;
}

export interface BinOwnerRow {
  readonly owner: string;
  readonly xAtomic: string;
  readonly yAtomic: string;
  /** Sum of this owner's per-position shares of the bin; null when any covering bin read reported zero supply. */
  readonly sharePct: number | null;
}

export interface BinOwners {
  readonly binId: number;
  readonly owners: ReadonlyArray<BinOwnerRow>;
}

function parseBigIntOrNull(value: string): bigint | null {
  try {
    return BigInt(value);
  } catch {
    return null;
  }
}

function ownerKeyOf(detail: ExplorerPositionDetail): string {
  return detail.owner ?? `unknown:${detail.positionPubKey}`;
}

/**
 * Per-bin owner attribution from detailed positions: shares are
 * positionLiquidity / binLiquidity per position-bin (the SDK's own math),
 * summed per owner. Malformed atomic strings are skipped, never zeroed in.
 */
interface BinOwnerAccumulator {
  x: bigint;
  y: bigint;
  share: number | null;
}

function binSharePct(bin: ExplorerBinPosition): number | null {
  const posLiq = parseBigIntOrNull(bin.positionLiquidity);
  const binLiq = parseBigIntOrNull(bin.binLiquidity);
  if (posLiq === null || binLiq === null || binLiq <= 0n) return null;
  return (Number(posLiq) / Number(binLiq)) * 100;
}

function addBinPosition(
  byBin: Map<number, Map<string, BinOwnerAccumulator>>,
  owner: string,
  bin: ExplorerBinPosition,
): void {
  const x = parseBigIntOrNull(bin.positionXAtomic);
  const y = parseBigIntOrNull(bin.positionYAtomic);
  if (x === null || y === null) return;
  const share = binSharePct(bin);
  const owners = byBin.get(bin.binId) ?? new Map<string, BinOwnerAccumulator>();
  const row = owners.get(owner) ?? { x: 0n, y: 0n, share: 0 };
  row.x += x;
  row.y += y;
  row.share = row.share === null || share === null ? null : row.share + share;
  owners.set(owner, row);
  byBin.set(bin.binId, owners);
}

export function buildBinOwners(
  positions: ReadonlyArray<ExplorerPositionDetail>,
): ReadonlyArray<BinOwners> {
  const byBin = new Map<number, Map<string, BinOwnerAccumulator>>();
  for (const detail of positions) {
    const owner = ownerKeyOf(detail);
    for (const bin of detail.bins) addBinPosition(byBin, owner, bin);
  }
  return [...byBin.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([binId, owners]) => ({
      binId,
      owners: [...owners.entries()]
        .map(([owner, row]) => ({
          owner,
          xAtomic: row.x.toString(),
          yAtomic: row.y.toString(),
          sharePct: row.share,
        }))
        .sort((a, b) => (b.sharePct ?? -1) - (a.sharePct ?? -1)),
    }));
}

export interface LpSummary {
  readonly owner: string;
  readonly positionPubKeys: ReadonlyArray<string>;
  readonly ranges: ReadonlyArray<{
    readonly positionPubKey: string;
    readonly lowerBinId: number | null;
    readonly upperBinId: number | null;
  }>;
  /** Owners whose positions claim fees to someone else (`feeOwner` ≠ `owner`). */
  readonly feeOwners: ReadonlyArray<string>;
  /** Sum of marks; null when any position is unpriced (never a partial sum dressed as a total). */
  readonly valueUsd: number | null;
  readonly pricedPositions: number;
  readonly inRangePositions: number;
  readonly pendingFeeXAtomic: string;
  readonly pendingFeeYAtomic: string;
  /** Null when any position's claimed counters were not carried by the read. */
  readonly claimedFeeXAtomic: string | null;
  readonly claimedFeeYAtomic: string | null;
}

function sumAtomicOrNull(values: ReadonlyArray<string | null>): string | null {
  let total = 0n;
  for (const value of values) {
    if (value === null) return null;
    const parsed = parseBigIntOrNull(value);
    if (parsed === null) return null;
    total += parsed;
  }
  return total.toString();
}

/** SDK default feeOwner when no operator is set: fees claim to the owner, so it is not a distinct destination. */
const SYSTEM_PROGRAM_ADDRESS = "11111111111111111111111111111111";

function summarizeOwner(
  owner: string,
  group: ReadonlyArray<ExplorerPositionDetail>,
  valueByPosition: ReadonlyMap<string, number | null>,
  activeBinId: number,
): LpSummary {
  let pricedPositions = 0;
  let valueUsd: number | null = 0;
  for (const detail of group) {
    const value = valueByPosition.get(detail.positionPubKey);
    if (value === undefined || value === null || !Number.isFinite(value)) {
      valueUsd = null;
    } else {
      pricedPositions += 1;
      if (valueUsd !== null) valueUsd += value;
    }
  }
  return {
    owner,
    positionPubKeys: group.map((d) => d.positionPubKey),
    ranges: group.map((d) => ({
      positionPubKey: d.positionPubKey,
      lowerBinId: d.lowerBinId,
      upperBinId: d.upperBinId,
    })),
    feeOwners: [
      ...new Set(
        group
          .map((d) => d.feeOwner)
          .filter((f): f is string => f !== null && f !== owner && f !== SYSTEM_PROGRAM_ADDRESS),
      ),
    ],
    valueUsd,
    pricedPositions,
    inRangePositions: group.filter(
      (d) =>
        d.lowerBinId !== null &&
        d.upperBinId !== null &&
        activeBinId >= d.lowerBinId &&
        activeBinId <= d.upperBinId,
    ).length,
    pendingFeeXAtomic: sumAtomicOrNull(group.map((d) => d.pendingFeeXAtomic)) ?? "0",
    pendingFeeYAtomic: sumAtomicOrNull(group.map((d) => d.pendingFeeYAtomic)) ?? "0",
    claimedFeeXAtomic: sumAtomicOrNull(group.map((d) => d.claimedFeeXAtomic)),
    claimedFeeYAtomic: sumAtomicOrNull(group.map((d) => d.claimedFeeYAtomic)),
  };
}

export function buildLpSummaries(
  positions: ReadonlyArray<ExplorerPositionDetail>,
  valueByPosition: ReadonlyMap<string, number | null>,
  activeBinId: number,
): ReadonlyArray<LpSummary> {
  const byOwner = new Map<string, ExplorerPositionDetail[]>();
  for (const detail of positions) {
    const key = ownerKeyOf(detail);
    const group = byOwner.get(key) ?? [];
    group.push(detail);
    byOwner.set(key, group);
  }
  const summaries = [...byOwner.entries()].map(([owner, group]) =>
    summarizeOwner(owner, group, valueByPosition, activeBinId),
  );
  return summaries.sort((a, b) => (b.valueUsd ?? -1) - (a.valueUsd ?? -1));
}

// ─── Daily realized PnL (own ledger) ─────────────────────────────────────────

export interface DailyClose {
  readonly closedAtMs: number | null;
  readonly realizedPnlUsd: number | null;
  readonly realizedPnlSol: number | null;
}

export interface DailyPnlDay {
  readonly date: string;
  readonly pnlUsd: number | null;
  readonly pnlSol: number | null;
  readonly closes: number;
  readonly pricedCloses: number;
  readonly unknownCloses: number;
  /** False when the day has unpriced closes — its priced sum is partial. */
  readonly complete: boolean;
}

export interface DailyPnlSummary {
  readonly days: number;
  readonly series: ReadonlyArray<DailyPnlDay>;
  /** Null when nothing in the window is priced. */
  readonly totalPnlUsd: number | null;
  readonly totalPnlSol: number | null;
  readonly closes: number;
  readonly pricedCloses: number;
  readonly unknownCloses: number;
  readonly complete: boolean;
  readonly greenDays: number;
  readonly redDays: number;
  readonly flatDays: number;
  readonly unknownDays: number;
  readonly bestDay: { readonly date: string; readonly pnlUsd: number } | null;
  readonly worstDay: { readonly date: string; readonly pnlUsd: number } | null;
}

const DAY_MS = 24 * 60 * 60 * 1000;

function utcDateKey(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10);
}

interface MutableDailyDay {
  date: string;
  pnlUsd: number | null;
  pnlSol: number | null;
  closes: number;
  pricedCloses: number;
  unknownCloses: number;
  complete: boolean;
}

interface DailyTotals {
  usd: number | null;
  sol: number | null;
  priced: number;
  unknown: number;
}

function emptyDailyDay(date: string): MutableDailyDay {
  return {
    date,
    pnlUsd: null,
    pnlSol: null,
    closes: 0,
    pricedCloses: 0,
    unknownCloses: 0,
    complete: true,
  };
}

function isPriced(value: number | null): value is number {
  return value !== null && Number.isFinite(value);
}

function applyCloseToDay(day: MutableDailyDay, close: DailyClose, totals: DailyTotals): void {
  day.closes += 1;
  if (isPriced(close.realizedPnlUsd)) {
    day.pricedCloses += 1;
    day.pnlUsd = (day.pnlUsd ?? 0) + close.realizedPnlUsd;
    totals.usd = (totals.usd ?? 0) + close.realizedPnlUsd;
    totals.priced += 1;
  } else {
    day.unknownCloses += 1;
    day.complete = false;
    totals.unknown += 1;
  }
  if (isPriced(close.realizedPnlSol)) {
    day.pnlSol = (day.pnlSol ?? 0) + close.realizedPnlSol;
    totals.sol = (totals.sol ?? 0) + close.realizedPnlSol;
  }
}

function extremeDay(
  series: ReadonlyArray<DailyPnlDay>,
  wantBest: boolean,
): { date: string; pnlUsd: number } | null {
  const priced = series.filter((d) => d.pnlUsd !== null);
  const best = priced.reduce<DailyPnlDay | null>((acc, day) => {
    if (acc === null) return day;
    const wins = wantBest
      ? (day.pnlUsd ?? 0) > (acc.pnlUsd ?? 0)
      : (day.pnlUsd ?? 0) < (acc.pnlUsd ?? 0);
    return wins ? day : acc;
  }, null);
  return best !== null && best.pnlUsd !== null ? { date: best.date, pnlUsd: best.pnlUsd } : null;
}

function summarizeDaily(
  series: ReadonlyArray<DailyPnlDay>,
  totals: DailyTotals,
  windowDays: number,
): DailyPnlSummary {
  const pricedDays = series.filter((d) => d.pnlUsd !== null);
  return {
    days: windowDays,
    series,
    totalPnlUsd: totals.usd,
    totalPnlSol: totals.sol,
    closes: totals.priced + totals.unknown,
    pricedCloses: totals.priced,
    unknownCloses: totals.unknown,
    complete: totals.unknown === 0,
    greenDays: pricedDays.filter((d) => (d.pnlUsd ?? 0) > 0).length,
    redDays: pricedDays.filter((d) => (d.pnlUsd ?? 0) < 0).length,
    flatDays: pricedDays.filter((d) => d.pnlUsd === 0).length,
    unknownDays: windowDays - pricedDays.length,
    bestDay: extremeDay(series, true),
    worstDay: extremeDay(series, false),
  };
}

/**
 * Bucket closes into the last `days` UTC days ending today (inclusive).
 * A day's USD/SOL sums cover priced closes only; unpriced closes make the
 * day incomplete and are counted, never treated as $0 outcomes.
 */
export function dailyRealizedPnl(
  closes: ReadonlyArray<DailyClose>,
  days: number,
  nowMs: number,
): DailyPnlSummary {
  const windowDays = Math.min(366, Math.max(1, Math.trunc(days) || 90));
  const todayStart = Math.floor(nowMs / DAY_MS) * DAY_MS;
  const windowStart = todayStart - (windowDays - 1) * DAY_MS;
  const byDate = new Map<string, MutableDailyDay>();
  for (let i = 0; i < windowDays; i += 1) {
    const key = utcDateKey(windowStart + i * DAY_MS);
    byDate.set(key, emptyDailyDay(key));
  }
  const totals: DailyTotals = { usd: null, sol: null, priced: 0, unknown: 0 };
  for (const close of closes) {
    if (close.closedAtMs === null || !Number.isFinite(close.closedAtMs)) continue;
    if (close.closedAtMs < windowStart || close.closedAtMs >= todayStart + DAY_MS) continue;
    const day = byDate.get(utcDateKey(close.closedAtMs));
    if (day !== undefined) applyCloseToDay(day, close, totals);
  }
  return summarizeDaily([...byDate.values()], totals, windowDays);
}

// ─── Share card (own ledger) ─────────────────────────────────────────────────

export function formatUsd(value: number): string {
  const sign = value < 0 ? "-" : value > 0 ? "+" : "";
  const abs = Math.abs(value).toLocaleString("en-US", {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  });
  return `${sign}$${abs}`;
}

export function formatSol(value: number): string {
  const sign = value < 0 ? "-" : value > 0 ? "+" : "";
  return `${sign}${Math.abs(value).toFixed(4)} SOL`;
}

export interface ShareCardInput {
  readonly closes: ReadonlyArray<DailyClose & { readonly feesClaimedUsd: number }>;
  readonly openPositions: number;
  readonly walletLabel?: string | undefined;
  readonly days: number;
  readonly nowMs: number;
}

export interface ShareCard {
  readonly payload: {
    readonly version: 1;
    readonly generatedAt: string;
    readonly windowDays: number;
    readonly wallet: string | null;
    readonly openPositions: number;
    readonly closedPositions: number;
    readonly pricedCloses: number;
    readonly unknownCloses: number;
    readonly netRealizedUsd: number | null;
    readonly netRealizedSol: number | null;
    readonly winRatePct: number | null;
    readonly feesClaimedUsd: number;
    readonly greenDays: number;
    readonly redDays: number;
    readonly bestDay: { readonly date: string; readonly pnlUsd: number } | null;
    readonly daily: ReadonlyArray<DailyPnlDay>;
    readonly methodology: string;
  };
  readonly seal: { readonly algorithm: "sha256"; readonly digest: string };
  readonly text: string;
}

export const SHARE_METHODOLOGY =
  "Prism ledger realized PnL: like-measured (entry overhead deducted, modeled close costs deducted). Unpriced closes excluded and counted, never $0.";

/**
 * Build the shareable own-PnL card. The seal is sha256 over the canonical
 * JSON payload so a posted artifact can be re-derived and checked against
 * the ledger export; amounts are the ledger's, never a re-mark.
 */
export function buildShareCard(input: ShareCardInput): ShareCard {
  const daily = dailyRealizedPnl(input.closes, input.days, input.nowMs);
  // Same UTC day bounds the daily calendar buckets into — a rolling
  // now-minus-days window would count closes the calendar excludes.
  const todayStart = Math.floor(input.nowMs / DAY_MS) * DAY_MS;
  const windowStart = todayStart - (daily.days - 1) * DAY_MS;
  const windowEnd = todayStart + DAY_MS;
  const inWindow = input.closes.filter(
    (c) => c.closedAtMs !== null && c.closedAtMs >= windowStart && c.closedAtMs < windowEnd,
  );
  const priced = inWindow.filter(
    (c) => c.realizedPnlUsd !== null && Number.isFinite(c.realizedPnlUsd),
  );
  const wins = priced.filter((c) => (c.realizedPnlUsd ?? 0) > 0).length;
  const payload: ShareCard["payload"] = {
    version: 1,
    generatedAt: new Date(input.nowMs).toISOString(),
    windowDays: daily.days,
    wallet: input.walletLabel ?? null,
    openPositions: input.openPositions,
    closedPositions: daily.closes,
    pricedCloses: daily.pricedCloses,
    unknownCloses: daily.unknownCloses,
    netRealizedUsd: daily.totalPnlUsd,
    netRealizedSol: daily.totalPnlSol,
    winRatePct: priced.length > 0 ? (wins / priced.length) * 100 : null,
    feesClaimedUsd: priced.reduce(
      (sum, c) => sum + (Number.isFinite(c.feesClaimedUsd) ? c.feesClaimedUsd : 0),
      0,
    ),
    greenDays: daily.greenDays,
    redDays: daily.redDays,
    bestDay: daily.bestDay,
    daily: daily.series,
    methodology: SHARE_METHODOLOGY,
  };
  const digest = createHash("sha256").update(JSON.stringify(payload)).digest("hex");
  const netUsd = payload.netRealizedUsd !== null ? formatUsd(payload.netRealizedUsd) : "n/a";
  const netSol = payload.netRealizedSol !== null ? formatSol(payload.netRealizedSol) : "n/a";
  const winRate = payload.winRatePct !== null ? `${payload.winRatePct.toFixed(1)}%` : "n/a";
  const best =
    payload.bestDay !== null
      ? `${payload.bestDay.date} ${formatUsd(payload.bestDay.pnlUsd)}`
      : "n/a";
  const text = [
    `Prism LP PnL — last ${payload.windowDays} days${payload.wallet !== null ? ` · ${payload.wallet}` : ""}`,
    `Net realized: ${netUsd} (${netSol}) · ${payload.pricedCloses} priced closes, ${payload.unknownCloses} unpriced`,
    `Win rate: ${winRate} · Green days: ${payload.greenDays} · Red days: ${payload.redDays}`,
    `Fees claimed on closed positions: ${formatUsd(payload.feesClaimedUsd)} · Open positions: ${payload.openPositions}`,
    `Best day: ${best}`,
    payload.methodology,
    `Seal: sha256:${digest.slice(0, 16)}…`,
  ].join("\n");
  return { payload, seal: { algorithm: "sha256", digest }, text };
}
