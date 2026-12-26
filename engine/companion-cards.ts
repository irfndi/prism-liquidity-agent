/**
 * Deterministic companion chat cards (pure reference renderer).
 *
 * `/open` renders the open-position summary and `/pnl` renders a shareable
 * realized-PnL card for Telegram / Discord / Slack. The renderer is pure and
 * integer-clean: every USD amount arrives as integer cents and every
 * percentage as integer basis points, so the output is byte-for-byte
 * reproducible. No wallet address, RPC URL, secret, filesystem path or clock
 * is ever rendered — the document is the whole input.
 *
 * The same card text is rendered by Blood (`native/blood/companion_card_frame.blood`,
 * the `companion-card` subcommand) and frozen as goldens
 * (`native/blood/fixtures/companion-card-*.golden.txt`). `scripts/blood/parity-companion-card.ts`
 * diffs this reference against those goldens and the Blood binary line for
 * line, so a layout change must land in both lanes together.
 *
 * Privacy: the `/pnl` card supports `percent` mode, which hides every USD
 * figure (the output then contains no `$` at all) and keeps the percentage
 * return. A voluntary tip hint can be hidden with `hideTipHint`; the tip
 * destination is deliberately NOT part of the card (the operator shares it
 * out of band), so a shared card can never leak a wallet address. Every card
 * ends with `Powered by Prism`.
 */

type CompanionCardLane = "normal" | "hot-window" | "launch" | "fallen-angel";
type CompanionCardRangeStatus = "in-range" | "below-range" | "above-range" | "unknown";
export type CompanionCardPeriod = "all-time" | "7d" | "30d" | "90d";
export type CompanionCardPrivacy = "usd" | "percent";

/** Horizontal rule between card sections (40 ASCII dashes, no locale rules). */
const CARD_SEPARATOR = "----------------------------------------";

export interface CompanionCardPosition {
  /** Printable-ASCII pair label, e.g. `SOL/USDC`. */
  readonly pair: string;
  readonly lane: CompanionCardLane;
  /** Range state from the latest observed pool bin; `unknown` never fabricates in-range. */
  readonly rangeStatus: CompanionCardRangeStatus;
  readonly entryUsdCents: number;
  readonly currentUsdCents: number;
  readonly feesUsdCents: number;
  readonly unrealizedPnlUsdCents: number;
  /** Position unrealized PnL in basis points of entry (10_000 = +100%). */
  readonly unrealizedPnlBps: number;
  readonly ageMinutes: number;
}

export interface CompanionCardTotals {
  readonly entryUsdCents: number;
  readonly currentUsdCents: number;
  readonly feesUsdCents: number;
  readonly unrealizedPnlUsdCents: number;
  readonly unrealizedPnlBps: number;
}

export interface CompanionOpenCardDocument {
  readonly card: "open";
  readonly positions: ReadonlyArray<CompanionCardPosition>;
  readonly totals: CompanionCardTotals;
}

export interface CompanionPnlCardDocument {
  readonly card: "pnl";
  readonly period: CompanionCardPeriod;
  readonly privacy: CompanionCardPrivacy;
  readonly hideTipHint: boolean;
  readonly closedPositions: number;
  /** Wins / decided closes in basis points (10_000 = 100%). */
  readonly winRateBps: number;
  readonly realizedPnlUsdCents: number;
  /** Realized PnL in basis points of deployed capital (10_000 = +100%). */
  readonly realizedPnlBps: number;
  readonly capitalUsdCents: number;
  readonly feesEarnedUsdCents: number;
  readonly bestTradeUsdCents: number;
  readonly worstTradeUsdCents: number;
}

export type CompanionCardDocument = CompanionOpenCardDocument | CompanionPnlCardDocument;

/** Bot-facing `/open` input: floats from `GET /v1/positions` (or `prism portfolio --json`). */
export interface CompanionOpenCardPositionInput {
  readonly pair: string;
  readonly lane: CompanionCardLane;
  readonly inRange: boolean | null;
  readonly oorSide: "above" | "below" | null;
  readonly entryUsd: number;
  readonly currentUsd: number;
  readonly feesUsd: number;
  readonly unrealizedPnlUsd: number;
  readonly unrealizedPnlPct: number;
  readonly ageMinutes: number;
}

/** Bot-facing `/pnl` input: settled performance a bot formats into a share card. */
export interface CompanionPnlCardInput {
  readonly period: CompanionCardPeriod;
  readonly privacy?: CompanionCardPrivacy;
  readonly hideTipHint?: boolean;
  readonly closedPositions: number;
  readonly winRatePct: number;
  readonly realizedPnlUsd: number;
  readonly realizedPnlPct: number;
  readonly capitalDeployedUsd: number;
  readonly feesEarnedUsd: number;
  readonly bestTradeUsd: number;
  readonly worstTradeUsd: number;
}

function requireSafeInteger(value: number, label: string, minimum: number): number {
  if (!Number.isSafeInteger(value) || value < minimum) {
    throw new Error(`companion card ${label} must be a safe integer >= ${minimum}: ${value}`);
  }
  return value;
}

function requireSignedSafeInteger(value: number, label: string): number {
  if (!Number.isSafeInteger(value)) {
    throw new Error(`companion card ${label} must be a safe integer: ${value}`);
  }
  return value;
}

function usdToCents(usd: number, label: string): number {
  if (!Number.isFinite(usd)) {
    throw new Error(`companion card ${label} must be finite: ${usd}`);
  }
  return requireSignedSafeInteger(Math.round(usd * 100), label);
}

function pctToBps(pct: number, label: string): number {
  if (!Number.isFinite(pct)) {
    throw new Error(`companion card ${label} must be finite: ${pct}`);
  }
  return requireSignedSafeInteger(Math.round(pct * 100), label);
}

const PAIR_LABEL_RE = /^[\x20-\x7E]{1,32}$/;

function requirePairLabel(pair: string): string {
  if (!PAIR_LABEL_RE.test(pair)) {
    throw new Error(`companion card pair label must be 1-32 printable ASCII chars: ${pair}`);
  }
  return pair;
}

function rangeStatusOf(
  inRange: boolean | null,
  oorSide: "above" | "below" | null,
): CompanionCardRangeStatus {
  if (inRange === true) return "in-range";
  if (inRange === false && oorSide === "below") return "below-range";
  if (inRange === false && oorSide === "above") return "above-range";
  return "unknown";
}

/** Build a validated `/open` document from float inputs, computing the totals. */
export function buildCompanionOpenCard(
  positions: ReadonlyArray<CompanionOpenCardPositionInput>,
): CompanionOpenCardDocument {
  let entryUsdCents = 0;
  let currentUsdCents = 0;
  let feesUsdCents = 0;
  let unrealizedPnlUsdCents = 0;
  const rendered: CompanionCardPosition[] = [];
  for (const position of positions) {
    const entry = usdToCents(position.entryUsd, "entryUsd");
    const current = usdToCents(position.currentUsd, "currentUsd");
    const fees = usdToCents(position.feesUsd, "feesUsd");
    const pnl = usdToCents(position.unrealizedPnlUsd, "unrealizedPnlUsd");
    rendered.push({
      pair: requirePairLabel(position.pair),
      lane: position.lane,
      rangeStatus: rangeStatusOf(position.inRange, position.oorSide),
      entryUsdCents: requireSafeInteger(entry, "entryUsdCents", 0),
      currentUsdCents: requireSafeInteger(current, "currentUsdCents", 0),
      feesUsdCents: requireSafeInteger(fees, "feesUsdCents", 0),
      unrealizedPnlUsdCents: pnl,
      unrealizedPnlBps: pctToBps(position.unrealizedPnlPct, "unrealizedPnlPct"),
      ageMinutes: requireSafeInteger(Math.round(position.ageMinutes), "ageMinutes", 0),
    });
    entryUsdCents += entry;
    currentUsdCents += current;
    feesUsdCents += fees;
    unrealizedPnlUsdCents += pnl;
  }
  const totalBps =
    entryUsdCents === 0 ? 0 : Math.round((unrealizedPnlUsdCents * 10_000) / entryUsdCents);
  return {
    card: "open",
    positions: rendered,
    totals: {
      entryUsdCents,
      currentUsdCents,
      feesUsdCents,
      unrealizedPnlUsdCents,
      unrealizedPnlBps: totalBps,
    },
  };
}

/** Build a validated `/pnl` document from float inputs. */
export function buildCompanionPnlCard(input: CompanionPnlCardInput): CompanionPnlCardDocument {
  const winRateBps = pctToBps(input.winRatePct, "winRatePct");
  if (winRateBps < 0 || winRateBps > 10_000) {
    throw new Error(`companion card winRatePct must be within 0-100: ${input.winRatePct}`);
  }
  return {
    card: "pnl",
    period: input.period,
    privacy: input.privacy ?? "usd",
    hideTipHint: input.hideTipHint ?? false,
    closedPositions: requireSafeInteger(Math.round(input.closedPositions), "closedPositions", 0),
    winRateBps,
    realizedPnlUsdCents: usdToCents(input.realizedPnlUsd, "realizedPnlUsd"),
    realizedPnlBps: pctToBps(input.realizedPnlPct, "realizedPnlPct"),
    capitalUsdCents: requireSafeInteger(
      usdToCents(input.capitalDeployedUsd, "capitalDeployedUsd"),
      "capitalUsdCents",
      0,
    ),
    feesEarnedUsdCents: requireSafeInteger(
      usdToCents(input.feesEarnedUsd, "feesEarnedUsd"),
      "feesEarnedUsdCents",
      0,
    ),
    bestTradeUsdCents: usdToCents(input.bestTradeUsd, "bestTradeUsd"),
    worstTradeUsdCents: usdToCents(input.worstTradeUsd, "worstTradeUsd"),
  };
}

function formatUsdMagnitude(cents: number): string {
  const abs = Math.abs(cents);
  const whole = Math.floor(abs / 100);
  const frac = abs % 100;
  return `$${String(whole)}.${String(frac).padStart(2, "0")}`;
}

function formatSignedUsd(cents: number): string {
  const sign = cents < 0 ? "-" : cents > 0 ? "+" : "";
  return `${sign}${formatUsdMagnitude(cents)}`;
}

function formatSignedPct(bps: number): string {
  const sign = bps < 0 ? "-" : bps > 0 ? "+" : "";
  const abs = Math.abs(bps);
  const whole = Math.floor(abs / 100);
  const frac = abs % 100;
  return `${sign}${String(whole)}.${String(frac).padStart(2, "0")}%`;
}

/** Win rate at one decimal (half-up over integer bps). */
function formatWinRate(bps: number): string {
  const tenths = Math.floor((bps + 5) / 10);
  const whole = Math.floor(tenths / 10);
  const frac = tenths % 10;
  return `${String(whole)}.${String(frac)}%`;
}

/** Compact age: `12m`, `3h`, `3h 12m`, `2d`, `2d 4h`. */
function formatAge(minutes: number): string {
  if (minutes < 60) return `${String(minutes)}m`;
  if (minutes < 1440) {
    const hours = Math.floor(minutes / 60);
    const rest = minutes % 60;
    return rest === 0 ? `${String(hours)}h` : `${String(hours)}h ${String(rest)}m`;
  }
  const days = Math.floor(minutes / 1440);
  const hours = Math.floor((minutes % 1440) / 60);
  return hours === 0 ? `${String(days)}d` : `${String(days)}d ${String(hours)}h`;
}

const LANE_LABELS: Readonly<Record<CompanionCardLane, string>> = {
  normal: "NORMAL",
  "hot-window": "HOT-WINDOW",
  launch: "LAUNCH",
  "fallen-angel": "FALLEN-ANGEL",
};

const RANGE_STATUS_LABELS: Readonly<Record<CompanionCardRangeStatus, string>> = {
  "in-range": "IN RANGE",
  "below-range": "BELOW RANGE",
  "above-range": "ABOVE RANGE",
  unknown: "RANGE UNKNOWN",
};

const PERIOD_LABELS: Readonly<Record<CompanionCardPeriod, string>> = {
  "all-time": "ALL TIME",
  "7d": "7D",
  "30d": "30D",
  "90d": "90D",
};

const TIP_HINT = "tips: optional · ask the operator for the address";
const FOOTER = "Powered by Prism";

function validatePosition(position: CompanionCardPosition): void {
  requirePairLabel(position.pair);
  requireSafeInteger(position.entryUsdCents, "entryUsdCents", 0);
  requireSafeInteger(position.currentUsdCents, "currentUsdCents", 0);
  requireSafeInteger(position.feesUsdCents, "feesUsdCents", 0);
  requireSignedSafeInteger(position.unrealizedPnlUsdCents, "unrealizedPnlUsdCents");
  requireSignedSafeInteger(position.unrealizedPnlBps, "unrealizedPnlBps");
  requireSafeInteger(position.ageMinutes, "ageMinutes", 0);
  if (!(position.lane in LANE_LABELS)) {
    throw new Error(`companion card unknown lane: ${String(position.lane)}`);
  }
  if (!(position.rangeStatus in RANGE_STATUS_LABELS)) {
    throw new Error(`companion card unknown range status: ${String(position.rangeStatus)}`);
  }
}

function renderOpenCard(doc: CompanionOpenCardDocument): string {
  requireSafeInteger(doc.totals.entryUsdCents, "total entryUsdCents", 0);
  requireSafeInteger(doc.totals.currentUsdCents, "total currentUsdCents", 0);
  requireSafeInteger(doc.totals.feesUsdCents, "total feesUsdCents", 0);
  requireSignedSafeInteger(doc.totals.unrealizedPnlUsdCents, "total unrealizedPnlUsdCents");
  requireSignedSafeInteger(doc.totals.unrealizedPnlBps, "total unrealizedPnlBps");
  for (const position of doc.positions) validatePosition(position);

  const lines: string[] = ["PRISM · OPEN POSITIONS"];
  if (doc.positions.length === 0) {
    lines.push("no open positions", FOOTER);
    return lines.join("\n");
  }
  lines.push(
    `${String(doc.positions.length)} open · uPnL ${formatSignedUsd(doc.totals.unrealizedPnlUsdCents)} (${formatSignedPct(doc.totals.unrealizedPnlBps)})`,
  );
  for (const position of doc.positions) {
    lines.push(
      CARD_SEPARATOR,
      `${position.pair} · ${LANE_LABELS[position.lane]} · ${RANGE_STATUS_LABELS[position.rangeStatus]}`,
      `entry ${formatUsdMagnitude(position.entryUsdCents)} -> now ${formatUsdMagnitude(position.currentUsdCents)} (${formatSignedPct(position.unrealizedPnlBps)})`,
      `fees ${formatUsdMagnitude(position.feesUsdCents)} · uPnL ${formatSignedUsd(position.unrealizedPnlUsdCents)} (${formatSignedPct(position.unrealizedPnlBps)}) · ${formatAge(position.ageMinutes)}`,
    );
  }
  lines.push(
    CARD_SEPARATOR,
    `TOTAL entry ${formatUsdMagnitude(doc.totals.entryUsdCents)} -> now ${formatUsdMagnitude(doc.totals.currentUsdCents)}`,
    `fees ${formatUsdMagnitude(doc.totals.feesUsdCents)} · uPnL ${formatSignedUsd(doc.totals.unrealizedPnlUsdCents)} (${formatSignedPct(doc.totals.unrealizedPnlBps)})`,
    FOOTER,
  );
  return lines.join("\n");
}

function renderPnlCard(doc: CompanionPnlCardDocument): string {
  requireSafeInteger(doc.closedPositions, "closedPositions", 0);
  requireSafeInteger(doc.winRateBps, "winRateBps", 0);
  if (doc.winRateBps > 10_000) {
    throw new Error(`companion card winRateBps must be within 0-10000: ${doc.winRateBps}`);
  }
  requireSignedSafeInteger(doc.realizedPnlUsdCents, "realizedPnlUsdCents");
  requireSignedSafeInteger(doc.realizedPnlBps, "realizedPnlBps");
  requireSafeInteger(doc.capitalUsdCents, "capitalUsdCents", 0);
  requireSafeInteger(doc.feesEarnedUsdCents, "feesEarnedUsdCents", 0);
  requireSignedSafeInteger(doc.bestTradeUsdCents, "bestTradeUsdCents");
  requireSignedSafeInteger(doc.worstTradeUsdCents, "worstTradeUsdCents");
  if (!(doc.period in PERIOD_LABELS)) {
    throw new Error(`companion card unknown period: ${String(doc.period)}`);
  }

  const lines: string[] = [`PRISM · PNL CARD · ${PERIOD_LABELS[doc.period]}`];
  if (doc.closedPositions === 0) {
    lines.push("no closed trades yet", FOOTER);
    return lines.join("\n");
  }
  lines.push(`closed ${String(doc.closedPositions)} · win rate ${formatWinRate(doc.winRateBps)}`);
  if (doc.privacy === "percent") {
    lines.push(`realized ${formatSignedPct(doc.realizedPnlBps)}`, "fees -- · best -- · worst --");
  } else {
    lines.push(
      `realized ${formatSignedUsd(doc.realizedPnlUsdCents)} (${formatSignedPct(doc.realizedPnlBps)})`,
      `capital ${formatUsdMagnitude(doc.capitalUsdCents)} · fees ${formatUsdMagnitude(doc.feesEarnedUsdCents)}`,
      `best ${formatSignedUsd(doc.bestTradeUsdCents)} · worst ${formatSignedUsd(doc.worstTradeUsdCents)}`,
    );
  }
  lines.push(CARD_SEPARATOR);
  if (!doc.hideTipHint) lines.push(TIP_HINT);
  lines.push(FOOTER);
  return lines.join("\n");
}

/** Render one card document to its deterministic chat text. */
export function renderCompanionCard(doc: CompanionCardDocument): string {
  return doc.card === "open" ? renderOpenCard(doc) : renderPnlCard(doc);
}
