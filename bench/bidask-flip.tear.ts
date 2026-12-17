import { assert, choice, host, test, type Choice } from "@anomaly/tear/mbt";
import {
  evaluateBidaskFlip,
  type BidaskFlipDecision,
  type BidaskFlipFacts,
} from "../engine/bidask-flip.js";

type Act =
  | { op: "evaluate" }
  | { op: "setActiveBin"; activeBinId: number }
  | { op: "setChange"; change: number | null }
  | { op: "setFeeDensity"; density: number | null }
  | { op: "setRebalanceAge"; ageMs: number };

type Reply = { op: "evaluate"; decision: BidaskFlipDecision } | { op: "set" };

interface FlipEvaluation {
  readonly facts: BidaskFlipFacts;
  readonly decision: BidaskFlipDecision;
}

interface FlipApp {
  facts: BidaskFlipFacts;
  evaluation: FlipEvaluation | null;
}

interface Snap {
  readonly facts: BidaskFlipFacts;
  readonly evaluation: FlipEvaluation | null;
}

const BASE: BidaskFlipFacts = {
  enabled: true,
  entryDistribution: "bidask",
  positionMode: "normal",
  launchRunner: false,
  paperTrading: false,
  positionPubKey: "pubkey",
  staleRead: false,
  activeBinId: 90,
  lowerBinId: 100,
  upperBinId: 140,
  timeSinceRebalanceMs: 3_600_000,
  cooldownMs: 1_800_000,
  feeDensityPerDay: 0.01,
  minFeeDensityPerDay: 0.002,
  known24hPriceChangePct: 0.05,
  maxDrawdown24hPct: 0.25,
  bonusStageActive: false,
  halfWidthBins: 20,
  gapBins: 1,
};

const flipHost = host<FlipApp, Act, Reply, Snap>({
  open: () => ({ facts: BASE, evaluation: null }),
  act: (app, action) => {
    if (action.op === "evaluate") {
      const decision = evaluateBidaskFlip(app.facts);
      app.evaluation = { facts: app.facts, decision };
      return { op: "evaluate", decision };
    }
    if (action.op === "setActiveBin") {
      app.facts = { ...app.facts, activeBinId: action.activeBinId };
    } else if (action.op === "setChange") {
      app.facts = { ...app.facts, known24hPriceChangePct: action.change };
    } else if (action.op === "setFeeDensity") {
      app.facts = { ...app.facts, feeDensityPerDay: action.density };
    } else {
      app.facts = { ...app.facts, timeSinceRebalanceMs: action.ageMs };
    }
    app.evaluation = null;
    return { op: "set" };
  },
  observe: (app) => ({ facts: app.facts, evaluation: app.evaluation }),
});

export default test<Act, undefined, { flip: typeof flipHost }>({
  id: "bidask-flip-fail-closed-guards",
  description: "enabled fail-closed guards must block unknown drawdown/fee density",
  maxSteps: 6,
  hosts: { flip: flipHost },
  choices(): Choice<Act>[] {
    return [
      choice<Act>({ op: "evaluate" }, 3),
      choice<Act>({ op: "setChange", change: null }, 2),
      choice<Act>({ op: "setChange", change: -0.3 }, 1),
      choice<Act>({ op: "setChange", change: 0.05 }, 1),
      choice<Act>({ op: "setFeeDensity", density: null }, 1),
      choice<Act>({ op: "setFeeDensity", density: 0.01 }, 1),
      choice<Act>({ op: "setActiveBin", activeBinId: 90 }, 1),
      choice<Act>({ op: "setActiveBin", activeBinId: 120 }, 1),
      choice<Act>({ op: "setRebalanceAge", ageMs: 3_600_000 }, 1),
      choice<Act>({ op: "setRebalanceAge", ageMs: 1_000 }, 1),
    ];
  },
  act(w, action) {
    w.hosts.flip.send(action);
  },
  check(w) {
    const { evaluation } = w.snapshots.flip;
    if (evaluation === null || !evaluation.decision.flip) return;
    const { facts } = evaluation;
    if (facts.maxDrawdown24hPct > 0) {
      assert(
        facts.known24hPriceChangePct !== null &&
          Number.isFinite(facts.known24hPriceChangePct) &&
          facts.known24hPriceChangePct > -facts.maxDrawdown24hPct,
        "unknown-drawdown-guard-fails-closed",
        `flip allowed with known24hPriceChangePct=${String(facts.known24hPriceChangePct)} maxDrawdown24hPct=${facts.maxDrawdown24hPct}`,
      );
    }
    if (facts.minFeeDensityPerDay > 0) {
      assert(
        facts.feeDensityPerDay !== null &&
          Number.isFinite(facts.feeDensityPerDay) &&
          facts.feeDensityPerDay >= facts.minFeeDensityPerDay,
        "unknown-fee-density-guard-fails-closed",
        `flip allowed with feeDensityPerDay=${String(facts.feeDensityPerDay)} floor=${facts.minFeeDensityPerDay}`,
      );
    }
  },
});
