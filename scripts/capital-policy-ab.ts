#!/usr/bin/env bun
/**
 * AX-CAP capital-policy A/B: what makes deployment scale with equity.
 *
 * Stage 1 proved the derived policy is INERT at the old shipped defaults:
 * `MAX_ENTRY_SIZE_USD` ($500) clamped the derived ticket and the static count
 * then capped total deployment, so a $5k book and a $500k book deployed the
 * same dollars. Stage 2 makes the operating ceiling a fraction of equity and
 * demotes the dollar cap to a pathological-input clamp, which is what this
 * harness measures.
 *
 * Every arm runs the PRODUCTION sizing math (`engine/capital-policy.ts` +
 * `engine/entry-sizing.ts`), the same candidate universe, the same per-pool
 * allocation share and the same pool TVL fraction. Cash is a hard bound in
 * every arm — the engine cannot deploy more than the wallet holds, so the
 * comparison must not let one arm pretend it can.
 *
 * Block 1 — the shipped-default comparison. Position ceilings are equal in
 *   every arm (`MAX_OPEN_POSITIONS` 3); only the ticket ceiling form and the
 *   policy switch differ:
 *     static        — the pre-stage-2 defaults (3 x a flat $500)
 *     pct-caps      — stage-2 defaults: 5% of equity, $10,000 absolute clamp,
 *                     policy OFF (the caps alone must stop binding)
 *     pct-caps+policy — the same caps with the derived policy deciding the
 *                     ticket, count and deployment ceiling underneath them
 *
 * Block 2 — equal ticket ceilings (12 positions, the same $10,000 clamp in
 *   both arms), so the derived deployment ceiling is the only variable. This is
 *   the discipline stage 1's corrected A/B established: anything else measures
 *   the ceiling rather than the policy.
 *
 * The universe is a documented fixture (not live data): pools spread across the
 * market-gate band for TVL and measured fee APR so the sim exercises both the
 * ticket ceiling and the TVL fraction.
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
  MAX_TICKET_ABSOLUTE_USD,
  computeEntrySizeUsd,
  effectiveEntryMinTicketUsd,
} from "../engine/entry-sizing.js";
import { dynamicMaxEntrySizeUsd } from "../engine/entry-sizing-replay.js";

/** Fixed per-entry overhead the policy measures from the executor budgets. */
const MEASURED_OVERHEAD = {
  rentUsd: 9,
  entryTxUsd: 10,
  wrapUsd: 10,
  prepSlippagePct: 0.005,
} as const;

const EQUITY_CURVE_USD = [5_000, 25_000, 50_000, 100_000, 500_000] as const;

interface PoolFixture {
  readonly pool: string;
  readonly tvlUsd: number;
  /** Measured (datapi) daily fee APR, percent. */
  readonly feeAprPct: number;
}

/** The same universe every arm sees, in admission order. */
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

/** Shared caps: identical in every arm (the risk budget). */
const SHARED = {
  minEntrySizeUsd: 0,
  entrySizeFloorUsd: 10,
  maxPerPoolAllocationPct: 0.4,
  /** Measured hold length used to convert APR into captured fees. */
  holdDays: 4,
} as const;

const POLICY_PCT = { perPositionPct: 0.05, deployedPct: 0.8, overheadMultiple: 2 } as const;

interface Arm {
  readonly id: string;
  readonly label: string;
  readonly maxOpenPositions: number;
  readonly maxEntrySizeUsd: number;
  readonly maxEntrySizePct: number;
  /** The derived policy, or null when the arm runs on the static caps alone. */
  readonly policy: { readonly perPositionPct: number; readonly deployedPct: number } | null;
}

const STAGE2_ARMS: readonly Arm[] = [
  {
    id: "static",
    label: "pre-change defaults (3 x flat $500)",
    maxOpenPositions: 3,
    maxEntrySizeUsd: 500,
    maxEntrySizePct: 0,
    policy: null,
  },
  {
    id: "pct-caps",
    label: "stage-2 defaults: 5% of equity, $10,000 clamp (policy off)",
    maxOpenPositions: 3,
    maxEntrySizeUsd: MAX_TICKET_ABSOLUTE_USD,
    maxEntrySizePct: 0.05,
    policy: null,
  },
  {
    id: "pct-caps+policy",
    label: "stage-2 defaults + derived policy (5% ticket, 80% deployed)",
    maxOpenPositions: 3,
    maxEntrySizeUsd: MAX_TICKET_ABSOLUTE_USD,
    maxEntrySizePct: 0.05,
    policy: POLICY_PCT,
  },
  {
    // The absolute clamp is the ONLY flat number left, so it is also the only
    // one an operator has to raise to keep scaling past a $200k book.
    id: "clamp-raised",
    label: "stage-2 defaults + derived policy, absolute clamp raised to $50,000",
    maxOpenPositions: 3,
    maxEntrySizeUsd: 50_000,
    maxEntrySizePct: 0.05,
    policy: POLICY_PCT,
  },
];

/**
 * Equal ceilings in both arms — 12 positions and the same $10,000 absolute
 * clamp — so the only difference is whether the count and ticket are the static
 * ceiling or derived beneath it.
 */
const EQUAL_CEILING_ARMS: readonly Arm[] = [
  {
    id: "ceiling-static",
    label: "equal ceilings (12 positions, $10,000): static count x ticket",
    maxOpenPositions: 12,
    maxEntrySizeUsd: MAX_TICKET_ABSOLUTE_USD,
    maxEntrySizePct: 0,
    policy: null,
  },
  {
    id: "ceiling-derived",
    label: "equal ceilings (12 positions, $10,000): derived count + ticket",
    maxOpenPositions: 12,
    maxEntrySizeUsd: MAX_TICKET_ABSOLUTE_USD,
    maxEntrySizePct: 0,
    policy: POLICY_PCT,
  },
];

interface ArmResult {
  readonly deployedUsd: number;
  readonly distinctPools: number;
  readonly positions: ReadonlyArray<{ readonly pool: string; readonly sizeUsd: number }>;
  readonly feesUsd: number;
  readonly feesPerPositionUsd: number;
  readonly deployedPctOfEquity: number;
  readonly minTicketUsd: number;
  readonly ticketCeilingUsd: number;
  readonly policyRow: string;
}

function feesFor(sizeUsd: number, feeAprPct: number): number {
  return sizeUsd * (feeAprPct / 100) * (SHARED.holdDays / 365);
}

/** The effective limits an arm runs with, derived from its configured caps. */
interface ArmLimits {
  readonly ticketUsd: number;
  readonly maxPositions: number;
  readonly deployedCeilingUsd: number;
  readonly minTicketUsd: number;
}

function armLimits(equityUsd: number, arm: Arm): ArmLimits {
  const policy =
    arm.policy === null
      ? null
      : deriveCapitalPolicy({
          enabled: true,
          equityUsd,
          perPositionPct: arm.policy.perPositionPct,
          deployedPct: arm.policy.deployedPct,
          overhead: MEASURED_OVERHEAD,
          overheadMultiple: POLICY_PCT.overheadMultiple,
          staticMinTicketUsd: SHARED.entrySizeFloorUsd,
          staticTicketCeilingUsd: arm.maxEntrySizeUsd,
          staticMaxPositions: arm.maxOpenPositions,
        });
  const equityCeiling = dynamicMaxEntrySizeUsd({
    equityUsd,
    maxEntrySizeUsd: arm.maxEntrySizeUsd,
    maxEntrySizePct: arm.maxEntrySizePct,
  });
  return {
    // The derived ticket is a CEILING on top of the configured one, never a raise.
    ticketUsd: Math.min(equityCeiling, policy?.ticketUsd ?? Number.POSITIVE_INFINITY),
    maxPositions: Math.min(arm.maxOpenPositions, policy?.maxPositions ?? arm.maxOpenPositions),
    deployedCeilingUsd: policy?.deployedCeilingUsd ?? Number.POSITIVE_INFINITY,
    minTicketUsd: Math.max(
      effectiveEntryMinTicketUsd({
        entrySizeFloorUsd: SHARED.entrySizeFloorUsd,
        minEntrySizeUsd: SHARED.minEntrySizeUsd,
        minEntrySizePct: 0,
        equityUsd,
      }),
      policy?.minTicketUsd ?? 0,
    ),
  };
}

function runArm(equityUsd: number, arm: Arm): ArmResult {
  const limits = armLimits(equityUsd, arm);
  const positions: Array<{ pool: string; sizeUsd: number }> = [];
  let deployedUsd = 0;
  for (const candidate of UNIVERSE) {
    const sizeUsd = sizeNextPosition(equityUsd, candidate, limits, deployedUsd, positions.length);
    if (sizeUsd === null) break;
    positions.push({ pool: candidate.pool, sizeUsd });
    deployedUsd += sizeUsd;
  }
  const policy =
    arm.policy === null
      ? null
      : deriveCapitalPolicy({
          enabled: true,
          equityUsd,
          perPositionPct: arm.policy.perPositionPct,
          deployedPct: arm.policy.deployedPct,
          overhead: MEASURED_OVERHEAD,
          overheadMultiple: POLICY_PCT.overheadMultiple,
          staticMinTicketUsd: SHARED.entrySizeFloorUsd,
          staticTicketCeilingUsd: arm.maxEntrySizeUsd,
          staticMaxPositions: arm.maxOpenPositions,
        });
  return summarise(
    equityUsd,
    positions,
    limits.minTicketUsd,
    limits.ticketUsd,
    policy === null ? "[capital-policy] off" : formatCapitalPolicyAuditRow(policy),
  );
}

/**
 * The next position this arm would open at `candidate`, or null when the arm is
 * done adding (count, deployment ceiling or wallet cash exhausted).
 */
function sizeNextPosition(
  equityUsd: number,
  candidate: PoolFixture,
  limits: ArmLimits,
  deployedUsd: number,
  openPositions: number,
): number | null {
  if (openPositions >= limits.maxPositions) return null;
  // Cash is a hard bound in every arm: the engine cannot deploy more than the
  // wallet holds, so the comparison must not let one arm pretend it can.
  const remainingCeiling = Math.min(
    limits.deployedCeilingUsd - deployedUsd,
    equityUsd - deployedUsd,
  );
  if (remainingCeiling < limits.minTicketUsd) return null;
  // The conservative formula the engine actually runs: wallet fraction, TVL
  // fraction and the ticket ceiling, floored at the dust/min-ticket floor.
  const sizeUsd = computeEntrySizeUsd({
    walletBalanceUsd: equityUsd,
    tvlUsd: candidate.tvlUsd,
    maxSizeUsd: limits.ticketUsd,
    floorUsd: SHARED.entrySizeFloorUsd,
    walletFraction: ENTRY_SIZE_WALLET_FRACTION,
    tvlFraction: ENTRY_SIZE_TVL_FRACTION,
  });
  const capped = Math.min(sizeUsd, equityUsd * SHARED.maxPerPoolAllocationPct, remainingCeiling);
  return capped < limits.minTicketUsd ? null : capped;
}

function summarise(
  equityUsd: number,
  positions: ReadonlyArray<{ pool: string; sizeUsd: number }>,
  minTicketUsd: number,
  ticketCeilingUsd: number,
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
    ticketCeilingUsd,
    policyRow,
  };
}

const usd = (value: number): string => `$${value.toFixed(2)}`;
const row = (cells: ReadonlyArray<string>): string => `| ${cells.join(" | ")} |`;

const lines: string[] = [];
const json: unknown[] = [];
const blocks: ReadonlyArray<{ readonly title: string; readonly arms: readonly Arm[] }> = [
  { title: "Block 1 — shipped defaults, equal position ceilings (3)", arms: STAGE2_ARMS },
  {
    title: "Block 2 — equal ceilings in both arms (12 positions, $10,000 clamp)",
    arms: EQUAL_CEILING_ARMS,
  },
];
for (const block of blocks) {
  lines.push("", `**${block.title}**`, "");
  lines.push("| equity | arm | deployed | % of equity | pools | ticket ceiling | fees |");
  lines.push("|---|---|---|---|---|---|---|");
  for (const equityUsd of EQUITY_CURVE_USD) {
    for (const arm of block.arms) {
      const result = runArm(equityUsd, arm);
      lines.push(
        row([
          usd(equityUsd),
          arm.id,
          usd(result.deployedUsd),
          `${result.deployedPctOfEquity.toFixed(1)}%`,
          String(result.distinctPools),
          usd(result.ticketCeilingUsd),
          usd(result.feesUsd),
        ]),
      );
      json.push({ block: block.title, equityUsd, arm: arm.id, ...result });
    }
  }
}

if (process.argv.includes("--json")) {
  console.log(JSON.stringify({ auditPool: CAPITAL_POLICY_AUDIT_POOL, rows: json }, null, 2));
} else {
  console.log(
    "AX-CAP stage 2 — the ticket ceiling is a fraction of equity, the dollar cap is a clamp\n",
  );
  for (const block of blocks) {
    console.log(`\n${block.title}`);
    for (const arm of block.arms) console.log(`  ${arm.id}: ${arm.label}`);
  }
  console.log(lines.join("\n"));
  console.log("\nDerived audit rows (one per cycle in the engine):\n");
  for (const equityUsd of EQUITY_CURVE_USD) {
    console.log(`  equity ${usd(equityUsd)}: ${runArm(equityUsd, STAGE2_ARMS[2]!).policyRow}`);
  }
}
