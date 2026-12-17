import { assert, choice, host, test, type Choice } from "@anomaly/tear/mbt";
import {
  buildTpLadder,
  evaluateTpLadder,
  parseTpLadder,
  type TpLadder,
} from "../engine/tp-ladder.js";

const ENTRY_PRICE = 100;
const INVALIDATION_PRICE = 90;

type BuildPreset = "valid" | "negativePct" | "negativeFraction";
type ParsePreset = "valid" | "descending" | "oversum";
type EvalPrice = 80 | 100 | 120 | 140 | 160;

type Act =
  | { op: "build"; preset: BuildPreset }
  | { op: "parse"; preset: ParsePreset }
  | { op: "evaluate"; price: EvalPrice };

type Reply = { op: Act["op"] };

interface App {
  ladder: TpLadder | null;
  source: "build" | "parse" | null;
  lastEval: {
    status: string;
    rungTargetPrice: number | null;
    scaleOutFraction: number | null;
    ladderComplete: boolean | null;
    price: number;
  } | null;
}

interface Snap {
  readonly ladder: TpLadder | null;
  readonly source: "build" | "parse" | null;
  readonly lastEval: App["lastEval"];
}

const PARSE_RAW: Record<ParsePreset, string> = {
  valid: JSON.stringify({
    rungs: [
      { targetPrice: 115, fraction: 0.4 },
      { targetPrice: 130, fraction: 0.3 },
      { targetPrice: 150, fraction: 0.3 },
    ],
    totalFraction: 1,
  }),
  descending: JSON.stringify({
    rungs: [
      { targetPrice: 150, fraction: 0.3 },
      { targetPrice: 130, fraction: 0.3 },
      { targetPrice: 115, fraction: 0.4 },
    ],
    totalFraction: 1,
  }),
  oversum: JSON.stringify({
    rungs: [
      { targetPrice: 115, fraction: 0.7 },
      { targetPrice: 130, fraction: 0.6 },
    ],
    totalFraction: 1.3,
  }),
};

function buildFromPreset(preset: BuildPreset): TpLadder | null {
  const config =
    preset === "valid"
      ? { rungs: [0.15, 0.3, 0.5], fractions: [0.4, 0.3, 0.3], invalidationStopPct: 0.1 }
      : preset === "negativePct"
        ? { rungs: [-1.5, 0.2], fractions: [0.5, 0.5], invalidationStopPct: 0.1 }
        : { rungs: [0.15, 0.3], fractions: [-0.5, 0.5], invalidationStopPct: 0.1 };
  const built = buildTpLadder(ENTRY_PRICE, config);
  return built === null ? null : built.ladder;
}

const ladderHost = host<App, Act, Reply, Snap>({
  open: () => ({
    ladder: null,
    source: null,
    lastEval: null,
  }),
  act: (app, action) => {
    if (action.op === "build") {
      app.ladder = buildFromPreset(action.preset);
      app.source = "build";
      app.lastEval = null;
      return { op: "build" };
    }
    if (action.op === "parse") {
      app.ladder = parseTpLadder(PARSE_RAW[action.preset]);
      app.source = "parse";
      app.lastEval = null;
      return { op: "parse" };
    }
    app.lastEval = null;
    if (app.ladder !== null) {
      const evaluation = evaluateTpLadder(action.price, app.ladder, INVALIDATION_PRICE);
      app.lastEval = {
        status: evaluation.status,
        rungTargetPrice: evaluation.rungReached?.targetPrice ?? null,
        scaleOutFraction: evaluation.scaleOutFraction ?? null,
        ladderComplete: evaluation.ladderComplete ?? null,
        price: action.price,
      };
    }
    return { op: "evaluate" };
  },
  observe: (app) => ({
    ladder: app.ladder,
    source: app.source,
    lastEval: app.lastEval,
  }),
});

function assertRungOrder(ladder: TpLadder): void {
  for (let i = 1; i < ladder.rungs.length; i++) {
    const previous = ladder.rungs[i - 1]!;
    const current = ladder.rungs[i]!;
    assert(
      previous.targetPrice <= current.targetPrice,
      "ladder-rungs-ascending",
      `rung targets out of order: ${previous.targetPrice} then ${current.targetPrice}`,
    );
  }
}

function isValidFraction(fraction: number): boolean {
  return Number.isFinite(fraction) && fraction > 0 && fraction <= 1;
}

function isValidTotalFraction(total: number): boolean {
  return Number.isFinite(total) && total >= 0 && total <= 1 + 1e-12;
}

function assertRungValues(ladder: TpLadder): void {
  for (const rung of ladder.rungs) {
    assert(
      Number.isFinite(rung.targetPrice) && rung.targetPrice > 0,
      "ladder-target-price-positive",
      `rung targetPrice=${rung.targetPrice}`,
    );
    assert(
      isValidFraction(rung.fraction),
      "ladder-fraction-in-unit-interval",
      `rung fraction=${rung.fraction}`,
    );
  }
  assert(
    isValidTotalFraction(ladder.totalFraction),
    "ladder-total-fraction-within-one",
    `totalFraction=${ladder.totalFraction} rungs=${JSON.stringify(ladder.rungs)}`,
  );
}

function assertEvaluationMatchesLowestReached(ladder: TpLadder, lastEval: App["lastEval"]): void {
  if (lastEval === null || lastEval.status !== "tp") return;
  const reachedTargets = ladder.rungs
    .map((rung) => rung.targetPrice)
    .filter((targetPrice) => lastEval.price >= targetPrice);
  const lowestReached = reachedTargets.length === 0 ? null : Math.min(...reachedTargets);
  assert(
    lowestReached !== null && lastEval.rungTargetPrice === lowestReached,
    "evaluate-picks-lowest-reached-rung",
    `price=${lastEval.price} picked target=${lastEval.rungTargetPrice} but lowest reached=${lowestReached}`,
  );
}

export default test<Act, undefined, { ladder: typeof ladderHost }>({
  id: "tp-ladder-parse-evaluate-invariants",
  description:
    "persisted ladders must stay ordered/unit-bounded and evaluation must pick the lowest reached rung",
  maxSteps: 4,
  hosts: { ladder: ladderHost },
  choices(w): Choice<Act>[] {
    const actions: Choice<Act>[] = [
      choice<Act>({ op: "build", preset: "valid" }, 1),
      choice<Act>({ op: "build", preset: "negativePct" }, 2),
      choice<Act>({ op: "build", preset: "negativeFraction" }, 2),
      choice<Act>({ op: "parse", preset: "valid" }, 1),
      choice<Act>({ op: "parse", preset: "descending" }, 3),
      choice<Act>({ op: "parse", preset: "oversum" }, 3),
    ];
    if (w.snapshots.ladder.ladder !== null) {
      for (const price of [80, 100, 120, 140, 160] as const) {
        actions.push(choice<Act>({ op: "evaluate", price }, 2));
      }
    }
    return actions;
  },
  act(w, action) {
    w.hosts.ladder.send(action);
  },
  check(w) {
    const { ladder, lastEval } = w.snapshots.ladder;
    if (ladder === null) return;
    assertRungOrder(ladder);
    assertRungValues(ladder);
    assertEvaluationMatchesLowestReached(ladder, lastEval);
  },
});
