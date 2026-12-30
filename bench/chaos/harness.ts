/**
 * Harness helpers for the SIGKILL crash-recovery chaos drills.
 */
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Database } from "bun:sqlite";
import * as Effect from "effect/Effect";
import { DbLive } from "../../engine/db-service.js";
import { DbService, type DbApi } from "../../engine/services.js";
import { SOL_MINT } from "../../engine/constants.js";
// oxlint-disable-next-line anti-slop-effect/no-service-constructor-imports -- bench chaos fixture helper, not runtime code.
import { makePosition } from "../helpers.js";
import {
  CHAOS_AGENT,
  CHAOS_ENTRY_OVERHEAD_USD,
  CHAOS_ENTRY_SIZE_USD,
  CHAOS_FULL_AMOUNT_ATOMIC,
  CHAOS_POOL,
  CHAOS_POSITION_PK,
  CHAOS_SOL_PRICE_USD,
  CHAOS_TOKEN_Y,
  CHAOS_WALLET,
  addPendingFee,
  initialChainState,
  readChainState,
  writeChainState,
  type ChainState,
} from "./chain.js";
import { CHAOS_WORKER_PATH, type ChaosScenario } from "./worker.js";

const CLI_PATH = join(process.cwd(), "cli", "index.ts");
const WORKER_TIMEOUT_MS = 30_000;
const KILL_WAIT_MS = 10_000;

export interface WorkerRunOptions {
  readonly scenario: ChaosScenario;
  readonly dbPath: string;
  readonly chainPath: string;
  readonly cycles?: number;
  readonly clockOffsetMs?: number;
  readonly emptyWatchlist?: boolean;
  readonly logsDir: string;
  readonly chaosPhase?: string;
  readonly readyPath?: string;
}

function baseWorkerArgs(options: WorkerRunOptions): string[] {
  const args = [
    CHAOS_WORKER_PATH,
    "--scenario",
    options.scenario,
    "--db",
    options.dbPath,
    "--chain",
    options.chainPath,
    "--cycles",
    String(options.cycles ?? 1),
    "--clock-offset-ms",
    String(options.clockOffsetMs ?? 0),
  ];
  if (options.emptyWatchlist === true) args.push("--empty-watchlist");
  return args;
}

function workerEnv(options: WorkerRunOptions) {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value !== undefined) env[key] = value;
  }
  delete env.PRISM_CHAOS_DRILL_PHASE;
  delete env.PRISM_CHAOS_DRILL_READY;
  env.PRISM_LOGS_DIR = options.logsDir;
  env.NODE_ENV = "test";
  if (options.chaosPhase !== undefined) env.PRISM_CHAOS_DRILL_PHASE = options.chaosPhase;
  if (options.readyPath !== undefined) env.PRISM_CHAOS_DRILL_READY = options.readyPath;
  return env;
}

interface ExitState {
  message: string | null;
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Run one clean worker process to completion. */
export async function runWorkerProcess(options: WorkerRunOptions): Promise<void> {
  const child = spawn(process.execPath, baseWorkerArgs(options), {
    cwd: process.cwd(),
    env: workerEnv(options),
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (chunk: Buffer) => {
    stdout += chunk.toString();
  });
  child.stderr.on("data", (chunk: Buffer) => {
    stderr += chunk.toString();
  });
  const result = await new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(
    (resolve, reject) => {
      const timer = setTimeout(() => {
        child.kill("SIGKILL");
        reject(new Error(`chaos worker timed out after ${WORKER_TIMEOUT_MS}ms\n${stderr}`));
      }, WORKER_TIMEOUT_MS);
      child.on("error", (error) => {
        clearTimeout(timer);
        reject(error);
      });
      child.on("close", (code, signal) => {
        clearTimeout(timer);
        resolve({ code, signal });
      });
    },
  );
  if (result.code !== 0) {
    throw new Error(
      `chaos worker exited code=${String(result.code)} signal=${String(result.signal)}\nstdout:\n${stdout}\nstderr:\n${stderr}`,
    );
  }
}

/** Spawn a worker, wait for its durable-phase ready file, then SIGKILL it. */
export async function runCrashWorker(
  options: WorkerRunOptions & { readonly chaosPhase: string; readonly readyPath: string },
): Promise<{ readonly killedBy: NodeJS.Signals | null }> {
  const child = spawn(process.execPath, baseWorkerArgs(options), {
    cwd: process.cwd(),
    env: workerEnv(options),
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stdout = "";
  let stderr = "";
  let exited: { code: number | null; signal: NodeJS.Signals | null } | null = null;
  const exitState: ExitState = { message: null };
  child.stdout.on("data", (chunk: Buffer) => {
    stdout += chunk.toString();
  });
  child.stderr.on("data", (chunk: Buffer) => {
    stderr += chunk.toString();
  });
  child.on("close", (code, signal) => {
    exited = { code, signal };
    exitState.message = `code=${String(code)} signal=${String(signal)}`;
  });
  const deadline = Date.now() + WORKER_TIMEOUT_MS;
  while (!existsSync(options.readyPath)) {
    if (exitState.message !== null) {
      throw new Error(
        `chaos worker exited before phase ${options.chaosPhase}: ${exitState.message}\nstdout:\n${stdout}\nstderr:\n${stderr}`,
      );
    }
    if (Date.now() > deadline) {
      child.kill("SIGKILL");
      throw new Error(
        `chaos worker never reached phase ${options.chaosPhase} within ${WORKER_TIMEOUT_MS}ms\nstdout:\n${stdout}\nstderr:\n${stderr}`,
      );
    }
    await delay(10);
  }
  child.kill("SIGKILL");
  const result = await new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(
    (resolve, reject) => {
      const timer = setTimeout(
        () => reject(new Error("timed out waiting for SIGKILL exit")),
        KILL_WAIT_MS,
      );
      if (exited !== null) {
        clearTimeout(timer);
        resolve(exited);
        return;
      }
      child.on("close", (code, signal) => {
        clearTimeout(timer);
        resolve({ code, signal });
      });
    },
  );
  if (result.signal !== "SIGKILL") {
    throw new Error(
      `expected SIGKILL exit, got code=${String(result.code)} signal=${String(result.signal)}\n${stderr}`,
    );
  }
  return { killedBy: result.signal };
}

interface IsolatedCliEnv {
  readonly env: Record<string, string>;
  readonly cleanup: () => void;
}

function isolatedCliEnv(dbPath: string): IsolatedCliEnv {
  const home = mkdtempSync(join(tmpdir(), "prism-chaos-cli-"));
  const install = join(home, "install");
  mkdirSync(install, { recursive: true });
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value !== undefined) env[key] = value;
  }
  Object.assign(env, {
    NODE_ENV: "test",
    NO_COLOR: "1",
    HOME: home,
    PRISM_INSTALL_DIR: install,
    PRISM_CONFIG_DIR: join(home, ".config", "prism"),
    PRISM_DATA_DIR: join(home, ".local", "share", "prism"),
    PRISM_LOGS_DIR: join(home, "logs"),
    SQLITE_DB_PATH: dbPath,
  });
  return {
    env,
    cleanup: () => rmSync(home, { recursive: true, force: true }),
  };
}

export interface AuditPnlSummary {
  readonly exitCode: number;
  readonly closedCount: number;
  readonly drift: number;
  readonly unpriced: number;
  readonly rentUnaccounted: number;
  readonly reportedUsd: number;
  readonly adjustedUsd: number;
  readonly stderr: string;
}

interface AuditPnlJson {
  readonly closedCount?: number;
  readonly counts?: {
    readonly drift?: number;
    readonly unpriced?: number;
    readonly "rent-unaccounted"?: number;
  };
  readonly reportedUsd?: number;
  readonly adjustedUsd?: number;
}

function parseAuditPnlJson(stdout: string): AuditPnlJson {
  // SAFETY: the CLI emits the PnlAudit JSON payload; fields are read defensively below.
  return JSON.parse(stdout) as AuditPnlJson;
}

function auditSummaryFrom(exitCode: number, parsed: AuditPnlJson, stderr: string): AuditPnlSummary {
  return {
    exitCode,
    closedCount: parsed.closedCount ?? 0,
    drift: parsed.counts?.drift ?? 0,
    unpriced: parsed.counts?.unpriced ?? 0,
    rentUnaccounted: parsed.counts?.["rent-unaccounted"] ?? 0,
    reportedUsd: parsed.reportedUsd ?? 0,
    adjustedUsd: parsed.adjustedUsd ?? 0,
    stderr,
  };
}

/** Run the real `prism audit-pnl --json` CLI against the drill DB. */
export function runAuditPnlCli(dbPath: string): AuditPnlSummary {
  const isolated = isolatedCliEnv(dbPath);
  try {
    const result = spawnSync(process.execPath, [CLI_PATH, "audit-pnl", "--db", dbPath, "--json"], {
      cwd: process.cwd(),
      env: isolated.env,
      timeout: 30_000,
      encoding: "utf8",
    });
    const stderr = result.stderr ?? "";
    if (result.stdout.trim().length === 0) {
      throw new Error(`audit-pnl produced no JSON (exit ${String(result.status)}): ${stderr}`);
    }
    return auditSummaryFrom(result.status ?? 1, parseAuditPnlJson(result.stdout), stderr);
  } finally {
    isolated.cleanup();
  }
}

interface PositionSnapshot {
  readonly positionId: string;
  readonly positionPubKey: string | null;
  readonly poolAddress: string;
  readonly depositedUsd: number;
  readonly realizedPnlUsd: number | null;
  readonly realizedPnlSol: number | null;
  readonly closedAt: number | null;
  readonly closePendingVerificationAt: number | null;
  readonly entryOverheadUsd: number | null;
  readonly cumulativeFeesClaimedUsd: number;
  readonly settlementDirectLegProceedsUsd: number | null;
}

interface EventSnapshot {
  readonly positionId: string | null;
  readonly event: string;
  readonly feesUsd: number | null;
  readonly metadata: string | null;
}

interface OperationSnapshot {
  readonly operationType: string;
  readonly status: string;
  readonly positionId: string | null;
  readonly txSignature: string | null;
}

interface JobSnapshot {
  readonly id: string;
  readonly positionId: string;
  readonly status: string;
  readonly amountAtomic: string;
  readonly txSignature: string | null;
  readonly outputUsd: number | null;
  readonly executionCostUsd: number | null;
  readonly finalizedAt: number | null;
  readonly realizedPnlUsd: number | null;
  readonly chunkRemainderAtomic: string | null;
}

export interface DbSnapshot {
  readonly positions: ReadonlyArray<PositionSnapshot>;
  readonly events: ReadonlyArray<EventSnapshot>;
  readonly operations: ReadonlyArray<OperationSnapshot>;
  readonly jobs: ReadonlyArray<JobSnapshot>;
  readonly feeClaimCount: number;
  readonly pendingEnterContexts: ReadonlyArray<string>;
}

export function readDbSnapshot(dbPath: string): DbSnapshot {
  const db = new Database(dbPath, { readonly: true });
  try {
    // SAFETY: the SELECT projection matches the named snapshot interface.
    const positions = db
      .query(
        `SELECT position_id, position_pubkey, pool_address, deposited_usd, realized_pnl_usd,
                realized_pnl_sol, closed_at, close_pending_verification_at, entry_overhead_usd,
                cumulative_fees_claimed_usd, settlement_direct_leg_proceeds_usd
           FROM positions ORDER BY position_id`,
      )
      .all() as Array<{
      position_id: string;
      position_pubkey: string | null;
      pool_address: string;
      deposited_usd: number;
      realized_pnl_usd: number | null;
      realized_pnl_sol: number | null;
      closed_at: number | null;
      close_pending_verification_at: number | null;
      entry_overhead_usd: number | null;
      cumulative_fees_claimed_usd: number;
      settlement_direct_leg_proceeds_usd: number | null;
    }>;
    // SAFETY: the SELECT projection matches the named snapshot interface.
    const events = db
      .query(
        `SELECT position_id, event, fees_usd, metadata FROM position_events
          ORDER BY created_at ASC, rowid ASC`,
      )
      .all() as Array<{
      position_id: string | null;
      event: string;
      fees_usd: number | null;
      metadata: string | null;
    }>;
    // SAFETY: the SELECT projection matches the named snapshot interface.
    const operations = db
      .query(
        `SELECT operation_type, status, position_id, tx_signature
           FROM execution_operations ORDER BY created_at ASC, rowid ASC`,
      )
      .all() as Array<{
      operation_type: string;
      status: string;
      position_id: string | null;
      tx_signature: string | null;
    }>;
    // SAFETY: the SELECT projection matches the named snapshot interface.
    const jobs = db
      .query(
        `SELECT id, position_id, status, amount_atomic, tx_signature, output_usd,
                execution_cost_usd, finalized_at, realized_pnl_usd, chunk_remainder_atomic
           FROM settlement_jobs ORDER BY created_at ASC, id ASC`,
      )
      .all() as Array<{
      id: string;
      position_id: string;
      status: string;
      amount_atomic: string;
      tx_signature: string | null;
      output_usd: number | null;
      execution_cost_usd: number | null;
      finalized_at: number | null;
      realized_pnl_usd: number | null;
      chunk_remainder_atomic: string | null;
    }>;
    // SAFETY: COUNT(*) always returns one row with a numeric `count` column.
    const feeClaims = db.query("SELECT COUNT(*) AS count FROM fee_claims").get() as {
      count: number;
    };
    // SAFETY: the SELECT projects the metadata table's `value` column.
    const pendingEnter = db
      .query(
        `SELECT value FROM metadata
          WHERE key LIKE 'pending-enter:%' AND value IS NOT NULL AND value != ''`,
      )
      .all() as Array<{ value: string }>;
    return {
      positions: positions.map((row) => ({
        positionId: row.position_id,
        positionPubKey: row.position_pubkey,
        poolAddress: row.pool_address,
        depositedUsd: row.deposited_usd,
        realizedPnlUsd: row.realized_pnl_usd,
        realizedPnlSol: row.realized_pnl_sol,
        closedAt: row.closed_at,
        closePendingVerificationAt: row.close_pending_verification_at,
        entryOverheadUsd: row.entry_overhead_usd,
        cumulativeFeesClaimedUsd: row.cumulative_fees_claimed_usd,
        settlementDirectLegProceedsUsd: row.settlement_direct_leg_proceeds_usd,
      })),
      events: events.map((row) => ({
        positionId: row.position_id,
        event: row.event,
        feesUsd: row.fees_usd,
        metadata: row.metadata,
      })),
      operations: operations.map((row) => ({
        operationType: row.operation_type,
        status: row.status,
        positionId: row.position_id,
        txSignature: row.tx_signature,
      })),
      jobs: jobs.map((row) => ({
        id: row.id,
        positionId: row.position_id,
        status: row.status,
        amountAtomic: row.amount_atomic,
        txSignature: row.tx_signature,
        outputUsd: row.output_usd,
        executionCostUsd: row.execution_cost_usd,
        finalizedAt: row.finalized_at,
        realizedPnlUsd: row.realized_pnl_usd,
        chunkRemainderAtomic: row.chunk_remainder_atomic,
      })),
      feeClaimCount: feeClaims.count,
      pendingEnterContexts: pendingEnter.map((row) => row.value),
    };
  } finally {
    db.close();
  }
}

function chaosPosition(overrides: Partial<ReturnType<typeof makePosition>> = {}) {
  const base = makePosition({
    positionId: CHAOS_POSITION_PK,
    positionPubKey: CHAOS_POSITION_PK,
    poolAddress: CHAOS_POOL,
    depositedUsd: CHAOS_ENTRY_SIZE_USD,
    currentValueUsd: CHAOS_ENTRY_SIZE_USD,
    activeBinId: 5000,
    lowerBinId: 4980,
    upperBinId: 5020,
    timestamp: Date.now() - 60_000,
    lastFeeClaimAt: 0,
    entryPriceUsd: CHAOS_SOL_PRICE_USD,
    entryAmountXUsd: CHAOS_ENTRY_SIZE_USD / 2,
    entryAmountYUsd: CHAOS_ENTRY_SIZE_USD / 2,
    entryOverheadUsd: CHAOS_ENTRY_OVERHEAD_USD,
    entrySolPriceUsd: CHAOS_SOL_PRICE_USD,
  });
  return {
    ...base,
    tokenXSymbol: "SOL",
    tokenYSymbol: "TOKEN",
    tokenXMint: SOL_MINT,
    tokenYMint: CHAOS_TOKEN_Y,
    ...overrides,
  };
}

async function withDb(dbPath: string, fn: (db: DbApi) => Effect.Effect<void, Error>) {
  await Effect.runPromise(
    Effect.gen(function* () {
      const db = yield* DbService;
      yield* fn(db);
    }).pipe(Effect.provide(DbLive(dbPath)), Effect.asVoid),
  );
}

export async function seedOpenPosition(
  dbPath: string,
  options: { readonly markUsd: number },
): Promise<void> {
  const now = Date.now();
  await withDb(dbPath, (db) =>
    db.savePosition(
      chaosPosition({
        currentValueUsd: options.markUsd,
        outOfRangeSince: now - 60_000,
        oorCycleCount: 1,
        cumulativeFeesClaimedUsd: 0,
        cumulativeRewardsClaimedUsd: 0,
        closedAt: null,
        realizedPnlUsd: null,
        realizedPnlSol: null,
      }),
    ),
  );
}

export function chainWithOpenPosition(options: {
  readonly markUsd: number;
  readonly pendingFeesUsd: number;
}): ChainState {
  const state = initialChainState();
  state.positions = [
    {
      poolAddress: CHAOS_POOL,
      positionPubKey: CHAOS_POSITION_PK,
      lowerBinId: 4980,
      upperBinId: 5020,
    },
  ];
  state.positionValuesUsd = { [CHAOS_POSITION_PK]: options.markUsd };
  if (options.pendingFeesUsd > 0) {
    addPendingFee(state, CHAOS_POSITION_PK, {
      feeX: 1,
      feeY: 2,
      netFeeX: 1,
      netFeeY: 2,
      netFeesUsd: options.pendingFeesUsd,
      pendingUsd: options.pendingFeesUsd,
    });
  }
  return state;
}

export async function seedClosedPositionWithPendingSettlement(dbPath: string): Promise<void> {
  const now = Date.now();
  const realizedBooked = 12.04 - CHAOS_ENTRY_SIZE_USD - 0.1; // -8.06
  await withDb(dbPath, (db) =>
    Effect.gen(function* () {
      yield* db.savePosition(
        chaosPosition({
          currentValueUsd: 12.04,
          outOfRangeSince: now - 120_000,
          oorCycleCount: 1,
          cumulativeFeesClaimedUsd: 0.25,
          cumulativeRewardsClaimedUsd: 0,
          cumulativeFeesClaimedSol: 0,
          cumulativeRewardsClaimedSol: 0,
          closedAt: now - 60_000,
          realizedPnlUsd: realizedBooked,
          realizedPnlSol: null,
          settlementCloseSolProceedsUsd: 5,
          settlementDirectLegProceedsUsd: 5,
          entryOverheadUsd: CHAOS_ENTRY_OVERHEAD_USD,
          entrySolPriceUsd: CHAOS_SOL_PRICE_USD,
        }),
      );
      yield* db.savePositionEvent({
        id: "chaos-exit-event",
        poolAddress: CHAOS_POOL,
        positionPubKey: CHAOS_POSITION_PK,
        positionId: CHAOS_POSITION_PK,
        event: "EXIT",
        valueUsd: 12.04,
        feesUsd: 0.25,
        valueSol: null,
        feesSol: 0,
        solPriceUsd: CHAOS_SOL_PRICE_USD,
        price: CHAOS_SOL_PRICE_USD,
        metadata: {
          realizedPnlUsd: realizedBooked,
          modeledCostsUsd: 0.1,
          grossWithdrawnUsd: 15,
          entryOverheadUsd: CHAOS_ENTRY_OVERHEAD_USD,
          exitSolPriceUsd: CHAOS_SOL_PRICE_USD,
          directLegProceedsUsd: 5,
          settlementPending: 1,
        },
        createdAt: now - 60_000,
      });
      yield* db.savePositionEvent({
        id: "chaos-exit-sweep",
        poolAddress: CHAOS_POOL,
        positionPubKey: CHAOS_POSITION_PK,
        positionId: CHAOS_POSITION_PK,
        event: "CLAIM",
        valueUsd: null,
        feesUsd: 0.25,
        valueSol: null,
        feesSol: 0,
        solPriceUsd: CHAOS_SOL_PRICE_USD,
        price: CHAOS_SOL_PRICE_USD,
        metadata: { kind: "exit_sweep", solPriceUsd: CHAOS_SOL_PRICE_USD, feesSol: 0 },
        createdAt: now - 60_000,
      });
      yield* db.saveSettlementJob({
        id: "chaos-job-1",
        walletAddress: CHAOS_WALLET,
        agentInstanceId: CHAOS_AGENT,
        positionId: CHAOS_POSITION_PK,
        poolAddress: CHAOS_POOL,
        tokenMint: CHAOS_TOKEN_Y,
        amountAtomic: CHAOS_FULL_AMOUNT_ATOMIC.toString(),
        destinationAsset: "SOL",
        status: "pending",
        attempts: 0,
        nextRetryAt: now,
        txSignature: null,
        confirmedOutputAtomic: null,
        outputUsd: null,
        executionCostUsd: null,
        finalizedAt: null,
        realizedPnlUsd: null,
        chunkRemainderAtomic: null,
        expiresAt: now + 3_600_000,
        error: null,
        createdAt: now,
        updatedAt: now,
      });
    }),
  );
}

export function chainWithPendingSettlement(): ChainState {
  const state = initialChainState();
  state.nativeLamports = "1000000000";
  state.tokenBalances = { [CHAOS_TOKEN_Y]: CHAOS_FULL_AMOUNT_ATOMIC.toString() };
  return state;
}

export function chainWithPendingFees(pendingFeesUsd: number): ChainState {
  return chainWithOpenPosition({ markUsd: CHAOS_ENTRY_SIZE_USD, pendingFeesUsd });
}

/** Post-exit recorded chain with one prior exit broadcast and no open position. */
export function chainWithPriorExitBroadcast(): ChainState {
  const state = initialChainState();
  state.broadcasts.push({ kind: "exit", signature: "exit-tx-seed" });
  state.counters.exit = 1;
  return state;
}

/** Seed an open ledger row awaiting close verification (chain position absent). */
export async function seedPendingClosePosition(dbPath: string): Promise<void> {
  const now = Date.now();
  await withDb(dbPath, (db) =>
    Effect.gen(function* () {
      yield* db.savePosition(
        chaosPosition({
          currentValueUsd: 6,
          outOfRangeSince: now - 120_000,
          oorCycleCount: 1,
          cumulativeFeesClaimedUsd: 0,
          cumulativeRewardsClaimedUsd: 0,
          cumulativeFeesClaimedSol: 0,
          cumulativeRewardsClaimedSol: 0,
          closedAt: null,
          realizedPnlUsd: null,
          realizedPnlSol: null,
        }),
      );
      yield* db.markClosePendingVerification(CHAOS_POSITION_PK, now - 30_000);
    }),
  );
}

export interface ChaosArtifactScenario {
  readonly name: string;
  readonly phase: string;
  readonly killedBy: string;
  readonly broadcasts: Readonly<Record<string, number>>;
  readonly duplicateBroadcastSignatures: number;
  readonly chainPositions: number;
  readonly openPositions: number;
  readonly closedPositions: number;
  readonly pendingCloseRows: number;
  readonly pendingEnterContexts: number;
  readonly auditPnl: {
    readonly exitCode: number;
    readonly closedCount: number;
    readonly drift: number;
    readonly unpriced: number;
    readonly rentUnaccounted: number;
  };
  readonly converged: boolean;
}

export interface ChaosArtifact {
  readonly kind: "prism-chaos-drill-report";
  readonly version: 1;
  readonly scenarios: ReadonlyArray<ChaosArtifactScenario>;
}

export function writeChaosArtifact(artifact: ChaosArtifact): string {
  const dir = join(process.cwd(), "bench", "tmp-chaos");
  mkdirSync(dir, { recursive: true });
  const path = join(dir, "chaos-report.json");
  writeFileSync(path, `${JSON.stringify(artifact, null, 2)}\n`, { mode: 0o600 });
  return path;
}

export function broadcastCounts(chainPath: string) {
  const state = readChainState(chainPath);
  const counts: Record<string, number> = {};
  for (const broadcast of state.broadcasts) {
    counts[broadcast.kind] = (counts[broadcast.kind] ?? 0) + 1;
  }
  return counts;
}

export function duplicateBroadcastSignatures(chainPath: string): number {
  const state = readChainState(chainPath);
  const seen = new Set<string>();
  let duplicates = 0;
  for (const broadcast of state.broadcasts) {
    if (seen.has(broadcast.signature)) duplicates += 1;
    seen.add(broadcast.signature);
  }
  return duplicates;
}

export function writeInitialChain(chainPath: string, state: ChainState): void {
  writeChainState(chainPath, state);
}

export function readArtifactFile(path: string): ChaosArtifact {
  // SAFETY: the artifact is written only by writeChaosArtifact with ChaosArtifact's shape.
  return JSON.parse(readFileSync(path, "utf8")) as ChaosArtifact;
}
