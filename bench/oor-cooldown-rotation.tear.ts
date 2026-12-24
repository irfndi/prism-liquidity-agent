import { assert, choice, host, test, type Choice } from "@anomaly/tear/mbt";
import {
  computeCooldownForExit,
  mergePoolCooldown,
  nextOorExitCount,
  type ExitCooldownConfig,
  type ExitCooldownTrigger,
} from "../engine/cooldown.js";
import { isRotationArmValid } from "../engine/market-runner.js";
import type { PoolCooldown } from "../engine/types.js";

const HOUR = 3_600_000;
const BASE_NOW = 10_000_000;
const ARM_TTL_MS = 1_800_000;
const RUNNER_MIN_APR = 500;
const RUNNER_POOL = "RotationRunner11111111111111111111111111111";
const CONFIG: ExitCooldownConfig = {
  oorCooldownMs: 4 * HOUR,
  repeatOorCooldownMs: 12 * HOUR,
  maxOorCooldownExits: 3,
  feeDensityCooldowns: true,
  feeDensityCooldownMinMs: 1 * HOUR,
  feeDensityHighPct: 0.005,
  feeDensityLowPct: 0.0005,
};

type DensityPreset = "null" | "high" | "mid" | "low" | "nan";
type ArmPreset =
  | "freshQualified"
  | "staleQualified"
  | "futureQualified"
  | "freshLowApr"
  | "freshUnmeasured"
  | "malformed";

const DENSITY_BY_PRESET: Record<DensityPreset, number | null> = {
  null: null,
  high: 10_000,
  mid: 2_500,
  low: 100,
  nan: Number.NaN,
};

type Act =
  | { op: "exit"; trigger: ExitCooldownTrigger; density: DensityPreset }
  | { op: "enterAttempt" }
  | { op: "advance"; byMs: number }
  | { op: "armRotation"; preset: ArmPreset }
  | { op: "rotationExit" };

type Reply = { op: Act["op"] };

interface LastExit {
  readonly trigger: ExitCooldownTrigger;
  readonly density: DensityPreset;
  readonly beforeCount: number;
  readonly afterCount: number;
  readonly cooldownMs: number;
  readonly beforeCooldownUntil: number;
  readonly cooldownUntil: number;
  readonly now: number;
}

interface LastRotation {
  readonly executed: boolean;
  readonly canceled: boolean;
  readonly armRawAfter: string | null;
  readonly preset: ArmPreset | null;
  readonly armAt: number | null;
  readonly positionOpenAfter: boolean;
  readonly now: number;
}

interface LastEnterAttempt {
  readonly blocked: boolean;
  readonly cooldownUntil: number;
  readonly now: number;
}

interface AppState {
  now: number;
  consecutiveOorExits: number;
  cooldownUntil: number;
  cooldownReason: string | null;
  armRaw: string | null;
  armPreset: ArmPreset | null;
  armAt: number | null;
  armApr: number;
  armMeasured: boolean;
  positionOpen: boolean;
  rotationExecutions: number;
  lastExit: LastExit | null;
  lastRotation: LastRotation | null;
  lastEnterAttempt: LastEnterAttempt | null;
}

interface Snap {
  readonly now: number;
  readonly consecutiveOorExits: number;
  readonly cooldownUntil: number;
  readonly cooldownReason: string | null;
  readonly armRaw: string | null;
  readonly positionOpen: boolean;
  readonly rotationExecutions: number;
  readonly lastExit: LastExit | null;
  readonly lastRotation: LastRotation | null;
  readonly lastEnterAttempt: LastEnterAttempt | null;
}

function applyArmPreset(app: AppState, preset: ArmPreset): void {
  app.positionOpen = true;
  app.armPreset = preset;
  switch (preset) {
    case "freshQualified":
      app.armAt = app.now - 1_000;
      app.armRaw = JSON.stringify({ runner: RUNNER_POOL, at: app.armAt });
      app.armApr = 1_000;
      app.armMeasured = true;
      break;
    case "staleQualified":
      app.armAt = app.now - ARM_TTL_MS - 1;
      app.armRaw = JSON.stringify({ runner: RUNNER_POOL, at: app.armAt });
      app.armApr = 1_000;
      app.armMeasured = true;
      break;
    case "futureQualified":
      app.armAt = app.now + 60_000;
      app.armRaw = JSON.stringify({ runner: RUNNER_POOL, at: app.armAt });
      app.armApr = 1_000;
      app.armMeasured = true;
      break;
    case "freshLowApr":
      app.armAt = app.now - 1_000;
      app.armRaw = JSON.stringify({ runner: RUNNER_POOL, at: app.armAt });
      app.armApr = 100;
      app.armMeasured = true;
      break;
    case "freshUnmeasured":
      app.armAt = app.now - 1_000;
      app.armRaw = JSON.stringify({ runner: RUNNER_POOL, at: app.armAt });
      app.armApr = 1_000;
      app.armMeasured = false;
      break;
    case "malformed":
      app.armAt = app.now - 1_000;
      app.armRaw = "{not-json";
      app.armApr = 1_000;
      app.armMeasured = true;
      break;
  }
}

const rotationHost = host<AppState, Act, Reply, Snap>({
  open: () => ({
    now: BASE_NOW,
    consecutiveOorExits: 0,
    cooldownUntil: 0,
    cooldownReason: null,
    armRaw: null,
    armPreset: null,
    armAt: null,
    armApr: 0,
    armMeasured: true,
    positionOpen: false,
    rotationExecutions: 0,
    lastExit: null,
    lastRotation: null,
    lastEnterAttempt: null,
  }),
  act: (app, action) => {
    if (action.op === "advance") {
      app.now += action.byMs;
      return { op: "advance" };
    }
    if (action.op === "enterAttempt") {
      const blocked = app.now < app.cooldownUntil;
      app.lastEnterAttempt = { blocked, cooldownUntil: app.cooldownUntil, now: app.now };
      return { op: "enterAttempt" };
    }
    if (action.op === "armRotation") {
      applyArmPreset(app, action.preset);
      return { op: "armRotation" };
    }
    if (action.op === "rotationExit") {
      const valid =
        app.armRaw !== null &&
        isRotationArmValid({
          raw: app.armRaw,
          nowMs: app.now,
          armTtlMs: ARM_TTL_MS,
          poolAprByAddress: new Map([
            [RUNNER_POOL, { feeAprPct: app.armApr, measured: app.armMeasured }],
          ]),
          runnerMinFeeApr: RUNNER_MIN_APR,
        });
      const preset = app.armPreset;
      const armAt = app.armAt;
      app.armRaw = null;
      app.armPreset = null;
      app.armAt = null;
      if (valid) {
        app.positionOpen = false;
        app.rotationExecutions += 1;
      }
      app.lastRotation = {
        executed: valid,
        canceled: !valid,
        armRawAfter: app.armRaw,
        preset,
        armAt,
        positionOpenAfter: app.positionOpen,
        now: app.now,
      };
      return { op: "rotationExit" };
    }
    const beforeCount = app.consecutiveOorExits;
    const beforeCooldownUntil = app.cooldownUntil;
    const density = DENSITY_BY_PRESET[action.density];
    const cooldownMs = computeCooldownForExit({
      trigger: action.trigger,
      consecutiveOorExits: beforeCount,
      config: CONFIG,
      feeDensityPpmPerDay: density,
    });
    const existingCooldown: PoolCooldown | null =
      app.cooldownReason === null
        ? null
        : {
            poolAddress: "rotation-pool",
            cooldownUntil: app.cooldownUntil,
            reason: app.cooldownReason,
            consecutiveOorExits: beforeCount,
          };
    const merged = mergePoolCooldown(existingCooldown, {
      poolAddress: "rotation-pool",
      cooldownUntil: app.now + cooldownMs,
      reason: action.trigger === "oor" ? "OOR exit" : "Low yield exit",
      consecutiveOorExits: nextOorExitCount(action.trigger, beforeCount),
    });
    app.consecutiveOorExits = merged.consecutiveOorExits;
    app.cooldownUntil = merged.cooldownUntil;
    app.cooldownReason = merged.reason;
    app.lastExit = {
      trigger: action.trigger,
      density: action.density,
      beforeCount,
      afterCount: app.consecutiveOorExits,
      cooldownMs,
      beforeCooldownUntil,
      cooldownUntil: app.cooldownUntil,
      now: app.now,
    };
    return { op: "exit" };
  },
  observe: (app) => ({
    now: app.now,
    consecutiveOorExits: app.consecutiveOorExits,
    cooldownUntil: app.cooldownUntil,
    cooldownReason: app.cooldownReason,
    armRaw: app.armRaw,
    positionOpen: app.positionOpen,
    rotationExecutions: app.rotationExecutions,
    lastExit: app.lastExit,
    lastRotation: app.lastRotation,
    lastEnterAttempt: app.lastEnterAttempt,
  }),
});

function assertRotationConsistency(snap: Snap): void {
  if (snap.lastRotation === null) return;
  const rotation = snap.lastRotation;
  assert(
    rotation.armRawAfter === null && rotation.executed !== rotation.canceled,
    "rotation-arm-cleared-and-terminal-outcome",
    JSON.stringify(rotation),
  );
  const fresh =
    rotation.armAt !== null &&
    rotation.now >= rotation.armAt &&
    rotation.now - rotation.armAt < ARM_TTL_MS;
  const qualifies = rotation.preset === "freshQualified" || rotation.preset === "futureQualified";
  const expectedExecuted = qualifies && fresh;
  assert(
    rotation.executed === expectedExecuted && rotation.canceled === !expectedExecuted,
    "rotation-validity-matches-freshness-and-qualification",
    JSON.stringify(rotation),
  );
  if (expectedExecuted) {
    assert(
      !rotation.positionOpenAfter,
      "executed-rotation-closes-incumbent",
      `positionOpenAfter=${rotation.positionOpenAfter}`,
    );
    assert(
      snap.rotationExecutions >= 1,
      "execution-count-positive",
      `executions=${snap.rotationExecutions}`,
    );
  } else {
    assert(
      rotation.positionOpenAfter,
      "canceled-rotation-preserves-incumbent",
      `positionOpenAfter=${rotation.positionOpenAfter}`,
    );
  }
}

export default test<Act, undefined, { rotation: typeof rotationHost }>({
  id: "oor-cooldown-rotation-escalation-density-arm-ttl",
  description:
    "OOR escalation + density-scaled low-yield cooldowns block ENTER only; rotation arms execute only when fresh and qualified",
  maxSteps: 9,
  hosts: { rotation: rotationHost },
  choices(w): Choice<Act>[] {
    const snap = w.snapshots.rotation;
    const actions: Choice<Act>[] = [
      choice<Act>({ op: "exit", trigger: "oor", density: "null" }, 2),
      choice<Act>({ op: "exit", trigger: "low-yield", density: "high" }, 2),
      choice<Act>({ op: "exit", trigger: "low-yield", density: "mid" }, 2),
      choice<Act>({ op: "exit", trigger: "low-yield", density: "low" }, 2),
      choice<Act>({ op: "exit", trigger: "low-yield", density: "null" }, 2),
      choice<Act>({ op: "exit", trigger: "low-yield", density: "nan" }, 1),
      choice<Act>({ op: "enterAttempt" }, 3),
      choice<Act>({ op: "advance", byMs: 10 * 60_000 }, 2),
      choice<Act>({ op: "advance", byMs: HOUR }, 2),
      choice<Act>({ op: "advance", byMs: 13 * HOUR }, 2),
      choice<Act>({ op: "armRotation", preset: "freshQualified" }, 3),
      choice<Act>({ op: "armRotation", preset: "staleQualified" }, 2),
      choice<Act>({ op: "armRotation", preset: "futureQualified" }, 2),
      choice<Act>({ op: "armRotation", preset: "freshLowApr" }, 2),
      choice<Act>({ op: "armRotation", preset: "freshUnmeasured" }, 2),
      choice<Act>({ op: "armRotation", preset: "malformed" }, 2),
    ];
    if (snap.armRaw !== null) {
      actions.push(choice<Act>({ op: "rotationExit" }, 4));
    }
    return actions;
  },
  act(w, action) {
    w.hosts.rotation.send(action);
  },
  check(w) {
    const snap = w.snapshots.rotation;
    if (snap.lastExit !== null) {
      const exit = snap.lastExit;
      assert(
        exit.afterCount === nextOorExitCount(exit.trigger, exit.beforeCount),
        "oor-counter-only-advances-on-oor-exit",
        `trigger=${exit.trigger} before=${exit.beforeCount} after=${exit.afterCount}`,
      );
      const expectedMs = computeCooldownForExit({
        trigger: exit.trigger,
        consecutiveOorExits: exit.beforeCount,
        config: CONFIG,
        feeDensityPpmPerDay: DENSITY_BY_PRESET[exit.density],
      });
      assert(
        exit.cooldownMs === expectedMs,
        "cooldown-duration-matches-trigger-and-density",
        `trigger=${exit.trigger} density=${exit.density} got=${exit.cooldownMs} expected=${expectedMs}`,
      );
      assert(
        exit.cooldownUntil >= exit.now + exit.cooldownMs,
        "cooldown-horizon-at-least-new-duration",
        `now=${exit.now} cooldownMs=${exit.cooldownMs} cooldownUntil=${exit.cooldownUntil}`,
      );
      if (exit.beforeCooldownUntil > exit.now) {
        assert(
          exit.cooldownUntil >= exit.beforeCooldownUntil,
          "active-cooldown-never-shortened",
          `now=${exit.now} before=${exit.beforeCooldownUntil} after=${exit.cooldownUntil} trigger=${exit.trigger}`,
        );
      }
      if (exit.trigger === "oor") {
        const escalated = exit.afterCount >= CONFIG.maxOorCooldownExits;
        const expectedOor = escalated ? CONFIG.repeatOorCooldownMs : CONFIG.oorCooldownMs;
        assert(
          exit.cooldownMs === expectedOor,
          "oor-escalation-boundary",
          `afterCount=${exit.afterCount} cooldown=${exit.cooldownMs} expected=${expectedOor}`,
        );
      } else {
        assert(
          exit.afterCount === exit.beforeCount,
          "low-yield-exit-preserves-oor-escalation",
          `before=${exit.beforeCount} after=${exit.afterCount}`,
        );
        assert(
          exit.cooldownMs >= CONFIG.feeDensityCooldownMinMs &&
            exit.cooldownMs <= CONFIG.oorCooldownMs,
          "low-yield-cooldown-within-configured-band",
          `cooldown=${exit.cooldownMs} density=${exit.density}`,
        );
      }
    }
    if (snap.lastEnterAttempt !== null) {
      const attempt = snap.lastEnterAttempt;
      assert(
        attempt.blocked === attempt.now < attempt.cooldownUntil,
        "cooldown-blocks-enter-only-while-active",
        `now=${attempt.now} cooldownUntil=${attempt.cooldownUntil} blocked=${attempt.blocked}`,
      );
    }
    assertRotationConsistency(snap);
  },
});
