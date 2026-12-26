// Generates the fixture documents and golden frames for the W16 companion-card
// renderer (`native/blood/companion_card_frame.blood`).
//
// The TypeScript reference renderer (`renderCompanionCard` in
// `engine/companion-cards.ts`) renders each fixture; the committed
// `native/blood/fixtures/companion-card-*.golden.txt` frames are that output.
// `scripts/blood/parity-companion-card.ts` re-renders the fixtures with TS on
// every gate run (golden staleness) and diffs the Blood binary against the
// same goldens.
//
// Regenerate with: bun run scripts/blood/gen-companion-card-fixtures.ts

import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  buildCompanionOpenCard,
  buildCompanionPnlCard,
  renderCompanionCard,
  type CompanionCardDocument,
  type CompanionOpenCardPositionInput,
  type CompanionPnlCardInput,
} from "../../engine/companion-cards.js";
import { flattenCompanionCard } from "./companion-card-projection.js";

const FIXTURES_DIR = join(
  fileURLToPath(new URL(".", import.meta.url)),
  "../../native/blood/fixtures",
);

interface CardCase {
  readonly name: string;
  readonly doc: CompanionCardDocument;
}

const cases: CardCase[] = [];

function addOpen(name: string, positions: ReadonlyArray<CompanionOpenCardPositionInput>): void {
  cases.push({ name, doc: buildCompanionOpenCard(positions) });
}

function addPnl(name: string, input: CompanionPnlCardInput): void {
  cases.push({ name, doc: buildCompanionPnlCard(input) });
}

const POSITION = {
  pair: "SOL/USDC",
  lane: "normal",
  inRange: true,
  oorSide: null,
  entryUsd: 50,
  currentUsd: 52.34,
  feesUsd: 0.42,
  unrealizedPnlUsd: 2.76,
  unrealizedPnlPct: 5.52,
  ageMinutes: 192,
} as const satisfies CompanionOpenCardPositionInput;

addOpen("open-full", [
  POSITION,
  {
    pair: "JUP/SOL",
    lane: "hot-window",
    inRange: false,
    oorSide: "below",
    entryUsd: 25,
    currentUsd: 22.1,
    feesUsd: 0.75,
    unrealizedPnlUsd: -2.9,
    unrealizedPnlPct: -11.6,
    ageMinutes: 45,
  },
  {
    pair: "USDC/SOL",
    lane: "launch",
    inRange: false,
    oorSide: "above",
    entryUsd: 30.005,
    currentUsd: 30.01,
    feesUsd: 0,
    unrealizedPnlUsd: 0.005,
    unrealizedPnlPct: 0.02,
    ageMinutes: 1500,
  },
]);
addOpen("open-empty", []);
addOpen("open-unknown-range", [
  {
    pair: "BONK/SOL",
    lane: "fallen-angel",
    inRange: null,
    oorSide: null,
    entryUsd: 12.5,
    currentUsd: 12.5,
    feesUsd: 0.005,
    unrealizedPnlUsd: 0,
    unrealizedPnlPct: 0,
    ageMinutes: 0,
  },
]);
addOpen("open-single", [
  {
    ...POSITION,
    pair: "SOL/USDT",
    feesUsd: 1.01,
    ageMinutes: 60,
  },
]);

addPnl("pnl-full", {
  period: "all-time",
  privacy: "usd",
  hideTipHint: false,
  closedPositions: 42,
  winRatePct: 61.9,
  realizedPnlUsd: 123.45,
  realizedPnlPct: 12.35,
  capitalDeployedUsd: 1000,
  feesEarnedUsd: 87.65,
  bestTradeUsd: 42.1,
  worstTradeUsd: -18.2,
});
addPnl("pnl-percent", {
  period: "30d",
  privacy: "percent",
  hideTipHint: false,
  closedPositions: 17,
  winRatePct: 64.7,
  realizedPnlUsd: 55.5,
  realizedPnlPct: 8.25,
  capitalDeployedUsd: 672.73,
  feesEarnedUsd: 31.2,
  bestTradeUsd: 20.05,
  worstTradeUsd: -9.15,
});
addPnl("pnl-no-tip", {
  period: "7d",
  privacy: "usd",
  hideTipHint: true,
  closedPositions: 9,
  winRatePct: 55.55,
  realizedPnlUsd: -12.34,
  realizedPnlPct: -1.85,
  capitalDeployedUsd: 667.03,
  feesEarnedUsd: 4.2,
  bestTradeUsd: 6.5,
  worstTradeUsd: -19.01,
});
addPnl("pnl-empty", {
  period: "90d",
  privacy: "usd",
  hideTipHint: false,
  closedPositions: 0,
  winRatePct: 0,
  realizedPnlUsd: 0,
  realizedPnlPct: 0,
  capitalDeployedUsd: 0,
  feesEarnedUsd: 0,
  bestTradeUsd: 0,
  worstTradeUsd: 0,
});
addPnl("pnl-zero-sign", {
  period: "all-time",
  privacy: "usd",
  hideTipHint: false,
  closedPositions: 3,
  winRatePct: 0,
  realizedPnlUsd: 0,
  realizedPnlPct: 0,
  capitalDeployedUsd: 0,
  feesEarnedUsd: 0,
  bestTradeUsd: 0,
  worstTradeUsd: 0,
});

// Sanity: the fixtures cover both card kinds and every privacy/tip combination.
let opens = 0;
let percentCards = 0;
let tipHidden = 0;
for (const c of cases) {
  if (c.doc.card === "open") {
    opens += 1;
  } else {
    if (c.doc.privacy === "percent") percentCards += 1;
    if (c.doc.hideTipHint) tipHidden += 1;
  }
}
if (opens < 2 || percentCards < 1 || tipHidden < 1) {
  throw new Error("companion-card fixtures miss an open/percent/no-tip case");
}

for (const c of cases) {
  const flat = flattenCompanionCard(c.doc);
  const rendered = renderCompanionCard(c.doc);
  if (flat.card === "pnl" && flat.privacy === "percent" && rendered.includes("$")) {
    throw new Error(`companion-card ${c.name}: percent mode leaked a USD marker`);
  }
  if (!rendered.endsWith("Powered by Prism")) {
    throw new Error(`companion-card ${c.name}: missing footer`);
  }
  writeFileSync(
    join(FIXTURES_DIR, `companion-card-${c.name}.json`),
    `${JSON.stringify(flat, null, 2)}\n`,
    "utf8",
  );
  writeFileSync(join(FIXTURES_DIR, `companion-card-${c.name}.golden.txt`), `${rendered}\n`, "utf8");
  process.stderr.write(`companion-card ${c.name}: ${rendered.split("\n").length} lines\n`);
}
process.stderr.write(`companion-card fixtures: ${cases.length} cases\n`);
