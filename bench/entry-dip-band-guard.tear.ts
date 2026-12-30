/**
 * Entry dip-band planners vs the entry-range guard.
 *
 * Every lane that anchors a position away from the active bin (TP re-arm,
 * TA limit proxy, runner band, chase-up, sell ladder) produces a band plus a
 * forced single-sided leg. Dispatch then asks `resolveEntryRangeSupport`
 * whether that shape can land at all, and REFUSES to broadcast when it cannot.
 * The two sides are written in different modules, so the only thing keeping
 * them in agreement is this contract:
 *
 *   a forced band must keep at least one EMPTY bin between itself and the
 *   active bin — `active - upper - 1 >= 1` below market, and the mirror
 *   above market.
 *
 * A planner that clamps its near edge to `active - 1` looks legal ("wholly
 * below the active bin") but leaves zero empty bins, so the guard rejects the
 * entry it just planned. Paper lanes skip the guard, so the mismatch is
 * invisible until a live ENTER is refused on-chain.
 */
import { assert, choice, host, test, type Choice } from "@anomaly/tear/mbt";
import {
  clampRunnerHalfWidth,
  resolveRunnerBandGeometry,
  resolveRunnerDipOffset,
} from "../engine/cycle/entry-geometry.js";
import { planRunnerSellLadder } from "../engine/cycle/runner-sell-ladder.js";
import { resolveEntryRangeSupport } from "../engine/entry-range-guard-replay.js";
import { replayResolveNormalBelowSpotBidAskPlan as resolveNormalBelowSpotBidAskPlan } from "../scripts/blood/oracle-replay-normal-bidask.js";
import { planChaseUpRange } from "../engine/runner-chase-relist.js";
import type { TaSignal } from "../engine/ta-signals.js";
import { resolveTaEntryDip } from "../engine/ta-signals.js";
import { planTpRearm } from "../engine/tp-rearm.js";

const ACTIVE_BIN = 5_000;
const REARM_AT_MS = 1_000_000;
const REARM_NOW_MS = 1_000_100;
const REARM_WINDOW_MS = 3_600_000;
const MAX_RANGE_BINS = 100;

interface PoolGeometry {
  readonly binStep: number;
  readonly halfWidthBins: number;
  readonly dipPct: number;
}

/** Shipped/default-shaped pool geometries (memecoin coarse bins → SOL fine bins). */
const GEOMETRIES = {
  coarse: { binStep: 250, halfWidthBins: 15, dipPct: 0.03 },
  memecoin: { binStep: 100, halfWidthBins: 15, dipPct: 0.03 },
  erratic: { binStep: 200, halfWidthBins: 15, dipPct: 0.02 },
  mid: { binStep: 25, halfWidthBins: 20, dipPct: 0.01 },
  base: { binStep: 10, halfWidthBins: 25, dipPct: 0.03 },
  fine: { binStep: 4, halfWidthBins: 25, dipPct: 0.05 },
  stable: { binStep: 1, halfWidthBins: 25, dipPct: 0.02 },
} satisfies Record<string, PoolGeometry>;

type GeometryName = keyof typeof GEOMETRIES;

/** Exhaustive list of the geometries above (typed, so a rename cannot drift). */
const GEOMETRY_NAMES: ReadonlyArray<GeometryName> = [
  "coarse",
  "memecoin",
  "erratic",
  "mid",
  "base",
  "fine",
  "stable",
];

/** A planner's proposed band plus the leg it forces, ready for the guard. */
interface BandFact {
  readonly planner: string;
  readonly singleSided: "x" | "y" | null;
  readonly lowerBinId: number;
  readonly upperBinId: number;
  /** Null when the guard accepted the shape. */
  readonly guardReason: string | null;
  readonly guardAccepted: boolean;
}

interface App {
  geometry: GeometryName;
  activeBinId: number;
  facts: BandFact[];
}

interface Snap {
  readonly geometry: GeometryName;
  readonly activeBinId: number;
  readonly facts: ReadonlyArray<BandFact>;
}

type Act = { op: "evaluate"; geometry: GeometryName } | { op: "advance"; byBins: number };

function guardVerdict(
  planner: string,
  singleSided: "x" | "y",
  band: { readonly lowerBinId: number; readonly upperBinId: number },
  activeBinId: number,
): BandFact {
  const verdict = resolveEntryRangeSupport({
    activeBinId,
    lowerBinId: band.lowerBinId,
    upperBinId: band.upperBinId,
    depositXAtomic: singleSided === "x" ? 1_000_000n : 0n,
    depositYAtomic: singleSided === "y" ? 1_000_000n : 0n,
    forcedSide: singleSided,
  });
  return {
    planner,
    singleSided,
    lowerBinId: band.lowerBinId,
    upperBinId: band.upperBinId,
    guardReason: verdict.ok ? null : verdict.reason,
    guardAccepted: verdict.ok,
  };
}

function bandFromOffset(activeBinId: number, halfWidthBins: number, offset: number) {
  return {
    lowerBinId: activeBinId - halfWidthBins + offset,
    upperBinId: activeBinId + halfWidthBins + offset,
  };
}

const TA_DIP_CONFIG = {
  limitProxyEnabled: true,
  limitDipPct: 0.03,
  maxTurnover: 0.1,
};

function taSignal(): TaSignal {
  return {
    percentB: 0.2,
    supertrendDirection: "up",
    supportPrice: 148,
    brokenSupport: false,
    atSupport: true,
    athProximity: 0.94,
    extendedTop: false,
  };
}

interface TpRearmFacts {
  readonly fact: BandFact;
  readonly dipOffsetBins: number;
}

function tpRearmFacts(app: App, geometry: PoolGeometry): TpRearmFacts | null {
  const plan = planTpRearm({
    rearmAtMs: REARM_AT_MS,
    nowMs: REARM_NOW_MS,
    windowMs: REARM_WINDOW_MS,
    binStep: geometry.binStep,
    dipPct: geometry.dipPct,
    halfWidthBins: geometry.halfWidthBins,
  });
  if (plan === null) return null;
  return {
    fact: guardVerdict(
      "tp-rearm",
      plan.singleSidedSide,
      bandFromOffset(app.activeBinId, geometry.halfWidthBins, plan.dipOffsetBins),
      app.activeBinId,
    ),
    dipOffsetBins: plan.dipOffsetBins,
  };
}

function taLimitProxyFact(app: App, geometry: PoolGeometry): BandFact | null {
  const dip = resolveTaEntryDip({
    signal: taSignal(),
    currentPrice: 150,
    turnover: 0.01,
    binStep: geometry.binStep,
    halfWidthBins: geometry.halfWidthBins,
    config: TA_DIP_CONFIG,
  });
  if (dip === null || dip.kind !== "limit-proxy" || dip.singleSided === null) return null;
  return guardVerdict(
    "ta-limit-proxy",
    dip.singleSided,
    bandFromOffset(app.activeBinId, geometry.halfWidthBins, dip.dipOffsetBins),
    app.activeBinId,
  );
}

function runnerBandFact(app: App, geometry: PoolGeometry): BandFact | null {
  const dipOffset = resolveRunnerDipOffset(geometry.binStep, geometry.dipPct);
  const halfWidth = clampRunnerHalfWidth(dipOffset, geometry.halfWidthBins * 4, MAX_RANGE_BINS);
  const fits = resolveEntryRangeSupport({
    activeBinId: ACTIVE_BIN,
    lowerBinId: ACTIVE_BIN + dipOffset - halfWidth,
    upperBinId: ACTIVE_BIN + dipOffset + halfWidth,
    depositXAtomic: 0n,
    depositYAtomic: 1_000_000n,
    forcedSide: "y",
  }).ok;
  const band = resolveRunnerBandGeometry(
    {
      solBidResearchEnabled: false,
      paperTrading: false,
      solBidResearchDepthPct: 0.25,
      launchRunnerDipPct: geometry.dipPct,
      launchRunnerHalfWidthBins: geometry.halfWidthBins * 4,
      maxRebalanceRangeBins: MAX_RANGE_BINS,
    },
    geometry.binStep,
    {
      solBidResearchActive: false,
      solBidEntryAdmitted: true,
      entryBand: { dipOffset, halfWidth, fits },
    },
  );
  if (!band.ok) return null;
  return guardVerdict(
    "runner-band",
    "y",
    bandFromOffset(app.activeBinId, band.halfWidthBins, band.dipOffsetBins),
    app.activeBinId,
  );
}

function chaseUpFact(app: App, geometry: PoolGeometry, dipOffsetBins: number): BandFact | null {
  const chase = planChaseUpRange({
    activeBinId: app.activeBinId,
    dipOffsetBins,
    halfWidthBins: geometry.halfWidthBins,
  });
  if (chase === null) return null;
  return guardVerdict(
    "chase-up",
    "y",
    { lowerBinId: chase.newLowerBinId, upperBinId: chase.newUpperBinId },
    app.activeBinId,
  );
}

function sellLadderFact(app: App, geometry: PoolGeometry): BandFact | null {
  const plan = planRunnerSellLadder(
    {
      enabled: true,
      gapBins: 1,
      halfWidthBins: geometry.halfWidthBins,
      maxRebalanceRangeBins: MAX_RANGE_BINS,
    },
    app.activeBinId,
  );
  if (!plan.applied || plan.lowerBinId === null || plan.upperBinId === null) return null;
  return guardVerdict(
    "sell-ladder",
    "x",
    { lowerBinId: plan.lowerBinId, upperBinId: plan.upperBinId },
    app.activeBinId,
  );
}

function normalBidAskFact(app: App, geometry: PoolGeometry): BandFact | null {
  const plan = resolveNormalBelowSpotBidAskPlan({
    activeBinId: app.activeBinId,
    binStep: geometry.binStep,
    halfWidthBins: geometry.halfWidthBins,
    dipOffsetPct: geometry.dipPct,
    maxBins: MAX_RANGE_BINS,
    isMajor: false,
    enabled: true,
  });
  if (plan === null) return null;
  return guardVerdict(
    "normal-below-spot-bidask",
    plan.forceSingleSided,
    { lowerBinId: plan.lowerBinId, upperBinId: plan.upperBinId },
    app.activeBinId,
  );
}

function factsFor(app: App): BandFact[] {
  const geometry = GEOMETRIES[app.geometry];
  const tpRearm = tpRearmFacts(app, geometry);
  const candidates = [
    tpRearm?.fact ?? null,
    taLimitProxyFact(app, geometry),
    runnerBandFact(app, geometry),
    // Chase-up re-anchors the same dip band the TP re-arm lane builds.
    chaseUpFact(app, geometry, tpRearm?.dipOffsetBins ?? -1),
    sellLadderFact(app, geometry),
    normalBidAskFact(app, geometry),
  ];
  return candidates.filter((fact): fact is BandFact => fact !== null);
}

const bandHost = host<App, Act, { op: string }, Snap>({
  open: () => ({ geometry: "base", activeBinId: ACTIVE_BIN, facts: [] }),
  act: (app, action) => {
    if (action.op === "advance") {
      app.activeBinId += action.byBins;
    } else {
      app.geometry = action.geometry;
    }
    // Re-plan against the current market: every fact must describe THIS active
    // bin, or the check would judge stale geometry.
    app.facts = factsFor(app);
    return { op: action.op };
  },
  observe: (app) => ({
    geometry: app.geometry,
    activeBinId: app.activeBinId,
    facts: app.facts,
  }),
});

function assertBandOrdered(fact: BandFact): void {
  assert(
    fact.lowerBinId <= fact.upperBinId,
    "band-ordered",
    `${fact.planner} planned inverted band ${fact.lowerBinId}..${fact.upperBinId}`,
  );
}

function assertForcedSidePlaced(fact: BandFact, activeBinId: number): void {
  if (fact.singleSided === "y") {
    assert(
      fact.upperBinId < activeBinId,
      "forced-y-wholly-below",
      `${fact.planner} planned forced-Y band ${fact.lowerBinId}..${fact.upperBinId} that reaches active bin ${activeBinId}`,
    );
  }
  if (fact.singleSided === "x") {
    assert(
      fact.lowerBinId > activeBinId,
      "forced-x-wholly-above",
      `${fact.planner} planned forced-X band ${fact.lowerBinId}..${fact.upperBinId} that reaches active bin ${activeBinId}`,
    );
  }
}

function assertGuardAcceptsPlannedBand(fact: BandFact, activeBinId: number): void {
  assert(
    fact.guardAccepted,
    "planner-band-passes-entry-guard",
    `${fact.planner} planned ${fact.singleSided}-forced band ${fact.lowerBinId}..${fact.upperBinId} at active ${activeBinId} — entry-range-guard refuses it: ${String(fact.guardReason)}`,
  );
}

export default test<Act, undefined, { band: typeof bandHost }>({
  id: "entry-dip-band-planners-meet-entry-range-guard",
  description:
    "every forced single-sided dip band a live entry lane plans must survive resolveEntryRangeSupport (one empty bin of margin from the active bin)",
  maxSteps: 4,
  hosts: { band: bandHost },
  choices(): Choice<Act>[] {
    const actions: Choice<Act>[] = [];
    for (const geometry of GEOMETRY_NAMES) {
      actions.push(choice<Act>({ op: "evaluate", geometry }, 2));
    }
    actions.push(choice<Act>({ op: "advance", byBins: 40 }, 1));
    return actions;
  },
  act(w, action) {
    w.hosts.band.send(action);
  },
  check(w) {
    const { facts, activeBinId } = w.snapshots.band;
    if (facts.length === 0) return;
    for (const fact of facts) {
      assertBandOrdered(fact);
      assertForcedSidePlaced(fact, activeBinId);
      assertGuardAcceptsPlannedBand(fact, activeBinId);
    }
  },
});
