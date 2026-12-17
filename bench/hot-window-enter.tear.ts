import { assert, choice, host, test, type Choice } from "@anomaly/tear/mbt";
import { evaluateHotWindowEnter, type HotWindowConfig } from "../engine/hot-window.js";

const CONFIG: HotWindowConfig = {
  enabled: true,
  entrySizeUsd: 25,
  maxPoolTvlUsd: 50_000,
  minPoolTvlUsd: 1_000,
  printingRatio1h: 1,
  minSharePct: 0.01,
  maxSharePct: 0.1,
  holdMaxMs: 600_000,
  maxTripsPerDay: 5,
  dailyLossHaltUsd: -50,
  maxOpen: 2,
};

const TVL_VALUES = {
  inBand: 1_000,
  nan: Number.NaN,
  belowMin: 10,
  aboveCap: 100_000,
} as const;

type TvlKind = keyof typeof TVL_VALUES;
type SignalKind = "printing" | "none";

type Act = { op: "enter"; tvl: TvlKind; signal: SignalKind };

type Reply = { op: Act["op"] };

interface LastEval {
  readonly tvlKind: TvlKind;
  readonly signal: SignalKind;
  readonly qualify: boolean;
  readonly sizeUsd: number;
  readonly sizeFinitePositive: boolean;
  readonly rejectReason: string | null;
}

interface App {
  last: LastEval | null;
}

interface Snap {
  readonly last: LastEval | null;
}

const hotHost = host<App, Act, Reply, Snap>({
  open: () => ({ last: null }),
  act: (app, action) => {
    const result = evaluateHotWindowEnter({
      config: CONFIG,
      feeTvlRatio1h: action.signal === "printing" ? 2 : null,
      tvlUsd: TVL_VALUES[action.tvl],
    });
    app.last = {
      tvlKind: action.tvl,
      signal: action.signal,
      qualify: result.qualify,
      sizeUsd: result.sizeUsd,
      sizeFinitePositive: Number.isFinite(result.sizeUsd) && result.sizeUsd > 0,
      rejectReason: result.rejectReason ?? null,
    };
    return { op: "enter" };
  },
  observe: (app) => ({ last: app.last }),
});

export default test<Act, undefined, { hot: typeof hotHost }>({
  id: "hot-window-enter-fail-closed-nonfinite-tvl",
  description:
    "hot-window ENTER must reject non-finite/out-of-band TVL even when a printing signal exists",
  maxSteps: 2,
  hosts: { hot: hotHost },
  choices(): Choice<Act>[] {
    const actions: Choice<Act>[] = [];
    for (const tvl of ["inBand", "nan", "belowMin", "aboveCap"] as const) {
      for (const signal of ["printing", "none"] as const) {
        actions.push(
          choice<Act>({ op: "enter", tvl, signal }, tvl === "nan" && signal === "printing" ? 4 : 1),
        );
      }
    }
    return actions;
  },
  act(w, action) {
    w.hosts.hot.send(action);
  },
  check(w) {
    const { last } = w.snapshots.hot;
    if (last === null) return;
    if (last.tvlKind === "nan") {
      assert(
        !last.qualify,
        "nan-tvl-rejected",
        `signal=${last.signal} tvl=NaN qualified with sizeUsd=${last.sizeUsd}`,
      );
    }
    if (last.qualify) {
      assert(
        last.sizeFinitePositive,
        "qualified-entry-size-finite-positive",
        `qualified with sizeUsd=${last.sizeUsd}`,
      );
    }
  },
});
