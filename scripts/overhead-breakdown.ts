#!/usr/bin/env bun
/**
 * Per-trade entry-overhead breakdown and opt-in savings readout (PRIS-234).
 *
 * Reads the local ledger when `--db` is supplied (live closed positions with
 * positive `entry_overhead_usd` plus their ENTER-event `adapterOverheadUsd` /
 * `prepCostUsd` metadata), otherwise uses the measured live-30d aggregate
 * (`--overhead`, default $1.29) and prices the on-chain rent stack from the
 * DLMM constants. Measured and modeled totals are reported separately.
 *
 * Read-only: no wallet, network, or config writes.
 *
 * Usage:
 *   bun scripts/overhead-breakdown.ts --ticket=80 --sol-price=30.79 --overhead=1.29 --fees=0.715
 *   bun scripts/overhead-breakdown.ts --db=$HOME/.local/share/prism/prism.db --json
 *   bun scripts/overhead-breakdown.ts --overhead=1.29 --ticket=80 --prep-notional=40 --prep-swaps=1 \
 *     --prep-hops=2 --prep-impact-bps=10 --priority-micro=50000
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
  DLMM_BITMAP_EXTENSION_RENT_SOL,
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
  readonly prepSwaps: number | null;
  readonly prepHops: number;
  readonly prepImpactBps: number;
  readonly prepBufferBps: number;
  readonly targetBufferBps: number;
  readonly priorityMicro: number;
  readonly createsAta: boolean;
  readonly createsBinArray: boolean;
  readonly binArrays: number | null;
  readonly createsBitmapExtension: boolean;
  readonly binWidthBins: number | null;
  readonly tighterCapLamports: number;
}

function flagValue(argv: string[], name: string): string | null {
  const prefix = `--${name}=`;
  const raw = argv.find((arg) => arg.startsWith(prefix));
  return raw === undefined ? null : raw.slice(prefix.length);
}

function parseStrictNumber(name: string, raw: string): number {
  const text = raw.trim();
  if (text.length === 0) throw new Error(`Invalid value for --${name}: empty`);
  const parsed = Number(text);
  if (!Number.isFinite(parsed)) throw new Error(`Invalid value for --${name}: ${raw}`);
  return parsed;
}

function parseNumericArg(argv: string[], name: string, fallback: number): number {
  const raw = flagValue(argv, name);
  return raw === null ? fallback : parseStrictNumber(name, raw);
}

function parseOptionalNumericArg(argv: string[], name: string): number | null {
  const raw = flagValue(argv, name);
  if (raw === null) {
    if (argv.includes(`--${name}`)) throw new Error(`Invalid value for --${name}: missing value`);
    return null;
  }
  return parseStrictNumber(name, raw);
}

function parseArgs(argv: string[]): Args {
  const db = flagValue(argv, "db");
  const solPriceRaw = flagValue(argv, "sol-price");
  const solPrice = solPriceRaw === null ? null : parseStrictNumber("sol-price", solPriceRaw);
  if (solPrice !== null && solPrice <= 0) throw new Error("--sol-price must be positive");
  const binWidthRaw = flagValue(argv, "bin-width-bins");
  const binWidthBins =
    binWidthRaw === null ? null : parseStrictNumber("bin-width-bins", binWidthRaw);
  return {
    json: argv.includes("--json"),
    db,
    ticket: parseNumericArg(argv, "ticket", LIVE_30D_EVIDENCE.smallTicketUsd),
    solPrice,
    overhead: parseNumericArg(argv, "overhead", LIVE_30D_EVIDENCE.avgEntryOverheadUsd),
    fees: parseNumericArg(argv, "fees", LIVE_30D_EVIDENCE.avgGrossFeesUsd),
    prepNotional: parseNumericArg(argv, "prep-notional", 0),
    prepSwaps: parseOptionalNumericArg(argv, "prep-swaps"),
    prepHops: parseNumericArg(argv, "prep-hops", 1),
    prepImpactBps: parseNumericArg(argv, "prep-impact-bps", 0),
    prepBufferBps: parseNumericArg(argv, "prep-buffer-bps", 100),
    targetBufferBps: parseNumericArg(argv, "target-buffer-bps", 25),
    priorityMicro: parseNumericArg(argv, "priority-micro", 0),
    createsAta: argv.includes("--creates-ata"),
    createsBinArray: argv.includes("--creates-bin-array"),
    binArrays: parseOptionalNumericArg(argv, "bin-arrays"),
    createsBitmapExtension: argv.includes("--creates-bitmap-extension"),
    binWidthBins,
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

type LedgerReadResult =
  | { readonly ok: true; readonly summary: LedgerOverheadSummary }
  | { readonly ok: false; readonly reason: string };

const POSITION_SUMMARY_SQL =
  "SELECT AVG(entry_overhead_usd) AS avg_overhead, AVG(deposited_usd) AS avg_ticket, " +
  "AVG(entry_sol_price_usd) AS avg_sol, COUNT(*) AS n " +
  "FROM positions WHERE position_pubkey IS NOT NULL AND entry_overhead_usd > 0 " +
  "AND closed_at IS NOT NULL";

const ENTER_EVENT_SQL =
  "SELECT pe.metadata AS metadata FROM position_events pe " +
  "INNER JOIN positions p ON p.position_id = pe.position_id " +
  "WHERE pe.event = 'ENTER' AND pe.metadata IS NOT NULL " +
  "AND p.position_pubkey IS NOT NULL AND p.entry_overhead_usd > 0 AND p.closed_at IS NOT NULL";

// oxlint-disable-next-line complexity -- read-only ledger summary with best-effort metadata parsing.
function readLedgerOverheadSummary(dbPath: string): LedgerReadResult {
  if (!existsSync(dbPath)) {
    return { ok: false, reason: `ledger database not found: ${dbPath}` };
  }
  let db: Database | null = null;
  try {
    db = new Database(dbPath, { readonly: true });
    // SAFETY: the SELECT aliases match LedgerSummaryRow; AVG/COUNT return numbers or null.
    const row = db.query(POSITION_SUMMARY_SQL).get() as LedgerSummaryRow | null;
    if (row === null || row.n === 0) {
      return { ok: false, reason: `ledger has no closed live positions with measured overhead` };
    }
    let prepSum = 0;
    let prepN = 0;
    let adapterSum = 0;
    let adapterN = 0;
    try {
      // SAFETY: the query selects only the TEXT metadata column; each value is parsed guardedly below.
      const events = db.query(ENTER_EVENT_SQL).all() as Array<{ metadata: string }>;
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
      ok: true,
      summary: {
        sampleCount: row.n,
        avgOverheadUsd: row.avg_overhead,
        avgTicketUsd: row.avg_ticket,
        avgSolPriceUsd: row.avg_sol,
        avgPrepCostUsd: prepN > 0 ? prepSum / prepN : null,
        avgAdapterOverheadUsd: adapterN > 0 ? adapterSum / adapterN : null,
      },
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return { ok: false, reason: `cannot read ledger ${dbPath}: ${message}` };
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

interface MeasuredVsModeled {
  readonly ledger: LedgerOverheadSummary;
  readonly measuredOverheadUsd: number | null;
  readonly modeledOverheadUsd: number;
  readonly unallocatedMeasuredUsd: number | null;
}

// oxlint-disable-next-line complexity -- markdown table renderer for the optional proof fields.
function renderBreakdown(
  breakdown: PerTradeOverheadBreakdown,
  input: OverheadModelInput,
  args: Args,
  measured: MeasuredVsModeled | null,
): void {
  console.log(
    `Entry-overhead breakdown (PRIS-234) — ticket $${breakdown.ticketSizeUsd.toFixed(2)}, ` +
      `SOL $${breakdown.solPriceUsd.toFixed(2)}, ${measured ? `${measured.ledger.sampleCount} closed live ledger rows` : "live-30d aggregate input (modeled)"}\n`,
  );
  console.log(
    "| component | USD | SOL | refundable | share of modeled overhead |\n|---|---|---|---|---|",
  );
  for (const item of breakdown.components) {
    const share = componentSharePct(item, breakdown.entryOverheadUsd);
    console.log(
      `| ${item.label} | ${usd(item.usd)} | ${item.sol.toFixed(8)} | ${item.refundable ? "yes" : "no"} | ${share.toFixed(1)}% |`,
    );
  }
  const dominantId: OverheadComponentId | null = breakdown.dominantComponent;
  console.log(
    `\nmodeled entry overhead: ${usd(breakdown.entryOverheadUsd)} ` +
      `(refundable rent ${usd(breakdown.refundableUsd)}, sunk/non-refundable ${usd(breakdown.sunkUsd)}); ` +
      `dominant: ${dominantId ?? "none"} at ${pct(breakdown.dominantSharePct)}`,
  );
  console.log(
    `modeled share of ticket: ${pct(breakdown.overheadShareOfTicketPct)} all-in, ` +
      `${pct(breakdown.sunkShareOfTicketPct)} sunk; ` +
      `modeled / measured gross fees (${usd(args.fees)}): ` +
      `${breakdown.entryOverheadUsd > 0 ? (breakdown.entryOverheadUsd / args.fees).toFixed(2) : "n/a"}x`,
  );
  console.log(
    `refundable share of modeled overhead: ${pct(breakdown.entryOverheadUsd > 0 ? (breakdown.refundableUsd / breakdown.entryOverheadUsd) * 100 : null)}`,
  );
  console.log(
    `ticket needed for 5% all-in modeled overhead share: ${usd(requiredTicketUsdForOverheadShare(breakdown.entryOverheadUsd, 5) ?? 0)}; ` +
      `5% non-refundable share: ${usd(requiredTicketUsdForOverheadShare(breakdown.sunkUsd, 5) ?? 0)}`,
  );
  if (measured !== null) {
    console.log(
      `\nledger measurement: avg overhead ${measured.measuredOverheadUsd === null ? "n/a" : usd(measured.measuredOverheadUsd)} ` +
        `(adapter ${measured.ledger.avgAdapterOverheadUsd === null ? "n/a" : usd(measured.ledger.avgAdapterOverheadUsd)}, ` +
        `prep ${measured.ledger.avgPrepCostUsd === null ? "n/a" : usd(measured.ledger.avgPrepCostUsd)}); ` +
        `modeled ${usd(measured.modeledOverheadUsd)}; ` +
        `unallocated measured residual ${measured.unallocatedMeasuredUsd === null ? "n/a" : usd(measured.unallocatedMeasuredUsd)}`,
    );
  }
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
      `bitmap extension ${DLMM_BITMAP_EXTENSION_RENT_SOL} SOL, ` +
      `ATA ${(ATA_RENT_LAMPORTS / 1e9).toFixed(8)} SOL, base fee ${BASE_TX_FEE_LAMPORTS} lamports, ` +
      `priority cap ${DEFAULT_MAX_PRIORITY_FEE_LAMPORTS} lamports at ${DEFAULT_COMPUTE_UNIT_LIMIT} CU, ` +
      `pool fee ${DEFAULT_POOL_FEE_BPS} bps; one-tx clamped priority at 0 requested = ` +
      `${clampedPriorityFeeLamports({ microLamports: 0 })} lamports.`,
  );
}

function parseArgsOrExit(): Args {
  try {
    return parseArgs(process.argv.slice(2));
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error(`overhead-breakdown: ${message}`);
    process.exit(1);
  }
}

const args = parseArgsOrExit();

let ledger: LedgerOverheadSummary | null = null;
if (args.db !== null) {
  const ledgerResult = readLedgerOverheadSummary(args.db);
  if (!ledgerResult.ok) {
    console.error(`overhead-breakdown: ${ledgerResult.reason}`);
    process.exit(1);
  }
  ledger = ledgerResult.summary;
}

const ticketSizeUsd = ledger?.avgTicketUsd ?? args.ticket;
const baseOverheadUsd = ledger?.avgOverheadUsd ?? args.overhead;
const solPriceUsd =
  args.solPrice ?? ledger?.avgSolPriceUsd ?? baseOverheadUsd / DLMM_POSITION_RENT_SOL;
const prepSwaps = args.prepSwaps ?? (args.prepNotional > 0 ? 1 : 0);
const input: OverheadModelInput = {
  ticketSizeUsd,
  solPriceUsd,
  binRangeWidthBins: args.binWidthBins ?? DLMM_INCLUDED_BINS,
  createsBinArray: args.createsBinArray,
  binArrayCount: args.binArrays ?? undefined,
  createsBitmapExtension: args.createsBitmapExtension,
  createsAta: args.createsAta,
  entryTxCount: 1 + prepSwaps,
  prepSwapCount: prepSwaps,
  prepSwapNotionalUsd: args.prepNotional,
  prepRouteHops: args.prepHops,
  prepPriceImpactBps: args.prepImpactBps,
  priorityFeeMicroLamports: args.priorityMicro,
  prepBufferBps: args.prepBufferBps,
};
const breakdown = breakdownPerTradeOverhead(input);
const measured: MeasuredVsModeled | null =
  ledger === null
    ? null
    : {
        ledger,
        measuredOverheadUsd: ledger.avgOverheadUsd,
        modeledOverheadUsd: breakdown.entryOverheadUsd,
        unallocatedMeasuredUsd:
          ledger.avgOverheadUsd === null
            ? null
            : Math.max(0, ledger.avgOverheadUsd - breakdown.entryOverheadUsd),
      };

if (args.json) {
  console.log(
    JSON.stringify(
      {
        evidence: LIVE_30D_EVIDENCE,
        measured,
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
  renderBreakdown(breakdown, input, args, measured);
}
