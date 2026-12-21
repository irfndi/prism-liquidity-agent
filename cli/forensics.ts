import { existsSync, writeFileSync } from "fs";
import { Database } from "bun:sqlite";
import { Command } from "commander";
import { PublicKey } from "@solana/web3.js";
import { Schema } from "effect";
import { getPrismDbPath } from "../engine/paths.js";
import { resolveEffectivePubkey } from "./wallet.js";
import { resolveHeliusEnhancedHost } from "../engine/helius-host.js";
import { fetchEnhancedTransactions, type FetchLike } from "../engine/helius-transactions.js";
import { createRpcTokenDecimalsResolver } from "../engine/tx-history-reconcile.js";
import { createPythHistoricalPriceBook } from "../engine/pyth-historical-price.js";
import {
  buildReconciliationReport,
  readReconciliationPositions,
  sealReconciliationArtifact,
  type ReconciliationChain,
} from "../engine/pnl-reconcile.js";
import {
  buildRuleAttribution,
  DEFAULT_ENTER_LOOKBACK_MS,
  parseRuleIdsJson,
  type AttributionDecision,
  type AttributionPosition,
  type RuleAttributionReport,
} from "../engine/rule-attribution.js";
import { buildHoldBucketReport, type HoldBucketReport } from "../engine/hold-buckets.js";
import {
  readSyntheticSettlementSummary,
  type SyntheticSettlementSummary,
} from "../engine/synthetic-settlements.js";

const DAY_MS = 24 * 60 * 60 * 1000;

interface AuditRow {
  readonly timestamp: number;
  readonly pool_address: string;
  readonly action: string;
  readonly reasoning: string | null;
  readonly executed: number | boolean;
  readonly risk_result_json: string | null;
  readonly rule_ids_json: string | null;
  readonly policy_version: string | null;
  readonly position_id: string | null;
}

interface PositionRow {
  readonly position_id: string;
  readonly pool_address: string;
  readonly timestamp: number | null;
  readonly closed_at: number | null;
  readonly realized_pnl_usd: number | null;
  /** Stored event-time SOL twin (v33+); NULL literal on older DBs / unpriced closes. */
  readonly realized_pnl_sol: number | null;
  readonly deposited_usd: number | null;
  readonly token_x_symbol: string | null;
  readonly token_y_symbol: string | null;
  /** Lane column; NULL literal on DBs predating the position_mode migration. */
  readonly position_mode: string | null;
  /** EXIT/ENTER metadata kind (quarantine classification). */
  readonly provenance_kind: string | null;
  readonly empty_reap: number | null;
  readonly entry_fill_verified: number | null;
  readonly repaired_flag: number | null;
}

export interface ForensicsOptions {
  /** Scan all history instead of a trailing window. */
  readonly all?: boolean;
  /** Trailing window in days (default 30, ignored when `all`). */
  readonly windowDays?: number;
  /** Max distance between an ENTER audit row and a position's open time. */
  readonly enterLookbackMs?: number;
  /** Injectable clock for deterministic tests. */
  readonly now?: number;
}

const RiskResultSchema = Schema.fromJsonString(
  Schema.Struct({ reason: Schema.optional(Schema.String) }),
);

/** `risk_result_json.reason`, fail-open to null on malformed JSON. */
function readRiskReason(json: string | null): string | null {
  if (json === null || json.length === 0) return null;
  try {
    return Schema.decodeUnknownSync(RiskResultSchema)(json).reason ?? null;
  } catch {
    return null;
  }
}

function toDecision(row: AuditRow): AttributionDecision {
  return {
    timestamp: Number(row.timestamp),
    poolAddress: row.pool_address,
    action: row.action,
    reasoning: row.reasoning ?? "",
    executed: Boolean(row.executed),
    riskReason: readRiskReason(row.risk_result_json),
    ruleIds: parseRuleIdsJson(row.rule_ids_json),
    policyVersion: row.policy_version,
    positionId: row.position_id,
  };
}

function toPosition(row: PositionRow): AttributionPosition {
  return {
    positionId: row.position_id,
    poolAddress: row.pool_address,
    openedAt: Number(row.timestamp ?? 0),
    closedAt: row.closed_at === null ? null : Number(row.closed_at),
    realizedPnlUsd: row.realized_pnl_usd === null ? null : Number(row.realized_pnl_usd),
    depositedUsd: Number(row.deposited_usd ?? 0),
    tokenXSymbol: row.token_x_symbol,
    tokenYSymbol: row.token_y_symbol,
    provenanceKind: row.provenance_kind,
    emptyReap: row.empty_reap === null ? null : row.empty_reap === 1,
    entryFillVerified: row.entry_fill_verified === null ? null : row.entry_fill_verified !== 0,
    repaired: row.repaired_flag === 1,
  };
}

function loadAuditRows(db: Database, windowMs: number, cutoff: number): readonly AuditRow[] {
  const sql = `SELECT timestamp, pool_address, action, reasoning, executed, risk_result_json,
      rule_ids_json, policy_version, position_id
      FROM audit${windowMs > 0 ? " WHERE timestamp >= ?" : ""} ORDER BY timestamp DESC`;
  const statement = db.query(sql);
  // SAFETY: the SELECT list is fixed and matches AuditRow field-for-field.
  return (windowMs > 0 ? statement.all(cutoff) : statement.all()) as AuditRow[];
}

function hasPositionModeColumn(db: Database): boolean {
  // SAFETY: PRAGMA table_info returns {name, ...} rows; only `name` is read.
  return hasColumn(db, "positions", "position_mode");
}

function hasColumn(db: Database, table: string, column: string): boolean {
  // SAFETY: table name is a code-owned literal at every call site.
  const columns = db.query(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
  return columns.some((row) => row.name === column);
}

function loadPositionRows(db: Database, windowMs: number, cutoff: number): readonly PositionRow[] {
  // DBs predating the position_mode / realized_pnl_sol migrations lack those
  // columns: select NULL literals so the row shape (and lane fallback) holds
  // and the SOL stats stay honestly empty instead of failing the read.
  const modeExpr = hasPositionModeColumn(db) ? "position_mode" : "NULL";
  const solExpr = hasColumn(db, "positions", "realized_pnl_sol") ? "realized_pnl_sol" : "NULL";
  // Minimal/legacy DBs may lack position_events entirely: NULL literals keep
  // the read (and the honest unknown classification) working there.
  // SAFETY: PRAGMA table_info rows always carry a `name` TEXT column; only its presence is read.
  const hasEvents =
    (db.query("PRAGMA table_info(position_events)").all() as Array<{ name: string }>).length > 0;
  const provenanceExpr = hasEvents
    ? `(SELECT COALESCE(json_extract(e.metadata, '$.kind'), json_extract(e2.metadata, '$.kind'))
           FROM position_events e
           LEFT JOIN position_events e2
             ON e2.position_id = e.position_id AND e2.event = 'ENTER'
          WHERE e.position_id = positions.position_id AND e.event = 'EXIT'
          ORDER BY e.created_at LIMIT 1)`
    : "NULL";
  const emptyReapExpr = hasEvents
    ? `(SELECT json_extract(e.metadata, '$.emptyReap') FROM position_events e
          WHERE e.position_id = positions.position_id AND e.event = 'EXIT'
          ORDER BY e.created_at LIMIT 1)`
    : "NULL";
  const fillVerifiedExpr = hasEvents
    ? `(SELECT json_extract(e.metadata, '$.fillVerified') FROM position_events e
          WHERE e.position_id = positions.position_id AND e.event = 'ENTER'
          ORDER BY e.created_at LIMIT 1)`
    : "NULL";
  const repairedExpr = hasEvents
    ? `(SELECT json_extract(e.metadata, '$.chainLedgerRepaired') FROM position_events e
          WHERE e.position_id = positions.position_id AND e.event = 'EXIT'
          ORDER BY e.created_at LIMIT 1)`
    : "NULL";
  const sql = `SELECT position_id, pool_address, timestamp, closed_at,
        realized_pnl_usd, ${solExpr} AS realized_pnl_sol, deposited_usd, token_x_symbol, token_y_symbol, ${modeExpr} AS position_mode,
        ${provenanceExpr} AS provenance_kind,
        ${emptyReapExpr} AS empty_reap,
        ${fillVerifiedExpr} AS entry_fill_verified,
        ${repairedExpr} AS repaired_flag
      FROM positions
      WHERE closed_at IS NOT NULL${windowMs > 0 ? " AND closed_at >= ?" : ""}`;
  const statement = db.query(sql);
  // SAFETY: the SELECT list is fixed and matches PositionRow field-for-field.
  return (windowMs > 0 ? statement.all(cutoff) : statement.all()) as PositionRow[];
}

interface ExitReasonRow {
  readonly position_id: string | null;
  readonly reasoning: string | null;
}

/**
 * First bracket tag in an EXIT reasoning string, exit-lane forms included.
 * `extractRuleTags` (entry-rule contract) rejects colon forms such as
 * `[hot-window:timebox]`, which are real EXIT tags — so hold-bucket exit
 * reasons parse separately here without widening the entry parser.
 */
function extractExitTag(reasoning: string | null): string | null {
  if (reasoning === null || reasoning.length === 0) return null;
  for (const match of reasoning.matchAll(/\[([^\]\n]{1,64})\]/g)) {
    const raw = match[1]?.trim().toLowerCase();
    if (raw === undefined || raw.length < 3) continue;
    if (!/^[a-z][a-z0-9:-]*$/.test(raw)) continue;
    if (raw === "unknown") continue;
    return raw;
  }
  return null;
}

/**
 * Latest executed EXIT audit reasoning tag per position id (newest first —
 * the first row seen per position wins). Positions closed without a
 * structured EXIT audit row keep an unknown reason. No timestamp cutoff:
 * the window applies to position selection only, so `--window` and `--all`
 * resolve the same reason for the same close.
 */
function loadExitReasons(db: Database): ReadonlyMap<string, string> {
  const sql = `SELECT position_id, reasoning FROM audit
      WHERE action = 'EXIT' AND executed != 0
      ORDER BY timestamp DESC`;
  const statement = db.query(sql);
  // SAFETY: the SELECT list is fixed and matches ExitReasonRow field-for-field.
  const rows = statement.all() as ExitReasonRow[];
  const reasons = new Map<string, string>();
  for (const row of rows) {
    if (row.position_id === null || reasons.has(row.position_id)) continue;
    const tag = extractExitTag(row.reasoning);
    if (tag !== null) reasons.set(row.position_id, tag);
  }
  return reasons;
}

/**
 * Read the ledger read-only and build the attribution report. Opens with
 * SQLite `readonly` so a forensics run can never mutate (or migrate) the DB.
 */
export function readForensicsReport(
  dbPath: string,
  options: ForensicsOptions = {},
): RuleAttributionReport {
  if (!existsSync(dbPath)) {
    throw new Error(`Database not found: ${dbPath}`);
  }

  const now = options.now ?? Date.now();
  const windowMs =
    options.all === true ? 0 : Math.max(1, Math.trunc(options.windowDays ?? 30)) * DAY_MS;
  const cutoff = windowMs > 0 ? now - windowMs : 0;

  const db = new Database(dbPath, { readonly: true });
  try {
    // Widen the AUDIT window by the ENTER lookback: a position closed just
    // inside the window can have been opened by an ENTER before it, and that
    // row is what attribution credits. Positions keep the plain cutoff.
    const enterLookbackMs = options.enterLookbackMs ?? DEFAULT_ENTER_LOOKBACK_MS;
    const auditCutoff = windowMs > 0 ? cutoff - enterLookbackMs : 0;
    const auditRows = loadAuditRows(db, windowMs, auditCutoff);
    const positionRows = loadPositionRows(db, windowMs, cutoff);
    return buildRuleAttribution({
      decisions: auditRows.map(toDecision),
      positions: positionRows.map(toPosition),
      now,
      windowMs,
      ...(options.enterLookbackMs !== undefined && { enterLookbackMs: options.enterLookbackMs }),
    });
  } finally {
    db.close();
  }
}

/**
 * Hold-time bucket report (read-only): closed positions sliced by hold
 * duration × lane × exit reason with expectancy stats. SOL expectancy rides
 * the stored event-time `realized_pnl_sol` (stamped at close from validated
 * live SOL prices); legacy/unpriced rows stay unknown in the SOL subset —
 * never converted at a static or current price.
 */
export function readHoldBucketReport(
  dbPath: string,
  options: ForensicsOptions = {},
): HoldBucketReport {
  if (!existsSync(dbPath)) {
    throw new Error(`Database not found: ${dbPath}`);
  }
  const now = options.now ?? Date.now();
  const windowMs =
    options.all === true ? 0 : Math.max(1, Math.trunc(options.windowDays ?? 30)) * DAY_MS;
  const cutoff = windowMs > 0 ? now - windowMs : 0;

  const db = new Database(dbPath, { readonly: true });
  try {
    const positionRows = loadPositionRows(db, windowMs, cutoff);
    const exitReasons = loadExitReasons(db);
    return buildHoldBucketReport(
      positionRows.map((row) => ({
        // NULL open time stays NaN (→ `unknown` bucket), never epoch 0 (→ `>48h`).
        openedAtMs: row.timestamp === null ? Number.NaN : Number(row.timestamp),
        closedAtMs: row.closed_at === null ? null : Number(row.closed_at),
        realizedPnlUsd: row.realized_pnl_usd === null ? null : Number(row.realized_pnl_usd),
        realizedPnlSol: row.realized_pnl_sol === null ? null : Number(row.realized_pnl_sol),
        depositedUsd: row.deposited_usd === null ? null : Number(row.deposited_usd),
        provenanceKind: row.provenance_kind,
        emptyReap: row.empty_reap === null ? null : row.empty_reap === 1,
        entryFillVerified: row.entry_fill_verified === null ? null : row.entry_fill_verified !== 0,
        repaired: row.repaired_flag === 1,
        positionMode: row.position_mode,
        exitReason: exitReasons.get(row.position_id) ?? null,
      })),
    );
  } finally {
    db.close();
  }
}

export function formatHoldBucketSection(report: HoldBucketReport, top: number): string {
  const lines: string[] = [];
  lines.push("HOLD BUCKETS (expectancy by hold time × lane × exit reason; USD + SOL)");
  lines.push(
    cell("BUCKET", 10) +
      cell("LANE", 16) +
      cell("EXIT", 22) +
      cell("CLOSES", 8, "right") +
      cell("PRICED", 8, "right") +
      cell("WIN", 8, "right") +
      cell("EXPECT", 11, "right") +
      cell("NET", 12, "right") +
      cell("PF", 8, "right") +
      cell("AVG WIN", 11, "right") +
      cell("AVG LOSS", 11, "right") +
      cell("SOL EXPECT", 11, "right") +
      cell("SOL NET", 11, "right"),
  );
  for (const row of report.rows.slice(0, top)) {
    lines.push(
      cell(row.bucket, 10) +
        cell(row.lane, 16) +
        cell(row.exitReason, 22) +
        cell(String(row.closes), 8, "right") +
        cell(String(row.pricedCloses), 8, "right") +
        cell(fmtPct(row.winRate), 8, "right") +
        cell(fmtUsd(row.expectancyUsd), 11, "right") +
        cell(fmtUsd(row.netPnlUsd), 12, "right") +
        cell(fmtRatio(row.profitFactor), 8, "right") +
        cell(fmtUsd(row.avgWinUsd), 11, "right") +
        cell(fmtUsd(row.avgLossUsd), 11, "right") +
        cell(fmtSol(row.sol.expectancySol), 11, "right") +
        cell(fmtSol(row.sol.netPnlSol), 11, "right"),
    );
  }
  lines.push("");
  lines.push("BUCKET TOTALS");
  lines.push(
    cell("BUCKET", 10) +
      cell("CLOSES", 8, "right") +
      cell("NET", 12, "right") +
      cell("EXPECT", 11, "right") +
      cell("PF", 8, "right") +
      cell("SOL EXPECT", 11, "right") +
      cell("SOL NET", 11, "right"),
  );
  for (const row of report.bucketTotals) {
    lines.push(
      cell(row.bucket, 10) +
        cell(String(row.closes), 8, "right") +
        cell(fmtUsd(row.netPnlUsd), 12, "right") +
        cell(fmtUsd(row.expectancyUsd), 11, "right") +
        cell(fmtRatio(row.profitFactor), 8, "right") +
        cell(fmtSol(row.sol.expectancySol), 11, "right") +
        cell(fmtSol(row.sol.netPnlSol), 11, "right"),
    );
  }
  lines.push(
    `Quarantined non-economic closes excluded above: ${report.quarantinedCloses} (backfill/empty-reap/zero-basis; ledger history kept).`,
  );
  lines.push(
    "SOL columns ride the stored event-time realized_pnl_sol; n/a = legacy/unpriced close, never converted at a static price. Win% without expectancy is meaningless.",
  );
  return lines.join("\n");
}

function fmtUsd(value: number | null): string {
  if (value === null || !Number.isFinite(value)) return "n/a";
  const sign = value < 0 ? "-" : "";
  return `${sign}$${Math.abs(value).toFixed(2)}`;
}

function fmtSol(value: number | null): string {
  if (value === null || !Number.isFinite(value)) return "n/a";
  const sign = value < 0 ? "-" : "";
  return `${sign}${Math.abs(value).toFixed(4)} SOL`;
}

function fmtPct(value: number | null): string {
  return value === null ? "n/a" : `${(value * 100).toFixed(1)}%`;
}

function fmtRatio(value: number | null): string {
  return value === null ? "n/a" : value.toFixed(2);
}

function cell(value: string, width: number, align: "left" | "right" = "left"): string {
  const clipped = value.length > width ? `${value.slice(0, Math.max(0, width - 1))}~` : value;
  return align === "right" ? clipped.padStart(width) : clipped.padEnd(width);
}

function pairLabel(x: string | null, y: string | null): string {
  return `${x ?? "?"}/${y ?? "?"}`;
}

export function formatForensicsReport(
  report: RuleAttributionReport,
  dbPath: string,
  top: number,
): string {
  const lines: string[] = [];
  const windowLabel = report.windowMs > 0 ? `${report.windowMs / DAY_MS}d` : "all history";

  lines.push(`Prism forensics — ${dbPath}`);
  lines.push(
    `Window: ${windowLabel} | closes: ${report.closes} (${report.pricedCloses} priced) | ` +
      `net: ${fmtUsd(report.netPnlUsd)} | win: ${fmtPct(report.winRate)} | ` +
      `PF: ${fmtRatio(report.profitFactor)}`,
  );
  lines.push("");

  lines.push("RULE ATTRIBUTION (worst credited net first)");
  lines.push(
    cell("RULE", 28) +
      cell("CLOSES", 8, "right") +
      cell("PRICED", 8, "right") +
      cell("WIN", 8, "right") +
      cell("CREDITED", 12, "right") +
      cell("AVG", 10, "right") +
      cell("SOLO", 7, "right") +
      cell("SOLO NET", 12, "right"),
  );
  for (const row of report.rules.slice(0, top)) {
    lines.push(
      cell(row.ruleId, 28) +
        cell(String(row.closes), 8, "right") +
        cell(String(row.pricedCloses), 8, "right") +
        cell(fmtPct(row.winRate), 8, "right") +
        cell(fmtUsd(row.creditedPnlUsd), 12, "right") +
        cell(fmtUsd(row.avgCreditedPnlUsd), 10, "right") +
        cell(String(row.soloCloses), 7, "right") +
        cell(fmtUsd(row.soloNetPnlUsd), 12, "right"),
    );
  }
  lines.push("");

  lines.push("POOLS (worst net first)");
  lines.push(
    cell("POOL", 46) +
      cell("PAIR", 18) +
      cell("CLOSES", 8, "right") +
      cell("NET", 12, "right") +
      cell("WIN", 8, "right") +
      cell("HOLD(d)", 9, "right"),
  );
  for (const row of report.pools.slice(0, top)) {
    lines.push(
      cell(row.poolAddress, 46) +
        cell(pairLabel(row.tokenXSymbol, row.tokenYSymbol), 18) +
        cell(String(row.closes), 8, "right") +
        cell(fmtUsd(row.netPnlUsd), 12, "right") +
        cell(fmtPct(row.winRate), 8, "right") +
        cell(row.avgHoldDays === null ? "n/a" : row.avgHoldDays.toFixed(1), 9, "right"),
    );
  }
  lines.push("");

  lines.push("REJECTED DECISIONS (top blockers)");
  lines.push(cell("ACTION", 10) + cell("RULE", 34) + cell("COUNT", 8, "right"));
  for (const row of report.rejections.slice(0, top)) {
    lines.push(cell(row.action, 10) + cell(row.ruleId, 34) + cell(String(row.count), 8, "right"));
  }
  lines.push("");

  lines.push(
    `Attribution: entry rules on the ENTER co-fire share credit equally (${report.enterLookbackMs / 3_600_000}h lookback).`,
  );
  lines.push(
    `Unattributed closes (no ENTER in lookback): ${report.unattributedCloses} | untagged ENTERs: ${report.untaggedCloses}`,
  );
  lines.push(
    `Quarantined non-economic closes excluded above: ${report.quarantinedCloses} (by reason ${JSON.stringify(report.quarantinedByReason)}; ledger history kept).`,
  );
  lines.push(
    "Realized PnL is the ledger value (net of modeled close costs where recorded); NULL closes are excluded from PnL.",
  );
  return lines.join("\n");
}

export interface ForensicsReconcileOptions {
  readonly dbPath: string;
  readonly all: boolean;
  readonly windowDays: number;
  readonly outPath?: string | undefined;
}

export interface ForensicsReconcileDeps {
  readonly chain?: ReconciliationChain;
  readonly walletAddress?: string;
  readonly now?: number;
  readonly fetchImpl?: FetchLike;
}

interface ForensicsCommandOptions {
  readonly db?: string;
  readonly window: string;
  readonly all?: boolean;
  readonly top: string;
  readonly json?: boolean;
  readonly reconcile?: boolean;
  readonly out?: string;
  readonly wallet?: string;
}

export function resolveReconcileWallet(explicit: string | undefined): string {
  if (explicit !== undefined && explicit.length > 0) return new PublicKey(explicit).toBase58();
  const resolved = resolveEffectivePubkey();
  if (resolved?.error) throw new Error(resolved.error);
  if (resolved?.pubkey) return resolved.pubkey;
  throw new Error("No wallet found. Pass --wallet <pubkey> or configure WALLET_PRIVATE_KEY.");
}

function resolveReconcileHelius() {
  const apiKey = process.env.HELIUS_API_KEY?.trim() ?? "";
  const rpcUrl =
    process.env.SOLANA_RPC_URL?.trim() || (apiKey ? "https://mainnet.helius-rpc.com" : "");
  const enhancedHost =
    resolveHeliusEnhancedHost(rpcUrl) ?? (apiKey ? "api-mainnet.helius-rpc.com" : null);
  if (enhancedHost === null) {
    throw new Error("Reconciliation requires a Helius SOLANA_RPC_URL or HELIUS_API_KEY.");
  }
  if (apiKey.length === 0) throw new Error("Reconciliation requires HELIUS_API_KEY.");
  return { enhancedHost, apiKey, rpcUrl };
}

/**
 * Append the Helius API key to an RPC URL ONLY when the host is Helius
 * (helius-rpc.com or a subdomain) over https — never leak the credential
 * to another provider named by SOLANA_RPC_URL, nor send it in plaintext
 * over an http:// Helius URL. Existing query params are preserved via
 * URL.searchParams (a naive `?api-key=` append corrupts URLs that already
 * carry a query string). Non-Helius, non-https, or unparseable URLs pass
 * through unchanged (downstream then fails closed without a key).
 */
function hasCredentialQueryParam(url: URL): boolean {
  for (const key of url.searchParams.keys()) {
    const lower = key.toLowerCase();
    if (lower === "api-key" || lower === "apikey") return true;
  }
  return false;
}

export function withHeliusApiKeyForRpc(rpcUrl: string, apiKey: string): string {
  if (resolveHeliusEnhancedHost(rpcUrl) === null) return rpcUrl;
  let url: URL;
  try {
    url = new URL(rpcUrl);
  } catch {
    return rpcUrl;
  }
  if (url.protocol !== "https:") {
    // Never forward a configured credential over plaintext http: fail closed
    // on a credential-bearing Helius URL instead of passing it downstream.
    if (hasCredentialQueryParam(url)) {
      throw new Error("Helius SOLANA_RPC_URL with credentials must use https://");
    }
    return rpcUrl;
  }
  url.searchParams.set("api-key", apiKey);
  return url.toString();
}

export function productionReconcileChain(fetchImpl?: FetchLike): ReconciliationChain {
  const { enhancedHost, apiKey, rpcUrl } = resolveReconcileHelius();
  // New-shape Helius enhanced payloads omit token decimals; resolve them
  // from chain (the default rpcUrl may lack the api-key query param).
  const effectiveRpcUrl = withHeliusApiKeyForRpc(rpcUrl, apiKey);
  const resolveDecimals = createRpcTokenDecimalsResolver([effectiveRpcUrl], fetchImpl);
  const prices = createPythHistoricalPriceBook({
    apiKey: process.env.PYTH_API_KEY?.trim() ?? "",
    baseUrl: process.env.PYTH_BASE_URL,
    fetchImpl,
  });
  return {
    fetchTransactions: (signatures) =>
      fetchEnhancedTransactions({ enhancedHost, apiKey, signatures, fetchImpl, resolveDecimals }),
    getPriceUsd: (mint, timestampMs) => prices.getPriceUsd(mint, timestampMs),
  };
}

function readReconcileRows(dbPath: string, windowMs: number, now: number) {
  if (!existsSync(dbPath)) throw new Error(`Database not found: ${dbPath}`);
  const cutoff = windowMs > 0 ? now - windowMs : 0;
  const db = new Database(dbPath, { readonly: true });
  try {
    return readReconciliationPositions(db, { windowMs, cutoff, now });
  } finally {
    db.close();
  }
}

function reconcileExitCode(status: "matched" | "drift" | "incomplete"): 0 | 1 | 3 {
  if (status === "matched") return 0;
  if (status === "drift") return 1;
  return 3;
}

export async function runForensicsReconcile(
  options: ForensicsReconcileOptions,
  deps: ForensicsReconcileDeps = {},
): Promise<0 | 1 | 2 | 3> {
  const now = deps.now ?? Date.now();
  const windowMs =
    options.all === true
      ? 0
      : Math.max(1, Math.trunc(Number.isFinite(options.windowDays) ? options.windowDays : 30)) *
        86_400_000;
  const report = await buildReconciliationReport({
    rows: readReconcileRows(options.dbPath, windowMs, now),
    walletAddress: deps.walletAddress ?? resolveReconcileWallet(undefined),
    chain: deps.chain ?? productionReconcileChain(deps.fetchImpl),
    generatedAt: now,
    windowMs,
  });
  const artifact = sealReconciliationArtifact(report);
  const json = JSON.stringify(artifact, null, 2);
  if (options.outPath !== undefined) writeFileSync(options.outPath, `${json}\n`, { mode: 0o600 });
  console.log(json);
  return reconcileExitCode(artifact.comparison.status);
}

function formatUsdCompact(value: number): string {
  const sign = value < 0 ? "-" : "";
  return `${sign}$${Math.abs(value).toFixed(2)}`;
}

function formatBreakdown(label: string, breakdown: SyntheticSettlementSummary["rollback"]): string {
  return (
    `  ${label}: ${breakdown.confirmedJobs}/${breakdown.totalJobs} confirmed · ` +
    `proceeds ${formatUsdCompact(breakdown.outputUsd)} · ` +
    `swap spread ${formatUsdCompact(breakdown.spreadUsd)}`
  );
}

function formatSyntheticSettlementSection(summary: SyntheticSettlementSummary): string {
  const lines = [
    "Synthetic settlement recovery (not booked in realized PnL)",
    formatBreakdown("rollback", summary.rollback),
    formatBreakdown("orphan", summary.orphan),
    `  rollback operations: ${summary.rollbackOperations.failed} failed · ${summary.rollbackOperations.retryable} retryable`,
  ];
  return lines.join("\n");
}

function printForensicsOutputs(
  report: RuleAttributionReport,
  holdBuckets: HoldBucketReport,
  syntheticSettlements: SyntheticSettlementSummary,
  dbPath: string,
  top: number,
  json: boolean,
): void {
  if (json) {
    console.log(JSON.stringify({ ...report, holdBuckets, syntheticSettlements }, null, 2));
    return;
  }
  console.log(
    `${formatForensicsReport(report, dbPath, top)}\n\n${formatHoldBucketSection(holdBuckets, top)}\n\n${formatSyntheticSettlementSection(syntheticSettlements)}`,
  );
}

async function runReconcileCommand(
  opts: ForensicsCommandOptions,
  dbPath: string,
  parsedWindow: number,
): Promise<0 | 1 | 2 | 3> {
  const base: ForensicsReconcileOptions = {
    dbPath,
    all: opts.all === true,
    windowDays: Number.isFinite(parsedWindow) ? parsedWindow : 30,
  };
  const options = opts.out === undefined ? base : { ...base, outPath: opts.out };
  return runForensicsReconcile(options, { walletAddress: resolveReconcileWallet(opts.wallet) });
}

export const forensicsCommand = new Command("forensics")
  .description("Per-rule and per-pool PnL attribution from the local ledger (read-only)")
  .option("-d, --db <path>", "SQLite database path")
  .option("-w, --window <days>", "Trailing window in days", "30")
  .option("-a, --all", "Scan all history")
  .option("-n, --top <n>", "Rows per table", "15")
  .option("-j, --json", "Emit the full report as JSON")
  .option("--reconcile", "Compare closed-position PnL with chain transaction evidence")
  .option("--out <path>", "Also write the reconciliation artifact to a file")
  .option("--wallet <pubkey>", "Wallet to reconcile (defaults to the configured wallet)")
  .action(async (opts: ForensicsCommandOptions) => {
    const dbPath = opts.db ?? process.env.SQLITE_DB_PATH ?? getPrismDbPath();
    const parsedWindow = Number(opts.window);
    const parsedTop = Number(opts.top);
    const top = Number.isFinite(parsedTop) ? Math.min(200, Math.max(1, Math.trunc(parsedTop))) : 15;
    try {
      if (opts.reconcile === true) {
        process.exitCode = await runReconcileCommand(opts, dbPath, parsedWindow);
        return;
      }
      const windowOptions = {
        all: opts.all === true,
        windowDays: Number.isFinite(parsedWindow) ? parsedWindow : 30,
      };
      const report = readForensicsReport(dbPath, windowOptions);
      const holdBuckets = readHoldBucketReport(dbPath, windowOptions);
      const syntheticSettlements = readSyntheticSettlementSummary(dbPath, windowOptions);
      printForensicsOutputs(
        report,
        holdBuckets,
        syntheticSettlements,
        dbPath,
        top,
        opts.json === true,
      );
    } catch (error) {
      console.error(`forensics failed: ${error instanceof Error ? error.message : String(error)}`);
      process.exitCode = opts.reconcile === true ? 2 : 1;
    }
  });
