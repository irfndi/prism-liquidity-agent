/**
 * Pool re-entry cooldown: multi-writer merge + OOR escalation.
 *
 * `setPoolCooldown` is an INSERT OR REPLACE, so two positions exiting the same
 * pool in one cycle each write the whole row: the second writer can silently
 * SHORTEN an active cooldown or wipe the OOR escalation counter. Every writer
 * therefore merges by max horizon (`mergePoolCooldown`) — the longer horizon
 * and its reason win, and the escalation counter is monotonic.
 *
 * The model drives that write path the way the engine does (count first, then
 * duration, then merge) and asserts the properties a REPLACE-based store can
 * only preserve through the merge.
 */
import { assert, choice, host, test, type Choice } from "@anomaly/tear/mbt";
import {
  computeCooldownForExit,
  mergePoolCooldown,
  nextOorExitCount,
  type ExitCooldownConfig,
  type ExitCooldownTrigger,
} from "../engine/cooldown.js";
import type { PoolCooldown } from "../engine/types.js";

const POOL = "CoolPool111111111111111111111111111111111111";
const BASE_NOW = 1_700_000_000_000;
const OOR_COOLDOWN_MS = 14_400_000;
const MINUTE_MS = 60_000;

const CONFIG: ExitCooldownConfig = {
  oorCooldownMs: OOR_COOLDOWN_MS,
  repeatOorCooldownMs: 43_200_000,
  maxOorCooldownExits: 3,
  feeDensityCooldowns: true,
  feeDensityCooldownMinMs: 5 * MINUTE_MS,
  feeDensityHighPct: 0.02,
  feeDensityLowPct: 0.001,
};

type Act =
  | { op: "exit"; trigger: ExitCooldownTrigger; density: number | null }
  | { op: "advance"; byMs: number };

interface WriteTrace {
  readonly trigger: ExitCooldownTrigger;
  readonly density: number | null;
  readonly beforeUntil: number;
  readonly beforeCount: number;
  readonly beforeReason: string | null;
  readonly candidateUntil: number;
  readonly afterUntil: number;
  readonly afterCount: number;
  readonly afterReason: string;
  readonly now: number;
}

interface App {
  now: number;
  persisted: PoolCooldown | null;
  last: WriteTrace | null;
}

interface Snap {
  readonly now: number;
  readonly persisted: PoolCooldown | null;
  readonly last: WriteTrace | null;
}

const cooldownHost = host<App, Act, { op: string }, Snap>({
  open: () => ({ now: BASE_NOW, persisted: null, last: null }),
  act: (app, action) => {
    if (action.op === "advance") {
      app.now += action.byMs;
      return { op: "advance" };
    }
    // The engine's write path: read the persisted row, compute, then merge.
    const before = app.persisted;
    const beforeCount = before?.consecutiveOorExits ?? 0;
    const count = nextOorExitCount(action.trigger, beforeCount);
    const durationMs = computeCooldownForExit({
      trigger: action.trigger,
      consecutiveOorExits: beforeCount,
      config: CONFIG,
      feeDensityPpmPerDay: action.density,
    });
    const candidate: PoolCooldown = {
      poolAddress: POOL,
      cooldownUntil: app.now + durationMs,
      reason: action.trigger,
      consecutiveOorExits: count,
    };
    const merged = mergePoolCooldown(before, candidate);
    app.persisted = merged;
    app.last = {
      trigger: action.trigger,
      density: action.density,
      beforeUntil: before?.cooldownUntil ?? Number.NEGATIVE_INFINITY,
      beforeCount,
      beforeReason: before?.reason ?? null,
      candidateUntil: candidate.cooldownUntil,
      afterUntil: merged.cooldownUntil,
      afterCount: merged.consecutiveOorExits,
      afterReason: merged.reason,
      now: app.now,
    };
    return { op: action.op };
  },
  observe: (app) => ({ now: app.now, persisted: app.persisted, last: app.last }),
});

function assertHorizonNeverShrinks(snap: Snap): void {
  const { last, persisted } = snap;
  if (last === null || persisted === null) return;
  assert(
    last.afterUntil >= last.beforeUntil,
    "cooldown-horizon-never-shrinks",
    `write ${last.trigger} @${last.now} shrank cooldown from ${last.beforeUntil} to ${last.afterUntil}`,
  );
  assert(
    last.afterUntil >= last.candidateUntil,
    "cooldown-write-fits-its-own-request",
    `write ${last.trigger} @${last.now} produced ${last.afterUntil} but requested ${last.candidateUntil}`,
  );
}

function assertWriteExtendsIntoFuture(snap: Snap): void {
  const { last, persisted } = snap;
  if (last === null || persisted === null) return;
  assert(
    persisted.cooldownUntil > last.now,
    "cooldown-write-extends-past-now",
    `write ${last.trigger} @${last.now} left cooldownUntil=${persisted.cooldownUntil}`,
  );
}

function assertEscalationMonotonic(snap: Snap): void {
  const { last, persisted } = snap;
  if (last === null || persisted === null) return;
  assert(
    last.afterCount >= last.beforeCount,
    "oor-count-monotonic",
    `write ${last.trigger} dropped consecutiveOorExits from ${last.beforeCount} to ${last.afterCount}`,
  );
  if (last.trigger === "low-yield") {
    assert(
      last.afterCount === last.beforeCount,
      "low-yield-exit-keeps-oor-history",
      `low-yield exit moved consecutiveOorExits ${last.beforeCount} -> ${last.afterCount}`,
    );
  } else {
    assert(
      last.afterCount === last.beforeCount + 1,
      "oor-exit-advances-counter-once",
      `oor exit moved consecutiveOorExits ${last.beforeCount} -> ${last.afterCount}`,
    );
  }
}

function assertReasonMatchesWinningHorizon(snap: Snap): void {
  const { last } = snap;
  if (last === null) return;
  const candidateWins = last.candidateUntil > last.beforeUntil;
  const expected = candidateWins ? last.trigger : (last.beforeReason ?? last.trigger);
  assert(
    last.afterReason === expected,
    "cooldown-reason-follows-winning-horizon",
    `write ${last.trigger} kept reason ${last.afterReason}, expected ${expected} (existing ${last.beforeUntil}/${String(last.beforeReason)}, candidate ${last.candidateUntil})`,
  );
}

function assertCountMatchesHorizonEscalation(snap: Snap): void {
  const { last, persisted } = snap;
  if (last === null || persisted === null || last.trigger !== "oor") return;
  const escalated = last.beforeCount + 1 >= CONFIG.maxOorCooldownExits;
  const expectedDuration = escalated ? CONFIG.repeatOorCooldownMs : CONFIG.oorCooldownMs;
  assert(
    last.candidateUntil - last.now === expectedDuration,
    "oor-cooldown-escalates-at-threshold",
    `oor exit #${last.beforeCount + 1} scheduled ${last.candidateUntil - last.now}ms, expected ${expectedDuration}ms`,
  );
}

function assertLowYieldDensityBanded(snap: Snap): void {
  const { last } = snap;
  if (last === null || last.trigger !== "low-yield") return;
  const duration = last.candidateUntil - last.now;
  const floorMs =
    last.density !== null && last.density >= Math.round(CONFIG.feeDensityHighPct * 1_000_000)
      ? CONFIG.feeDensityCooldownMinMs
      : null;
  if (
    floorMs === null &&
    last.density !== null &&
    last.density > Math.round(CONFIG.feeDensityLowPct * 1_000_000)
  ) {
    assert(
      duration <= CONFIG.oorCooldownMs && duration >= CONFIG.feeDensityCooldownMinMs,
      "low-yield-density-interpolates-in-band",
      `density ${last.density} produced ${duration}ms outside [${CONFIG.feeDensityCooldownMinMs}, ${CONFIG.oorCooldownMs}]`,
    );
    return;
  }
  assert(
    duration === CONFIG.oorCooldownMs || duration === CONFIG.feeDensityCooldownMinMs,
    "low-yield-density-saturates-to-band-edge",
    `density ${String(last.density)} produced ${duration}ms, expected a band edge (${CONFIG.feeDensityCooldownMinMs} or ${CONFIG.oorCooldownMs})`,
  );
}

export default test<Act, undefined, { cooldown: typeof cooldownHost }>({
  id: "pool-cooldown-merge-and-oor-escalation",
  description:
    "multi-writer pool cooldowns never shrink, the OOR counter is monotonic, and only OOR exits escalate",
  maxSteps: 8,
  hosts: { cooldown: cooldownHost },
  choices(): Choice<Act>[] {
    return [
      choice<Act>({ op: "exit", trigger: "oor", density: null }, 3),
      choice<Act>({ op: "exit", trigger: "low-yield", density: null }, 2),
      choice<Act>({ op: "exit", trigger: "low-yield", density: 50_000 }, 2),
      choice<Act>({ op: "exit", trigger: "low-yield", density: 100 }, 1),
      choice<Act>({ op: "advance", byMs: 60_000 }, 2),
      choice<Act>({ op: "advance", byMs: 4 * 3_600_000 }, 2),
    ];
  },
  act(w, action) {
    w.hosts.cooldown.send(action);
  },
  check(w) {
    const snap = w.snapshots.cooldown;
    assertHorizonNeverShrinks(snap);
    assertWriteExtendsIntoFuture(snap);
    assertEscalationMonotonic(snap);
    assertReasonMatchesWinningHorizon(snap);
    assertCountMatchesHorizonEscalation(snap);
    assertLowYieldDensityBanded(snap);
  },
});
