/**
 * Stale position-read guard (2026-12-14 field incident): when every live
 * `getPositionValueUsd` read fails, the fallback (blind) mark must not drive
 * mark-projection EXITs (loss-cap, TA-exhaustion, trailing stop), adds on
 * the pool must stop, HOLDs must carry `[stale-read]` with one warning per
 * episode, and past the hard limit a confidence-1 EXIT must be forced.
 * A successful read resets the episode; paper mode is unaffected.
 *
 * Mutation check: disabling the tracker (recordFailure/status no-ops) makes
 * the loss-cap, forced-exit and TA assertions below fail — the blind-mark
 * exits fire exactly as they did in the incident.
 */
import { describe, it, expect } from "vitest";
import * as Effect from "effect/Effect";
import { program } from "../engine/program.js";
import { AuditService, DbService } from "../engine/services.js";
import {
  StalePositionReadTracker,
  effectiveStaleExitMs,
  type StalePositionReadThresholds,
} from "../engine/stale-position-read.js";
import {
  makeTestLayer,
  makeAdapter,
  makePool,
  makePosition,
  asOwner,
  type RecordedMemory,
  runProgramCycle,
} from "./helpers.js";
import type { AppConfig } from "../engine/config-service.js";

const POOL = "StaleReadPool1111111111111111111111111111111";
const POS_ID = "live-stale-read-pos";
const PUBKEY = "LiveStalePubkey22222222222222222222222222";
// 39 flat closes + one uptick: RSI(2)=100, %B=1.59, above BB-upper (TA vote).
const TRIGGER_CLOSES: readonly number[] = [...Array<number>(39).fill(90), 90.9];

const THRESHOLDS: StalePositionReadThresholds = { staleMs: 300_000, staleExitMs: 1_800_000 };

describe("StalePositionReadTracker (unit)", () => {
  it("goes fresh → stale → forced, with episodeStarted exactly once", () => {
    const tracker = new StalePositionReadTracker();
    tracker.recordSuccess("p1", 1_000_000);
    const early = tracker.recordFailure("p1", 1_000_000 + 299_999, THRESHOLDS);
    expect(early.stale).toBe(false);
    expect(early.episodeStarted).toBe(false);
    const crossing = tracker.recordFailure("p1", 1_000_000 + 300_000, THRESHOLDS);
    expect(crossing.stale).toBe(true);
    expect(crossing.forcedExit).toBe(false);
    expect(crossing.episodeStarted).toBe(true);
    const again = tracker.recordFailure("p1", 1_000_000 + 600_000, THRESHOLDS);
    expect(again.stale).toBe(true);
    expect(again.episodeStarted).toBe(false);
    const forced = tracker.recordFailure("p1", 1_000_000 + 1_800_000, THRESHOLDS);
    expect(forced.forcedExit).toBe(true);
    expect(forced.episodeStarted).toBe(false);
    expect(forced.sinceLastSuccessMs).toBe(1_800_000);
  });

  it("anchors the grace window on the first observed failure (since = 0)", () => {
    const tracker = new StalePositionReadTracker();
    const first = tracker.recordFailure("p1", 9_999_999_999, THRESHOLDS);
    expect(first.sinceLastSuccessMs).toBe(0);
    expect(first.stale).toBe(false);
    expect(first.forcedExit).toBe(false);
  });

  it("recordSuccess resets the episode so the next one warns again", () => {
    const tracker = new StalePositionReadTracker();
    tracker.recordSuccess("p1", 0);
    expect(tracker.recordFailure("p1", 300_000, THRESHOLDS).episodeStarted).toBe(true);
    tracker.recordSuccess("p1", 400_000);
    expect(tracker.status("p1", 400_001, THRESHOLDS).stale).toBe(false);
    expect(tracker.recordFailure("p1", 700_000, THRESHOLDS).episodeStarted).toBe(true);
  });

  it("status() peeks without consuming the warn-once episode flag", () => {
    const tracker = new StalePositionReadTracker();
    tracker.recordSuccess("p1", 0);
    const peek = tracker.status("p1", 300_000, THRESHOLDS);
    expect(peek.stale).toBe(true);
    expect(peek.episodeStarted).toBe(false);
    expect(tracker.recordFailure("p1", 300_001, THRESHOLDS).episodeStarted).toBe(true);
    expect(tracker.recordFailure("p1", 300_002, THRESHOLDS).episodeStarted).toBe(false);
  });

  it("honours the disable switches and the exit-threshold clamp", () => {
    const tracker = new StalePositionReadTracker();
    tracker.recordSuccess("p1", 0);
    const disabled = { staleMs: 0, staleExitMs: 1_800_000 };
    expect(tracker.recordFailure("p1", 99_000_000, disabled)).toEqual({
      stale: false,
      forcedExit: false,
      episodeStarted: false,
      sinceLastSuccessMs: 0,
    });
    const noForced = { staleMs: 300_000, staleExitMs: 0 };
    const staleOnly = tracker.recordFailure("p1", 99_000_000, noForced);
    expect(staleOnly.stale).toBe(true);
    expect(staleOnly.forcedExit).toBe(false);
    expect(effectiveStaleExitMs({ staleMs: 300_000, staleExitMs: 100_000 })).toBe(300_000);
    expect(effectiveStaleExitMs({ staleMs: 300_000, staleExitMs: 0 })).toBe(0);
    expect(effectiveStaleExitMs({ staleMs: 0, staleExitMs: 1_800_000 })).toBe(0);
  });

  it("prune/forget drop state; a backwards clock clamps since to 0", () => {
    const tracker = new StalePositionReadTracker();
    tracker.recordSuccess("p1", 1_000);
    tracker.recordSuccess("p2", 1_000);
    expect(tracker.recordFailure("p1", 500, THRESHOLDS).sinceLastSuccessMs).toBe(0);
    tracker.prune(new Set(["p2"]));
    expect(tracker.status("p1", 1_000_000_000, THRESHOLDS).stale).toBe(false);
    expect(tracker.status("p2", 1_000_000_000, THRESHOLDS).sinceLastSuccessMs).toBeGreaterThan(0);
    tracker.forget("p2");
    expect(tracker.status("p2", 1_000_000_000, THRESHOLDS).sinceLastSuccessMs).toBe(0);
  });
});

// ─── Program-loop integration ────────────────────────────────────────────────

interface StaleRow {
  action: string;
  reasoning: string;
  confidence: number;
  executed: boolean;
  timestamp: number;
}

interface ScenarioOpts {
  /** Adapter mark by ms since the first read: value = success, null = failed read. */
  markAt: (elapsedMs: number) => number | null;
  staleMs: number;
  staleExitMs: number;
  runMs: number;
  paperTrading?: boolean;
  currentPrice?: number;
  maxPositionLossPct?: number;
  positionAgeMs?: number;
  seedTaCloses?: boolean;
  positionMode?: string;
  config?: Partial<AppConfig>;
  /** Stop as soon as the audit trail satisfies this predicate. */
  done?: (rows: ReadonlyArray<StaleRow>) => boolean;
  /** Completed-cycle boundary count for deterministic waits (instead of runMs). */
  cycles?: number;
}

interface ScenarioResult {
  rows: ReadonlyArray<StaleRow>;
  memories: RecordedMemory[];
  startMs: number;
}

async function runScenario(opts: ScenarioOpts): Promise<ScenarioResult> {
  const now = Date.now();
  const clock = { startMs: now };
  let anchored = false;
  const adapter = makeAdapter(
    {
      [POOL]: makePool({ address: POOL, currentPrice: opts.currentPrice ?? 60, timestamp: now }),
    },
    {
      getPositionValueUsd: () => {
        if (!anchored) {
          anchored = true;
          clock.startMs = Date.now();
        }
        return Effect.succeed(opts.markAt(Date.now() - clock.startMs));
      },
    },
  );
  const memories: RecordedMemory[] = [];
  const layer = makeTestLayer({
    adapter,
    memoryRecorded: memories,
    configOverrides: {
      watchlistPools: [POOL],
      scanIntervalMs: 300,
      paperTrading: opts.paperTrading ?? false,
      positionStaleReadMs: opts.staleMs,
      positionStaleExitMs: opts.staleExitMs,
      maxPositionLossPct: opts.maxPositionLossPct ?? 0.1,
      ...opts.config,
    },
  });
  const test = Effect.gen(function* () {
    const db = yield* DbService;
    if (opts.seedTaCloses === true) {
      for (const [index, close] of TRIGGER_CLOSES.entries()) {
        yield* db.saveSnapshot({
          poolAddress: POOL,
          timestamp: now - (TRIGGER_CLOSES.length - index) * 30_000,
          activeBinId: 5000,
          tvlUsd: 100_000,
          volume24hUsd: 30_000,
          fees24hUsd: 300,
          apr: 30,
          currentPrice: close,
          binStep: 10,
          tokenXSymbol: "SOL",
          tokenYSymbol: "USDC",
          binArray: { lowerBinId: 4980, upperBinId: 5020, bins: [], activeBinId: 5000 },
          statsSource: "datapi",
        });
      }
    }
    yield* db.savePosition(
      makePosition({
        poolAddress: POOL,
        positionId: POS_ID,
        positionPubKey: PUBKEY,
        positionMode: opts.positionMode ?? null,
        timestamp: now - (opts.positionAgeMs ?? 3_600_000),
        depositedUsd: 1_000,
        currentValueUsd: 1_000,
        entryPriceUsd: 100,
        entryAmountXUsd: 500,
        entryAmountYUsd: 500,
      }),
    );
    const audit = yield* AuditService;
    if (opts.done) {
      const done = opts.done;
      const deadline = Date.now() + opts.runMs;
      const waitForRows = Effect.gen(function* () {
        while (Date.now() < deadline) {
          const rows = asOwner<ReadonlyArray<StaleRow>>(yield* audit.getRecentDecisions(200));
          if (done(rows)) return true;
          yield* Effect.sleep(25);
        }
        return false;
      });
      yield* Effect.raceFirst(program, waitForRows);
    } else if (opts.cycles !== undefined) {
      yield* runProgramCycle(program, { cycles: opts.cycles, fallbackMs: opts.runMs });
    } else {
      yield* runProgramCycle(program, { fallbackMs: opts.runMs });
    }
    return asOwner<ReadonlyArray<StaleRow>>(yield* audit.getRecentDecisions(200));
  });
  const rows = await Effect.runPromise(
    asOwner<Effect.Effect<ReadonlyArray<StaleRow>, Error, never>>(Effect.provide(test, layer)),
  );
  return { rows, memories, startMs: clock.startMs };
}

function staleWarnings(memories: RecordedMemory[]): RecordedMemory[] {
  return memories.filter(
    (m) => m.category === "warning" && m.content.includes("live mark read failing"),
  );
}

describe("stale-read guard (program loop, live mode)", () => {
  it("suppresses the loss-cap on a blind mark, tags HOLD, warns once, recovers on a fresh read", async () => {
    // Fresh healthy mark → reads fail (fallback $800 breaches a 10% cap) →
    // fresh breaching mark again. Only the last phase may exit.
    const { rows, memories, startMs } = await runScenario({
      staleMs: 200,
      staleExitMs: 60_000,
      runMs: 4_200,
      markAt: (elapsed) => (elapsed < 250 ? 1_000 : elapsed < 2_400 ? null : 800),
      done: (rows) =>
        rows.some((r) => r.action === "EXIT" && r.reasoning.includes("[position-loss-cap]")),
    });
    const staleHolds = rows.filter(
      (r) => r.action === "HOLD" && r.reasoning.includes("[stale-read]"),
    );
    expect(staleHolds.length, "stale HOLDs must be tagged [stale-read]").toBeGreaterThan(0);
    const lossCapExits = rows.filter(
      (r) => r.action === "EXIT" && r.reasoning.includes("[position-loss-cap]"),
    );
    expect(lossCapExits.length, "loss-cap must fire once the read recovers").toBeGreaterThan(0);
    // Every loss-cap EXIT is post-recovery (the mock-wallet live executor
    // cannot close, so the decision repeats per cycle after recovery).
    expect(Math.min(...lossCapExits.map((r) => r.timestamp))).toBeGreaterThanOrEqual(
      startMs + 2_400,
    );
    expect(staleWarnings(memories)).toHaveLength(1);
    const firstStaleAt = Math.min(...staleHolds.map((r) => r.timestamp));
    const lateEnters = rows.filter((r) => r.action === "ENTER" && r.timestamp >= firstStaleAt);
    expect(lateEnters, "adds must be blocked while stale").toHaveLength(0);
  }, 15_000);

  it("forces a confidence-1 EXIT past the hard limit, with no mark-based exit before it", async () => {
    const { rows, memories, startMs } = await runScenario({
      staleMs: 200,
      staleExitMs: 900,
      runMs: 3_500,
      markAt: (elapsed) => (elapsed < 250 ? 1_000 : null),
      done: (rows) => rows.some((r) => r.action === "EXIT" && r.reasoning.includes("[stale-read]")),
    });
    const forced = rows.filter((r) => r.action === "EXIT" && r.reasoning.includes("[stale-read]"));
    expect(forced.length, "forced stale-read EXIT must fire past the hard limit").toBeGreaterThan(
      0,
    );
    expect(forced[0]?.confidence).toBe(1);
    expect(forced[0]?.reasoning).toContain("forced EXIT");
    expect(Math.min(...forced.map((r) => r.timestamp))).toBeGreaterThanOrEqual(startMs + 900);
    const markExits = rows.filter(
      (r) =>
        r.action === "EXIT" &&
        (r.reasoning.includes("[position-loss-cap]") || r.reasoning.includes("[trailing-stop]")),
    );
    expect(markExits, "no mark-projection exit may fire on the blind mark").toHaveLength(0);
    expect(staleWarnings(memories)).toHaveLength(1);
  }, 15_000);

  it("TA-exhaustion does not fire on a stale mark once the confluence matures", async () => {
    const { rows } = await runScenario({
      staleMs: 200,
      staleExitMs: 60_000,
      runMs: 3_500,
      cycles: 4,
      currentPrice: 90,
      maxPositionLossPct: 0.35,
      positionAgeMs: 1_000,
      seedTaCloses: true,
      config: { taExhaustionMinHoldMs: 1_200 },
      markAt: (elapsed) => (elapsed < 250 ? 950 : null),
    });
    expect(
      rows.some((r) => r.reasoning.includes("[ta-exhaustion]")),
      "TA-exhaustion must stay silent on a blind mark",
    ).toBe(false);
    expect(rows.some((r) => r.action === "HOLD" && r.reasoning.includes("[stale-read]"))).toBe(
      true,
    );
  }, 15_000);

  it("paper mode is unaffected: the guard is a no-op and the loss-cap still fires", async () => {
    const { rows, memories } = await runScenario({
      staleMs: 1,
      staleExitMs: 1,
      runMs: 2_000,
      paperTrading: true,
      markAt: () => null,
    });
    expect(
      rows.some((r) => r.action === "EXIT" && r.reasoning.includes("[position-loss-cap]")),
      "paper loss-cap must keep firing on the local mark",
    ).toBe(true);
    expect(rows.some((r) => r.reasoning.includes("[stale-read]"))).toBe(false);
    expect(staleWarnings(memories)).toHaveLength(0);
  }, 15_000);

  it("forces a stale-read EXIT for a hot-window position past the hard limit", async () => {
    const { rows, startMs } = await runScenario({
      staleMs: 200,
      staleExitMs: 900,
      runMs: 3_000,
      positionAgeMs: 60_000,
      positionMode: "hot-window",
      config: {
        hotWindowEnabled: true,
        hotWindowHoldMaxMs: 3_600_000,
        hotWindowMaxTripsPerDay: 0,
      },
      markAt: (elapsed) => (elapsed < 250 ? 1_000 : null),
      done: (rows) => rows.some((r) => r.action === "EXIT" && r.reasoning.includes("[stale-read]")),
    });
    const forced = rows.filter((r) => r.action === "EXIT" && r.reasoning.includes("[stale-read]"));
    expect(
      forced.length,
      "hot-window position must still get the forced stale EXIT",
    ).toBeGreaterThan(0);
    expect(forced[0]?.confidence).toBe(1);
    expect(Math.min(...forced.map((r) => r.timestamp))).toBeGreaterThanOrEqual(startMs + 900);
  }, 15_000);

  it("does not duplicate a hot-window EXIT already emitted by the hot lane", async () => {
    const { rows } = await runScenario({
      staleMs: 200,
      staleExitMs: 900,
      runMs: 3_000,
      positionAgeMs: 3_600_000,
      positionMode: "hot-window",
      config: {
        hotWindowEnabled: true,
        hotWindowHoldMaxMs: 60_000,
        hotWindowMaxTripsPerDay: 0,
      },
      markAt: (elapsed) => (elapsed < 250 ? 1_000 : null),
      done: (rows) =>
        rows.some((r) => r.action === "EXIT" && r.reasoning.includes("[hot-window:timebox]")),
    });
    expect(
      rows.some((r) => r.action === "EXIT" && r.reasoning.includes("[hot-window:timebox]")),
      "hot lane's timebox EXIT must remain",
    ).toBe(true);
    expect(
      rows.filter((r) => r.action === "EXIT" && r.reasoning.includes("[stale-read]")),
      "stale forced EXIT must not duplicate an EXIT already emitted for the hot position",
    ).toHaveLength(0);
  }, 15_000);
});

// ─── Paper mark provenance (cached pool inputs) ──────────────────────────────

const PAPER_POOL = "PaperCachedPricePool1111111111111111111111111";
const PAPER_POS_ID = "paper-cached-price-pos";
const ENTRY_PRICE_USD = 100;
// CLMM mark on the 4980-5020 range (binStep 10) at this price: $502.51 on a
// $1,000 deposit — a ~50% loss, far past a 20% cap.
const CRASHED_PRICE_USD = 50;

/** Live pool-read behaviour the scenario flips between phases. */
interface PoolReadFeed {
  mode: "fail" | "fresh";
  price: number;
}

/**
 * CodeRabbit #4984937257: `refreshPositionValue` stamped
 * `valueMarkKnown = true` on EVERY paper position, but a paper mark is priced
 * from `pool.currentPrice` — which the degraded exit context may source from
 * `lastKnownPoolStates` or a DB snapshot. The loss-cap and trailing-stop
 * guards could then fire a real EXIT off a cached price (an old crash print
 * while the market had already recovered). A paper mark reports known ONLY
 * when the pool inputs came from a fresh read.
 */
describe("paper mark provenance (cached pool inputs)", () => {
  it("suppresses mark-based exits on a cached pool price, then exits on a fresh crash", async () => {
    const now = Date.now();
    // Every live read fails in phase 1: the only pool state left is the stale
    // snapshot seeded below (a crash print from before the recovery).
    const feed: PoolReadFeed = { mode: "fail", price: ENTRY_PRICE_USD };
    const adapter = makeAdapter(
      {},
      {
        getPoolState: () => {
          if (feed.mode === "fail") return Effect.fail(new Error("rpc down"));
          return Effect.succeed(
            makePool({ address: PAPER_POOL, currentPrice: feed.price, timestamp: Date.now() }),
          );
        },
      },
    );
    const layer = makeTestLayer({
      adapter,
      configOverrides: {
        watchlistPools: [PAPER_POOL],
        scanIntervalMs: 300,
        paperTrading: true,
        maxPositionLossPct: 0.2,
        trailingStopConfirmCycles: 1,
      },
    });
    const test = Effect.gen(function* () {
      const db = yield* DbService;
      yield* db.saveSnapshot({
        poolAddress: PAPER_POOL,
        timestamp: now - 60_000,
        activeBinId: 5000,
        tvlUsd: 100_000,
        volume24hUsd: 30_000,
        fees24hUsd: 300,
        apr: 30,
        currentPrice: CRASHED_PRICE_USD,
        binStep: 10,
        tokenXSymbol: "SOL",
        tokenYSymbol: "USDC",
        binArray: { lowerBinId: 4980, upperBinId: 5020, bins: [], activeBinId: 5000 },
        statsSource: "datapi",
      });
      yield* db.savePosition(
        makePosition({
          poolAddress: PAPER_POOL,
          positionId: PAPER_POS_ID,
          positionPubKey: null,
          timestamp: now - 3_600_000,
          depositedUsd: 1_000,
          currentValueUsd: 1_000,
          entryPriceUsd: ENTRY_PRICE_USD,
          entryAmountXUsd: 500,
          entryAmountYUsd: 500,
        }),
      );
      const audit = yield* AuditService;
      const markExits = (rows: ReadonlyArray<StaleRow>) =>
        rows.filter(
          (r) =>
            r.action === "EXIT" &&
            (r.reasoning.includes("[position-loss-cap]") ||
              r.reasoning.includes("[trailing-stop]")),
        );
      // Phase 1 — every live pool read fails, so the degraded exit context
      // reuses the stale crash snapshot.
      yield* runProgramCycle(program, { cycles: 2, fallbackMs: 5_000 });
      const afterCached = asOwner<ReadonlyArray<StaleRow>>(yield* audit.getRecentDecisions(200));
      expect(
        markExits(afterCached).map((r) => r.reasoning),
        "a cached pool price must not fire a mark-based EXIT",
      ).toEqual([]);
      // Phase 2 — the market recovered and reads succeed again: the paper mark
      // reprices to the anchor, so the stale crash must not have exited either.
      feed.mode = "fresh";
      yield* runProgramCycle(program, { cycles: 2, fallbackMs: 5_000 });
      const afterRecovery = asOwner<ReadonlyArray<StaleRow>>(yield* audit.getRecentDecisions(200));
      expect(
        markExits(afterRecovery).map((r) => r.reasoning),
        "a recovered fresh read must not inherit the cached crash",
      ).toEqual([]);
      // Phase 3 — a CURRENT crash print: the freshness guard delays mark-based
      // exits, it never disables them.
      feed.price = CRASHED_PRICE_USD;
      yield* runProgramCycle(program, { cycles: 2, fallbackMs: 5_000 });
      return asOwner<ReadonlyArray<StaleRow>>(yield* audit.getRecentDecisions(200));
    });
    const rows = await Effect.runPromise(
      asOwner<Effect.Effect<ReadonlyArray<StaleRow>, Error, never>>(Effect.provide(test, layer)),
    );
    expect(
      rows.some((r) => r.action === "EXIT" && r.reasoning.includes("[position-loss-cap]")),
      "a fresh crash print must still fire the loss cap",
    ).toBe(true);
  }, 30_000);
});
