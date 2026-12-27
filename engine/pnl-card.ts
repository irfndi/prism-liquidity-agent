import type { ReportAnalytics } from "./report-analytics.js";
import type { ReportEquityCurvePoint } from "./report-quote-cohorts.js";
import type { PositionRecord } from "./db/position-types.js";

/**
 * Privacy-safe shareable PnL card (self-contained dark-mode SVG).
 *
 * The card reads ONLY curated scalar performance fields and the privacy-safe
 * equity curve (never positions, pool addresses, wallet identifiers, Meteora
 * raw metadata, hostnames, or local paths), redacts any address/URL/secret/
 * path-like text defensively, and XML-escapes every emitted string. There are
 * no scripts, external hrefs, `<image>` elements, or embedded resources.
 */

export interface PnlCardOptions {
  /** Period label shown in the header (e.g. "Q4 2026", "Last 30 days"). */
  readonly periodLabel?: string | undefined;
  /** Optional cohort/lane label, rendered before the period label. */
  readonly cohortLabel?: string | undefined;
  /** Optional generated-at override (defaults to report.generatedAtMs). */
  readonly generatedAtMs?: number | undefined;
}

const CARD_WIDTH = 1200;
const CARD_HEIGHT = 900;
const COLOR_BG_START = "#0b1220";
const COLOR_BG_END = "#111c2e";
const COLOR_PANEL = "#0d1624";
const COLOR_PANEL_ALT = "#111c2b";
const COLOR_PANEL_DEEP = "#0a1320";
const COLOR_BORDER = "#1e2d40";
const COLOR_TEXT = "#e2e8f0";
const COLOR_MUTED = "#94a3b8";
const COLOR_DIM = "#64748b";
const COLOR_FAINT = "#475569";
const COLOR_POSITIVE = "#4ade80";
const COLOR_NEGATIVE = "#f87171";
const COLOR_NEUTRAL = "#cbd5e1";
const COLOR_ACCENT = "#38bdf8";

const CHART_X0 = 100;
const CHART_X1 = 1100;
const CHART_Y_TOP = 684;
const CHART_Y_BOTTOM = 824;
const CHART_MAX_POINTS = 160;

function escapeXml(value: string): string {
  return value.replace(/[&<>"']/g, (character) => {
    switch (character) {
      case "&":
        return "&amp;";
      case "<":
        return "&lt;";
      case ">":
        return "&gt;";
      case '"':
        return "&quot;";
      case "'":
        return "&apos;";
      default:
        return character;
    }
  });
}

function stripControlCharacters(value: string): string {
  let cleaned = "";
  for (const character of value) {
    const code = character.codePointAt(0) ?? 0;
    const invalidXml =
      code < 32 ||
      code === 127 ||
      (code >= 0xd800 && code <= 0xdfff) ||
      code === 0xfffe ||
      code === 0xffff;
    cleaned += invalidXml ? " " : character;
  }
  return cleaned.replace(/\s+/g, " ").trim();
}

/**
 * Defensive privacy scrub for any dynamic text that can reach the card:
 * strips URLs, key/value secrets, bearer tokens, absolute paths, Solana
 * base58 pubkeys/wallets, hostnames, and long opaque tokens.
 */
function redactSensitiveText(value: string): string {
  let cleaned = stripControlCharacters(value);
  cleaned = cleaned.replace(/\b(?:https?|wss?|ftp|file):\/\/[^\s"'<>]+/gi, "[redacted]");
  cleaned = cleaned.replace(/\bBearer\s+\S+/gi, "[redacted]");
  cleaned = cleaned.replace(
    /\b(?:api[-_]?key|token|secret|password|authorization|bearer|private[-_]?key)\s*[=:]\s*["']?[^\s&"'<>]+["']?/gi,
    "[redacted]",
  );
  // Path chars may include parenthesized components like `archive(2026)`;
  // exclude bare parens so an enclosing `(/path)` wrapper stays untouched.
  cleaned = cleaned.replace(
    /(?:^|[\s(=[{"'`,;:])(?:~\/|\.{1,2}\/|\/|[A-Za-z]:[\\/])(?:[^\s"'<>()]|\([^()\s"'<>]*\))*/g,
    " [redacted]",
  );
  cleaned = cleaned.replace(
    /(?<![1-9A-HJ-NP-Za-km-z])[1-9A-HJ-NP-Za-km-z]{32,44}(?![1-9A-HJ-NP-Za-km-z])/g,
    "[redacted]",
  );
  cleaned = cleaned.replace(
    /\b(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,24}\b/gi,
    "[redacted]",
  );
  cleaned = cleaned.replace(/\b(?:localhost|(?:\d{1,3}\.){3}\d{1,3})\b/gi, "[redacted]");
  cleaned = cleaned.replace(
    /(?<![A-Za-z0-9_-])[A-Za-z0-9_-]*(?:secret|api[-_]?key|token|password)[A-Za-z0-9_-]*(?![A-Za-z0-9_-])/gi,
    "[redacted]",
  );
  cleaned = cleaned.replace(/(?<![A-Za-z0-9_-])[A-Za-z0-9_-]{20,}(?![A-Za-z0-9_-])/g, "[redacted]");
  return cleaned.trim();
}

function resolvePeriodLabel(options: PnlCardOptions): string {
  const period = redactSensitiveText(options.periodLabel ?? "All closed trades");
  const cohort = options.cohortLabel === undefined ? "" : redactSensitiveText(options.cohortLabel);
  if (cohort.length > 0 && period.length > 0) return `${cohort} · ${period}`;
  if (cohort.length > 0) return cohort;
  return period.length > 0 ? period : "Closed ledger";
}

function resolveGeneratedAt(report: ReportAnalytics, options: PnlCardOptions): string {
  const timestamp = options.generatedAtMs ?? report.generatedAtMs;
  return Number.isFinite(timestamp) && Math.abs(timestamp) <= 8.64e15
    ? new Date(timestamp).toISOString()
    : "unknown";
}

function formatUsd(value: number | null | undefined): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return "n/a";
  const sign = value > 0 ? "+" : value < 0 ? "-" : "";
  return `${sign}$${Math.abs(value).toFixed(2)}`;
}

function formatUsdUnsigned(value: number | null | undefined): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return "n/a";
  return `$${Math.abs(value).toFixed(2)}`;
}

function formatSol(value: number | null | undefined): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return "n/a";
  const sign = value > 0 ? "+" : value < 0 ? "-" : "";
  return `${sign}${Math.abs(value).toFixed(4)} SOL`;
}

function formatPct(value: number | null | undefined): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return "n/a";
  return `${value >= 0 ? "+" : ""}${value.toFixed(2)}%`;
}

function formatCount(value: number | null | undefined): string {
  return value != null && Number.isFinite(value) ? String(Math.trunc(value)) : "n/a";
}

function formatBinStep(value: number | null | undefined): string {
  return value != null && Number.isFinite(value) ? String(Math.trunc(value)) : "n/a";
}

function formatGrossSubtext(grossProfitUsd: number, grossLossUsd: number): string {
  if (!Number.isFinite(grossProfitUsd) || !Number.isFinite(grossLossUsd)) return "n/a";
  return `+$${Math.abs(grossProfitUsd).toFixed(2)} / -$${Math.abs(grossLossUsd).toFixed(2)}`;
}

function positiveColor(value: number | null | undefined): string {
  return value != null && Number.isFinite(value) && value > 0 ? COLOR_POSITIVE : COLOR_NEUTRAL;
}

function formatWinRate(value: number | null | undefined): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return "n/a";
  return `${value.toFixed(1)}%`;
}

function formatProfitFactor(
  grossProfitUsd: number,
  grossLossUsd: number,
  factor: number | null,
): string {
  if (factor !== null && Number.isFinite(factor)) return factor.toFixed(2);
  if (grossLossUsd === 0 && grossProfitUsd > 0) return "∞";
  return "n/a";
}

function formatRetentionPct(value: number | null | undefined): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return "n/a";
  return `${value.toFixed(1)}%`;
}

function formatAvgHold(value: number | null | undefined): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return "n/a";
  return `${value.toFixed(1)}h`;
}

function formatStreak(value: number | null | undefined): string {
  const count = value != null && Number.isFinite(value) ? Math.max(0, Math.trunc(value)) : null;
  return count === null ? "n/a" : `${count} in a row`;
}

function pnlColor(value: number | null | undefined): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return COLOR_NEUTRAL;
  if (value > 0) return COLOR_POSITIVE;
  if (value < 0) return COLOR_NEGATIVE;
  return COLOR_NEUTRAL;
}

function textElement(input: {
  readonly x: number;
  readonly y: number;
  readonly size: number;
  readonly fill: string;
  readonly content: string;
  readonly weight?: number | undefined;
  readonly anchor?: "start" | "middle" | "end" | undefined;
  readonly spacing?: number | undefined;
  readonly baseline?: "middle" | "central" | undefined;
}): string {
  const weight = input.weight === undefined ? "" : ` font-weight="${input.weight}"`;
  const anchor = input.anchor === undefined ? "" : ` text-anchor="${input.anchor}"`;
  const spacing = input.spacing === undefined ? "" : ` letter-spacing="${input.spacing}"`;
  const baseline = input.baseline === undefined ? "" : ` dominant-baseline="${input.baseline}"`;
  return `<text x="${input.x}" y="${input.y}" font-size="${input.size}" fill="${input.fill}"${weight}${anchor}${spacing}${baseline}>${input.content}</text>`;
}

function statCard(input: {
  readonly x: number;
  readonly y: number;
  readonly label: string;
  readonly value: string;
  readonly subtext: string;
  readonly valueFill?: string | undefined;
}): string {
  const valueFill = input.valueFill ?? COLOR_TEXT;
  return [
    `<rect x="${input.x}" y="${input.y}" width="256" height="98" rx="16" fill="${COLOR_PANEL_ALT}" stroke="${COLOR_BORDER}" stroke-width="1"/>`,
    textElement({
      x: input.x + 20,
      y: input.y + 26,
      size: 11,
      fill: COLOR_DIM,
      content: escapeXml(input.label),
      weight: 600,
      spacing: 1.1,
    }),
    textElement({
      x: input.x + 20,
      y: input.y + 62,
      size: 25,
      fill: valueFill,
      content: input.value,
      weight: 700,
    }),
    textElement({
      x: input.x + 20,
      y: input.y + 82,
      size: 11,
      fill: COLOR_DIM,
      content: input.subtext,
    }),
  ].join("\n    ");
}

function clampNumber(value: number, min: number, max: number): number {
  return Math.min(Math.max(value, min), max);
}

function sanitizeEquityCurve(
  points: ReadonlyArray<ReportEquityCurvePoint> | undefined,
): ReadonlyArray<ReportEquityCurvePoint> {
  if (points === undefined) return [];
  const valid = points.filter(
    (point) =>
      Number.isFinite(point.closedAt) &&
      Number.isFinite(point.cumulativeNetPnlUsd) &&
      Number.isFinite(point.deltaPnlUsd),
  );
  if (valid.length <= CHART_MAX_POINTS) return valid;
  const stride = (valid.length - 1) / (CHART_MAX_POINTS - 1);
  const sampled: ReportEquityCurvePoint[] = [];
  const seen = new Set<number>();
  for (let index = 0; index < CHART_MAX_POINTS; index += 1) {
    const sourceIndex = Math.round(index * stride);
    if (seen.has(sourceIndex)) continue;
    seen.add(sourceIndex);
    sampled.push(valid[sourceIndex]!);
  }
  return sampled;
}

function milestoneIndices(points: ReadonlyArray<ReportEquityCurvePoint>): ReadonlyArray<{
  readonly index: number;
  readonly kind: "win" | "loss";
}> {
  if (points.length === 0) return [];
  let winIndex = -1;
  let winDelta = 0;
  let lossIndex = -1;
  let lossDelta = 0;
  for (let index = 0; index < points.length; index += 1) {
    const delta = points[index]!.deltaPnlUsd;
    if (delta > winDelta) {
      winDelta = delta;
      winIndex = index;
    }
    if (delta < lossDelta) {
      lossDelta = delta;
      lossIndex = index;
    }
  }
  const milestones: Array<{ index: number; kind: "win" | "loss" }> = [];
  if (winIndex >= 0) milestones.push({ index: winIndex, kind: "win" });
  if (lossIndex >= 0 && lossIndex !== winIndex) {
    milestones.push({ index: lossIndex, kind: "loss" });
  }
  return milestones;
}

function symbolInitial(symbol: string): string {
  const cleaned = redactSensitiveText(symbol);
  for (const character of cleaned) {
    if (/[A-Za-z0-9]/.test(character)) return character.toUpperCase();
  }
  return "?";
}

function renderEquityChart(points: ReadonlyArray<ReportEquityCurvePoint>): string {
  const title = textElement({
    x: 88,
    y: 666,
    size: 12,
    fill: COLOR_DIM,
    content: "Cumulative Equity Staircase",
    weight: 600,
    spacing: 1.2,
  });
  const subtitle = textElement({
    x: 1112,
    y: 666,
    size: 11,
    fill: COLOR_FAINT,
    content: "Realized PnL by closed trade",
    anchor: "end",
  });
  if (points.length === 0) {
    return [
      title,
      subtitle,
      textElement({
        x: 600,
        y: 760,
        size: 13,
        fill: COLOR_DIM,
        content: "No closed trades yet",
        anchor: "middle",
      }),
    ].join("\n    ");
  }

  const values = points.map((point) => point.cumulativeNetPnlUsd);
  let minValue = Math.min(0, ...values);
  let maxValue = Math.max(0, ...values);
  if (maxValue - minValue < 0.01) {
    maxValue += 0.5;
    minValue -= 0.5;
  } else {
    const pad = (maxValue - minValue) * 0.08;
    minValue -= pad;
    maxValue += pad;
  }
  const range = maxValue - minValue;
  const xAt = (index: number): number =>
    points.length === 1
      ? (CHART_X0 + CHART_X1) / 2
      : CHART_X0 + (index / (points.length - 1)) * (CHART_X1 - CHART_X0);
  const yAt = (value: number): number =>
    CHART_Y_BOTTOM - ((value - minValue) / range) * (CHART_Y_BOTTOM - CHART_Y_TOP);
  const baselineY = yAt(0);
  const firstX = xAt(0);
  const firstY = yAt(points[0]!.cumulativeNetPnlUsd);
  let stepPath = `M ${firstX.toFixed(1)} ${baselineY.toFixed(1)} L ${firstX.toFixed(1)} ${firstY.toFixed(1)}`;
  let previousY = firstY;
  for (let index = 1; index < points.length; index += 1) {
    const x = xAt(index);
    const y = yAt(points[index]!.cumulativeNetPnlUsd);
    stepPath += ` L ${x.toFixed(1)} ${previousY.toFixed(1)} L ${x.toFixed(1)} ${y.toFixed(1)}`;
    previousY = y;
  }
  const lastX = xAt(points.length - 1);
  const areaPath = `${stepPath} L ${lastX.toFixed(1)} ${baselineY.toFixed(1)} Z`;
  const finalCumulative = points[points.length - 1]!.cumulativeNetPnlUsd;
  const strokeColor = finalCumulative >= 0 ? COLOR_POSITIVE : COLOR_NEGATIVE;

  const parts: string[] = [
    title,
    subtitle,
    `<line x1="${CHART_X0}" y1="${CHART_Y_TOP}" x2="${CHART_X1}" y2="${CHART_Y_TOP}" stroke="${COLOR_BORDER}" stroke-width="1"/>`,
    `<line x1="${CHART_X0}" y1="${CHART_Y_BOTTOM}" x2="${CHART_X1}" y2="${CHART_Y_BOTTOM}" stroke="${COLOR_BORDER}" stroke-width="1"/>`,
    `<line x1="${CHART_X0}" y1="${baselineY.toFixed(1)}" x2="${CHART_X1}" y2="${baselineY.toFixed(1)}" stroke="${COLOR_FAINT}" stroke-width="1" stroke-dasharray="4 4"/>`,
    `<path d="${areaPath}" fill="url(#prism-equity-fill)" stroke="none"/>`,
    `<path d="${stepPath}" fill="none" stroke="${strokeColor}" stroke-width="2.5" stroke-linejoin="round" stroke-linecap="round"/>`,
  ];

  for (const milestone of milestoneIndices(points)) {
    const point = points[milestone.index]!;
    const rawX = xAt(milestone.index);
    const rawY = yAt(point.cumulativeNetPnlUsd);
    const badgeX = clampNumber(rawX, CHART_X0 + 14, CHART_X1 - 14);
    const preferredY = rawY - 22;
    const badgeY =
      preferredY >= CHART_Y_TOP + 14
        ? preferredY
        : clampNumber(rawY + 22, CHART_Y_TOP + 14, CHART_Y_BOTTOM - 14);
    const color = milestone.kind === "win" ? COLOR_POSITIVE : COLOR_NEGATIVE;
    const initial = escapeXml(symbolInitial(point.symbol));
    parts.push(
      `<line x1="${rawX.toFixed(1)}" y1="${rawY.toFixed(1)}" x2="${badgeX.toFixed(1)}" y2="${badgeY.toFixed(1)}" stroke="${color}" stroke-width="1" opacity="0.55"/>`,
      `<circle cx="${badgeX.toFixed(1)}" cy="${badgeY.toFixed(1)}" r="11" fill="${color}" stroke="${COLOR_PANEL_DEEP}" stroke-width="2"/>`,
      textElement({
        x: Number(badgeX.toFixed(1)),
        y: Number((badgeY + 4).toFixed(1)),
        size: 11,
        fill: "#081018",
        content: initial,
        weight: 800,
        anchor: "middle",
      }),
    );
  }

  parts.push(
    textElement({
      x: CHART_X0,
      y: 842,
      size: 10,
      fill: COLOR_DIM,
      content: escapeXml(`low ${formatUsd(minValue)}`),
    }),
    textElement({
      x: CHART_X1,
      y: 842,
      size: 10,
      fill: COLOR_DIM,
      content: escapeXml(`high ${formatUsd(maxValue)} · latest ${formatUsd(finalCumulative)}`),
      anchor: "end",
    }),
  );
  return parts.join("\n    ");
}

function winRateArcPath(winRatePct: number | null): string | null {
  if (winRatePct === null || !Number.isFinite(winRatePct)) return null;
  const fraction = clampNumber(winRatePct / 100, 0, 1);
  if (fraction <= 0) return null;
  const cx = 842;
  const cy = 272;
  const radius = 48;
  const angle = Math.PI - fraction * Math.PI;
  const endX = cx + radius * Math.cos(angle);
  const endY = cy - radius * Math.sin(angle);
  return `M ${(cx - radius).toFixed(1)} ${cy} A ${radius} ${radius} 0 0 1 ${endX.toFixed(1)} ${endY.toFixed(1)}`;
}

function resolveTopLane(topLane: string | null): string {
  const text = redactSensitiveText(topLane ?? "n/a");
  return escapeXml(text.length > 0 ? text : "n/a");
}

function resolvePricedSubtext(performance: ReportAnalytics["performance"]): string {
  return performance.unpricedTrades > 0
    ? `${formatCount(performance.pricedTrades)} priced · ${formatCount(performance.unpricedTrades)} unpriced`
    : `${formatCount(performance.pricedTrades)} priced`;
}

function resolveEquityAccent(points: ReadonlyArray<ReportEquityCurvePoint>): string {
  const finalCumulative = points.length > 0 ? points[points.length - 1]!.cumulativeNetPnlUsd : null;
  return finalCumulative !== null && finalCumulative < 0 ? COLOR_NEGATIVE : COLOR_POSITIVE;
}

function resolveWinArcElements(winArc: string | null): ReadonlyArray<string> {
  if (winArc === null) return [];
  return [
    `    <path d="${winArc}" fill="none" stroke="${COLOR_ACCENT}" stroke-width="10" stroke-linecap="round"/>`,
  ];
}

function resolveBestWinUsd(performance: ReportAnalytics["performance"]): number | null {
  const reported = performance.bestWinUsd;
  if (reported !== null && reported !== undefined && Number.isFinite(reported)) return reported;
  let best: number | null = null;
  for (const point of performance.equityCurve ?? []) {
    if (!Number.isFinite(point.deltaPnlUsd) || point.deltaPnlUsd <= 0) continue;
    if (best === null || point.deltaPnlUsd > best) best = point.deltaPnlUsd;
  }
  return best;
}

function resolveBestWinFill(value: number | null): string {
  return value != null && value > 0 ? COLOR_POSITIVE : COLOR_TEXT;
}

function resolveStreakFill(value: number | null | undefined): string {
  return value != null && value > 0 ? COLOR_POSITIVE : COLOR_TEXT;
}

function resolveRetentionFill(value: number | null | undefined): string {
  return value != null && value < 0 ? COLOR_NEGATIVE : COLOR_TEXT;
}

export function renderPnlCardSvg(report: ReportAnalytics, options: PnlCardOptions = {}): string {
  const performance = report.performance;
  const periodLabel = resolvePeriodLabel(options);
  const generatedAt = resolveGeneratedAt(report, options);
  const usdPct = formatPct(performance.netRealizedPnlPct);
  const solPct = formatPct(performance.netRealizedPnlSolPct);
  const netColor = pnlColor(performance.netRealizedPnlUsd);
  const solColor = pnlColor(performance.netRealizedPnlSolPct);
  const feesColor = positiveColor(performance.claimedFeesUsd);
  const rewardsColor = positiveColor(performance.claimedRewardsUsd);
  const ilColor = pnlColor(performance.netIlAdjustedPnlUsd);
  const topLane = resolveTopLane(performance.topLane);
  const topBinStep = formatBinStep(performance.topBinStep);
  const pricedSubtext = resolvePricedSubtext(performance);
  const winSubtext = `${formatCount(performance.wins)} won / ${formatCount(performance.losses)} lost`;
  const profitFactor = formatProfitFactor(
    performance.grossProfitUsd,
    performance.grossLossUsd,
    performance.profitFactor,
  );
  const bestWinUsd = resolveBestWinUsd(performance);
  const maxWinStreak = performance.maxWinStreak;
  const currentWinStreak = performance.currentWinStreak;
  const avgHold = formatAvgHold(performance.avgHoldHours);
  const feeRetention = formatRetentionPct(performance.unclampedFeeRetentionPct);
  const winRatePct = performance.winRatePct;
  const winRateText = formatWinRate(winRatePct);
  const winArc = winRateArcPath(winRatePct);
  const equityPoints = sanitizeEquityCurve(performance.equityCurve);
  const equityColor = resolveEquityAccent(equityPoints);

  const parts: string[] = [
    `<svg xmlns="http://www.w3.org/2000/svg" width="${CARD_WIDTH}" height="${CARD_HEIGHT}" viewBox="0 0 ${CARD_WIDTH} ${CARD_HEIGHT}" role="img" aria-label="Prism PnL card" font-family="ui-sans-serif, system-ui, -apple-system, Segoe UI, sans-serif">`,
    `  <title>${escapeXml(`Prism PnL Card — ${periodLabel}`)}</title>`,
    `  <defs>
    <linearGradient id="prism-bg" x1="0" y1="0" x2="1" y2="1">
      <stop offset="0" stop-color="${COLOR_BG_START}"/>
      <stop offset="1" stop-color="${COLOR_BG_END}"/>
    </linearGradient>
    <linearGradient id="prism-equity-fill" x1="0" y1="0" x2="0" y2="1">
      <stop offset="0" stop-color="${equityColor}" stop-opacity="0.32"/>
      <stop offset="1" stop-color="${equityColor}" stop-opacity="0.02"/>
    </linearGradient>
  </defs>`,
    `  <rect width="${CARD_WIDTH}" height="${CARD_HEIGHT}" fill="url(#prism-bg)"/>`,
    `  <rect x="24" y="24" width="1152" height="852" rx="28" fill="${COLOR_PANEL}" stroke="${COLOR_BORDER}" stroke-width="1.5"/>`,
    `  <g>`,
    `    ${textElement({ x: 64, y: 74, size: 22, fill: COLOR_TEXT, content: "PRISM", weight: 800, spacing: 4 })}`,
    `    <rect x="64" y="88" width="40" height="3" rx="1.5" fill="${COLOR_ACCENT}"/>`,
    `    ${textElement({ x: 64, y: 122, size: 20, fill: COLOR_MUTED, content: escapeXml(periodLabel), weight: 500 })}`,
    `    ${textElement({ x: 1136, y: 74, size: 14, fill: COLOR_DIM, content: escapeXml(`Generated ${generatedAt}`), anchor: "end" })}`,
    `  </g>`,
    `  <g>`,
    `    <rect x="64" y="148" width="664" height="172" rx="20" fill="${COLOR_PANEL_DEEP}" stroke="${COLOR_BORDER}" stroke-width="1"/>`,
    `    ${textElement({ x: 88, y: 178, size: 12, fill: COLOR_DIM, content: "Net Realized PnL · USD", weight: 600, spacing: 1.2 })}`,
    `    ${textElement({ x: 88, y: 240, size: 54, fill: netColor, content: escapeXml(usdPct), weight: 800 })}`,
    `    ${textElement({ x: 88, y: 276, size: 24, fill: COLOR_NEUTRAL, content: escapeXml(formatUsd(performance.netRealizedPnlUsd)), weight: 600 })}`,
    `    <line x1="410" y1="168" x2="410" y2="300" stroke="${COLOR_BORDER}" stroke-width="1"/>`,
    `    ${textElement({ x: 440, y: 178, size: 12, fill: COLOR_DIM, content: "Net Realized PnL · SOL", weight: 600, spacing: 1.2 })}`,
    `    ${textElement({ x: 440, y: 240, size: 54, fill: solColor, content: escapeXml(solPct), weight: 800 })}`,
    `    ${textElement({ x: 440, y: 276, size: 24, fill: COLOR_NEUTRAL, content: escapeXml(formatSol(performance.netRealizedPnlSol)), weight: 600 })}`,
    `  </g>`,
    `  <g>`,
    `    <rect x="752" y="148" width="384" height="172" rx="20" fill="${COLOR_PANEL_ALT}" stroke="${COLOR_BORDER}" stroke-width="1"/>`,
    `    ${textElement({ x: 776, y: 178, size: 12, fill: COLOR_DIM, content: "Win Rate", weight: 600, spacing: 1.2 })}`,
    `    <path d="M 794 272 A 48 48 0 0 1 890 272" fill="none" stroke="${COLOR_BORDER}" stroke-width="10" stroke-linecap="round"/>`,
    ...resolveWinArcElements(winArc),
    `    ${textElement({ x: 842, y: 254, size: 27, fill: COLOR_TEXT, content: escapeXml(winRateText), weight: 800, anchor: "middle" })}`,
    `    ${textElement({ x: 842, y: 294, size: 11, fill: COLOR_MUTED, content: escapeXml(winSubtext), anchor: "middle" })}`,
    `    ${textElement({ x: 948, y: 188, size: 11, fill: COLOR_DIM, content: "Profit Factor", weight: 600, spacing: 1.1 })}`,
    `    ${textElement({ x: 948, y: 218, size: 24, fill: COLOR_TEXT, content: escapeXml(profitFactor), weight: 700 })}`,
    `    ${textElement({ x: 948, y: 250, size: 10, fill: COLOR_FAINT, content: escapeXml(formatGrossSubtext(performance.grossProfitUsd, performance.grossLossUsd)) })}`,
    `    ${textElement({ x: 948, y: 278, size: 10, fill: COLOR_FAINT, content: escapeXml(`Current streak ${formatStreak(currentWinStreak)}`) })}`,
    `  </g>`,
    `  <g>`,
    statCard({
      x: 64,
      y: 338,
      label: "Closed Trades",
      value: escapeXml(formatCount(performance.closedTrades)),
      subtext: escapeXml(pricedSubtext),
    }),
    statCard({
      x: 336,
      y: 338,
      label: "Best Win",
      value: escapeXml(formatUsd(bestWinUsd)),
      subtext: "largest single trade",
      valueFill: resolveBestWinFill(bestWinUsd),
    }),
    statCard({
      x: 608,
      y: 338,
      label: "Max Win Streak",
      value: escapeXml(formatCount(maxWinStreak)),
      subtext: escapeXml(formatStreak(maxWinStreak)),
      valueFill: resolveStreakFill(maxWinStreak),
    }),
    statCard({
      x: 880,
      y: 338,
      label: "Avg Hold",
      value: escapeXml(avgHold),
      subtext: "mean time in market",
    }),
    `  </g>`,
    `  <g>`,
    statCard({
      x: 64,
      y: 452,
      label: "Claimed Fees",
      value: escapeXml(formatUsd(performance.claimedFeesUsd)),
      subtext: "gross claimed fees",
      valueFill: feesColor,
    }),
    statCard({
      x: 336,
      y: 452,
      label: "Fee Retention",
      value: escapeXml(feeRetention),
      subtext: "net / fees",
      valueFill: resolveRetentionFill(performance.unclampedFeeRetentionPct),
    }),
    statCard({
      x: 608,
      y: 452,
      label: "Volume (Deployed USD)",
      value: escapeXml(formatUsdUnsigned(performance.totalDepositedUsd)),
      subtext: `${formatCount(performance.closedTrades)} positions`,
    }),
    statCard({
      x: 880,
      y: 452,
      label: "Top Lane / Bin Step",
      value: topLane,
      subtext: escapeXml(`binStep ${topBinStep}`),
      valueFill: COLOR_TEXT,
    }),
    `  </g>`,
    `  <g>`,
    `    <rect x="64" y="566" width="1072" height="58" rx="16" fill="${COLOR_PANEL_DEEP}" stroke="${COLOR_BORDER}" stroke-width="1"/>`,
    `    ${textElement({ x: 88, y: 588, size: 11, fill: COLOR_DIM, content: "Net IL-Adjusted PnL (ex-fees)", weight: 600 })}`,
    `    ${textElement({ x: 88, y: 612, size: 20, fill: ilColor, content: escapeXml(formatUsd(performance.netIlAdjustedPnlUsd)), weight: 700 })}`,
    `    ${textElement({ x: 444, y: 588, size: 11, fill: COLOR_DIM, content: "Claimed Rewards", weight: 600 })}`,
    `    ${textElement({ x: 444, y: 612, size: 20, fill: rewardsColor, content: escapeXml(formatUsd(performance.claimedRewardsUsd)), weight: 700 })}`,
    `    ${textElement({ x: 800, y: 588, size: 11, fill: COLOR_DIM, content: "Max Win Streak", weight: 600 })}`,
    `    ${textElement({ x: 800, y: 612, size: 20, fill: COLOR_TEXT, content: escapeXml(formatStreak(maxWinStreak)), weight: 700 })}`,
    `  </g>`,
    `  <g>`,
    `    <rect x="64" y="638" width="1072" height="214" rx="20" fill="${COLOR_PANEL_DEEP}" stroke="${COLOR_BORDER}" stroke-width="1"/>`,
    `    ${renderEquityChart(equityPoints)}`,
    `  </g>`,
    `  <g>`,
    `    ${textElement({ x: 64, y: 878, size: 11, fill: COLOR_FAINT, content: "Privacy-safe summary — no wallet addresses, pubkeys, keys, RPC URLs, or local paths." })}`,
    `  </g>`,
    `</svg>`,
  ];
  return parts.join("\n");
}

// ─── Calendar card ──────────────────────────────────────────────────────────

const CALENDAR_CARD_SIZE = 1080;
const CALENDAR_MAX_DAYS = 35;
const DAY_MS = 86_400_000;
const WEEKDAY_LABELS = ["MON", "TUE", "WED", "THU", "FRI", "SAT", "SUN"] as const;
const CALENDAR_TILE_POSITIVE_BG = "#0f2a20";
const CALENDAR_TILE_NEGATIVE_BG = "#2d1418";
const CALENDAR_TILE_NEUTRAL_BG = "#101a28";
const CALENDAR_TILE_POSITIVE_BORDER = "#1f6f4a";
const CALENDAR_TILE_NEGATIVE_BORDER = "#7f2b33";

export interface PnlCalendarDay {
  /** UTC day key, `YYYY-MM-DD`. */
  readonly date: string;
  /** Net realized USD for the day; `null` when no priced close landed there. */
  readonly netPnlUsd: number | null;
  /** Net realized SOL for the day; `null` when any priced close lacks SOL. */
  readonly netPnlSol: number | null;
  readonly trades: number;
  readonly wins: number;
  readonly losses: number;
  readonly unpricedTrades: number;
}

export interface PnlCalendarCardOptions {
  readonly periodLabel?: string | undefined;
  readonly generatedAtMs?: number | undefined;
  /** Window used for the default period label when `days` is empty. */
  readonly windowDays?: number | undefined;
}

interface MutableCalendarBucket {
  netPnlUsd: number | null;
  netPnlSol: number | null;
  solKnown: boolean;
  trades: number;
  wins: number;
  losses: number;
  unpricedTrades: number;
}

function finiteTimestamp(value: number | null | undefined): number | null {
  return value != null && Number.isFinite(value) && Math.abs(value) <= 8.64e15 ? value : null;
}

function firstFiniteTimestamp(
  first: number | null | undefined,
  second: number | null | undefined,
): number | null {
  return finiteTimestamp(first) ?? finiteTimestamp(second);
}

function resolveCalendarWindowDays(value: number | undefined): number {
  if (value === undefined || !Number.isFinite(value)) return 30;
  return Math.min(CALENDAR_MAX_DAYS, Math.max(1, Math.trunc(value)));
}

function startOfUtcDay(timestamp: number): number {
  return Math.floor(timestamp / DAY_MS) * DAY_MS;
}

function utcDayKey(timestamp: number): string {
  return new Date(timestamp).toISOString().slice(0, 10);
}

function parseUtcDayKey(value: string): number | null {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return null;
  const timestamp = Date.parse(`${value}T00:00:00.000Z`);
  if (!Number.isFinite(timestamp)) return null;
  return utcDayKey(timestamp) === value ? timestamp : null;
}

function initializeCalendarBuckets(
  days: number,
  windowStart: number,
): Map<string, MutableCalendarBucket> {
  const buckets = new Map<string, MutableCalendarBucket>();
  for (let index = 0; index < days; index += 1) {
    buckets.set(utcDayKey(windowStart + index * DAY_MS), {
      netPnlUsd: null,
      netPnlSol: null,
      solKnown: true,
      trades: 0,
      wins: 0,
      losses: 0,
      unpricedTrades: 0,
    });
  }
  return buckets;
}

function applyPricedCloseToBucket(
  bucket: MutableCalendarBucket,
  pnlUsd: number,
  sol: number | null | undefined,
): void {
  bucket.netPnlUsd = (bucket.netPnlUsd ?? 0) + pnlUsd;
  if (sol != null && Number.isFinite(sol)) {
    bucket.netPnlSol = (bucket.netPnlSol ?? 0) + sol;
  } else {
    bucket.solKnown = false;
  }
  bucket.trades += 1;
  if (pnlUsd > 0) bucket.wins += 1;
  else if (pnlUsd < 0) bucket.losses += 1;
}

function calendarDayFromBucket(date: string, bucket: MutableCalendarBucket): PnlCalendarDay {
  return {
    date,
    netPnlUsd: bucket.netPnlUsd,
    netPnlSol: bucket.solKnown ? bucket.netPnlSol : null,
    trades: bucket.trades,
    wins: bucket.wins,
    losses: bucket.losses,
    unpricedTrades: bucket.unpricedTrades,
  };
}

/**
 * Bucket closed positions into UTC days. Only priced closes
 * (`realizedPnlUsd !== null`) contribute PnL and trade counters; unpriced
 * closes are counted separately so a missing price can never read as a flat
 * zero. A day whose priced closes do not all carry SOL leaves `netPnlSol`
 * null rather than understating it.
 */
export function aggregateDailyCalendarDays(
  closedPositions: ReadonlyArray<PositionRecord>,
  nowMs: number,
  windowDays: number,
): PnlCalendarDay[] {
  const safeNow = finiteTimestamp(nowMs) ?? Date.now();
  const days = resolveCalendarWindowDays(windowDays);
  const windowStart = startOfUtcDay(safeNow) - (days - 1) * DAY_MS;
  const buckets = initializeCalendarBuckets(days, windowStart);

  for (const position of closedPositions) {
    const closedAt = firstFiniteTimestamp(position.closedAt, position.paperExitedAt);
    if (closedAt === null || closedAt < windowStart || closedAt > safeNow) continue;
    const bucket = buckets.get(utcDayKey(closedAt));
    if (bucket === undefined) continue;
    const pnl = position.realizedPnlUsd;
    if (pnl === null || !Number.isFinite(pnl)) {
      bucket.unpricedTrades += 1;
      continue;
    }
    applyPricedCloseToBucket(bucket, pnl, position.realizedPnlSol);
  }

  const result: PnlCalendarDay[] = [];
  for (const [date, bucket] of buckets) result.push(calendarDayFromBucket(date, bucket));
  return result.sort((left, right) => left.date.localeCompare(right.date));
}

interface NormalizedCalendarDay extends PnlCalendarDay {
  readonly dayNumber: number;
  readonly weekday: number;
}

function normalizeCalendarDays(days: ReadonlyArray<PnlCalendarDay>): NormalizedCalendarDay[] {
  const seen = new Set<string>();
  const normalized: NormalizedCalendarDay[] = [];
  const sorted = [...days].sort((left, right) => left.date.localeCompare(right.date));
  for (const day of sorted.slice(-CALENDAR_MAX_DAYS)) {
    const timestamp = parseUtcDayKey(day.date);
    if (timestamp === null || seen.has(day.date)) continue;
    seen.add(day.date);
    const date = new Date(timestamp);
    normalized.push({
      date: day.date,
      netPnlUsd: finiteOrNullNumber(day.netPnlUsd),
      netPnlSol: finiteOrNullNumber(day.netPnlSol),
      trades: finiteCount(day.trades),
      wins: finiteCount(day.wins),
      losses: finiteCount(day.losses),
      unpricedTrades: finiteCount(day.unpricedTrades),
      dayNumber: date.getUTCDate(),
      weekday: (date.getUTCDay() + 6) % 7,
    });
  }
  return normalized.sort((left, right) => left.date.localeCompare(right.date));
}

function finiteOrNullNumber(value: number | null | undefined): number | null {
  return value != null && Number.isFinite(value) ? value : null;
}

function finiteCount(value: number | null | undefined): number {
  return value != null && Number.isFinite(value) ? Math.max(0, Math.trunc(value)) : 0;
}

function formatGeneratedAt(timestamp: number | undefined): string {
  const resolved = finiteTimestamp(timestamp);
  return resolved === null ? "unknown" : new Date(resolved).toISOString();
}

interface CalendarTilePalette {
  readonly background: string;
  readonly border: string;
  readonly text: string;
}

function calendarTileColors(netPnlUsd: number | null): CalendarTilePalette {
  if (netPnlUsd === null || netPnlUsd === 0) {
    return {
      background: CALENDAR_TILE_NEUTRAL_BG,
      border: COLOR_BORDER,
      text: COLOR_NEUTRAL,
    };
  }
  if (netPnlUsd > 0) {
    return {
      background: CALENDAR_TILE_POSITIVE_BG,
      border: CALENDAR_TILE_POSITIVE_BORDER,
      text: COLOR_POSITIVE,
    };
  }
  return {
    background: CALENDAR_TILE_NEGATIVE_BG,
    border: CALENDAR_TILE_NEGATIVE_BORDER,
    text: COLOR_NEGATIVE,
  };
}

function calendarPnlFontSize(value: string): number {
  return value.length <= 10 ? 15 : value.length <= 13 ? 13 : 11;
}

function resolveCalendarPeriodLabel(
  normalized: ReadonlyArray<NormalizedCalendarDay>,
  options: PnlCalendarCardOptions,
): string {
  const fallbackDays =
    normalized.length > 0 ? normalized.length : resolveCalendarWindowDays(options.windowDays);
  const fallback =
    normalized.length > 0 ? `Last ${fallbackDays} days (UTC)` : "No closed trades (UTC)";
  const redacted = redactSensitiveText(options.periodLabel ?? fallback);
  return redacted.length > 0 ? redacted : "UTC calendar";
}

interface CalendarTotals {
  readonly totalUsd: number | null;
  readonly totalSol: number | null;
  readonly greenDays: number;
  readonly redDays: number;
  readonly neutralDays: number;
  readonly winRatePct: number | null;
  readonly trades: number;
  readonly unpricedTrades: number;
  readonly wins: number;
  readonly losses: number;
}

interface CalendarTotalsAccumulator {
  totalUsd: number | null;
  totalSol: number | null;
  solComplete: boolean;
  greenDays: number;
  redDays: number;
  neutralDays: number;
  trades: number;
  unpricedTrades: number;
  wins: number;
  losses: number;
}

function accumulateCalendarDay(
  accumulator: CalendarTotalsAccumulator,
  day: NormalizedCalendarDay,
): void {
  if (day.netPnlUsd === null) {
    accumulator.neutralDays += 1;
  } else {
    accumulator.totalUsd = (accumulator.totalUsd ?? 0) + day.netPnlUsd;
    if (day.netPnlUsd > 0) accumulator.greenDays += 1;
    else if (day.netPnlUsd < 0) accumulator.redDays += 1;
    else accumulator.neutralDays += 1;
  }
  if (day.trades > 0) {
    if (day.netPnlSol === null) accumulator.solComplete = false;
    else accumulator.totalSol = (accumulator.totalSol ?? 0) + day.netPnlSol;
  }
  accumulator.trades += day.trades;
  accumulator.unpricedTrades += day.unpricedTrades;
  accumulator.wins += day.wins;
  accumulator.losses += day.losses;
}

function computeCalendarTotals(days: ReadonlyArray<NormalizedCalendarDay>): CalendarTotals {
  const accumulator: CalendarTotalsAccumulator = {
    totalUsd: null,
    totalSol: null,
    solComplete: true,
    greenDays: 0,
    redDays: 0,
    neutralDays: 0,
    trades: 0,
    unpricedTrades: 0,
    wins: 0,
    losses: 0,
  };
  for (const day of days) accumulateCalendarDay(accumulator, day);
  const decidedDays = accumulator.greenDays + accumulator.redDays;
  return {
    totalUsd: accumulator.totalUsd,
    totalSol: accumulator.solComplete ? accumulator.totalSol : null,
    greenDays: accumulator.greenDays,
    redDays: accumulator.redDays,
    neutralDays: accumulator.neutralDays,
    winRatePct: decidedDays > 0 ? (accumulator.greenDays / decidedDays) * 100 : null,
    trades: accumulator.trades,
    unpricedTrades: accumulator.unpricedTrades,
    wins: accumulator.wins,
    losses: accumulator.losses,
  };
}

function metricCard(input: {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
  readonly label: string;
  readonly value: string;
  readonly subtext: string;
  readonly valueFill?: string | undefined;
  readonly labelSize?: number | undefined;
  readonly valueSize?: number | undefined;
  readonly subtextSize?: number | undefined;
}): string {
  const labelSize = input.labelSize ?? 11;
  const valueSize = input.valueSize ?? 25;
  const subtextSize = input.subtextSize ?? 11;
  return [
    `<rect x="${input.x}" y="${input.y}" width="${input.width}" height="${input.height}" rx="14" fill="${COLOR_PANEL_ALT}" stroke="${COLOR_BORDER}" stroke-width="1"/>`,
    textElement({
      x: input.x + 16,
      y: input.y + labelSize + 13,
      size: labelSize,
      fill: COLOR_DIM,
      content: escapeXml(input.label),
      weight: 600,
      spacing: 1,
    }),
    textElement({
      x: input.x + 16,
      y: input.y + input.height * 0.58,
      size: valueSize,
      fill: input.valueFill ?? COLOR_TEXT,
      content: escapeXml(input.value),
      weight: 700,
    }),
    textElement({
      x: input.x + 16,
      y: input.y + input.height - 12,
      size: subtextSize,
      fill: COLOR_DIM,
      content: escapeXml(input.subtext),
    }),
  ].join("\n    ");
}

function calendarTile(
  day: NormalizedCalendarDay,
  input: {
    readonly x: number;
    readonly y: number;
    readonly width: number;
    readonly height: number;
  },
): string {
  const colors = calendarTileColors(day.netPnlUsd);
  const pnlText = formatUsd(day.netPnlUsd);
  const hasPnl = day.netPnlUsd !== null;
  const tradeText =
    day.trades > 0
      ? `${day.trades} ${day.trades === 1 ? "trade" : "trades"}`
      : day.unpricedTrades > 0
        ? `${day.unpricedTrades} unpriced`
        : "no trades";
  const title = `${day.date}: ${hasPnl ? pnlText : "no priced PnL"} · ${tradeText}`;
  const parts: string[] = [
    `<g>`,
    `  <title>${escapeXml(title)}</title>`,
    `  <rect x="${input.x.toFixed(1)}" y="${input.y.toFixed(1)}" width="${input.width.toFixed(1)}" height="${input.height.toFixed(1)}" rx="10" fill="${colors.background}" stroke="${colors.border}" stroke-width="1"/>`,
    textElement({
      x: input.x + 10,
      y: input.y + 18,
      size: 11,
      fill: COLOR_MUTED,
      content: escapeXml(String(day.dayNumber)),
      weight: 600,
    }),
    textElement({
      x: input.x + 10,
      y: input.y + 44,
      size: hasPnl ? calendarPnlFontSize(pnlText) : 12,
      fill: hasPnl ? colors.text : COLOR_DIM,
      content: escapeXml(hasPnl ? pnlText : day.trades === 0 ? "—" : "n/a"),
      weight: 700,
    }),
  ];
  if (day.netPnlSol !== null) {
    parts.push(
      textElement({
        x: input.x + 10,
        y: input.y + 61,
        size: 9.5,
        fill: COLOR_DIM,
        content: escapeXml(formatSol(day.netPnlSol)),
      }),
    );
  }
  parts.push(
    textElement({
      x: input.x + 10,
      y: input.y + input.height - 9,
      size: 9.5,
      fill: COLOR_FAINT,
      content: escapeXml(tradeText),
    }),
    `</g>`,
  );
  return parts.join("\n    ");
}

/**
 * Square 1080×1080 UTC daily PnL calendar. Same privacy contract as
 * `renderPnlCardSvg`: XML-escaped, address/URL/path-scrubbed, no scripts,
 * external hrefs, images, or embedded resources.
 */
export function renderPnlCalendarCardSvg(
  days: ReadonlyArray<PnlCalendarDay>,
  options: PnlCalendarCardOptions = {},
): string {
  const normalized = normalizeCalendarDays(days);
  const periodLabel = resolveCalendarPeriodLabel(normalized, options);
  const generatedAt = formatGeneratedAt(options.generatedAtMs);
  const totals = computeCalendarTotals(normalized);
  const firstWeekday = normalized.length > 0 ? normalized[0]!.weekday : 0;
  const rowCount = Math.max(1, Math.ceil((firstWeekday + normalized.length) / 7));
  const gridLeft = 72;
  const gridRight = 1008;
  const gridTop = 386;
  const gridBottom = 940;
  const cellGap = 8;
  const gridWidth = gridRight - gridLeft;
  const cellWidth = (gridWidth - cellGap * 6) / 7;
  const cellHeight = Math.min(112, (gridBottom - gridTop - cellGap * (rowCount - 1)) / rowCount);
  const totalUsdText = formatUsd(totals.totalUsd);
  const totalSolText = totals.totalSol === null ? "SOL n/a" : formatSol(totals.totalSol);
  const dayCountText = `${totals.greenDays} / ${totals.redDays}`;
  const winRateText = formatWinRate(totals.winRatePct);
  const tradeSubtext =
    totals.unpricedTrades > 0
      ? `${formatCount(totals.trades)} priced · ${formatCount(totals.unpricedTrades)} unpriced`
      : `${formatCount(totals.trades)} priced`;

  const parts: string[] = [
    `<svg xmlns="http://www.w3.org/2000/svg" width="${CALENDAR_CARD_SIZE}" height="${CALENDAR_CARD_SIZE}" viewBox="0 0 ${CALENDAR_CARD_SIZE} ${CALENDAR_CARD_SIZE}" role="img" aria-label="Prism PnL calendar card" font-family="ui-sans-serif, system-ui, -apple-system, Segoe UI, sans-serif">`,
    `  <title>${escapeXml(`Prism PnL Calendar — ${periodLabel}`)}</title>`,
    `  <defs>
    <linearGradient id="prism-calendar-bg" x1="0" y1="0" x2="1" y2="1">
      <stop offset="0" stop-color="${COLOR_BG_START}"/>
      <stop offset="1" stop-color="${COLOR_BG_END}"/>
    </linearGradient>
  </defs>`,
    `  <rect width="${CALENDAR_CARD_SIZE}" height="${CALENDAR_CARD_SIZE}" fill="url(#prism-calendar-bg)"/>`,
    `  <rect x="24" y="24" width="1032" height="1032" rx="28" fill="${COLOR_PANEL}" stroke="${COLOR_BORDER}" stroke-width="1.5"/>`,
    `  <g>`,
    `    ${textElement({ x: 72, y: 76, size: 22, fill: COLOR_TEXT, content: "PRISM", weight: 800, spacing: 4 })}`,
    `    <rect x="72" y="90" width="40" height="3" rx="1.5" fill="${COLOR_ACCENT}"/>`,
    `    ${textElement({ x: 72, y: 132, size: 34, fill: COLOR_TEXT, content: "PnL Calendar", weight: 800 })}`,
    `    ${textElement({ x: 72, y: 168, size: 18, fill: COLOR_MUTED, content: escapeXml(periodLabel), weight: 500 })}`,
    `    ${textElement({ x: 1008, y: 76, size: 12, fill: COLOR_DIM, content: escapeXml(`Generated ${generatedAt}`), anchor: "end" })}`,
    `    ${textElement({ x: 1008, y: 168, size: 11, fill: COLOR_FAINT, content: "UTC days · Mon–Sun", anchor: "end" })}`,
    `  </g>`,
    `  <g>`,
    metricCard({
      x: 72,
      y: 210,
      width: 222,
      height: 96,
      label: "NET PnL · USD",
      value: totalUsdText,
      subtext: totalSolText,
      valueFill: pnlColor(totals.totalUsd),
      labelSize: 9.5,
      valueSize: 21,
      subtextSize: 9.5,
    }),
    metricCard({
      x: 310,
      y: 210,
      width: 222,
      height: 96,
      label: "GREEN / RED DAYS",
      value: dayCountText,
      subtext: `${formatCount(totals.neutralDays)} neutral`,
      valueFill: totals.greenDays > totals.redDays ? COLOR_POSITIVE : COLOR_TEXT,
      labelSize: 9.5,
      valueSize: 21,
      subtextSize: 9.5,
    }),
    metricCard({
      x: 548,
      y: 210,
      width: 222,
      height: 96,
      label: "WIN RATE (DAYS)",
      value: winRateText,
      subtext: `${formatCount(totals.wins)}W / ${formatCount(totals.losses)}L trades`,
      valueFill: COLOR_TEXT,
      labelSize: 9.5,
      valueSize: 21,
      subtextSize: 9.5,
    }),
    metricCard({
      x: 786,
      y: 210,
      width: 222,
      height: 96,
      label: "TRADES",
      value: formatCount(totals.trades),
      subtext: tradeSubtext,
      valueFill: COLOR_TEXT,
      labelSize: 9.5,
      valueSize: 21,
      subtextSize: 9.5,
    }),
    `  </g>`,
    `  <g>`,
  ];

  for (let column = 0; column < WEEKDAY_LABELS.length; column += 1) {
    parts.push(
      textElement({
        x: gridLeft + column * (cellWidth + cellGap) + cellWidth / 2,
        y: 360,
        size: 10,
        fill: COLOR_DIM,
        content: WEEKDAY_LABELS[column]!,
        weight: 600,
        anchor: "middle",
        spacing: 1,
      }),
    );
  }
  parts.push(`  </g>`);

  if (normalized.length === 0) {
    parts.push(
      `  <g>`,
      `    <rect x="${gridLeft}" y="${gridTop}" width="${gridWidth}" height="180" rx="14" fill="${CALENDAR_TILE_NEUTRAL_BG}" stroke="${COLOR_BORDER}" stroke-width="1"/>`,
      textElement({
        x: CALENDAR_CARD_SIZE / 2,
        y: gridTop + 100,
        size: 18,
        fill: COLOR_MUTED,
        content: "No closed trades in this window",
        anchor: "middle",
      }),
      `  </g>`,
    );
  } else {
    parts.push(`  <g>`);
    for (let index = 0; index < normalized.length; index += 1) {
      const day = normalized[index]!;
      const slot = firstWeekday + index;
      const row = Math.floor(slot / 7);
      const column = slot % 7;
      if (row >= rowCount) continue;
      parts.push(
        calendarTile(day, {
          x: gridLeft + column * (cellWidth + cellGap),
          y: gridTop + row * (cellHeight + cellGap),
          width: cellWidth,
          height: cellHeight,
        }),
      );
    }
    parts.push(`  </g>`);
  }

  parts.push(
    `  <g>`,
    `    ${textElement({ x: 72, y: 1000, size: 11, fill: COLOR_FAINT, content: "Privacy-safe calendar — no wallet addresses, pubkeys, keys, RPC URLs, or local paths." })}`,
    `    ${textElement({ x: 72, y: 1022, size: 11, fill: COLOR_FAINT, content: "Days are UTC; unpriced closes are counted separately and never shown as $0.00." })}`,
    `  </g>`,
    `</svg>`,
  );
  return parts.join("\n");
}

// ─── Single-position card ───────────────────────────────────────────────────

const POSITION_CARD_WIDTH = 1600;
const POSITION_CARD_HEIGHT = 900;
const POSITION_CARD_MARGIN = 72;
const POSITION_HERO_Y = 236;
const POSITION_HERO_HEIGHT = 252;
const POSITION_STATS_Y = 512;
const POSITION_STATS_HEIGHT = 112;
const POSITION_CONTEXT_Y = 648;
const POSITION_CONTEXT_HEIGHT = 150;

export interface PnlPositionCardOptions {
  /** Clock used for an open position's hold duration (defaults to Date.now()). */
  readonly generatedAtMs?: number | undefined;
}

function sanitizeCardSymbol(symbol: string | null | undefined): string {
  const redacted = redactSensitiveText(symbol ?? "");
  return redacted.length > 0 ? redacted : "n/a";
}

function truncateCardText(value: string, maxLength: number): string {
  return value.length <= maxLength ? value : `${value.slice(0, maxLength - 1)}…`;
}

function resolvePositionNetUsd(position: PositionRecord, isClosed: boolean): number | null {
  if (isClosed) return finiteOrNullNumber(position.realizedPnlUsd);
  if (
    !Number.isFinite(position.depositedUsd) ||
    !Number.isFinite(position.currentValueUsd) ||
    !Number.isFinite(position.cumulativeFeesClaimedUsd) ||
    !Number.isFinite(position.cumulativeRewardsClaimedUsd)
  ) {
    return null;
  }
  return (
    position.currentValueUsd +
    position.cumulativeFeesClaimedUsd +
    position.cumulativeRewardsClaimedUsd -
    position.depositedUsd
  );
}

function resolvePositionNetPct(netUsd: number | null, depositedUsd: number): number | null {
  if (netUsd === null || !Number.isFinite(depositedUsd) || depositedUsd <= 0) return null;
  return (netUsd / depositedUsd) * 100;
}

function formatHoldDuration(startMs: number | null, endMs: number | null): string {
  if (startMs === null || endMs === null || endMs < startMs) return "n/a";
  const totalMinutes = Math.floor((endMs - startMs) / 60_000);
  if (totalMinutes < 1) return "<1m";
  const days = Math.floor(totalMinutes / 1440);
  const hours = Math.floor((totalMinutes % 1440) / 60);
  const minutes = totalMinutes % 60;
  if (days > 0) return `${days}d ${hours}h`;
  if (hours > 0) return `${hours}h ${minutes}m`;
  return `${minutes}m`;
}

function formatUtcTimestamp(timestamp: number | null): string {
  return timestamp === null ? "n/a" : new Date(timestamp).toISOString();
}

interface PositionStatusColors {
  readonly background: string;
  readonly border: string;
  readonly text: string;
}

function resolvePositionStatusColors(isClosed: boolean): PositionStatusColors {
  return isClosed
    ? { background: "#1e293b", border: COLOR_BORDER, text: COLOR_MUTED }
    : { background: "#0c2f45", border: COLOR_ACCENT, text: COLOR_ACCENT };
}

function resolvePositionCardPair(position: PositionRecord): string {
  const base = truncateCardText(sanitizeCardSymbol(position.tokenXSymbol), 18);
  const quote = truncateCardText(sanitizeCardSymbol(position.tokenYSymbol), 18);
  return `${base}/${quote}`;
}

function resolvePositionCardMode(position: PositionRecord): string {
  const redactedMode = redactSensitiveText(position.positionMode ?? "");
  const runnerSuffix = position.launchRunner === true ? " · RUNNER" : "";
  return truncateCardText(`${redactedMode.length > 0 ? redactedMode : "n/a"}${runnerSuffix}`, 32);
}

interface PositionCardLabels {
  readonly pnlLabel: string;
  readonly statusText: "CLOSED" | "OPEN";
}

function resolvePositionCardLabels(isClosed: boolean): PositionCardLabels {
  return isClosed
    ? { pnlLabel: "Net Realized PnL · USD", statusText: "CLOSED" }
    : { pnlLabel: "Unrealized PnL · USD", statusText: "OPEN" };
}

function resolvePositionCardNetSol(position: PositionRecord, isClosed: boolean): number | null {
  return isClosed ? finiteOrNullNumber(position.realizedPnlSol) : null;
}

function resolvePositionCardCloseText(isClosed: boolean, closeMs: number | null): string {
  return isClosed && closeMs !== null ? formatUtcTimestamp(closeMs) : "open";
}

/**
 * Single-position shareable card (1600×900). Reads only the position's pair
 * symbols, mode, curated amounts, and timestamps — never its id, pubkey, pool
 * address, mints, wallet address, RPC URL, or local path. Every emitted string
 * is redacted and XML-escaped; there are no scripts or external resources.
 */
export function renderPositionPnlCardSvg(
  position: PositionRecord,
  options: PnlPositionCardOptions = {},
): string {
  const closeMs = firstFiniteTimestamp(position.closedAt, position.paperExitedAt);
  const isClosed = closeMs !== null;
  const nowMs = finiteTimestamp(options.generatedAtMs) ?? Date.now();
  const netUsd = resolvePositionNetUsd(position, isClosed);
  const netPct = resolvePositionNetPct(netUsd, position.depositedUsd);
  const netSol = resolvePositionCardNetSol(position, isClosed);
  const entryMs = finiteTimestamp(position.timestamp);
  const holdDuration = formatHoldDuration(entryMs, closeMs ?? nowMs);
  const statusColors = resolvePositionStatusColors(isClosed);
  const pair = resolvePositionCardPair(position);
  const modeText = resolvePositionCardMode(position);
  const labels = resolvePositionCardLabels(isClosed);
  const pnlLabel = labels.pnlLabel;
  const statusText = labels.statusText;
  const netColor = pnlColor(netUsd);
  const generatedAt = formatGeneratedAt(options.generatedAtMs ?? nowMs);
  const entryText = formatUtcTimestamp(entryMs);
  const closeText = resolvePositionCardCloseText(isClosed, closeMs);
  const statWidth = (1456 - 3 * 16) / 4;

  const parts: string[] = [
    `<svg xmlns="http://www.w3.org/2000/svg" width="${POSITION_CARD_WIDTH}" height="${POSITION_CARD_HEIGHT}" viewBox="0 0 ${POSITION_CARD_WIDTH} ${POSITION_CARD_HEIGHT}" role="img" aria-label="Prism single-position PnL card" font-family="ui-sans-serif, system-ui, -apple-system, Segoe UI, sans-serif">`,
    `  <title>${escapeXml(`Prism Position Card — ${pair} (${statusText})`)}</title>`,
    `  <defs>
    <linearGradient id="prism-position-bg" x1="0" y1="0" x2="1" y2="1">
      <stop offset="0" stop-color="${COLOR_BG_START}"/>
      <stop offset="1" stop-color="${COLOR_BG_END}"/>
    </linearGradient>
  </defs>`,
    `  <rect width="${POSITION_CARD_WIDTH}" height="${POSITION_CARD_HEIGHT}" fill="url(#prism-position-bg)"/>`,
    `  <rect x="32" y="32" width="1536" height="836" rx="32" fill="${COLOR_PANEL}" stroke="${COLOR_BORDER}" stroke-width="1.5"/>`,
    `  <g>`,
    `    ${textElement({ x: POSITION_CARD_MARGIN, y: 92, size: 22, fill: COLOR_TEXT, content: "PRISM", weight: 800, spacing: 4 })}`,
    `    <rect x="${POSITION_CARD_MARGIN}" y="106" width="40" height="3" rx="1.5" fill="${COLOR_ACCENT}"/>`,
    `    ${textElement({ x: POSITION_CARD_MARGIN, y: 176, size: 50, fill: COLOR_TEXT, content: escapeXml(pair), weight: 800 })}`,
    `    <rect x="${POSITION_CARD_MARGIN}" y="198" width="300" height="36" rx="10" fill="${COLOR_PANEL_DEEP}" stroke="${COLOR_BORDER}" stroke-width="1"/>`,
    `    ${textElement({ x: POSITION_CARD_MARGIN + 14, y: 222, size: 12, fill: COLOR_MUTED, content: escapeXml(modeText), weight: 600, spacing: 1.1 })}`,
    `    <rect x="1382" y="72" width="146" height="48" rx="12" fill="${statusColors.background}" stroke="${statusColors.border}" stroke-width="1.5"/>`,
    `    ${textElement({ x: 1455, y: 103, size: 15, fill: statusColors.text, content: statusText, weight: 800, anchor: "middle", spacing: 1.6 })}`,
    `    ${textElement({ x: 1528, y: 146, size: 12, fill: COLOR_DIM, content: escapeXml(`Generated ${generatedAt}`), anchor: "end" })}`,
    `  </g>`,
    `  <g>`,
    `    <rect x="${POSITION_CARD_MARGIN}" y="${POSITION_HERO_Y}" width="1456" height="${POSITION_HERO_HEIGHT}" rx="24" fill="${COLOR_PANEL_DEEP}" stroke="${COLOR_BORDER}" stroke-width="1"/>`,
    `    ${textElement({ x: 104, y: 282, size: 12, fill: COLOR_DIM, content: pnlLabel, weight: 600, spacing: 1.2 })}`,
    `    ${textElement({ x: 104, y: 380, size: 80, fill: netColor, content: escapeXml(formatUsd(netUsd)), weight: 800 })}`,
    `    ${textElement({ x: 104, y: 426, size: 30, fill: netColor, content: escapeXml(formatPct(netPct)), weight: 700 })}`,
    `    ${textElement({ x: 104, y: 466, size: 20, fill: COLOR_NEUTRAL, content: escapeXml(formatSol(netSol)), weight: 600 })}`,
    `    <line x1="1010" y1="264" x2="1010" y2="460" stroke="${COLOR_BORDER}" stroke-width="1"/>`,
    `    ${textElement({ x: 1050, y: 284, size: 11, fill: COLOR_DIM, content: "ENTRY (UTC)", weight: 600, spacing: 1.1 })}`,
    `    ${textElement({ x: 1050, y: 310, size: 18, fill: COLOR_TEXT, content: escapeXml(entryText), weight: 600 })}`,
    `    ${textElement({ x: 1050, y: 356, size: 11, fill: COLOR_DIM, content: "CLOSE (UTC)", weight: 600, spacing: 1.1 })}`,
    `    ${textElement({ x: 1050, y: 382, size: 18, fill: COLOR_TEXT, content: escapeXml(closeText), weight: 600 })}`,
    `    ${textElement({ x: 1050, y: 428, size: 11, fill: COLOR_DIM, content: "HOLD DURATION", weight: 600, spacing: 1.1 })}`,
    `    ${textElement({ x: 1050, y: 454, size: 22, fill: COLOR_TEXT, content: escapeXml(holdDuration), weight: 700 })}`,
    `  </g>`,
    `  <g>`,
    metricCard({
      x: POSITION_CARD_MARGIN,
      y: POSITION_STATS_Y,
      width: statWidth,
      height: POSITION_STATS_HEIGHT,
      label: "DEPOSITED BASIS",
      value: formatUsdUnsigned(position.depositedUsd),
      subtext: "cost basis",
      valueFill: COLOR_TEXT,
      labelSize: 10,
      valueSize: 23,
      subtextSize: 10,
    }),
    metricCard({
      x: POSITION_CARD_MARGIN + statWidth + 16,
      y: POSITION_STATS_Y,
      width: statWidth,
      height: POSITION_STATS_HEIGHT,
      label: "FEES EARNED",
      value: formatUsd(position.cumulativeFeesClaimedUsd),
      subtext: "claimed swap fees",
      valueFill: positiveColor(position.cumulativeFeesClaimedUsd),
      labelSize: 10,
      valueSize: 23,
      subtextSize: 10,
    }),
    metricCard({
      x: POSITION_CARD_MARGIN + (statWidth + 16) * 2,
      y: POSITION_STATS_Y,
      width: statWidth,
      height: POSITION_STATS_HEIGHT,
      label: "REWARDS",
      value: formatUsd(position.cumulativeRewardsClaimedUsd),
      subtext: "claimed LM rewards",
      valueFill: positiveColor(position.cumulativeRewardsClaimedUsd),
      labelSize: 10,
      valueSize: 23,
      subtextSize: 10,
    }),
    metricCard({
      x: POSITION_CARD_MARGIN + (statWidth + 16) * 3,
      y: POSITION_STATS_Y,
      width: statWidth,
      height: POSITION_STATS_HEIGHT,
      label: "HOLD DURATION",
      value: holdDuration,
      subtext: isClosed ? "entry to close" : "entry to now",
      valueFill: COLOR_TEXT,
      labelSize: 10,
      valueSize: 23,
      subtextSize: 10,
    }),
    `  </g>`,
    `  <g>`,
    `    <rect x="${POSITION_CARD_MARGIN}" y="${POSITION_CONTEXT_Y}" width="1456" height="${POSITION_CONTEXT_HEIGHT}" rx="20" fill="${COLOR_PANEL_ALT}" stroke="${COLOR_BORDER}" stroke-width="1"/>`,
    `    ${textElement({ x: 104, y: 682, size: 11, fill: COLOR_DIM, content: "POSITION CONTEXT", weight: 600, spacing: 1.2 })}`,
    `    ${textElement({ x: 104, y: 714, size: 10, fill: COLOR_DIM, content: "PAIR", weight: 600 })}`,
    `    ${textElement({ x: 104, y: 744, size: 21, fill: COLOR_TEXT, content: escapeXml(pair), weight: 700 })}`,
    `    ${textElement({ x: 520, y: 714, size: 10, fill: COLOR_DIM, content: "LANE / MODE", weight: 600 })}`,
    `    ${textElement({ x: 520, y: 744, size: 21, fill: COLOR_TEXT, content: escapeXml(modeText), weight: 700 })}`,
    `    ${textElement({ x: 980, y: 714, size: 10, fill: COLOR_DIM, content: "STATUS", weight: 600 })}`,
    `    ${textElement({ x: 980, y: 744, size: 21, fill: statusColors.text, content: statusText, weight: 700 })}`,
    `    <line x1="1356" y1="670" x2="1356" y2="776" stroke="${COLOR_BORDER}" stroke-width="1"/>`,
    `    ${textElement({ x: 1400, y: 714, size: 10, fill: COLOR_DIM, content: "NET SOL", weight: 600 })}`,
    `    ${textElement({ x: 1400, y: 744, size: 21, fill: pnlColor(netSol), content: escapeXml(formatSol(netSol)), weight: 700 })}`,
    `  </g>`,
    `  <g>`,
    `    ${textElement({ x: POSITION_CARD_MARGIN, y: 852, size: 11, fill: COLOR_FAINT, content: "Privacy-safe single-position card — no pubkeys, pool addresses, wallet addresses, RPC URLs, keys, or local paths." })}`,
    `  </g>`,
    `</svg>`,
  ];
  return parts.join("\n");
}
