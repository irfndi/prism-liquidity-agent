/** Win-aware daily pool churn ceiling (CHURN_WIN_MAX_ENTRIES_PER_POOL_PER_DAY).
 *
 * Failure modes enumerated first:
 * - default 0 / winCap <= baseCap -> base cap, unchanged legacy behavior
 * - base cap disabled (0) -> stays disabled even when winCap > 0
 * - most recent close is a loss / breakeven / unpriced (NULL) / non-finite /
 *   missing / open-only -> strict base cap (fail-closed)
 * - most recent close is a measured win (> 0) -> win cap
 * - chronological order is strictly closedAt DESC: win then loss -> base,
 *   loss then win -> win
 * - config loads as an integer clamped 0..20, default 0
 * - E2E: the live churn gate uses the effective cap and reports it on block
 *   and allow; a losing most recent close never gets the bonus.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as Effect from "effect/Effect";
import { resolveEffectiveDailyChurnCap } from "../engine/churn-guard.js";
import {
  clearConfigWarnings,
  configWarnings,
  ConfigLive,
  ConfigService,
  type AppConfig,
} from "../engine/config-service.js";
import { KNOWN_CONFIG_KEYS } from "../engine/config/fields.js";
import { RESEARCH_FLAG_REGISTRY } from "../engine/config/research-registry.js";
import { DbLive } from "../engine/db-service.js";
import { program } from "../engine/program.js";
import { AuditService, DbService, type AuditApi, type DbApi } from "../engine/services.js";
import {
  asOwner,
  makeAdapter,
  makeDatapiStats,
  makePool,
  makePosition,
  makeTestLayer,
  runProgramCycle,
  type RecordedMemory,
} from "./helpers.js";

const POOL = "PoolWinAwareChurn111111111111111111111111111";
type AuditDecisionRow = Effect.Success<ReturnType<AuditApi["getRecentDecisions"]>>[number];

// ─── Pure helper ─────────────────────────────────────────────────────────────

describe("resolveEffectiveDailyChurnCap", () => {
  const winClose = { realizedPnlUsd: 5 };

  it("default winCap 0 is byte-identical to the base cap even on a winning close", () => {
    expect(resolveEffectiveDailyChurnCap({ baseCap: 4, winCap: 0, latestClose: winClose })).toBe(4);
    expect(resolveEffectiveDailyChurnCap({ baseCap: 2, winCap: 0, latestClose: winClose })).toBe(2);
  });

  it("returns the base cap when winCap <= baseCap", () => {
    expect(resolveEffectiveDailyChurnCap({ baseCap: 2, winCap: 2, latestClose: winClose })).toBe(2);
    expect(resolveEffectiveDailyChurnCap({ baseCap: 4, winCap: 1, latestClose: winClose })).toBe(4);
  });

  it("rejects a non-finite winCap (Infinity / NaN) fail-closed to baseCap", () => {
    for (const winCap of [Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, Number.NaN]) {
      expect(resolveEffectiveDailyChurnCap({ baseCap: 2, winCap, latestClose: winClose })).toBe(2);
    }
  });

  it("accepts a missing/undefined latestClose or realizedPnlUsd as fail-closed", () => {
    expect(resolveEffectiveDailyChurnCap({ baseCap: 2, winCap: 4, latestClose: undefined })).toBe(
      2,
    );
    expect(resolveEffectiveDailyChurnCap({ baseCap: 2, winCap: 4, latestClose: null })).toBe(2);
    expect(resolveEffectiveDailyChurnCap({ baseCap: 2, winCap: 4, latestClose: {} })).toBe(2);
  });

  it("keeps a disabled base cap disabled (never activates a cap via winCap)", () => {
    expect(resolveEffectiveDailyChurnCap({ baseCap: 0, winCap: 4, latestClose: winClose })).toBe(0);
    expect(resolveEffectiveDailyChurnCap({ baseCap: -1, winCap: 4, latestClose: winClose })).toBe(
      -1,
    );
  });

  it("elevates to winCap when the most recent close has finite realizedPnlUsd > 0", () => {
    for (const pnl of [0.01, 1, 250.5, Number.MIN_VALUE]) {
      expect(
        resolveEffectiveDailyChurnCap({
          baseCap: 2,
          winCap: 4,
          latestClose: { realizedPnlUsd: pnl },
        }),
      ).toBe(4);
    }
  });

  it("fails closed to baseCap for missing, loss, breakeven, unpriced or non-finite closes", () => {
    const cases: Array<{ readonly realizedPnlUsd: number | null } | null> = [
      null,
      { realizedPnlUsd: null },
      { realizedPnlUsd: 0 },
      { realizedPnlUsd: -0.01 },
      { realizedPnlUsd: -100 },
      { realizedPnlUsd: Number.NaN },
      { realizedPnlUsd: Number.POSITIVE_INFINITY },
      { realizedPnlUsd: Number.NEGATIVE_INFINITY },
    ];
    for (const latestClose of cases) {
      expect(resolveEffectiveDailyChurnCap({ baseCap: 2, winCap: 4, latestClose })).toBe(2);
    }
  });
});

// ─── DB chronological read (closedAt DESC, open rows ignored) ────────────────

function closedRow(
  positionId: string,
  realizedPnlUsd: number | null,
  closedAt: number,
  timestamp = closedAt - 1_000,
) {
  return makePosition({
    positionId,
    poolAddress: POOL,
    positionPubKey: null,
    timestamp,
    closedAt,
    realizedPnlUsd,
  });
}

async function latestClosedObservation(rows: ReadonlyArray<ReturnType<typeof makePosition>>) {
  return Effect.runPromise(
    Effect.provide(
      Effect.gen(function* () {
        const db = yield* DbService;
        for (const row of rows) yield* db.savePosition(row);
        const projected = db.getClosedPnlObservations;
        if (projected === undefined) throw new Error("getClosedPnlObservations missing");
        const observations = yield* projected({ poolAddresses: [POOL], perPoolLimit: 1 });
        return observations.find((row) => row.poolAddress === POOL) ?? null;
      }),
      DbLive(":memory:"),
    ),
  );
}

describe("latest closed position ordering (DB)", () => {
  const base = Date.UTC(2026, 11, 30, 10, 0, 0);

  it("win followed by loss -> latest close is the loss -> stays at base cap", async () => {
    const latest = await latestClosedObservation([
      closedRow("win-old", 5, base),
      closedRow("loss-new", -1, base + 60_000),
    ]);
    expect(latest?.positionId).toBe("loss-new");
    expect(resolveEffectiveDailyChurnCap({ baseCap: 2, winCap: 4, latestClose: latest })).toBe(2);
  });

  it("loss followed by win -> latest close is the win -> elevates to win cap", async () => {
    const latest = await latestClosedObservation([
      closedRow("loss-old", -1, base),
      closedRow("win-new", 2.5, base + 60_000),
    ]);
    expect(latest?.positionId).toBe("win-new");
    expect(resolveEffectiveDailyChurnCap({ baseCap: 2, winCap: 4, latestClose: latest })).toBe(4);
  });

  it("ignores open positions newer than the latest close", async () => {
    const latest = await latestClosedObservation([
      closedRow("win-old", 5, base),
      makePosition({
        positionId: "open-new",
        poolAddress: POOL,
        timestamp: base + 120_000,
        closedAt: null,
        realizedPnlUsd: null,
      }),
    ]);
    expect(latest?.positionId).toBe("win-old");
    expect(resolveEffectiveDailyChurnCap({ baseCap: 2, winCap: 4, latestClose: latest })).toBe(4);
  });

  it("unpriced (NULL realized) newer close fails closed to base cap", async () => {
    const latest = await latestClosedObservation([
      closedRow("win-old", 5, base),
      closedRow("unpriced-new", null, base + 60_000),
    ]);
    expect(latest?.positionId).toBe("unpriced-new");
    expect(latest?.realizedPnlUsd).toBeNull();
    expect(resolveEffectiveDailyChurnCap({ baseCap: 2, winCap: 4, latestClose: latest })).toBe(2);
  });

  it("returns null when the pool has no closed positions", async () => {
    const latest = await latestClosedObservation([
      makePosition({ positionId: "open-only", poolAddress: POOL, timestamp: base }),
    ]);
    expect(latest).toBeNull();
    expect(resolveEffectiveDailyChurnCap({ baseCap: 2, winCap: 4, latestClose: latest })).toBe(2);
  });
});

// ─── Config loading + registry ───────────────────────────────────────────────

async function loadConfig(): Promise<AppConfig> {
  return Effect.runPromise(
    Effect.provide(
      Effect.gen(function* () {
        return yield* ConfigService;
      }),
      ConfigLive,
      { local: true },
    ),
  );
}

describe("CHURN_WIN_MAX_ENTRIES_PER_POOL_PER_DAY config", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("defaults to 0, is registered, sorted, and in the Tier 2 research registry", async () => {
    vi.stubEnv("CHURN_WIN_MAX_ENTRIES_PER_POOL_PER_DAY", "");
    const cfg = await loadConfig();
    expect(cfg.churnWinMaxEntriesPerPoolPerDay).toBe(0);
    expect(KNOWN_CONFIG_KEYS).toContain("CHURN_WIN_MAX_ENTRIES_PER_POOL_PER_DAY");
    expect([...KNOWN_CONFIG_KEYS]).toEqual([...KNOWN_CONFIG_KEYS].sort());
    expect(
      RESEARCH_FLAG_REGISTRY.some(
        (entry) => entry.key === "CHURN_WIN_MAX_ENTRIES_PER_POOL_PER_DAY",
      ),
    ).toBe(true);
  });

  it("loads, floors to an integer, and clamps to 0..20", async () => {
    vi.stubEnv("CHURN_WIN_MAX_ENTRIES_PER_POOL_PER_DAY", "4");
    expect((await loadConfig()).churnWinMaxEntriesPerPoolPerDay).toBe(4);
    vi.stubEnv("CHURN_WIN_MAX_ENTRIES_PER_POOL_PER_DAY", "2.9");
    expect((await loadConfig()).churnWinMaxEntriesPerPoolPerDay).toBe(2);
    vi.stubEnv("CHURN_WIN_MAX_ENTRIES_PER_POOL_PER_DAY", "99");
    expect((await loadConfig()).churnWinMaxEntriesPerPoolPerDay).toBe(20);
    vi.stubEnv("CHURN_WIN_MAX_ENTRIES_PER_POOL_PER_DAY", "-3");
    expect((await loadConfig()).churnWinMaxEntriesPerPoolPerDay).toBe(0);
  });

  it("warns at load when 0 < winCap <= baseCap (inert) and stays at baseCap", async () => {
    vi.stubEnv("CHURN_MAX_ENTRIES_PER_POOL_PER_DAY", "2");
    vi.stubEnv("CHURN_WIN_MAX_ENTRIES_PER_POOL_PER_DAY", "2");
    clearConfigWarnings();
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      const cfg = await loadConfig();
      expect(cfg.churnMaxEntriesPerPoolPerDay).toBe(2);
      expect(cfg.churnWinMaxEntriesPerPoolPerDay).toBe(2);
      const warning = configWarnings.find(
        (entry) => entry.name === "CHURN_WIN_MAX_ENTRIES_PER_POOL_PER_DAY",
      );
      expect(warning).toBeDefined();
      expect(warning!.applied).toContain("inert");
      const logged = warnSpy.mock.calls.map((call) => call.map(String).join(" ")).join("\n");
      expect(logged).toContain("CHURN_WIN_MAX_ENTRIES_PER_POOL_PER_DAY");
      expect(logged).toContain("inert");
      expect(
        resolveEffectiveDailyChurnCap({
          baseCap: cfg.churnMaxEntriesPerPoolPerDay,
          winCap: cfg.churnWinMaxEntriesPerPoolPerDay ?? 0,
          latestClose: { realizedPnlUsd: 5 },
        }),
      ).toBe(2);
    } finally {
      warnSpy.mockRestore();
    }
  });

  it("warns at load when the base cap is disabled (0) but a win ceiling is set", async () => {
    vi.stubEnv("CHURN_MAX_ENTRIES_PER_POOL_PER_DAY", "0");
    vi.stubEnv("CHURN_WIN_MAX_ENTRIES_PER_POOL_PER_DAY", "4");
    clearConfigWarnings();
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      const cfg = await loadConfig();
      expect(cfg.churnMaxEntriesPerPoolPerDay).toBe(0);
      expect(cfg.churnWinMaxEntriesPerPoolPerDay).toBe(4);
      const warning = configWarnings.find(
        (entry) => entry.name === "CHURN_WIN_MAX_ENTRIES_PER_POOL_PER_DAY",
      );
      expect(warning).toBeDefined();
      expect(warning!.applied).toContain("inert");
      const logged = warnSpy.mock.calls.map((call) => call.map(String).join(" ")).join("\n");
      expect(logged).toContain("CHURN_MAX_ENTRIES_PER_POOL_PER_DAY <= 0 disables the churn gate");
      expect(
        resolveEffectiveDailyChurnCap({
          baseCap: cfg.churnMaxEntriesPerPoolPerDay,
          winCap: cfg.churnWinMaxEntriesPerPoolPerDay ?? 0,
          latestClose: { realizedPnlUsd: 5 },
        }),
      ).toBe(0);
    } finally {
      warnSpy.mockRestore();
    }
  });

  it("stays silent when the win ceiling is active (0 < baseCap < winCap)", async () => {
    vi.stubEnv("CHURN_MAX_ENTRIES_PER_POOL_PER_DAY", "2");
    vi.stubEnv("CHURN_WIN_MAX_ENTRIES_PER_POOL_PER_DAY", "4");
    clearConfigWarnings();
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      await loadConfig();
      expect(
        configWarnings.some((entry) => entry.name === "CHURN_WIN_MAX_ENTRIES_PER_POOL_PER_DAY"),
      ).toBe(false);
      const logged = warnSpy.mock.calls.map((call) => call.map(String).join(" ")).join("\n");
      expect(logged).not.toContain("CHURN_WIN_MAX_ENTRIES_PER_POOL_PER_DAY is inert");
    } finally {
      warnSpy.mockRestore();
    }
  });
});

// ─── E2E live gate wiring ────────────────────────────────────────────────────

type SeedClose = {
  readonly id: string;
  readonly realizedPnlUsd: number | null;
  readonly closedAtOffsetMs: number;
  /** Seed a paper-exit row (`closedAt: null`, `paperExitedAt` set). */
  readonly paperExit?: boolean;
};

type RunOneCycleOptions = {
  readonly wrapDb?: NonNullable<Parameters<typeof makeTestLayer>[0]["wrapDb"]>;
  readonly memoryRecorded?: RecordedMemory[];
};

async function runOneCycle(
  configOverrides: Partial<AppConfig>,
  seedCloses: ReadonlyArray<SeedClose>,
  options: RunOneCycleOptions = {},
) {
  const layerOptions: Parameters<typeof makeTestLayer>[0] = {
    adapter: makeAdapter({
      [POOL]: makePool({
        address: POOL,
        tvlUsd: 200_000,
        volume24hUsd: 40_000,
        fees24hUsd: 400,
      }),
    }),
    datapi: {
      getPoolData: () =>
        Effect.succeed(
          makeDatapiStats({
            address: POOL,
            tvlUsd: 200_000,
            volume24hUsd: 40_000,
            fees24hUsd: 400,
          }),
        ),
    },
    configOverrides: {
      watchlistPools: [POOL],
      maxPositionsPerPool: 2,
      ...configOverrides,
    },
  };
  if (options.memoryRecorded !== undefined) {
    layerOptions.memoryRecorded = options.memoryRecorded;
  }
  if (options.wrapDb !== undefined) {
    layerOptions.wrapDb = options.wrapDb;
  }
  const layer = makeTestLayer(layerOptions);
  const now = Date.now();
  const test = Effect.gen(function* () {
    const db = yield* DbService;
    for (const row of seedCloses) {
      const closedAt = now + row.closedAtOffsetMs;
      const position = row.paperExit
        ? makePosition({
            positionId: row.id,
            poolAddress: POOL,
            positionPubKey: null,
            timestamp: closedAt - 1_000,
            closedAt: null,
            paperExitedAt: closedAt,
            realizedPnlUsd: row.realizedPnlUsd,
          })
        : closedRow(row.id, row.realizedPnlUsd, closedAt, closedAt - 1_000);
      yield* db.savePosition(position);
    }
    yield* runProgramCycle(program);
    const audit = yield* AuditService;
    return yield* audit.getRecentDecisions(50);
  });
  return Effect.runPromise(
    asOwner<Effect.Effect<ReadonlyArray<AuditDecisionRow>, Error, never>>(
      Effect.provide(test, layer),
    ),
  );
}

/** Drop the projected closed-PnL read so the gate takes its getClosedPositions fallback. */
function withoutProjectedClosedPnl(_base: DbApi): Partial<DbApi> {
  // makeTestLayer spreads `{ ...base, ...wrapDb(base) }`: an own enumerable
  // `undefined` value in the override object shadows the base method.
  const override: Partial<DbApi> = {};
  Object.defineProperty(override, "getClosedPnlObservations", {
    value: undefined,
    enumerable: true,
    configurable: true,
  });
  return override;
}

function churnRows(decisions: ReadonlyArray<AuditDecisionRow>): AuditDecisionRow[] {
  return decisions.filter((d) => d.reasoning.includes("[churn-guard]"));
}

describe("win-aware churn cap (E2E gate)", () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(Date.UTC(2026, 11, 30, 12, 0, 0));
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  const twoWinningCloses: ReadonlyArray<SeedClose> = [
    { id: "win-1", realizedPnlUsd: 3, closedAtOffsetMs: -120_000 },
    { id: "win-2", realizedPnlUsd: 2, closedAtOffsetMs: -60_000 },
  ];

  it("default win cap 0 keeps the exact legacy log/audit/memory strings at the base cap", async () => {
    const logs: string[] = [];
    const infoSpy = vi.spyOn(console, "info").mockImplementation((...args: unknown[]) => {
      logs.push(args.map((arg) => String(arg)).join(" "));
    });
    const memory: RecordedMemory[] = [];
    try {
      const decisions = await runOneCycle({ churnMaxEntriesPerPoolPerDay: 2 }, twoWinningCloses, {
        memoryRecorded: memory,
      });
      const rows = churnRows(decisions);
      expect(rows).toHaveLength(1);
      expect(rows[0]!.reasoning).toBe("[churn-guard] 2 entries today >= cap 2 — re-entry rationed");
      expect(rows[0]!.reasoning).not.toContain("(base cap");
      expect(rows[0]!.riskResult.reason).toBe("[churn-guard] daily cap 2");
      expect(rows[0]!.riskResult.approved).toBe(false);
      const skipLine = logs.find((line) => line.includes("[churn-guard] Skipping ENTER"));
      expect(skipLine).toBeDefined();
      expect(skipLine).toContain(`${POOL} — 2 entries today >= cap 2`);
      expect(skipLine).not.toContain("(base cap");
      const churnMemory = memory.find((entry) =>
        entry.content.includes("Churn guard blocked ENTER"),
      );
      expect(churnMemory?.content).toBe(
        `Churn guard blocked ENTER on ${POOL}: 2 entries today >= daily cap 2`,
      );
      expect(decisions.some((d) => d.action === "ENTER" && d.executed)).toBe(false);
    } finally {
      infoSpy.mockRestore();
    }
  }, 15_000);

  it("default-off performs zero extra closed-position lookups from the churn gate", async () => {
    let projectedCalls = 0;
    let closedPositionsCalls = 0;
    const decisions = await runOneCycle(
      { churnMaxEntriesPerPoolPerDay: 2, churnWinMaxEntriesPerPoolPerDay: 0 },
      twoWinningCloses,
      {
        wrapDb: (base) => ({
          getClosedPnlObservations: (query) => {
            projectedCalls += 1;
            return base.getClosedPnlObservations === undefined
              ? Effect.succeed([])
              : base.getClosedPnlObservations(query);
          },
          getClosedPositions: () => {
            closedPositionsCalls += 1;
            return base.getClosedPositions();
          },
        }),
      },
    );
    expect(projectedCalls).toBe(0);
    expect(closedPositionsCalls).toBe(0);
    expect(churnRows(decisions)).toHaveLength(1);
  }, 15_000);

  it("does not emit the win-bonus allow line when today's count is below the base cap", async () => {
    const logs: string[] = [];
    const infoSpy = vi.spyOn(console, "info").mockImplementation((...args: unknown[]) => {
      logs.push(args.map((arg) => String(arg)).join(" "));
    });
    try {
      const decisions = await runOneCycle(
        { churnMaxEntriesPerPoolPerDay: 4, churnWinMaxEntriesPerPoolPerDay: 6 },
        [{ id: "win-1", realizedPnlUsd: 3, closedAtOffsetMs: -60_000 }],
      );
      expect(churnRows(decisions)).toHaveLength(0);
      expect(logs.some((line) => line.includes("[churn-guard] Allowing ENTER"))).toBe(false);
    } finally {
      infoSpy.mockRestore();
    }
  }, 15_000);

  it("closed-PnL observation read failure warns and fails closed to base cap without crashing", async () => {
    const warnings: string[] = [];
    const warnSpy = vi.spyOn(console, "warn").mockImplementation((...args: unknown[]) => {
      warnings.push(args.map((arg) => String(arg)).join(" "));
    });
    try {
      const decisions = await runOneCycle(
        { churnMaxEntriesPerPoolPerDay: 2, churnWinMaxEntriesPerPoolPerDay: 4 },
        twoWinningCloses,
        {
          wrapDb: () => ({
            getClosedPnlObservations: () => Effect.fail(new Error("closed-pnl read failed")),
          }),
        },
      );
      const rows = churnRows(decisions);
      expect(rows).toHaveLength(1);
      expect(rows[0]!.reasoning).toBe(
        "[churn-guard] 2 entries today >= cap 2 (base cap 2, win-bonus not applied) — re-entry rationed",
      );
      const warning = warnings.find(
        (line) =>
          line.includes("[churn-guard]") && line.includes("closed-PnL observation read failed"),
      );
      expect(warning).toBeDefined();
      expect(warning).toContain(POOL);
      expect(warning).toContain("base cap 2");
    } finally {
      warnSpy.mockRestore();
    }
  }, 15_000);

  it("getClosedPositions fallback read failure warns and fails closed to base cap", async () => {
    const warnings: string[] = [];
    const warnSpy = vi.spyOn(console, "warn").mockImplementation((...args: unknown[]) => {
      warnings.push(args.map((arg) => String(arg)).join(" "));
    });
    try {
      const decisions = await runOneCycle(
        { churnMaxEntriesPerPoolPerDay: 2, churnWinMaxEntriesPerPoolPerDay: 4 },
        twoWinningCloses,
        {
          wrapDb: (base) => ({
            ...withoutProjectedClosedPnl(base),
            getClosedPositions: () => Effect.fail(new Error("closed positions read failed")),
          }),
        },
      );
      const rows = churnRows(decisions);
      expect(rows).toHaveLength(1);
      expect(rows[0]!.reasoning).toContain("cap 2 (base cap 2, win-bonus not applied)");
      const warning = warnings.find(
        (line) =>
          line.includes("[churn-guard]") && line.includes("closed-position fallback read failed"),
      );
      expect(warning).toBeDefined();
      expect(warning).toContain(POOL);
      expect(warning).toContain("base cap 2");
    } finally {
      warnSpy.mockRestore();
    }
  }, 15_000);

  it("getClosedPositions fallback elevates on a newer winning close", async () => {
    const decisions = await runOneCycle(
      { churnMaxEntriesPerPoolPerDay: 2, churnWinMaxEntriesPerPoolPerDay: 4 },
      [
        { id: "loss-old", realizedPnlUsd: -1, closedAtOffsetMs: -120_000 },
        { id: "win-new", realizedPnlUsd: 5, closedAtOffsetMs: -60_000 },
      ],
      { wrapDb: withoutProjectedClosedPnl },
    );
    expect(churnRows(decisions)).toHaveLength(0);
  }, 15_000);

  it("getClosedPositions fallback fails closed when the newer close is a loss", async () => {
    const decisions = await runOneCycle(
      { churnMaxEntriesPerPoolPerDay: 2, churnWinMaxEntriesPerPoolPerDay: 4 },
      [
        { id: "win-old", realizedPnlUsd: 5, closedAtOffsetMs: -120_000 },
        { id: "loss-new", realizedPnlUsd: -1, closedAtOffsetMs: -60_000 },
      ],
      { wrapDb: withoutProjectedClosedPnl },
    );
    const rows = churnRows(decisions);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.reasoning).toContain("cap 2 (base cap 2, win-bonus not applied)");
  }, 15_000);

  it("getClosedPositions fallback reads paperExitedAt-only rows (closedAt === null)", async () => {
    const winPaperExit = await runOneCycle(
      { churnMaxEntriesPerPoolPerDay: 2, churnWinMaxEntriesPerPoolPerDay: 4 },
      [
        { id: "loss-old", realizedPnlUsd: -1, closedAtOffsetMs: -120_000 },
        {
          id: "win-paper-new",
          realizedPnlUsd: 5,
          closedAtOffsetMs: -60_000,
          paperExit: true,
        },
      ],
      { wrapDb: withoutProjectedClosedPnl },
    );
    expect(churnRows(winPaperExit)).toHaveLength(0);

    const lossPaperExit = await runOneCycle(
      { churnMaxEntriesPerPoolPerDay: 2, churnWinMaxEntriesPerPoolPerDay: 4 },
      [
        { id: "win-old", realizedPnlUsd: 5, closedAtOffsetMs: -120_000 },
        {
          id: "loss-paper-new",
          realizedPnlUsd: -1,
          closedAtOffsetMs: -60_000,
          paperExit: true,
        },
      ],
      { wrapDb: withoutProjectedClosedPnl },
    );
    const rows = churnRows(lossPaperExit);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.reasoning).toContain("cap 2 (base cap 2, win-bonus not applied)");
  }, 30_000);

  it("getClosedPositions fallback tie-break: same-ms loss + win fails closed regardless of order", async () => {
    const orders: ReadonlyArray<ReadonlyArray<SeedClose>> = [
      [
        { id: "tie-win", realizedPnlUsd: 5, closedAtOffsetMs: -60_000 },
        { id: "tie-loss", realizedPnlUsd: -1, closedAtOffsetMs: -60_000 },
      ],
      [
        { id: "tie-loss", realizedPnlUsd: -1, closedAtOffsetMs: -60_000 },
        { id: "tie-win", realizedPnlUsd: 5, closedAtOffsetMs: -60_000 },
      ],
    ];
    for (const seed of orders) {
      const decisions = await runOneCycle(
        { churnMaxEntriesPerPoolPerDay: 2, churnWinMaxEntriesPerPoolPerDay: 4 },
        seed,
        { wrapDb: withoutProjectedClosedPnl },
      );
      const rows = churnRows(decisions);
      expect(rows).toHaveLength(1);
      expect(rows[0]!.reasoning).toContain("cap 2 (base cap 2, win-bonus not applied)");
    }
  }, 30_000);

  it("winning latest close elevates the cap to winCap and admits the 3rd entry", async () => {
    const logs: string[] = [];
    const infoSpy = vi.spyOn(console, "info").mockImplementation((...args: unknown[]) => {
      logs.push(args.map((arg) => String(arg)).join(" "));
    });
    try {
      const decisions = await runOneCycle(
        { churnMaxEntriesPerPoolPerDay: 2, churnWinMaxEntriesPerPoolPerDay: 4 },
        twoWinningCloses,
      );
      expect(churnRows(decisions)).toHaveLength(0);
      const allowLine = logs.find((line) => line.includes("[churn-guard] Allowing ENTER"));
      expect(allowLine).toBeDefined();
      expect(allowLine).toContain("2 entries today < cap 4");
      expect(allowLine).toContain("base cap 2");
      expect(allowLine).toContain("win-bonus applied");
    } finally {
      infoSpy.mockRestore();
    }
  }, 15_000);

  it("blocks at the win cap once today's count reaches it, naming win-bonus applied", async () => {
    const fourWinningCloses: ReadonlyArray<SeedClose> = [
      { id: "win-1", realizedPnlUsd: 1, closedAtOffsetMs: -240_000 },
      { id: "win-2", realizedPnlUsd: 1, closedAtOffsetMs: -180_000 },
      { id: "win-3", realizedPnlUsd: 1, closedAtOffsetMs: -120_000 },
      { id: "win-4", realizedPnlUsd: 2, closedAtOffsetMs: -60_000 },
    ];
    const decisions = await runOneCycle(
      { churnMaxEntriesPerPoolPerDay: 2, churnWinMaxEntriesPerPoolPerDay: 4 },
      fourWinningCloses,
    );
    const rows = churnRows(decisions);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.reasoning).toContain("cap 4");
    expect(rows[0]!.reasoning).toContain("base cap 2");
    expect(rows[0]!.reasoning).toContain("win-bonus applied");
    expect(rows[0]!.riskResult.reason).toContain("cap 4");
    expect(decisions.some((d) => d.action === "ENTER" && d.executed)).toBe(false);
  }, 15_000);

  it("losing latest close after an older win stays capped at base (chronological order)", async () => {
    const decisions = await runOneCycle(
      { churnMaxEntriesPerPoolPerDay: 2, churnWinMaxEntriesPerPoolPerDay: 4 },
      [
        { id: "win-old", realizedPnlUsd: 5, closedAtOffsetMs: -120_000 },
        { id: "loss-new", realizedPnlUsd: -1, closedAtOffsetMs: -60_000 },
      ],
    );
    const rows = churnRows(decisions);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.reasoning).toContain("cap 2");
    expect(rows[0]!.reasoning).toContain("win-bonus not applied");
    expect(decisions.some((d) => d.action === "ENTER" && d.executed)).toBe(false);
  }, 15_000);

  it("unpriced latest close stays capped at base even after an older win", async () => {
    const decisions = await runOneCycle(
      { churnMaxEntriesPerPoolPerDay: 2, churnWinMaxEntriesPerPoolPerDay: 4 },
      [
        { id: "win-old", realizedPnlUsd: 5, closedAtOffsetMs: -120_000 },
        { id: "unpriced-new", realizedPnlUsd: null, closedAtOffsetMs: -60_000 },
      ],
    );
    const rows = churnRows(decisions);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.reasoning).toContain("cap 2");
    expect(rows[0]!.reasoning).toContain("win-bonus not applied");
  }, 15_000);
});
