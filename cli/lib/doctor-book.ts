/**
 * Honest min-viable-book doctor warning (issue #590).
 *
 * Warns (never fails) when book equity sits below a conservative floor derived
 * from the configured ticket bounds and fixed entry overhead. The floor asks
 * whether the configured equity-scaled caps can fund a ticket large enough
 * that fixed entry overhead stays at or below 5% of the ticket. Trading gates
 * and risk limits are never touched; unknown config/equity fails open.
 */
import { existsSync } from "node:fs";
import { Database } from "bun:sqlite";
import { CYCLE_HEALTH_METADATA_KEY, parseCycleHealth } from "../../engine/cycle-health.js";
import {
  ENTRY_SIZE_FLOOR_USD,
  ENTRY_SIZE_WALLET_FRACTION,
  MAX_TICKET_ABSOLUTE_USD,
  effectiveEntryMinTicketUsd,
} from "../../engine/entry-sizing.js";
import { getPrismDbPath } from "../../engine/paths.js";
import { check, type DoctorCheck } from "./doctor-core.js";

/** Conservative max share of a ticket that fixed entry overhead may consume. */
const MIN_VIABLE_BOOK_OVERHEAD_SHARE = 0.05;
/**
 * Conservative default fixed per-entry overhead: the measured 7d average
 * `entry_overhead_usd` across ticket buckets on the #590 live book ($1.19–$1.27).
 * It includes refundable rent, so it is an upper bound on sunk drag. When the
 * local ledger has measured overhead rows, their average wins.
 */
const DEFAULT_FIXED_ENTRY_OVERHEAD_USD = 1.27;
const DAY_MS = 24 * 60 * 60 * 1000;

interface MinViableBookConfig {
  readonly paperTrading: boolean;
  readonly paperPortfolioUsd: number;
  readonly entrySizeFloorUsd?: number | undefined;
  readonly minEntrySizeUsd?: number | undefined;
  readonly minEntrySizePct?: number | undefined;
  readonly maxEntrySizeUsd?: number | undefined;
  readonly maxEntrySizePct?: number | undefined;
  readonly maxPerPoolAllocationPct?: number | undefined;
  readonly entrySizeWalletFraction?: number | undefined;
}

interface StoredBookContext {
  readonly equityUsd: number | null;
  readonly avgEntryOverheadUsd: number | null;
  readonly solPriceUsd: number | null;
}

interface MinViableBookOptions {
  readonly dbPath?: string | undefined;
  readonly stored?: StoredBookContext | undefined;
}

type MinViableBookBinding = "ticket-floor" | "overhead-drag" | "config-unreachable";

interface MinViableBookEvaluation {
  readonly status: "pass" | "warn" | "unknown";
  readonly equityUsd: number | null;
  readonly minViableBookUsd: number | null;
  readonly effectiveMinTicketUsd: number | null;
  readonly effectiveMaxTicketUsd: number | null;
  readonly requiredTicketUsd: number | null;
  readonly fixedOverheadUsd: number | null;
  readonly overheadShareOfTicketPct: number | null;
  readonly binding: MinViableBookBinding | null;
  readonly message: string;
}

function finiteNonNegative(value: number | null | undefined): number {
  return value != null && Number.isFinite(value) && value > 0 ? value : 0;
}

function positiveOr(value: number | null | undefined, fallback: number): number {
  return value != null && Number.isFinite(value) && value > 0 ? value : fallback;
}

// oxlint-disable-next-line complexity -- book-floor derivation with unknown-equity and config-bound guards.
function evaluateMinViableBook(
  config: MinViableBookConfig,
  stored: StoredBookContext,
): MinViableBookEvaluation {
  const equityUsd = config.paperTrading
    ? positiveOr(config.paperPortfolioUsd, 0)
    : stored.equityUsd != null && Number.isFinite(stored.equityUsd) && stored.equityUsd > 0
      ? stored.equityUsd
      : null;
  const entrySizeFloorUsd = finiteNonNegative(config.entrySizeFloorUsd ?? ENTRY_SIZE_FLOOR_USD);
  const minEntrySizeUsd = finiteNonNegative(config.minEntrySizeUsd);
  const minEntrySizePct = finiteNonNegative(config.minEntrySizePct);
  const maxEntrySizeUsd = positiveOr(config.maxEntrySizeUsd, MAX_TICKET_ABSOLUTE_USD);
  const maxEntrySizePct = finiteNonNegative(config.maxEntrySizePct);
  const maxPerPoolAllocationPct = finiteNonNegative(config.maxPerPoolAllocationPct ?? 0.4);
  const walletFraction = positiveOr(config.entrySizeWalletFraction, ENTRY_SIZE_WALLET_FRACTION);
  const fixedOverheadUsd =
    stored.avgEntryOverheadUsd != null &&
    Number.isFinite(stored.avgEntryOverheadUsd) &&
    stored.avgEntryOverheadUsd > 0
      ? stored.avgEntryOverheadUsd
      : DEFAULT_FIXED_ENTRY_OVERHEAD_USD;
  const overheadViableTicketUsd = fixedOverheadUsd / MIN_VIABLE_BOOK_OVERHEAD_SHARE;
  const staticFloorUsd = Math.max(entrySizeFloorUsd, minEntrySizeUsd);
  const requiredTicketUsd = Math.max(staticFloorUsd, overheadViableTicketUsd);
  const binding: MinViableBookBinding =
    overheadViableTicketUsd > staticFloorUsd ? "overhead-drag" : "ticket-floor";
  const pctCaps = [
    maxEntrySizePct > 0 ? maxEntrySizePct : null,
    maxPerPoolAllocationPct > 0 ? maxPerPoolAllocationPct : null,
    walletFraction > 0 ? walletFraction : null,
  ].filter((value): value is number => value !== null);
  const effectivePctCap = pctCaps.length > 0 ? Math.min(...pctCaps) : 0;
  const unreachableByStatic = maxEntrySizeUsd < requiredTicketUsd;
  const unreachableByPct =
    minEntrySizePct > 0 && effectivePctCap > 0 && minEntrySizePct > effectivePctCap + 1e-12;
  if (unreachableByStatic || unreachableByPct) {
    const reason = unreachableByStatic
      ? `MAX_ENTRY_SIZE_USD $${maxEntrySizeUsd.toFixed(2)} < required ticket $${requiredTicketUsd.toFixed(2)}`
      : `MIN_ENTRY_SIZE_PCT ${(minEntrySizePct * 100).toFixed(1)}% exceeds the effective equity cap ${(effectivePctCap * 100).toFixed(1)}%`;
    return {
      status: "warn",
      equityUsd,
      minViableBookUsd: null,
      effectiveMinTicketUsd: null,
      effectiveMaxTicketUsd: null,
      requiredTicketUsd,
      fixedOverheadUsd,
      overheadShareOfTicketPct: null,
      binding: "config-unreachable",
      message:
        `Configured ticket bounds cannot reach the conservative min viable ticket $${requiredTicketUsd.toFixed(2)} ` +
        `(fixed entry overhead $${fixedOverheadUsd.toFixed(2)} at ${(MIN_VIABLE_BOOK_OVERHEAD_SHARE * 100).toFixed(0)}% share; ${reason}). ` +
        "Warning only — trading gates unchanged.",
    };
  }
  const minViableBookUsd =
    effectivePctCap > 0 ? requiredTicketUsd / effectivePctCap : requiredTicketUsd;
  if (equityUsd === null) {
    return {
      status: "unknown",
      equityUsd: null,
      minViableBookUsd,
      effectiveMinTicketUsd: null,
      effectiveMaxTicketUsd: null,
      requiredTicketUsd,
      fixedOverheadUsd,
      overheadShareOfTicketPct: null,
      binding,
      message: `Book equity unknown — min-viable-book check skipped (fail-open; conservative floor $${minViableBookUsd.toFixed(2)}; run 'prism status').`,
    };
  }
  const effectiveMinTicketUsd = effectiveEntryMinTicketUsd({
    entrySizeFloorUsd,
    minEntrySizeUsd,
    minEntrySizePct,
    equityUsd,
  });
  const pctMax = maxEntrySizePct > 0 ? equityUsd * maxEntrySizePct : Number.POSITIVE_INFINITY;
  const allocationMax = maxPerPoolAllocationPct > 0 ? equityUsd * maxPerPoolAllocationPct : 0;
  const walletMax = walletFraction > 0 ? equityUsd * walletFraction : Number.POSITIVE_INFINITY;
  const effectiveMaxTicketUsd = Math.min(maxEntrySizeUsd, pctMax, allocationMax, walletMax);
  const overheadShareOfTicketPct =
    effectiveMaxTicketUsd > 0 ? (fixedOverheadUsd / effectiveMaxTicketUsd) * 100 : null;
  const belowFloor = equityUsd < minViableBookUsd - 1e-9;
  const detail =
    `fixed entry overhead $${fixedOverheadUsd.toFixed(2)} = ${(MIN_VIABLE_BOOK_OVERHEAD_SHARE * 100).toFixed(0)}% of a $${requiredTicketUsd.toFixed(2)} ticket; ` +
    `effective min ticket $${effectiveMinTicketUsd.toFixed(2)}, max ticket $${effectiveMaxTicketUsd.toFixed(2)}` +
    (overheadShareOfTicketPct !== null
      ? ` (overhead share ${overheadShareOfTicketPct.toFixed(1)}%)`
      : "") +
    `; binding: ${binding}`;
  if (belowFloor) {
    return {
      status: "warn",
      equityUsd,
      minViableBookUsd,
      effectiveMinTicketUsd,
      effectiveMaxTicketUsd,
      requiredTicketUsd,
      fixedOverheadUsd,
      overheadShareOfTicketPct,
      binding,
      message:
        `Book equity $${equityUsd.toFixed(2)} is below the conservative min viable floor $${minViableBookUsd.toFixed(2)} ` +
        `(${detail}). Warning only — trading gates unchanged; operator decision.`,
    };
  }
  return {
    status: "pass",
    equityUsd,
    minViableBookUsd,
    effectiveMinTicketUsd,
    effectiveMaxTicketUsd,
    requiredTicketUsd,
    fixedOverheadUsd,
    overheadShareOfTicketPct,
    binding,
    message:
      `Book equity $${equityUsd.toFixed(2)} clears the conservative min viable floor $${minViableBookUsd.toFixed(2)} ` +
      `(${detail}).`,
  };
}

/** Read stored book equity (last cycle heartbeat wallet + open marks) and measured overhead. */
// oxlint-disable-next-line complexity -- fail-open multi-table read with snake_case row guards.
function readStoredBookContext(dbPath: string = getPrismDbPath()): StoredBookContext {
  const empty: StoredBookContext = {
    equityUsd: null,
    avgEntryOverheadUsd: null,
    solPriceUsd: null,
  };
  if (!existsSync(dbPath)) return empty;
  let db: Database | null = null;
  try {
    db = new Database(dbPath);
    const healthRow = db
      .query<{ value: string }, [string]>("SELECT value FROM metadata WHERE key = ?")
      .get(CYCLE_HEALTH_METADATA_KEY);
    const health = parseCycleHealth(healthRow?.value ?? null);
    const walletBalanceUsd =
      health?.walletBalanceUsd != null &&
      Number.isFinite(health.walletBalanceUsd) &&
      health.walletBalanceUsd >= 0
        ? health.walletBalanceUsd
        : null;
    let equityUsd: number | null = null;
    if (walletBalanceUsd !== null) {
      const openRow = db
        .query<{ value: number | null }, []>(
          "SELECT COALESCE(SUM(current_value_usd), 0) AS value FROM positions " +
            "WHERE closed_at IS NULL AND paper_exited_at IS NULL AND close_pending_verification_at IS NULL",
        )
        .get();
      const openValueUsd =
        openRow?.value != null && Number.isFinite(openRow.value) && openRow.value > 0
          ? openRow.value
          : 0;
      const equity = walletBalanceUsd + openValueUsd;
      equityUsd = Number.isFinite(equity) && equity > 0 ? equity : null;
    }
    const avgOverhead = readAverageEntryOverhead(db);
    return {
      equityUsd,
      avgEntryOverheadUsd: avgOverhead,
      solPriceUsd: health?.solPriceUsd ?? null,
    };
  } catch {
    return empty;
  } finally {
    db?.close();
  }
}

function readAverageEntryOverhead(db: Database): number | null {
  // Live-only: paper rows carry a MODELED entry overhead (no rent), so they
  // must never dilute the measured fixed-overhead average this floor uses.
  const queryAverage = (sinceMs: number | null): number | null => {
    const row =
      sinceMs === null
        ? db
            .query<{ value: number | null }, []>(
              "SELECT AVG(entry_overhead_usd) AS value FROM positions " +
                "WHERE entry_overhead_usd > 0 AND closed_at IS NOT NULL " +
                "AND position_pubkey IS NOT NULL",
            )
            .get()
        : db
            .query<{ value: number | null }, [number]>(
              "SELECT AVG(entry_overhead_usd) AS value FROM positions " +
                "WHERE entry_overhead_usd > 0 AND closed_at IS NOT NULL " +
                "AND position_pubkey IS NOT NULL AND closed_at >= ?",
            )
            .get(sinceMs);
    return row?.value != null && Number.isFinite(row.value) && row.value > 0 ? row.value : null;
  };
  return queryAverage(Date.now() - 7 * DAY_MS) ?? queryAverage(null);
}

function toDoctorCheck(evaluation: MinViableBookEvaluation): DoctorCheck {
  if (evaluation.status === "warn") {
    return check("min-viable-book", "warn", evaluation.message);
  }
  return check("min-viable-book", "pass", evaluation.message);
}

/**
 * Doctor check for the configured book. Live equity comes from the local DB's
 * last cycle heartbeat + open marks (fail-open when unknown); paper mode uses
 * PAPER_PORTFOLIO_USD. Never fails and never changes trading behavior.
 */
export function checkMinViableBookForConfig(
  config: MinViableBookConfig | null | undefined,
  options: MinViableBookOptions = {},
): DoctorCheck {
  if (config == null) {
    return check(
      "min-viable-book",
      "pass",
      "Config unavailable — min-viable-book check skipped (fail-open)",
    );
  }
  const stored = options.stored ?? readStoredBookContext(options.dbPath ?? getPrismDbPath());
  return toDoctorCheck(evaluateMinViableBook(config, stored));
}
