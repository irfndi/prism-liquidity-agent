// Generates the Blood parity fixture table for the win-aware re-entry cooldown
// kernel (`native/blood/cooldown_win_kernels.blood`).
//
// Oracle: `isWinReentryEligible` in `engine/cooldown.ts` (the float-PnL host
// projection the Blood/Lean kernel takes) plus the frozen kernel rule
// `min(win, floor)` for an eligible win and the full floor otherwise. Each row
// stores the inputs plus its verdicts: `win_eligible` and
// `expectedWinReentryMs` (the production duration). The TS decision mirror was
// retired in phase 4 batch 6; parity compares Blood to these frozen values.
//
// Regenerate with: bun run scripts/blood/gen-cooldown-win-fixtures.ts

import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { isWinReentryEligible } from "../../engine/cooldown.js";

const FIXTURE_PATH = join(
  fileURLToPath(new URL(".", import.meta.url)),
  "../../native/blood/fixtures/cooldown-win-cases.json",
);

/** Frozen reference for the retired TS oracle: the kernel's min/floor rule. */
function frozenWinReentryMs(eligible: boolean, winMs: number, minMs: number): number {
  return eligible ? Math.min(winMs, minMs) : minMs;
}

interface CaseSpec {
  readonly name: string;
  readonly exitReason: string | null;
  readonly realizedPnlUsd: number | null;
  readonly winReentryCooldownMs: number;
  readonly winReentryMinNetUsd: number;
  readonly minReentryCooldownMs: number;
}

const DEFAULT_WIN_MS = 5 * 60 * 1000;
const DEFAULT_MIN_MS = 2 * 60 * 60 * 1000;
const DEFAULT_MIN_NET_USD = 0.05;

const caseOf = (name: string, patch: Partial<CaseSpec>): CaseSpec => ({
  name,
  exitReason: "[tp-target] reached",
  realizedPnlUsd: 1,
  winReentryCooldownMs: DEFAULT_WIN_MS,
  winReentryMinNetUsd: DEFAULT_MIN_NET_USD,
  minReentryCooldownMs: DEFAULT_MIN_MS,
  ...patch,
});

function safeInt(value: number, label: string): number {
  if (!Number.isSafeInteger(value)) {
    throw new Error(`cooldown-win fixture ${label} is not a safe integer: ${value}`);
  }
  return value;
}

const ELIGIBLE_REASONS: ReadonlyArray<string> = [
  "[ta-exhaustion] exhausted",
  "[tp-target] reached",
  "[trailing-stop] exit",
  "[ta-profit-lock] lock",
  "High volatility (σ=3.10) + 5% drift — exit",
  "Trailing stop hit",
];

const INELIGIBLE_REASONS: ReadonlyArray<string> = [
  "[position-loss-cap] stop",
  "[oor] out of range",
  "[il-dominance] exit",
  "[low-yield] fee decay",
  "[net-bleed] bleeding",
  "[dust] empty reap",
  "[tvl-drop] liquidity gone",
  "[fee-il] ratio",
  "[volume-authenticity] wash",
  "[rotation] rotate",
  "[w15] fast exit",
  "unknown",
];

const WIN_MS_GRID = [0, 60_000, 300_000, 7_200_000, 86_400_000];
const MIN_MS_GRID = [0, 60_000, 7_200_000, 14_400_000];

function leanPinCases(): CaseSpec[] {
  return [
    // Lean concrete pins from Laws.lean (`cooldown_win_reentry_*`).
    caseOf("lean-default-pin", {}),
    caseOf("lean-shorter-floor-pin", {
      winReentryCooldownMs: 300_000,
      minReentryCooldownMs: 60_000,
    }),
    caseOf("lean-ineligible-pin", {
      exitReason: "[position-loss-cap] stop",
      realizedPnlUsd: 5,
      winReentryCooldownMs: 300_000,
      minReentryCooldownMs: 7_200_000,
    }),
    caseOf("eligible-at-exact-min-net", { realizedPnlUsd: 0.05 }),
    caseOf("ineligible-below-min-net", { realizedPnlUsd: 0.04 }),
    caseOf("ineligible-zero-pnl", { realizedPnlUsd: 0 }),
    caseOf("ineligible-negative-pnl", { realizedPnlUsd: -1 }),
    caseOf("ineligible-unknown-pnl", { realizedPnlUsd: null }),
    caseOf("eligible-zero-win-disables", { winReentryCooldownMs: 0 }),
    caseOf("eligible-win-equals-floor", { winReentryCooldownMs: DEFAULT_MIN_MS }),
    caseOf("eligible-win-longer-than-floor", {
      winReentryCooldownMs: 24 * 60 * 60 * 1000,
    }),
    caseOf("eligible-zero-floor", {
      winReentryCooldownMs: DEFAULT_WIN_MS,
      minReentryCooldownMs: 0,
    }),
    caseOf("ineligible-zero-floor", {
      realizedPnlUsd: -0.5,
      winReentryCooldownMs: DEFAULT_WIN_MS,
      minReentryCooldownMs: 0,
    }),
    caseOf("ineligible-negative-min-net-floor", {
      realizedPnlUsd: 100,
      winReentryMinNetUsd: -0.01,
    }),
    caseOf("eligible-zero-min-net-floor", {
      realizedPnlUsd: 0,
      winReentryMinNetUsd: 0,
    }),
    caseOf("ineligible-null-exit-reason", { exitReason: null }),
    caseOf("ineligible-unknown-exit-reason", { exitReason: "something else" }),
  ];
}

function eligibleTagCases(): CaseSpec[] {
  const out: CaseSpec[] = [];
  const pnls: ReadonlyArray<number | null> = [null, -1, 0, 0.049999, 0.05, 1, 10];
  for (const reason of ELIGIBLE_REASONS) {
    for (const realizedPnlUsd of pnls) {
      for (const winReentryCooldownMs of [300_000, 60_000, 86_400_000]) {
        for (const minReentryCooldownMs of [60_000, 7_200_000]) {
          out.push(
            caseOf(
              `tag-eligible-${reason.slice(0, 12)}-pnl${String(realizedPnlUsd)}-w${winReentryCooldownMs}-m${minReentryCooldownMs}`,
              {
                exitReason: reason,
                realizedPnlUsd,
                winReentryCooldownMs,
                minReentryCooldownMs,
              },
            ),
          );
        }
      }
    }
  }
  return out;
}

function ineligibleTagCases(): CaseSpec[] {
  const out: CaseSpec[] = [];
  for (const reason of INELIGIBLE_REASONS) {
    for (const realizedPnlUsd of [null, 0.05, 10]) {
      for (const winReentryCooldownMs of [0, 300_000, 86_400_000]) {
        out.push(
          caseOf(
            `tag-ineligible-${reason.slice(0, 12)}-pnl${String(realizedPnlUsd)}-w${winReentryCooldownMs}`,
            {
              exitReason: reason,
              realizedPnlUsd,
              winReentryCooldownMs,
              minReentryCooldownMs: DEFAULT_MIN_MS,
            },
          ),
        );
      }
    }
  }
  return out;
}

function durationGridCases(): CaseSpec[] {
  const out: CaseSpec[] = [];
  for (const win of WIN_MS_GRID) {
    for (const min of MIN_MS_GRID) {
      out.push(
        caseOf(`grid-win${win}-min${min}`, {
          winReentryCooldownMs: win,
          minReentryCooldownMs: min,
        }),
      );
    }
  }
  return out;
}

function seededCases(): CaseSpec[] {
  const out: CaseSpec[] = [];
  const rand = seeded(0xc001d0);
  const allReasons = [...ELIGIBLE_REASONS, ...INELIGIBLE_REASONS, null];
  for (let i = 0; i < 150; i += 1) {
    const exitReason = allReasons[Math.floor(rand() * allReasons.length)] ?? null;
    const realizedPnlUsd = rand() < 0.15 ? null : Math.round((rand() * 4 - 2) * 10_000) / 10_000;
    const winReentryCooldownMs = WIN_MS_GRID[Math.floor(rand() * WIN_MS_GRID.length)] ?? 0;
    const minReentryCooldownMs = MIN_MS_GRID[Math.floor(rand() * MIN_MS_GRID.length)] ?? 0;
    const winReentryMinNetUsd = rand() < 0.1 ? -0.01 : Math.round(rand() * 10_000) / 100_000;
    out.push(
      caseOf(`seeded-${i}`, {
        exitReason,
        realizedPnlUsd,
        winReentryCooldownMs,
        minReentryCooldownMs,
        winReentryMinNetUsd,
      }),
    );
  }
  return out;
}

function cases(): CaseSpec[] {
  return [
    ...leanPinCases(),
    ...eligibleTagCases(),
    ...ineligibleTagCases(),
    ...durationGridCases(),
    ...seededCases(),
  ];
}

function seeded(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function buildFixture() {
  const rows = cases().map((c) => {
    const eligible = isWinReentryEligible(c.exitReason, c.realizedPnlUsd, c.winReentryMinNetUsd);
    const expectedWinReentryMs = frozenWinReentryMs(
      eligible,
      safeInt(c.winReentryCooldownMs, `${c.name}.win_reentry_cooldown_ms`),
      safeInt(c.minReentryCooldownMs, `${c.name}.min_reentry_cooldown_ms`),
    );
    return {
      name: c.name,
      exit_reason: c.exitReason,
      realized_pnl_usd: c.realizedPnlUsd,
      win_reentry_cooldown_ms: c.winReentryCooldownMs,
      win_reentry_min_net_usd: c.winReentryMinNetUsd,
      min_reentry_cooldown_ms: c.minReentryCooldownMs,
      win_eligible: eligible,
      expectedWinReentryMs,
    };
  });
  const seen = new Set<string>();
  return rows.filter((row) => {
    const key = JSON.stringify([row.exit_reason, row.win_eligible, row.expectedWinReentryMs]);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

if (import.meta.main) {
  const rows = buildFixture();
  writeFileSync(FIXTURE_PATH, `${JSON.stringify({ cases: rows }, null, 2)}\n`);
  process.stdout.write(`wrote ${rows.length} cases to ${FIXTURE_PATH}\n`);
}
