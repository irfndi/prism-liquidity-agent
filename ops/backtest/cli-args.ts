/** Backtest CLI flag parsing. */
// ─── CLI parsing ─────────────────────────────────────────────────────────────

interface CliArgs {
  days: number;
  pools: ReadonlyArray<string>;
  source: "synthetic" | "replay";
  dbPath: string;
  seed?: number;
  seeds?: ReadonlyArray<number>;
  entryCostBps?: number | undefined;
  exitCostBps?: number | undefined;
  fixedActionCostUsd?: number | undefined;
  feeShareDilutionRefWidth?: number;
  trailingStopPct?: number;
  trailingStopConfirmCycles?: number;
  /** AX-X replay parity: cooldown/breaker knobs (absent = 0 = no block). */
  lossCapCooldownMs?: number;
  oorCooldownMs?: number;
  repeatOorCooldownMs?: number;
  minReentryCooldownMs?: number;
  consecutiveLossLimit?: number;
  consecutiveLossCooldownMs?: number;
  /** Replay position loss cap as a fraction of the deposit (absent = 0 = off). */
  maxPositionLossPct?: number;
  /** AX-P: enable the hot-window lane in replay (default off — golden-safe). */
  hotWindow?: boolean;
  /** Emit one structured JSON report (W3-FIDELITY). */
  json: boolean;
}

export const MAX_SYNTHETIC_SWEEP_SEEDS = 32;
const MAX_EXECUTION_COST_BPS = 10_000;
const MAX_FIXED_ACTION_COST_USD = 100_000;
const MAX_COOLDOWN_MS = 30 * 24 * 60 * 60 * 1000;

function parseUnsignedSeed(value: string, flag: "--seed" | "--seeds"): number {
  const parsed = Number(value);
  if (!value.trim() || !Number.isInteger(parsed) || parsed < 0 || parsed > 0xffffffff) {
    throw new Error(`Invalid ${flag} value: ${value}. Must be an unsigned 32-bit integer.`);
  }
  return parsed;
}

function parseBoundedNonnegative(
  value: string | undefined,
  flag: string,
  max: number,
  unit: string,
): number {
  const parsed = value === undefined ? Number.NaN : Number(value);
  if (!value?.trim() || !Number.isFinite(parsed) || parsed < 0 || parsed > max) {
    throw new Error(
      `Invalid ${flag} value: ${value ?? ""}. Must be finite, nonnegative, and at most ${max} ${unit}.`,
    );
  }
  return parsed;
}

export function parseSeedList(value: string): number[] {
  const parts = value.split(",").map((part) => part.trim());
  if (parts.length === 0 || parts.some((part) => part.length === 0)) {
    throw new Error(
      "Invalid --seeds value: expected a comma-separated list of unsigned 32-bit integers.",
    );
  }
  if (parts.length > MAX_SYNTHETIC_SWEEP_SEEDS) {
    throw new Error(
      `Invalid --seeds value: at most ${MAX_SYNTHETIC_SWEEP_SEEDS} seeds are allowed per sweep.`,
    );
  }

  const seeds = parts.map((part) => parseUnsignedSeed(part, "--seeds"));
  if (new Set(seeds).size !== seeds.length) {
    throw new Error("Invalid --seeds value: duplicate seeds are not allowed.");
  }
  return seeds;
}

function parseDays(value: string): number {
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed <= 0 || parsed > 3650) {
    throw new Error(`Invalid --days value: ${value}. Must be a finite number between 1 and 3650.`);
  }
  return parsed;
}

function splitPoolList(value: string): ReadonlyArray<string> {
  return value
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
}

/** The four bounded-cost flags share this value-presence guard and message. */
function requireCostValue(next: string | undefined, flag: string): string {
  if (!next || next.startsWith("--")) {
    throw new Error(`Invalid ${flag} value: expected a finite nonnegative number.`);
  }
  return next;
}

/** Consume-count handler for one CLI flag; returns 0 when the flag did not match. */
type ArgHandler = (out: CliArgs, next: string | undefined) => number;

/** Owner contract: every backtest CLI flag maps to exactly one handler. */
interface ArgHandlerTable {
  [flag: string]: ArgHandler;
}

function requireValue(next: string | undefined, flag: string, expectation: string): string {
  if (!next || next.startsWith("--")) {
    throw new Error(`Invalid ${flag} value: expected ${expectation}.`);
  }
  return next;
}

const ARG_HANDLERS: ArgHandlerTable = {
  "--days": (out, next) => {
    out.days = parseDays(requireValue(next, "--days", "a finite number between 1 and 3650"));
    return 1;
  },
  "--pools": (out, next) => {
    out.pools = splitPoolList(requireValue(next, "--pools", "a comma-separated pool list"));
    return 1;
  },
  "--source": (out, next) => {
    const value = requireValue(next, "--source", "synthetic or replay");
    if (value !== "synthetic" && value !== "replay") {
      throw new Error(`Invalid --source value: ${value}. Expected synthetic or replay.`);
    }
    out.source = value;
    return 1;
  },
  "--db": (out, next) => {
    out.dbPath = requireValue(next, "--db", "a database path");
    return 1;
  },
  "--seed": (out, next) => {
    const value = requireValue(next, "--seed", "an unsigned 32-bit integer");
    if (out.seeds !== undefined) {
      throw new Error("The --seed and --seeds options are mutually exclusive.");
    }
    out.seed = parseUnsignedSeed(value, "--seed");
    return 1;
  },
  "--seeds": (out, next) => {
    if (!next || next.startsWith("--")) {
      throw new Error(
        "Invalid --seeds value: expected a comma-separated list of unsigned 32-bit integers.",
      );
    }
    if (out.seed !== undefined) {
      throw new Error("The --seed and --seeds options are mutually exclusive.");
    }
    out.seeds = parseSeedList(next);
    return 1;
  },
  "--entry-cost-bps": (out, next) => {
    out.entryCostBps = parseBoundedNonnegative(
      requireCostValue(next, "--entry-cost-bps"),
      "--entry-cost-bps",
      MAX_EXECUTION_COST_BPS,
      "bps",
    );
    return 1;
  },
  "--exit-cost-bps": (out, next) => {
    out.exitCostBps = parseBoundedNonnegative(
      requireCostValue(next, "--exit-cost-bps"),
      "--exit-cost-bps",
      MAX_EXECUTION_COST_BPS,
      "bps",
    );
    return 1;
  },
  "--fixed-action-cost-usd": (out, next) => {
    out.fixedActionCostUsd = parseBoundedNonnegative(
      requireCostValue(next, "--fixed-action-cost-usd"),
      "--fixed-action-cost-usd",
      MAX_FIXED_ACTION_COST_USD,
      "USD",
    );
    return 1;
  },
  "--fee-share-ref-width": (out, next) => {
    out.feeShareDilutionRefWidth = parseBoundedNonnegative(
      requireCostValue(next, "--fee-share-ref-width"),
      "--fee-share-ref-width",
      10_000,
      "bins",
    );
    return 1;
  },
  "--loss-cap-cooldown-ms": (out, next) => {
    const flag = "--loss-cap-cooldown-ms";
    out.lossCapCooldownMs = parseBoundedNonnegative(
      requireCostValue(next, flag),
      flag,
      MAX_COOLDOWN_MS,
      "ms",
    );
    return 1;
  },
  "--oor-cooldown-ms": (out, next) => {
    const flag = "--oor-cooldown-ms";
    out.oorCooldownMs = parseBoundedNonnegative(
      requireCostValue(next, flag),
      flag,
      MAX_COOLDOWN_MS,
      "ms",
    );
    return 1;
  },
  "--repeat-oor-cooldown-ms": (out, next) => {
    const flag = "--repeat-oor-cooldown-ms";
    out.repeatOorCooldownMs = parseBoundedNonnegative(
      requireCostValue(next, flag),
      flag,
      MAX_COOLDOWN_MS,
      "ms",
    );
    return 1;
  },
  "--min-reentry-cooldown-ms": (out, next) => {
    const flag = "--min-reentry-cooldown-ms";
    out.minReentryCooldownMs = parseBoundedNonnegative(
      requireCostValue(next, flag),
      flag,
      MAX_COOLDOWN_MS,
      "ms",
    );
    return 1;
  },
  "--consecutive-loss-limit": (out, next) => {
    const flag = "--consecutive-loss-limit";
    out.consecutiveLossLimit = parseBoundedNonnegative(
      requireCostValue(next, flag),
      flag,
      100,
      "losses",
    );
    return 1;
  },
  "--consecutive-loss-cooldown-ms": (out, next) => {
    const flag = "--consecutive-loss-cooldown-ms";
    out.consecutiveLossCooldownMs = parseBoundedNonnegative(
      requireCostValue(next, flag),
      flag,
      MAX_COOLDOWN_MS,
      "ms",
    );
    return 1;
  },
  "--max-position-loss-pct": (out, next) => {
    const flag = "--max-position-loss-pct";
    out.maxPositionLossPct = parseBoundedNonnegative(
      requireCostValue(next, flag),
      flag,
      1,
      "fraction",
    );
    return 1;
  },
  "--trailing-stop-pct": (out, next) => {
    out.trailingStopPct = parseBoundedNonnegative(
      requireCostValue(next, "--trailing-stop-pct"),
      "--trailing-stop-pct",
      0.5,
      "fraction",
    );
    return 1;
  },
  "--trailing-stop-confirm-cycles": (out, next) => {
    const flag = "--trailing-stop-confirm-cycles";
    const value = parseBoundedNonnegative(requireCostValue(next, flag), flag, 10, "cycles");
    if (!Number.isInteger(value) || value < 1) {
      throw new Error(`${flag} value: ${value}. Must be an integer in [1, 10].`);
    }
    out.trailingStopConfirmCycles = value;
    return 1;
  },
  // Bare boolean flag: `--hot-window` alone enables; `--hot-window=false`
  // (equals/inline form) sets explicitly. A following value token is only
  // consumed when it is exactly "true"/"false" (never a sibling flag).
  "--hot-window": (out, next) => {
    if (next === "false") {
      out.hotWindow = false;
      return 1;
    }
    if (next === "true") {
      out.hotWindow = true;
      return 1;
    }
    if (next !== undefined && !next.startsWith("--")) {
      throw new Error(`Invalid --hot-window value: ${next}. Expected a boolean flag.`);
    }
    out.hotWindow = true;
    return 0;
  },
  "--json": (out, next) => {
    if (next === "false") {
      out.json = false;
      return 1;
    }
    if (next === "true") {
      out.json = true;
      return 1;
    }
    if (next !== undefined && !next.startsWith("--")) {
      throw new Error(`Invalid --json value: ${next}. Expected a boolean flag.`);
    }
    out.json = true;
    return 0;
  },
};

export function parseArgs(argv: ReadonlyArray<string>): CliArgs {
  const out: CliArgs = {
    days: 7,
    pools: ["5rCf1DM8LjKTw4YqhnoLcngyZYeNnQqztScTogYHAS6"],
    source: "synthetic",
    dbPath: "./prism.db",
    json: false,
    // Cost flags absent by default: unset means modeled paper close costs
    // (see resolveCloseCostUsd); pass --entry-cost-bps/--exit-cost-bps/
    // --fixed-action-cost-usd (including explicit 0) for the legacy path.
  };
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (token === undefined) continue;
    // Equals form (`--seed=42`): split the inline value at the first `=`.
    const eq = token.indexOf("=");
    const flag = eq > 0 ? token.slice(0, eq) : token;
    const inlineValue = eq > 0 ? token.slice(eq + 1) : undefined;
    if (Object.hasOwn(ARG_HANDLERS, flag)) {
      i += ARG_HANDLERS[flag]!(out, inlineValue ?? argv[i + 1]);
    }
  }
  if (out.seeds !== undefined && out.source !== "synthetic") {
    throw new Error("The --seeds option is only supported with the synthetic source.");
  }
  return out;
}
