import { existsSync, writeFileSync } from "fs";
import { Database } from "bun:sqlite";
import { Command } from "commander";
import { PublicKey } from "@solana/web3.js";
import * as Schema from "effect/Schema";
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
  buildRuleAttributionKernelPrimary,
  DEFAULT_ENTER_LOOKBACK_MS,
  parseRuleIdsJson,
  type AttributionDecision,
  type AttributionPosition,
  type RuleAttributionReport,
} from "../engine/rule-attribution.js";
import {
  buildHoldBucketReportKernelPrimary,
  type HoldBucketReport,
} from "../engine/hold-buckets.js";
import {
  buildMarketStageAttribution,
  type MarketStageAttributionReport,
} from "../engine/market-stage-attribution.js";
import {
  readSyntheticSettlementSummary,
  type SyntheticSettlementSummary,
} from "../engine/synthetic-settlements.js";
import { readPaperDriftReport, renderPaperDriftReport } from "../engine/paper-drift.js";
import { requireBloodFrame } from "../engine/blood-binary.js";
import {
  readForensicsLedgerRowsKernel,
  type ForensicsAuditDbRow,
  type ForensicsLedgerKernelDeps,
  type ForensicsPositionDbRow,
} from "../engine/blood-forensics-ledger-kernel.js";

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
  /** Market stage stamped on the ENTER event metadata; null on legacy rows. */
  readonly market_stage: string | null;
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
  const marketStageExpr = hasEvents
    ? `(SELECT json_extract(e.metadata, '$.marketStage') FROM position_events e
          WHERE e.position_id = positions.position_id AND e.event = 'ENTER'
          ORDER BY e.created_at LIMIT 1)`
    : "NULL";
  const sql = `SELECT position_id, pool_address, timestamp, closed_at,
        realized_pnl_usd, ${solExpr} AS realized_pnl_sol, deposited_usd, token_x_symbol, token_y_symbol, ${modeExpr} AS position_mode,
        ${provenanceExpr} AS provenance_kind,
        ${emptyReapExpr} AS empty_reap,
        ${fillVerifiedExpr} AS entry_fill_verified,
        ${repairedExpr} AS repaired_flag,
        ${marketStageExpr} AS market_stage
      FROM positions
      WHERE closed_at IS NOT NULL${windowMs > 0 ? " AND closed_at >= ?" : ""}`;
  const statement = db.query(sql);
  // SAFETY: the SELECT list is fixed and matches PositionRow field-for-field.
  return (windowMs > 0 ? statement.all(cutoff) : statement.all()) as PositionRow[];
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
 * resolve the same reason for the same close. The audit rows are already
 * ordered newest first by both ledger readers (Blood `forensics-ledger` and
 * the TypeScript `loadAuditRows`), so the first row seen per position wins.
 */
function extractExitReasons(auditRows: readonly AuditRow[]): ReadonlyMap<string, string> {
  const reasons = new Map<string, string>();
  for (const row of auditRows) {
    if (row.action !== "EXIT" || !row.executed) continue;
    if (row.position_id === null || reasons.has(row.position_id)) continue;
    const tag = extractExitTag(row.reasoning);
    if (tag !== null) reasons.set(row.position_id, tag);
  }
  return reasons;
}

interface ForensicsLedgerRows {
  readonly audit: readonly AuditRow[];
  readonly positions: readonly PositionRow[];
}

function kernelAuditRow(row: ForensicsAuditDbRow): AuditRow {
  return {
    timestamp: row.timestamp ?? 0,
    pool_address: row.pool_address,
    action: row.action,
    reasoning: row.reasoning,
    executed: row.executed ?? 0,
    risk_result_json: row.risk_result_json,
    rule_ids_json: row.rule_ids_json,
    policy_version: row.policy_version,
    position_id: row.position_id,
  };
}

function kernelPositionRow(row: ForensicsPositionDbRow): PositionRow {
  return {
    position_id: row.position_id,
    pool_address: row.pool_address,
    timestamp: row.timestamp,
    closed_at: row.closed_at,
    realized_pnl_usd: row.realized_pnl_usd,
    realized_pnl_sol: row.realized_pnl_sol,
    deposited_usd: row.deposited_usd,
    token_x_symbol: row.token_x_symbol,
    token_y_symbol: row.token_y_symbol,
    position_mode: row.position_mode,
    provenance_kind: row.provenance_kind,
    empty_reap: row.empty_reap,
    entry_fill_verified: row.entry_fill_verified,
    repaired_flag: row.repaired_flag,
    market_stage: row.market_stage,
  };
}

function tableExists(db: Database, table: string): boolean {
  // SAFETY: sqlite_master rows carry the projected `present` INTEGER column; no row means absent.
  const row = db
    .query("SELECT 1 AS present FROM sqlite_master WHERE type = 'table' AND name = ?")
    .get(table) as { present?: number } | null;
  return row !== null && row.present === 1;
}

function readForensicsLedgerTs(dbPath: string): ForensicsLedgerRows {
  const db = new Database(dbPath, { readonly: true });
  try {
    return {
      audit: tableExists(db, "audit") ? loadAuditRows(db, 0, 0) : [],
      positions: loadPositionRows(db, 0, 0),
    };
  } finally {
    db.close();
  }
}

/**
 * Read the ledger rows the forensics reports aggregate. The Blood
 * `forensics-ledger` read (read-only `bsqlite`) is primary; any kernel outage,
 * bsqlite error or malformed document falls back to the schema-aware
 * TypeScript read (logged at debug), which is also the parity oracle. The
 * Blood SQL projects every column unconditionally, so a pre-migration database
 * that its query refuses lands on the TypeScript read.
 */
function readForensicsLedger(
  dbPath: string,
  deps: ForensicsLedgerKernelDeps = {},
): ForensicsLedgerRows {
  const kernelRows = readForensicsLedgerRowsKernel(dbPath, deps);
  if (kernelRows !== null) {
    return {
      audit: kernelRows.audit.map(kernelAuditRow),
      positions: kernelRows.positions.map(kernelPositionRow),
    };
  }
  return readForensicsLedgerTs(dbPath);
}

function keepAtOrAfter(value: number | null, cutoff: number): boolean {
  return value !== null && Number.isFinite(value) && value >= cutoff;
}

function filterAuditRows(
  rows: readonly AuditRow[],
  windowMs: number,
  cutoff: number,
): readonly AuditRow[] {
  if (windowMs <= 0) return rows;
  return rows.filter((row) => keepAtOrAfter(row.timestamp, cutoff));
}

function filterClosedPositions(
  rows: readonly PositionRow[],
  windowMs: number,
  cutoff: number,
): readonly PositionRow[] {
  if (windowMs <= 0) return rows;
  return rows.filter((row) => keepAtOrAfter(row.closed_at, cutoff));
}

interface ForensicsWindow {
  readonly now: number;
  readonly windowMs: number;
  readonly cutoff: number;
}

function resolveForensicsWindow(options: ForensicsOptions): ForensicsWindow {
  const now = options.now ?? Date.now();
  const windowMs =
    options.all === true ? 0 : Math.max(1, Math.trunc(options.windowDays ?? 30)) * DAY_MS;
  const cutoff = windowMs > 0 ? now - windowMs : 0;
  return { now, windowMs, cutoff };
}

/**
 * Read the ledger read-only and build the attribution report. Opens with
 * SQLite `readonly` so a forensics run can never mutate (or migrate) the DB.
 */
export async function readForensicsReport(
  dbPath: string,
  options: ForensicsOptions = {},
  deps: ForensicsLedgerKernelDeps = {},
): Promise<RuleAttributionReport> {
  if (!existsSync(dbPath)) {
    throw new Error(`Database not found: ${dbPath}`);
  }

  const { now, windowMs, cutoff } = resolveForensicsWindow(options);

  // Widen the AUDIT window by the ENTER lookback: a position closed just
  // inside the window can have been opened by an ENTER before it, and that
  // row is what attribution credits. Positions keep the plain cutoff.
  const enterLookbackMs = options.enterLookbackMs ?? DEFAULT_ENTER_LOOKBACK_MS;
  const auditCutoff = windowMs > 0 ? cutoff - enterLookbackMs : 0;
  const ledger = readForensicsLedger(dbPath, deps);
  const auditRows = filterAuditRows(ledger.audit, windowMs, auditCutoff);
  const positionRows = filterClosedPositions(ledger.positions, windowMs, cutoff);
  return await buildRuleAttributionKernelPrimary({
    decisions: auditRows.map(toDecision),
    positions: positionRows.map(toPosition),
    now,
    windowMs,
    enterLookbackMs,
  });
}

/**
 * Hold-time bucket report (read-only): closed positions sliced by hold
 * duration × lane × exit reason with expectancy stats. SOL expectancy rides
 * the stored event-time `realized_pnl_sol` (stamped at close from validated
 * live SOL prices); legacy/unpriced rows stay unknown in the SOL subset —
 * never converted at a static or current price.
 */
export async function readHoldBucketReport(
  dbPath: string,
  options: ForensicsOptions = {},
  deps: ForensicsLedgerKernelDeps = {},
): Promise<HoldBucketReport> {
  if (!existsSync(dbPath)) {
    throw new Error(`Database not found: ${dbPath}`);
  }
  const { windowMs, cutoff } = resolveForensicsWindow(options);

  const ledger = readForensicsLedger(dbPath, deps);
  const positionRows = filterClosedPositions(ledger.positions, windowMs, cutoff);
  const exitReasons = extractExitReasons(ledger.audit);
  return await buildHoldBucketReportKernelPrimary(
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
}

/**
 * Market-stage PnL/win-rate attribution over closed positions (read-only):
 * each close is bucketed by the stage recorded on its ENTER event metadata.
 * Legacy/unstamped closes stay in the honest `unknown` bucket.
 */
export function readMarketStageAttributionReport(
  dbPath: string,
  options: ForensicsOptions = {},
  deps: ForensicsLedgerKernelDeps = {},
): MarketStageAttributionReport {
  if (!existsSync(dbPath)) {
    throw new Error(`Database not found: ${dbPath}`);
  }
  const { windowMs, cutoff } = resolveForensicsWindow(options);

  const ledger = readForensicsLedger(dbPath, deps);
  const positionRows = filterClosedPositions(ledger.positions, windowMs, cutoff);
  return buildMarketStageAttribution(
    positionRows.map((row) => ({
      marketStage: row.market_stage,
      realizedPnlUsd: row.realized_pnl_usd === null ? null : Number(row.realized_pnl_usd),
      depositedUsd: row.deposited_usd === null ? null : Number(row.deposited_usd),
      provenanceKind: row.provenance_kind,
      emptyReap: row.empty_reap === null ? null : row.empty_reap === 1,
      entryFillVerified: row.entry_fill_verified === null ? null : row.entry_fill_verified !== 0,
      repaired: row.repaired_flag === 1,
    })),
  );
}

/**
 * The forensics report document: the `--json` payload plus the header fields the text
 * renderer needs (the ledger path and the per-table row limit). The `--json` output stays
 * unchanged and needs no Blood binary.
 */
export interface ForensicsDocument extends RuleAttributionReport {
  readonly holdBuckets: HoldBucketReport;
  readonly marketStage: MarketStageAttributionReport;
  readonly syntheticSettlements: SyntheticSettlementSummary;
  readonly dbPath: string;
  readonly top: number;
}

function buildForensicsDocument(
  report: RuleAttributionReport,
  holdBuckets: HoldBucketReport,
  marketStage: MarketStageAttributionReport,
  syntheticSettlements: SyntheticSettlementSummary,
  dbPath: string,
  top: number,
): ForensicsDocument {
  return { ...report, holdBuckets, marketStage, syntheticSettlements, dbPath, top };
}

/**
 * The human report: rendered in Blood (`native/blood/forensics_frame.blood`) from the
 * forensics document. Missing or failing Blood binaries fail with an actionable message.
 */
export function renderForensicsReport(
  document: ForensicsDocument,
  env: Readonly<Record<string, string | undefined>> = process.env,
): string {
  return requireBloodFrame(
    "prism forensics",
    "forensics",
    JSON.stringify(document),
    "Run `prism forensics --json` to emit the JSON document without the renderer.",
    env,
  );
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
  readonly window?: string;
  readonly all?: boolean;
  readonly top: string;
  readonly json?: boolean;
  readonly reconcile?: boolean;
  readonly out?: string;
  readonly wallet?: string;
  /** `--paper-drift [paperDbPath]`: a path, or `true` when the flag is bare. */
  readonly paperDrift?: string | true;
  /** v0.26.0-compatible alias: `--paper-drift --paper-db <path>`. */
  readonly paperDb?: string;
  readonly liveDb?: string;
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

function printForensicsOutputs(
  report: RuleAttributionReport,
  holdBuckets: HoldBucketReport,
  marketStage: MarketStageAttributionReport,
  syntheticSettlements: SyntheticSettlementSummary,
  dbPath: string,
  top: number,
  json: boolean,
): void {
  if (json) {
    console.log(
      JSON.stringify({ ...report, holdBuckets, marketStage, syntheticSettlements }, null, 2),
    );
    return;
  }
  console.log(
    renderForensicsReport(
      buildForensicsDocument(report, holdBuckets, marketStage, syntheticSettlements, dbPath, top),
    ),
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

/** Commander's optional option-argument contract: bare flag is literal `true`. */
function suppliedPaperPath(value: string | true | undefined): string | undefined {
  return value === undefined || value === true || value.length === 0 ? undefined : value;
}

/**
 * Resolve the paper ledger path from the canonical `--paper-drift [paperDbPath]`
 * value and the retained v0.26.0 alias `--paper-drift --paper-db <path>`.
 * Differing paths are refused instead of silently picking one, and a bare
 * `--paper-drift` with neither path names both supported spellings.
 */
function resolvePaperDriftPath(opts: ForensicsCommandOptions): string {
  const inline = suppliedPaperPath(opts.paperDrift);
  const alias = suppliedPaperPath(opts.paperDb);
  if (inline !== undefined && alias !== undefined && inline !== alias) {
    throw new Error(
      `Conflicting paper DB paths: --paper-drift ${inline} and --paper-db ${alias}; pass only one path.`,
    );
  }
  const resolved = inline ?? alias;
  if (resolved === undefined) {
    throw new Error(
      "--paper-drift requires a paper DB path: pass --paper-drift <paperDbPath> or --paper-db <path>.",
    );
  }
  return resolved;
}

async function runPaperDriftCommand(
  opts: ForensicsCommandOptions,
  dbPath: string,
  parsedWindow: number,
  top: number,
): Promise<void> {
  if (opts.reconcile === true) {
    throw new Error("--paper-drift cannot be combined with --reconcile");
  }
  const paperDbPath = resolvePaperDriftPath(opts);
  const liveDbPath = opts.liveDb !== undefined && opts.liveDb.length > 0 ? opts.liveDb : dbPath;
  const report = readPaperDriftReport({
    paperDbPath,
    liveDbPath,
    all: opts.all === true,
    ...(Number.isFinite(parsedWindow) ? { windowDays: parsedWindow } : undefined),
    top,
  });
  console.log(
    opts.json === true
      ? JSON.stringify(report, null, 2)
      : renderPaperDriftReport(report, { paper: paperDbPath, live: liveDbPath }),
  );
}

export const forensicsCommand = new Command("forensics")
  .description("Per-rule and per-pool PnL attribution from the local ledger (read-only)")
  .option("-d, --db <path>", "SQLite database path")
  .option("-w, --window <days>", "Trailing window in days (default 30; 7 with --paper-drift)")
  .option("-a, --all", "Scan all history")
  .option("-n, --top <n>", "Rows per table", "15")
  .option("-j, --json", "Emit the full report as JSON")
  .option("--reconcile", "Compare closed-position PnL with chain transaction evidence")
  .option("--out <path>", "Also write the reconciliation artifact to a file")
  .option("--wallet <pubkey>", "Wallet to reconcile (defaults to the configured wallet)")
  .option(
    "--paper-drift [paperDbPath]",
    "Compare a paper/shadow profile DB (file or data directory) against a live profile DB",
  )
  .option("--paper-db <path>", "Paper/shadow SQLite database path (alias for --paper-drift <path>)")
  .option("--live-db <path>", "Live SQLite database path (defaults to --db with --paper-drift)")
  // oxlint-disable-next-line complexity -- subcommand dispatch across four output modes.
  .action(async (opts: ForensicsCommandOptions) => {
    const dbPath = opts.db ?? process.env.SQLITE_DB_PATH ?? getPrismDbPath();
    const parsedWindow = opts.window === undefined ? Number.NaN : Number(opts.window);
    const parsedTop = Number(opts.top);
    const top = Number.isFinite(parsedTop) ? Math.min(200, Math.max(1, Math.trunc(parsedTop))) : 15;
    try {
      if (opts.paperDrift !== undefined || opts.paperDb !== undefined) {
        await runPaperDriftCommand(opts, dbPath, parsedWindow, top);
        return;
      }
      if (opts.reconcile === true) {
        process.exitCode = await runReconcileCommand(opts, dbPath, parsedWindow);
        return;
      }
      const windowOptions = {
        all: opts.all === true,
        windowDays: Number.isFinite(parsedWindow) ? parsedWindow : 30,
      };
      const report = await readForensicsReport(dbPath, windowOptions);
      const holdBuckets = await readHoldBucketReport(dbPath, windowOptions);
      const marketStage = readMarketStageAttributionReport(dbPath, windowOptions);
      const syntheticSettlements = readSyntheticSettlementSummary(dbPath, windowOptions);
      printForensicsOutputs(
        report,
        holdBuckets,
        marketStage,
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
