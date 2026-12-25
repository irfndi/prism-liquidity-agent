import type { ReportAnalytics } from "./report-analytics.js";
import type { ReportEquityCurvePoint } from "./report-quote-cohorts.js";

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
