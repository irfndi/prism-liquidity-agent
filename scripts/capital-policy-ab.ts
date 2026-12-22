#!/usr/bin/env bun
/**
 * AX-CAP capital-policy A/B: static count x flat ticket vs the derived policy.
 *
 * Both arms share ONE risk budget — the same equity curve, the same candidate
 * universe, the same per-pool allocation share, the same pool TVL fraction and
 * the same measured fee APR. The only variable is which policy decides the
 * per-position ticket and the position count:
 *
 *   static         — shipped defaults: MAX_ENTRY_SIZE_USD x MAX_OPEN_POSITIONS
 *   dynamic        — the same static values as CLAMPS, with the derived policy
 *                    (CAPITAL_PER_POSITION_PCT / CAPITAL_DEPLOYED_PCT) deciding
 *                    the ticket and count underneath them
 *   dynamic+ceiling — the identical policy with MAX_ENTRY_SIZE_USD raised to a
 *                    genuine safety bound, which is the operating point the
 *                    policy intends (with the shipped $500 ceiling the ticket
 *                    stops scaling at $500 and total deployment saturates at
 *                    12 x $500, so the derived count alone cannot carry a
 *                    large book)
 *
 * The sizing math is the production code (`engine/capital-policy.ts` +
 * `engine/entry-sizing.ts`), not a re-implementation. The universe is a
 * documented fixture (not live data): pools spread across the market-gate
 * band for TVL and measured fee APR so the sim exercises both the ticket
 * ceiling and the TVL fraction.
 *
 * Usage: bun run scripts/capital-policy-ab.ts [--json]
 */
import {
  CAPITAL_POLICY_AUDIT_POOL,
  deriveCapitalPolicy,
  formatCapitalPolicyAuditRow,
} from "../engine/capital-policy.js";
import {
  ENTRY_SIZE_TVL_FRACTION,
  ENTRY_SIZE_WALLET_FRACTION,
  computeEntrySizeUsd,
  effectiveEntryMinTicketUsd,
} from "../engine/entry-sizing.js";

/** Fixed per-entry overhead the policy measures from the executor budgets. */
const MEASURED_OVERHEAD = {
  rentUsd: 9,
  entryTxUsd: 10,
  wrapUsd: 10,
  prepSlippagePct: 0.005,
} as const;

const EQUITY_CURVE_USD = [5_000, 25_000, 100_000, 500_000] as const;

interface PoolFixture {
  readonly pool: string;
  readonly tvlUsd: number;
  /** Measured (datapi) daily fee APR, percent. */
  readonly feeAprPct: number;
}

/** The same universe both arms see, in admission order. */
const UNIVERSE: readonly PoolFixture[] = [
  { pool: "SOL/USDC-deep", tvlUsd: 4_200_000, feeAprPct: 180 },
  { pool: "SOL/USDC-deeper", tvlUsd: 9_500_000, feeAprPct: 140 },
  { pool: "JUP/SOL", tvlUsd: 1_800_000, feeAprPct: 420 },
  { pool: "JTO/SOL", tvlUsd: 900_000, feeAprPct: 620 },
  { pool: "PYTH/SOL", tvlUsd: 640_000, feeAprPct: 780 },
  { pool: "WIF/SOL", tvlUsd: 520_000, feeAprPct: 1_450 },
  { pool: "BONK/SOL", tvlUsd: 380_000, feeAprPct: 2_100 },
  { pool: "JUP/USDC", tvlUsd: 300_000, feeAprPct: 1_100 },
  { pool: "RAY/SOL", tvlUsd: 240_000, feeAprPct: 1_900 },
  { pool: "POPCAT/SOL", tvlUsd: 180_000, feeAprPct: 3_400 },
  { pool: "MEW/SOL", tvlUsd: 140_000, feeAprPct: 4_200 },
  { pool: "SLERF/SOL", tvlUsd: 95_000, feeAprPct: 5_800 },
];

/** Shared caps: identical in both arms (the risk budget). */
const SHARED = {
  minEntrySizeUsd: 0,
  entrySizeFloorUsd: 10,
  maxEntrySizePct: 0,
  maxPerPoolAllocationPct: 0.4,
  /** Measured hold length used to convert APR into captured fees. */
  holdDays: 4,
} as const;

const STATIC_ARM = { maxEntrySizeUsd: 500, maxOpenPositions: 3 } as const;
const DYNAMIC_ARM = {
  perPositionPct: 0.25,
  deployedPct: 0.8,
  overheadMultiple: 2,
  /** MAX_OPEN_POSITIONS stops being the count and becomes the safety ceiling. */
  maxPositionsCeiling: 12,
} as const;

/** The same policy with the ticket ceiling raised to a real safety bound. */
const DYNAMIC_RAISED_CEILING_USD = 50_000;

interface ArmResult {
  readonly deployedUsd: number;
  readonly distinctPools: number;
  readonly positions: ReadonlyArray<{ readonly pool: string; readonly sizeUsd: number }>;
  readonly feesUsd: number;
  readonly feesPerPositionUsd: number;
  readonly deployedPctOfEquity: number;
  readonly minTicketUsd: number;
  readonly policyRow: string;
}

function feesFor(sizeUsd: number, feeAprPct: number): number {
  return sizeUsd * (feeAprPct / 100) * (SHARED.holdDays / 365);
}

function runStaticArm(equityUsd: number): ArmResult {
  const maxTicket = STATIC_ARM.maxEntrySizeUsd;
  const minTicket = effectiveEntryMinTicketUsd({
    entrySizeFloorUsd: SHARED.entrySizeFloorUsd,
    minEntrySizeUsd: SHARED.minEntrySizeUsd,
    minEntrySizePct: 0,
    equityUsd,
  });
  const positions: Array<{ pool: string; sizeUsd: number }> = [];
  for (const candidate of UNIVERSE) {
    if (positions.length >= STATIC_ARM.maxOpenPositions) break;
    // The conservative formula the shipped engine runs: wallet fraction, TVL
    // fraction and the static ceiling, floored at the dust/min-ticket floor.
    const sizeUsd = computeEntrySizeUsd({
      walletBalanceUsd: equityUsd,
      tvlUsd: candidate.tvlUsd,
      maxSizeUsd: maxTicket,
      floorUsd: SHARED.entrySizeFloorUsd,
      walletFraction: ENTRY_SIZE_WALLET_FRACTION,
      tvlFraction: ENTRY_SIZE_TVL_FRACTION,
    });
    const allocationCapped = Math.min(sizeUsd, equityUsd * SHARED.maxPerPoolAllocationPct);
    if (allocationCapped < minTicket) continue;
    positions.push({ pool: candidate.pool, sizeUsd: allocationCapped });
  }
  return summarise(equityUsd, positions, minTicket, "[capital-policy] off");
}

function runDynamicArm(
  equityUsd: number,
  staticCeilingUsd: number = STATIC_ARM.maxEntrySizeUsd,
): ArmResult {
  const policy = deriveCapitalPolicy({
    equityUsd,
    perPositionPct: DYNAMIC_ARM.perPositionPct,
    deployedPct: DYNAMIC_ARM.deployedPct,
    overhead: MEASURED_OVERHEAD,
    overheadMultiple: DYNAMIC_ARM.overheadMultiple,
    staticMinTicketUsd: SHARED.entrySizeFloorUsd,
    staticTicketCeilingUsd: staticCeilingUsd,
    staticMaxPositions: DYNAMIC_ARM.maxPositionsCeiling,
  });
  const policyRow = formatCapitalPolicyAuditRow(policy);
  const minTicket =
    policy.minTicketUsd ??
    effectiveEntryMinTicketUsd({
      entrySizeFloorUsd: SHARED.entrySizeFloorUsd,
      minEntrySizeUsd: SHARED.minEntrySizeUsd,
      minEntrySizePct: 0,
      equityUsd,
    });
  const maxPositions = policy.maxPositions ?? DYNAMIC_ARM.maxPositionsCeiling;
  const ticket = policy.ticketUsd ?? STATIC_ARM.maxEntrySizeUsd;
  const positions: Array<{ pool: string; sizeUsd: number }> = [];
  let deployedUsd = 0;
  for (const candidate of UNIVERSE) {
    if (positions.length >= maxPositions) break;
    const remainingCeiling = (policy.deployedCeilingUsd ?? 0) - deployedUsd;
    if (remainingCeiling < minTicket) break;
    // Same conservative formula, with the derived ticket as the ceiling.
    const sizeUsd = computeEntrySizeUsd({
      walletBalanceUsd: equityUsd,
      tvlUsd: candidate.tvlUsd,
      maxSizeUsd: ticket,
      floorUsd: SHARED.entrySizeFloorUsd,
      walletFraction: ENTRY_SIZE_WALLET_FRACTION,
      tvlFraction: ENTRY_SIZE_TVL_FRACTION,
    });
    const capped = Math.min(sizeUsd, equityUsd * SHARED.maxPerPoolAllocationPct, remainingCeiling);
    if (capped < minTicket) continue;
    positions.push({ pool: candidate.pool, sizeUsd: capped });
    deployedUsd += capped;
  }
  return summarise(equityUsd, positions, minTicket, policyRow);
}

function summarise(
  equityUsd: number,
  positions: ReadonlyArray<{ pool: string; sizeUsd: number }>,
  minTicketUsd: number,
  policyRow: string,
): ArmResult {
  const deployedUsd = positions.reduce((sum, p) => sum + p.sizeUsd, 0);
  const feesUsd = positions.reduce((sum, p) => {
    const fixture = UNIVERSE.find((u) => u.pool === p.pool);
    return sum + feesFor(p.sizeUsd, fixture?.feeAprPct ?? 0);
  }, 0);
  return {
    deployedUsd,
    distinctPools: new Set(positions.map((p) => p.pool)).size,
    positions,
    feesUsd,
    feesPerPositionUsd: positions.length > 0 ? feesUsd / positions.length : 0,
    deployedPctOfEquity: equityUsd > 0 ? (deployedUsd / equityUsd) * 100 : 0,
    minTicketUsd,
    policyRow,
  };
}

const usd = (value: number): string => `$${value.toFixed(2)}`;
const row = (cells: ReadonlyArray<string>): string => `| ${cells.join(" | ")} |`;

const lines: string[] = [];
lines.push(
  "| equity | arm | deployed | % of equity | pools | fees | fees/position | min ticket |",
  "|---|---|---|---|---|---|---|---|",
);
const json: unknown[] = [];
for (const equityUsd of EQUITY_CURVE_USD) {
  for (const [label, result] of [
    ["static", runStaticArm(equityUsd)],
    ["dynamic", runDynamicArm(equityUsd)],
    ["dynamic+ceiling", runDynamicArm(equityUsd, DYNAMIC_RAISED_CEILING_USD)],
  ] as const) {
    lines.push(
      row([
        usd(equityUsd),
        label,
        usd(result.deployedUsd),
        `${result.deployedPctOfEquity.toFixed(1)}%`,
        String(result.distinctPools),
        usd(result.feesUsd),
        usd(result.feesPerPositionUsd),
        usd(result.minTicketUsd),
      ]),
    );
    json.push({ equityUsd, arm: label, ...result });
  }
}

if (process.argv.includes("--json")) {
  console.log(JSON.stringify({ auditPool: CAPITAL_POLICY_AUDIT_POOL, rows: json }, null, 2));
} else {
  console.log("AX-CAP capital-policy A/B (equal risk budget, policy is the only variable)\n");
  console.log(lines.join("\n"));
  console.log("\nDerived audit rows (one per cycle in the engine):\n");
  for (const equityUsd of EQUITY_CURVE_USD) {
    console.log(
      `  equity ${usd(equityUsd)}: ${runDynamicArm(equityUsd, DYNAMIC_RAISED_CEILING_USD).policyRow}`,
    );
  }
}
