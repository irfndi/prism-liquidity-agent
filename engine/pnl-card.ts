import type { ReportAnalytics } from "./report-analytics.js";

/**
 * Privacy-safe shareable PnL card (self-contained dark-mode SVG).
 *
 * The card reads ONLY curated scalar performance fields (never positions,
 * pool addresses, wallet identifiers, Meteora raw metadata, hostnames, or
 * local paths), redacts any address/URL/secret/path-like text defensively, and
 * XML-escapes every emitted string. There are no scripts, external hrefs, or
 * embedded resources.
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
const CARD_HEIGHT = 675;
const COLOR_BG_START = "#0b1220";
const COLOR_BG_END = "#111c2e";
const COLOR_PANEL = "#0d1624";
const COLOR_PANEL_ALT = "#111c2b";
const COLOR_BORDER = "#1e2d40";
const COLOR_TEXT = "#e2e8f0";
const COLOR_MUTED = "#94a3b8";
const COLOR_DIM = "#64748b";
const COLOR_FAINT = "#475569";
const COLOR_POSITIVE = "#4ade80";
const COLOR_NEGATIVE = "#f87171";
const COLOR_NEUTRAL = "#cbd5e1";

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

function formatUsd(value: number | null): string {
  if (value === null || !Number.isFinite(value)) return "n/a";
  const sign = value > 0 ? "+" : value < 0 ? "-" : "";
  return `${sign}$${Math.abs(value).toFixed(2)}`;
}

function formatSol(value: number | null): string {
  if (value === null || !Number.isFinite(value)) return "n/a";
  const sign = value > 0 ? "+" : value < 0 ? "-" : "";
  return `${sign}${Math.abs(value).toFixed(4)} SOL`;
}

function formatPct(value: number | null): string {
  if (value === null || !Number.isFinite(value)) return "n/a";
  return `${value >= 0 ? "+" : ""}${value.toFixed(2)}%`;
}

function formatCount(value: number): string {
  return Number.isFinite(value) ? String(Math.trunc(value)) : "n/a";
}

function formatBinStep(value: number | null): string {
  return value !== null && Number.isFinite(value) ? String(Math.trunc(value)) : "n/a";
}

function formatGrossSubtext(grossProfitUsd: number, grossLossUsd: number): string {
  if (!Number.isFinite(grossProfitUsd) || !Number.isFinite(grossLossUsd)) return "n/a";
  return `+$${Math.abs(grossProfitUsd).toFixed(2)} / -$${Math.abs(grossLossUsd).toFixed(2)}`;
}

function positiveColor(value: number): string {
  return Number.isFinite(value) && value > 0 ? COLOR_POSITIVE : COLOR_NEUTRAL;
}

function formatWinRate(value: number | null): string {
  if (value === null || !Number.isFinite(value)) return "n/a";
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

function pnlColor(value: number | null): string {
  if (value === null || !Number.isFinite(value)) return COLOR_NEUTRAL;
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
}): string {
  const weight = input.weight === undefined ? "" : ` font-weight="${input.weight}"`;
  const anchor = input.anchor === undefined ? "" : ` text-anchor="${input.anchor}"`;
  const spacing = input.spacing === undefined ? "" : ` letter-spacing="${input.spacing}"`;
  return `<text x="${input.x}" y="${input.y}" font-size="${input.size}" fill="${input.fill}"${weight}${anchor}${spacing}>${input.content}</text>`;
}

function statCard(input: {
  readonly x: number;
  readonly label: string;
  readonly value: string;
  readonly subtext: string;
  readonly valueFill?: string | undefined;
}): string {
  const valueFill = input.valueFill ?? COLOR_TEXT;
  return [
    `<rect x="${input.x}" y="338" width="256" height="104" rx="16" fill="${COLOR_PANEL_ALT}" stroke="${COLOR_BORDER}" stroke-width="1"/>`,
    textElement({
      x: input.x + 20,
      y: 366,
      size: 12,
      fill: COLOR_DIM,
      content: escapeXml(input.label),
      weight: 600,
      spacing: 1.2,
    }),
    textElement({
      x: input.x + 20,
      y: 408,
      size: 27,
      fill: valueFill,
      content: input.value,
      weight: 700,
    }),
    textElement({
      x: input.x + 20,
      y: 430,
      size: 12,
      fill: COLOR_DIM,
      content: input.subtext,
    }),
  ].join("\n    ");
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
  const topLaneText = redactSensitiveText(performance.topLane ?? "n/a");
  const topLane = escapeXml(topLaneText.length > 0 ? topLaneText : "n/a");
  const topBinStep = formatBinStep(performance.topBinStep);
  const pricedSubtext =
    performance.unpricedTrades > 0
      ? `${formatCount(performance.pricedTrades)} priced · ${formatCount(performance.unpricedTrades)} unpriced`
      : `${formatCount(performance.pricedTrades)} priced`;
  const grossSubtext = formatGrossSubtext(performance.grossProfitUsd, performance.grossLossUsd);
  const winSubtext = `${formatCount(performance.wins)}W / ${formatCount(performance.losses)}L`;
  const profitFactor = formatProfitFactor(
    performance.grossProfitUsd,
    performance.grossLossUsd,
    performance.profitFactor,
  );

  const parts: string[] = [
    `<svg xmlns="http://www.w3.org/2000/svg" width="${CARD_WIDTH}" height="${CARD_HEIGHT}" viewBox="0 0 ${CARD_WIDTH} ${CARD_HEIGHT}" role="img" aria-label="Prism PnL card" font-family="ui-sans-serif, system-ui, -apple-system, Segoe UI, sans-serif">`,
    `  <title>${escapeXml(`Prism PnL Card — ${periodLabel}`)}</title>`,
    `  <defs>
    <linearGradient id="prism-bg" x1="0" y1="0" x2="1" y2="1">
      <stop offset="0" stop-color="${COLOR_BG_START}"/>
      <stop offset="1" stop-color="${COLOR_BG_END}"/>
    </linearGradient>
  </defs>`,
    `  <rect width="${CARD_WIDTH}" height="${CARD_HEIGHT}" fill="url(#prism-bg)"/>`,
    `  <rect x="24" y="24" width="1152" height="627" rx="28" fill="${COLOR_PANEL}" stroke="${COLOR_BORDER}" stroke-width="1.5"/>`,
    `  <g>`,
    `    ${textElement({ x: 64, y: 78, size: 22, fill: COLOR_TEXT, content: "PRISM", weight: 800, spacing: 4 })}`,
    `    <rect x="64" y="92" width="40" height="3" rx="1.5" fill="#38bdf8"/>`,
    `    ${textElement({ x: 64, y: 128, size: 20, fill: COLOR_MUTED, content: escapeXml(periodLabel), weight: 500 })}`,
    `    ${textElement({ x: 1136, y: 78, size: 14, fill: COLOR_DIM, content: escapeXml(`Generated ${generatedAt}`), anchor: "end" })}`,
    `  </g>`,
    `  <line x1="610" y1="164" x2="610" y2="316" stroke="${COLOR_BORDER}" stroke-width="1"/>`,
    `  <g>`,
    `    ${textElement({ x: 64, y: 180, size: 13, fill: COLOR_DIM, content: "Net Realized PnL · USD", weight: 600, spacing: 1.4 })}`,
    `    ${textElement({ x: 64, y: 252, size: 76, fill: netColor, content: escapeXml(usdPct), weight: 800 })}`,
    `    ${textElement({ x: 64, y: 296, size: 28, fill: COLOR_NEUTRAL, content: escapeXml(formatUsd(performance.netRealizedPnlUsd)), weight: 600 })}`,
    `    ${textElement({ x: 650, y: 180, size: 13, fill: COLOR_DIM, content: "Net Realized PnL · SOL", weight: 600, spacing: 1.4 })}`,
    `    ${textElement({ x: 650, y: 252, size: 76, fill: solColor, content: escapeXml(solPct), weight: 800 })}`,
    `    ${textElement({ x: 650, y: 296, size: 28, fill: COLOR_NEUTRAL, content: escapeXml(formatSol(performance.netRealizedPnlSol)), weight: 600 })}`,
    `  </g>`,
    `  <g>`,
    statCard({
      x: 64,
      label: "Closed Trades",
      value: escapeXml(formatCount(performance.closedTrades)),
      subtext: escapeXml(pricedSubtext),
    }),
    statCard({
      x: 336,
      label: "Win Rate",
      value: escapeXml(formatWinRate(performance.winRatePct)),
      subtext: escapeXml(winSubtext),
    }),
    statCard({
      x: 608,
      label: "Profit Factor",
      value: escapeXml(profitFactor),
      subtext: escapeXml(grossSubtext),
    }),
    statCard({
      x: 880,
      label: "Top Lane / Bin Step",
      value: topLane,
      subtext: escapeXml(`binStep ${topBinStep}`),
      valueFill: COLOR_TEXT,
    }),
    `  </g>`,
    `  <g>`,
    `    <rect x="64" y="462" width="1072" height="128" rx="20" fill="#0a1320" stroke="${COLOR_BORDER}" stroke-width="1"/>`,
    `    ${textElement({ x: 88, y: 492, size: 12, fill: COLOR_DIM, content: "Claimed Fees vs Net IL-Adjusted PnL", weight: 600, spacing: 1.2 })}`,
    `    ${textElement({ x: 88, y: 524, size: 12, fill: COLOR_DIM, content: "Claimed Fees" })}`,
    `    ${textElement({ x: 88, y: 562, size: 28, fill: feesColor, content: escapeXml(formatUsd(performance.claimedFeesUsd)), weight: 700 })}`,
    `    ${textElement({ x: 444, y: 524, size: 12, fill: COLOR_DIM, content: "Net IL-Adjusted PnL (ex-fees)" })}`,
    `    ${textElement({ x: 444, y: 562, size: 28, fill: ilColor, content: escapeXml(formatUsd(performance.netIlAdjustedPnlUsd)), weight: 700 })}`,
    `    ${textElement({ x: 800, y: 524, size: 12, fill: COLOR_DIM, content: "Claimed Rewards" })}`,
    `    ${textElement({ x: 800, y: 562, size: 28, fill: rewardsColor, content: escapeXml(formatUsd(performance.claimedRewardsUsd)), weight: 700 })}`,
    `  </g>`,
    `  <g>`,
    `    ${textElement({ x: 64, y: 622, size: 12, fill: COLOR_FAINT, content: "Privacy-safe summary — no wallet addresses, pubkeys, keys, RPC URLs, or local paths." })}`,
    `  </g>`,
    `</svg>`,
  ];
  return parts.join("\n");
}
