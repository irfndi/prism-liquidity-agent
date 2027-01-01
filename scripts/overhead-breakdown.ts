#!/usr/bin/env bun
/**
 * Per-trade entry-overhead breakdown and opt-in savings readout (PRIS-234).
 *
 * Reads the local ledger when `--db` is supplied (position `entry_overhead_usd`
 * plus ENTER-event `adapterOverheadUsd` / `prepCostUsd` / `prepReceipts`
 * metadata), otherwise uses the measured live-30d aggregate (`--overhead`,
 * default $1.29) and prices the on-chain rent stack from the DLMM constants.
 *
 * Read-only: no wallet, network, or config writes.
 *
 * Usage:
 *   bun scripts/overhead-breakdown.ts --ticket=80 --sol-price=30.79 --overhead=1.29 --fees=0.715
 *   bun scripts/overhead-breakdown.ts --db=$HOME/.local/share/prism/prism.db --json
 *   bun scripts/overhead-breakdown.ts --overhead=1.29 --ticket=80 --prep-notional=40 --prep-hops=2 \
 *     --prep-impact-bps=10 --priority-micro=50000
 */
import { existsSync } from "node:fs";
import { Database } from "bun:sqlite";
import { z } from "zod";
import {
  ATA_RENT_LAMPORTS,
  BASE_TX_FEE_LAMPORTS,
  DEFAULT_COMPUTE_UNIT_LIMIT,
  DEFAULT_MAX_PRIORITY_FEE_LAMPORTS,
  DEFAULT_POOL_FEE_BPS,
  DLMM_BIN_ARRAY_RENT_SOL,
  DLMM_EXTRA_BIN_RENT_SOL,
  DLMM_INCLUDED_BINS,
  DLMM_POSITION_RENT_SOL,
  breakdownPerTradeOverhead,
  clampedPriorityFeeLamports,
  overheadReductionScenarios,
  overheadShareOfTicketPct,
  requiredTicketUsdForOverheadShare,
  type OverheadComponent,
  type OverheadComponentId,
  type OverheadModelInput,
  type PerTradeOverheadBreakdown,
} from "../engine/overhead-breakdown.js";

const LIVE_30D_EVIDENCE = {
  trades: 156,
  avgEntryOverheadUsd: 1.29,
  avgGrossFeesUsd: 0.715,
  smallTicketUsd: 80,
} as const;

interface Args {
  readonly json: boolean;
  readonly db: string | null;
  readonly ticket: number;
  readonly solPrice: number | null;
  readonly overhead: number;
  readonly fees: number;
  readonly prepNotional: number;
  readonly prepHops: number;
  readonly prepImpactBps: number;
  readonly prepBufferBps: number;
  readonly targetBufferBps: number;
  readonly priorityMicro: number;
  readonly createsAta: boolean;
  readonly createsBinArray: boolean;
  readonly binWidthBins: number | null;
  readonly tighterCapLamports: number;
}

function parseNumericArg(argv: string[], name: string, fallback: number): number {
  const raw = argv.find((arg) => arg.startsWith(`--${name}=`));
  if (raw === undefined) return fallback;
  const parsed = Number(raw.slice(`--${name}=`.length));
  return Number.isFinite(parsed) ? parsed : fallback;
}

function hasFlag(argv: string[], name: string): boolean {
  return argv.includes(`--${name}`) || argv.some((arg) => arg.startsWith(`--${name}=`));
}

function parseArgs(argv: string[]): Args {
  const dbRaw = argv.find((arg) => arg.startsWith("--db="));
  const binWidthRaw = argv.find((arg) => arg.startsWith("--bin-width-bins="));
  return {
    json: argv.includes("--json"),
    db: dbRaw === undefined ? null : dbRaw.slice("--db=".length),
    ticket: parseNumericArg(argv, "ticket", LIVE_30D_EVIDENCE.smallTicketUsd),
    solPrice: hasFlag(argv, "sol-price") ? parseNumericArg(argv, "sol-price", 0) : null,
    overhead: parseNumericArg(argv, "overhead", LIVE_30D_EVIDENCE.avgEntryOverheadUsd),
    fees: parseNumericArg(argv, "fees", LIVE_30D_EVIDENCE.avgGrossFeesUsd),
    prepNotional: parseNumericArg(argv, "prep-notional", 0),
    prepHops: parseNumericArg(argv, "prep-hops", 1),
    prepImpactBps: parseNumericArg(argv, "prep-impact-bps", 0),
    prepBufferBps: parseNumericArg(argv, "prep-buffer-bps", 100),
    targetBufferBps: parseNumericArg(argv, "target-buffer-bps", 25),
    priorityMicro: parseNumericArg(argv, "priority-micro", 0),
    createsAta: argv.includes("--creates-ata"),
    createsBinArray: argv.includes("--creates-bin-array"),
    binWidthBins:
      binWidthRaw === undefined
        ? null
        : parseNumericArg(argv, "bin-width-bins", DLMM_INCLUDED_BINS),
    tighterCapLamports: parseNumericArg(argv, "tighter-priority-cap", 20_000),
  };
}

const EntryEventMetadataSchema = z.object({
  prepCostUsd: z.number().finite().nullable().optional(),
  adapterOverheadUsd: z.number().finite().nullable().optional(),
});

interface LedgerSummaryRow {
  readonly avg_overhead: number | null;
  readonly avg_ticket: number | null;
  readonly avg_sol: number | null;
  readonly n: number;
}

interface LedgerOverheadSummary {
  readonly sampleCount: number;
  readonly avgOverheadUsd: number | null;
  readonly avgTicketUsd: number | null;
  readonly avgSolPriceUsd: number | null;
  readonly avgPrepCostUsd: number | null;
  readonly avgAdapterOverheadUsd: number | null;
}

// oxlint-disable-next-line complexity -- read-only ledger summary with best-effort metadata parsing.
function readLedgerOverheadSummary(dbPath: string): LedgerOverheadSummary | null {
  if (!existsSync(dbPath)) return null;
  let db: Database | null = null;
  try {
    db = new Database(dbPath, { readonly: true });
    // SAFETY: the SELECT aliases match LedgerSummaryRow; AVG/COUNT return numbers or null.
    const row = db
      .query(
        "SELECT AVG(entry_overhead_usd) AS avg_overhead, AVG(deposited_usd) AS avg_ticket, " +
          "AVG(entry_sol_price_usd) AS avg_sol, COUNT(*) AS n " +
          "FROM positions WHERE entry_overhead_usd > 0 AND closed_at IS NOT NULL",
      )
      .get() as LedgerSummaryRow | null;
    if (row === null || row.n === 0) return null;
    let prepSum = 0;
    let prepN = 0;
    let adapterSum = 0;
    let adapterN = 0;
    try {
      // SAFETY: the query selects only the TEXT metadata column; each value is parsed guardedly below.
      const events = db
        .query(
          "SELECT metadata FROM position_events WHERE event = 'ENTER' AND metadata IS NOT NULL",
        )
        .all() as Array<{ metadata: string }>;
      for (const event of events) {
        try {
          const parsed = EntryEventMetadataSchema.safeParse(JSON.parse(event.metadata));
          if (!parsed.success) continue;
          const prepCost = parsed.data.prepCostUsd;
          if (prepCost != null) {
            prepSum += prepCost;
            prepN += 1;
          }
          const adapterOverhead = parsed.data.adapterOverheadUsd;
          if (adapterOverhead != null) {
            adapterSum += adapterOverhead;
            adapterN += 1;
          }
        } catch {
          // ignore malformed legacy metadata
        }
      }
    } catch {
      // position_events may be absent in older ledgers
    }
    return {
      sampleCount: row.n,
      avgOverheadUsd: row.avg_overhead,
      avgTicketUsd: row.avg_ticket,
      avgSolPriceUsd: row.avg_sol,
      avgPrepCostUsd: prepN > 0 ? prepSum / prepN : null,
      avgAdapterOverheadUsd: adapterN > 0 ? adapterSum / adapterN : null,
    };
  } catch {
    return null;
  } finally {
    db?.close();
  }
}

function usd(value: number): string {
  return `${value < 0 ? "-" : ""}$${Math.abs(value).toFixed(4)}`;
}

function pct(value: number | null): string {
  return value === null ? "n/a" : `${value.toFixed(1)}%`;
}

function componentSharePct(item: OverheadComponent, total: number): number {
  return total > 0 ? (item.usd / total) * 100 : 0;
}

// oxlint-disable-next-line complexity -- markdown table renderer for the optional proof fields.
function renderBreakdown(
  breakdown: PerTradeOverheadBreakdown,
  input: OverheadModelInput,
  args: Args,
  ledger: LedgerOverheadSummary | null,
): void {
  console.log(
    `Entry-overhead breakdown (PRIS-234) — ticket $${breakdown.ticketSizeUsd.toFixed(2)}, ` +
      `SOL $${breakdown.solPriceUsd.toFixed(2)}, ${ledger ? `${ledger.sampleCount} closed ledger rows` : "live-30d aggregate input"}\n`,
  );
  console.log(
    "| component | USD | SOL | refundable | share of entry overhead |\n|---|---|---|---|---|",
  );
  for (const item of breakdown.components) {
    const share = componentSharePct(item, breakdown.entryOverheadUsd);
    console.log(
      `| ${item.label} | ${usd(item.usd)} | ${item.sol.toFixed(8)} | ${item.refundable ? "yes" : "no"} | ${share.toFixed(1)}% |`,
    );
  }
  const dominantId: OverheadComponentId | null = breakdown.dominantComponent;
  console.log(
    `\nentry overhead total: ${usd(breakdown.entryOverheadUsd)} ` +
      `(refundable rent ${usd(breakdown.refundableUsd)}, sunk ${usd(breakdown.sunkUsd)}); ` +
      `dominant: ${dominantId ?? "none"} at ${pct(breakdown.dominantSharePct)}`,
  );
  console.log(
    `share of ticket: ${pct(breakdown.overheadShareOfTicketPct)} all-in, ` +
      `${pct(breakdown.sunkShareOfTicketPct)} sunk; ` +
      `entry overhead / measured gross fees (${usd(args.fees)}): ` +
      `${breakdown.entryOverheadUsd > 0 ? (breakdown.entryOverheadUsd / args.fees).toFixed(2) : "n/a"}x`,
  );
  console.log(
    `refundable share: ${pct(breakdown.entryOverheadUsd > 0 ? (breakdown.refundableUsd / breakdown.entryOverheadUsd) * 100 : null).trim()}`,
  );
  console.log(
    `ticket needed for 5% all-in overhead share: ${usd(requiredTicketUsdForOverheadShare(breakdown.entryOverheadUsd, 5) ?? 0)}; ` +
      `needed for 5% sunk share: ${usd(requiredTicketUsdForOverheadShare(breakdown.sunkUsd, 5) ?? 0)}`,
  );
  const scenarios = overheadReductionScenarios(input, {
    prepBufferBps: args.prepBufferBps,
    targetPrepBufferBps: args.targetBufferBps,
    tighterPriorityFeeCapLamports: args.tighterCapLamports,
  });
  console.log("\nOpt-in reduction scenarios (same inputs, no default changed):");
  for (const scenario of scenarios) {
    console.log(
      `  ${scenario.id.padEnd(20)} ${usd(scenario.savingUsdPerTrade).padStart(11)} — ${scenario.detail}`,
    );
  }
  console.log(
    `\nConstants used: position rent ${DLMM_POSITION_RENT_SOL} SOL (first ${DLMM_INCLUDED_BINS} bins), ` +
      `extra bin ${DLMM_EXTRA_BIN_RENT_SOL} SOL, bin array ${DLMM_BIN_ARRAY_RENT_SOL} SOL, ` +
      `ATA ${(ATA_RENT_LAMPORTS / 1e9).toFixed(8)} SOL, base fee ${BASE_TX_FEE_LAMPORTS} lamports, ` +
      `priority cap ${DEFAULT_MAX_PRIORITY_FEE_LAMPORTS} lamports at ${DEFAULT_COMPUTE_UNIT_LIMIT} CU, ` +
      `pool fee ${DEFAULT_POOL_FEE_BPS} bps; one-tx clamped priority at 0 requested = ` +
      `${clampedPriorityFeeLamports({ microLamports: 0 })} lamports.`,
  );
  if (ledger) {
    console.log(
      `\nledger metadata averages: adapterOverhead=${ledger.avgAdapterOverheadUsd === null ? "n/a" : usd(ledger.avgAdapterOverheadUsd)}, ` +
        `prepCost=${ledger.avgPrepCostUsd === null ? "n/a" : usd(ledger.avgPrepCostUsd)}`,
    );
  }
}

const args = parseArgs(process.argv.slice(2));
const ledger = args.db === null ? null : readLedgerOverheadSummary(args.db);
const ticketSizeUsd = ledger?.avgTicketUsd ?? args.ticket;
const baseOverheadUsd = ledger?.avgOverheadUsd ?? args.overhead;
const solPriceUsd =
  args.solPrice ?? ledger?.avgSolPriceUsd ?? baseOverheadUsd / DLMM_POSITION_RENT_SOL;
const input: OverheadModelInput = {
  ticketSizeUsd,
  solPriceUsd,
  binRangeWidthBins: args.binWidthBins ?? DLMM_INCLUDED_BINS,
  createsBinArray: args.createsBinArray,
  createsAta: args.createsAta,
  entryTxCount: 1,
  prepSwapNotionalUsd: args.prepNotional,
  prepRouteHops: args.prepHops,
  prepPriceImpactBps: args.prepImpactBps,
  priorityFeeMicroLamports: args.priorityMicro,
  prepBufferBps: args.prepBufferBps,
};
const breakdown = breakdownPerTradeOverhead(input);

if (args.json) {
  console.log(
    JSON.stringify(
      {
        evidence: LIVE_30D_EVIDENCE,
        ledger,
        input,
        breakdown,
        ticketSharePct: overheadShareOfTicketPct(breakdown.entryOverheadUsd, ticketSizeUsd),
        scenarios: overheadReductionScenarios(input, {
          prepBufferBps: args.prepBufferBps,
          targetPrepBufferBps: args.targetBufferBps,
          tighterPriorityFeeCapLamports: args.tighterCapLamports,
        }),
      },
      null,
      2,
    ),
  );
} else {
  renderBreakdown(breakdown, input, args, ledger);
}
