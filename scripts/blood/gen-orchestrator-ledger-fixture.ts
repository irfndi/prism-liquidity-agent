// Generates the read-only ledger input fixture for the Blood-hosted shadow
// tick scheduler (orchestrator-v1 slice S3,
// `native/blood/orchestrator_ledger.blood` + `native/blood/orchestrate.blood`).
//
// Two files are produced and neither is hand-edited:
//   - `bench/fixtures/orchestrator-ledger-inputs.sqlite`: a synthetic Prism
//     ledger built from the real migrations (`createDatabase`) with active,
//     pending-close, closed-live and closed-paper rows plus a `cycle_health`
//     metadata heartbeat;
//   - `native/blood/fixtures/orchestrator-ledger.json`: the tick fixture and
//     the TypeScript oracle's ledger inputs (`engine/blood-orchestrator-ledger.ts`)
//     that `scripts/blood/parity-orchestrator.ts` diffs against the real Blood
//     binary's reader-only bsqlite output.
//
// Regenerate with: bun run scripts/blood/gen-orchestrator-ledger-fixture.ts
import { existsSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createDatabase } from "../../engine/db.js";
import { readOrchestratorLedgerInputs } from "../../engine/blood-orchestrator-ledger.js";

const root = join(fileURLToPath(new URL(".", import.meta.url)), "../..");
const FIXTURE_PATH = join(root, "native/blood/fixtures/orchestrator-ledger.json");

const HEARTBEAT_AT_MS = 1_700_000_123_456;

// The degraded ledger stores a partial `cycle_health` record (timestamp only,
// no budgetSkipped/rpc429s): `parseCycleHealth` rejects it, so both the
// TypeScript oracle and Blood must report a null heartbeat for it.
// The overflow ledger closes a position at $1e10 realized: the micro-dollar
// total (1e16) is beyond the JSON safe-integer range, so both readers must
// treat the whole document as unavailable (the tick still answers).
const LEDGERS: ReadonlyArray<{
  readonly rel: string;
  readonly heartbeat: string;
  readonly closedLiveRealizedUsd: number;
}> = [
  {
    rel: "bench/fixtures/orchestrator-ledger-inputs.sqlite",
    heartbeat: JSON.stringify({
      timestamp: HEARTBEAT_AT_MS,
      budgetSkipped: 0,
      rpc429s: 0,
      scanCount: 42,
    }),
    closedLiveRealizedUsd: 12.5,
  },
  {
    rel: "bench/fixtures/orchestrator-ledger-inputs-degraded.sqlite",
    heartbeat: JSON.stringify({ timestamp: HEARTBEAT_AT_MS }),
    closedLiveRealizedUsd: 12.5,
  },
  {
    rel: "bench/fixtures/orchestrator-ledger-inputs-overflow.sqlite",
    heartbeat: JSON.stringify({
      timestamp: HEARTBEAT_AT_MS,
      budgetSkipped: 0,
      rpc429s: 0,
    }),
    closedLiveRealizedUsd: 10_000_000_000,
  },
];

interface FixturePosition {
  readonly positionId: string;
  readonly poolAddress: string;
  readonly depositedUsd: number;
  readonly currentValueUsd: number;
  readonly timestamp: number;
  readonly closedAt: number | null;
  readonly paperExitedAt: number | null;
  readonly pendingVerificationAt: number | null;
  readonly realizedPnlUsd: number | null;
}

const POSITIONS: readonly FixturePosition[] = [
  {
    positionId: "orch-pos-active-1",
    poolAddress: "orch-pool-a",
    depositedUsd: 100,
    currentValueUsd: 101.5,
    timestamp: 1_699_999_000_000,
    closedAt: null,
    paperExitedAt: null,
    pendingVerificationAt: null,
    realizedPnlUsd: null,
  },
  {
    positionId: "orch-pos-active-2",
    poolAddress: "orch-pool-b",
    depositedUsd: 250,
    currentValueUsd: 249.25,
    timestamp: 1_699_999_100_000,
    closedAt: null,
    paperExitedAt: null,
    pendingVerificationAt: null,
    realizedPnlUsd: null,
  },
  {
    positionId: "orch-pos-pending-1",
    poolAddress: "orch-pool-c",
    depositedUsd: 60,
    currentValueUsd: 61.5,
    timestamp: 1_699_999_600_000,
    closedAt: null,
    paperExitedAt: null,
    pendingVerificationAt: 1_699_999_900_000,
    realizedPnlUsd: null,
  },
  {
    positionId: "orch-pos-closed-live-1",
    poolAddress: "orch-pool-a",
    depositedUsd: 100,
    currentValueUsd: 0,
    timestamp: 1_699_999_000_000,
    closedAt: 1_700_000_050_000,
    paperExitedAt: null,
    pendingVerificationAt: null,
    realizedPnlUsd: 12.5,
  },
  {
    positionId: "orch-pos-closed-paper-1",
    poolAddress: "orch-pool-b",
    depositedUsd: 50,
    currentValueUsd: 0,
    timestamp: 1_699_999_100_000,
    closedAt: null,
    paperExitedAt: 1_700_000_080_000,
    pendingVerificationAt: null,
    realizedPnlUsd: -3.25,
  },
  {
    positionId: "orch-pos-closed-unpriced-1",
    poolAddress: "orch-pool-c",
    depositedUsd: 40,
    currentValueUsd: 0,
    timestamp: 1_699_999_200_000,
    closedAt: 1_700_000_090_000,
    paperExitedAt: null,
    pendingVerificationAt: null,
    realizedPnlUsd: null,
  },
];

function buildLedgerFixture(
  ledgerPath: string,
  heartbeat: string,
  closedLiveRealizedUsd: number,
): void {
  for (const suffix of ["", "-wal", "-shm", "-journal"]) {
    const path = `${ledgerPath}${suffix}`;
    if (existsSync(path)) rmSync(path);
  }
  const db = createDatabase(ledgerPath);
  try {
    const hasVec = db
      .query("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'vec_memory'")
      .get();
    if (hasVec) db.exec("DROP TABLE vec_memory");
    const insertPosition = db.prepare(
      `INSERT INTO positions (
         position_id, pool_address, position_pubkey, deposited_usd, current_value_usd,
         token_x_symbol, token_y_symbol, active_bin_id, lower_bin_id, upper_bin_id,
         timestamp, closed_at, paper_exited_at, close_pending_verification_at,
         realized_pnl_usd, realized_pnl_sol, entry_overhead_usd, venue, chain_id, position_mode
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    for (const position of POSITIONS) {
      const realizedPnlUsd =
        position.positionId === "orch-pos-closed-live-1"
          ? closedLiveRealizedUsd
          : position.realizedPnlUsd;
      insertPosition.run(
        position.positionId,
        position.poolAddress,
        null,
        position.depositedUsd,
        position.currentValueUsd,
        "SOL",
        "USDC",
        8_388_608,
        8_380_000,
        8_390_000,
        position.timestamp,
        position.closedAt,
        position.paperExitedAt,
        position.pendingVerificationAt,
        realizedPnlUsd,
        null,
        null,
        "meteora",
        "solana",
        "live",
      );
    }
    const writeMetadata = db.prepare(
      "INSERT INTO metadata (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at",
    );
    writeMetadata.run("cycle_health", heartbeat, HEARTBEAT_AT_MS);
    writeMetadata.run("unrelated_key", "ignored", 1_700_000_000_000);
    db.exec("UPDATE _migrations SET applied_at = 0");
    db.exec("PRAGMA wal_checkpoint(TRUNCATE); PRAGMA journal_mode = DELETE; VACUUM;");
  } finally {
    db.close();
  }
  for (const suffix of ["-wal", "-shm", "-journal"]) {
    const path = `${ledgerPath}${suffix}`;
    if (existsSync(path)) rmSync(path);
  }
}

const ledgers = LEDGERS.map((ledger) => {
  const ledgerPath = join(root, ledger.rel);
  buildLedgerFixture(ledgerPath, ledger.heartbeat, ledger.closedLiveRealizedUsd);
  process.stdout.write(`wrote ${ledgerPath}\n`);
  return {
    ledgerFixture: ledger.rel,
    expectedLedgerInputs: readOrchestratorLedgerInputs(ledgerPath),
  };
});
if (ledgers[0]?.expectedLedgerInputs === null || ledgers[0]?.expectedLedgerInputs === undefined) {
  process.stderr.write("the complete-heartbeat ledger fixture returned no oracle document\n");
  process.exit(1);
}
if (ledgers[1]?.expectedLedgerInputs?.lastHeartbeatAtMs !== null) {
  process.stderr.write("the degraded-heartbeat ledger fixture must report a null heartbeat\n");
  process.exit(1);
}
if (ledgers[2]?.expectedLedgerInputs !== null) {
  process.stderr.write("the overflow-realized ledger fixture must report no oracle document\n");
  process.exit(1);
}

const fixture = {
  scanIntervalMs: 120_000,
  firstTickAtMs: 1_700_000_200_000,
  resumeSeq: 0,
  riskSubTickMs: 0,
  ledgers,
};
writeFileSync(FIXTURE_PATH, `${JSON.stringify(fixture, null, 2)}\n`);
process.stdout.write(`wrote ${FIXTURE_PATH}\n`);
