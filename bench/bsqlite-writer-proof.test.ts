// oxlint-disable anti-slop/require-safety-comment-for-type-assertion, anti-slop/no-known-value-widening -- test fixture queries and minimal result shapes.
/**
 * `bsqlite` single-writer proof (S6 gate G4 — docs/bsqlite-writer-proof.md).
 *
 * The TypeScript ledger writer (`bun:sqlite`) stays the sole writer for every
 * S6 slice. This harness characterizes what a Blood-driven writer through
 * bsqlite 0.0.30 actually does on a SCRATCH COPY of the ledger schema:
 * transaction rollback, WAL switching and checkpointing, WAL readers while a
 * Blood writer holds an open connection, writer-lock contention against the
 * TS writer, a SIGKILL mid-transaction, `export_bytes` backup/restore and
 * `VACUUM`.
 *
 * No production ledger is opened: every case copies
 * `bench/fixtures/ledger-parity-fixture.sqlite` (the real migration schema) to
 * a temp directory. The SQLite baseline cases run in CI without a Blood
 * toolchain; the Blood writer cases are toolchain-gated like the other Blood
 * parity tests and skip when no `blood` compiler is installed.
 */
import { Database } from "bun:sqlite";
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const ROOT = join(fileURLToPath(new URL(".", import.meta.url)), "..");
const FIXTURE = join(ROOT, "bench/fixtures/ledger-parity-fixture.sqlite");
const PROOF_SOURCE = join(ROOT, "native/blood/bsqlite_writer_proof.blood");
const PROOF_BIN = join(ROOT, "native/blood/.out/bsqlite-writer-proof");

function bloodCli(): string | null {
  const explicit = process.env.BLOOD_CLI;
  if (explicit !== undefined && explicit.length > 0 && existsSync(explicit)) return explicit;
  const local = join(homedir(), ".blood/bin/blood");
  if (existsSync(local)) return local;
  try {
    const found = spawnSync("blood", ["--version"], { encoding: "utf8", timeout: 30_000 });
    if (found.status === 0) return "blood";
  } catch {
    // no Blood toolchain on PATH
  }
  return null;
}

function proofBinary(cli: string | null): string | null {
  const explicit = process.env.BLOOD_WRITER_PROOF_BIN;
  if (explicit !== undefined && explicit.length > 0 && existsSync(explicit)) return explicit;
  if (cli === null) return null;
  if (existsSync(PROOF_BIN) && statSync(PROOF_BIN).mtimeMs >= statSync(PROOF_SOURCE).mtimeMs) {
    return PROOF_BIN;
  }
  mkdirSync(dirname(PROOF_BIN), { recursive: true });
  const built = spawnSync(cli, ["build", "bsqlite_writer_proof.main", "-o", PROOF_BIN], {
    cwd: join(ROOT, "native/blood"),
    encoding: "utf8",
    timeout: 600_000,
  });
  if (built.status !== 0) {
    throw new Error(`bsqlite writer proof build failed:\n${built.stdout}\n${built.stderr}`);
  }
  return PROOF_BIN;
}

const EXPRESSION_INDEXES = ["idx_positions_closed_expr", "idx_positions_pool_closed_expr"] as const;

function scratchCopy(options: { compatible?: boolean } = {}): {
  dir: string;
  db: string;
  cleanup: () => void;
} {
  const dir = mkdtempSync(join(tmpdir(), "bsqlite-writer-proof-"));
  const db = join(dir, "ledger.sqlite");
  copyFileSync(FIXTURE, db);
  if (options.compatible === true) {
    const handle = new Database(db);
    try {
      for (const name of EXPRESSION_INDEXES) handle.exec(`DROP INDEX IF EXISTS ${name};`);
      handle.exec("PRAGMA wal_checkpoint(TRUNCATE);");
    } finally {
      handle.close();
    }
  }
  return { dir, db, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

function fields(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const line of text.split("\n")) {
    const eq = line.indexOf("=");
    if (eq > 0) out[line.slice(0, eq)] = line.slice(eq + 1).trim();
  }
  return out;
}

function runProof(bin: string, args: string[], timeout = 30_000) {
  const result = spawnSync(bin, args, { encoding: "utf8", timeout });
  return {
    status: result.status,
    stdout: result.stdout ?? "",
    stderr: result.stderr ?? "",
    fields: fields(result.stdout ?? ""),
  };
}

async function spawnProof(bin: string, args: string[]) {
  const child = spawn(bin, args, { stdio: ["ignore", "pipe", "pipe"] });
  let stdout = "";
  const ready = new Promise<void>((resolve, reject) => {
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      stdout += chunk;
      if (stdout.includes("\n")) resolve();
    });
    child.once("error", reject);
    child.once("exit", (code) => {
      if (!stdout.includes("\n"))
        reject(new Error(`proof process exited early (${code}): ${stdout}`));
    });
  });
  await ready;
  const exited = new Promise<number | null>((resolve) =>
    child.once("exit", (code) => resolve(code)),
  );
  return { child, stdout: () => stdout, exited };
}

function hashDbFiles(dbPath: string): string {
  const hash = createHash("sha256");
  for (const suffix of ["", "-wal", "-shm", "-journal"]) {
    const file = `${dbPath}${suffix}`;
    hash.update(suffix);
    if (existsSync(file)) hash.update(readFileSync(file));
  }
  return hash.digest("hex");
}

function integrity(dbPath: string): string {
  const db = new Database(dbPath, { readonly: true });
  try {
    const row = db.query("PRAGMA integrity_check").get() as { integrity_check: string };
    return row.integrity_check;
  } finally {
    db.close();
  }
}

function metadataCount(dbPath: string, key: string): number {
  const db = new Database(dbPath, { readonly: true });
  try {
    const row = db.query("SELECT COUNT(*) AS n FROM metadata WHERE key = ?").get(key) as {
      n: number;
    };
    return row.n;
  } finally {
    db.close();
  }
}

function tsIncrement(dbPath: string, iterations: number): { done: number; busy: number } {
  const db = new Database(dbPath);
  let done = 0;
  let busy = 0;
  try {
    db.exec("PRAGMA busy_timeout = 5000;");
    db.exec(
      "INSERT OR IGNORE INTO metadata (key, value, updated_at) VALUES ('__proof_counter__', '0', 0);",
    );
    for (let i = 0; i < iterations; i += 1) {
      let committed = false;
      for (let attempt = 0; attempt < 400 && !committed; attempt += 1) {
        try {
          db.exec("BEGIN IMMEDIATE;");
          const current = db
            .query(
              "SELECT CAST(value AS INTEGER) AS v FROM metadata WHERE key = '__proof_counter__'",
            )
            .get() as { v: number };
          db.query("UPDATE metadata SET value = ? WHERE key = '__proof_counter__'").run(
            String(current.v + 1),
          );
          db.exec("COMMIT;");
          committed = true;
          done += 1;
        } catch (error) {
          busy += 1;
          if (db.inTransaction) db.exec("ROLLBACK;");
          if (!String(error).includes("locked") && !String(error).includes("busy")) throw error;
        }
      }
    }
  } finally {
    db.close();
  }
  return { done, busy };
}

const cli = bloodCli();

describe("bsqlite single-writer baseline (bun:sqlite, no Blood toolchain)", () => {
  it("the ledger schema copy supports WAL, transaction rollback and clean backup/restore", () => {
    const scratch = scratchCopy({ compatible: true });
    try {
      const db = new Database(scratch.db);
      try {
        expect(db.query("PRAGMA journal_mode = WAL").get()).toMatchObject({ journal_mode: "wal" });
        db.exec("BEGIN IMMEDIATE;");
        db.exec(
          "INSERT OR REPLACE INTO metadata (key, value, updated_at) VALUES ('__proof_txn__', 'uncommitted', 0);",
        );
        db.exec("ROLLBACK;");
        expect(metadataCount(scratch.db, "__proof_txn__")).toBe(0);
        db.exec(
          "INSERT OR REPLACE INTO metadata (key, value, updated_at) VALUES ('__proof_commit__', 'v1', 0);",
        );
        db.exec("PRAGMA wal_checkpoint(TRUNCATE);");
      } finally {
        db.close();
      }
      expect(integrity(scratch.db)).toBe("ok");
      const backup = join(scratch.dir, "backup.sqlite");
      copyFileSync(scratch.db, backup);
      expect(integrity(backup)).toBe("ok");
      expect(metadataCount(backup, "__proof_commit__")).toBe(1);
    } finally {
      scratch.cleanup();
    }
  });

  it("a read-only bun:sqlite open leaves the committed ledger fixture byte-identical", () => {
    const before = hashDbFiles(FIXTURE);
    expect(integrity(FIXTURE)).toBe("ok");
    expect(before).toBe(hashDbFiles(FIXTURE));
  });
});

describe.skipIf(cli === null)("bsqlite writer proof (Blood toolchain-gated)", () => {
  let bin = "";
  let buildError: string | null = null;

  const getBin = (): string => {
    if (bin.length > 0) return bin;
    if (buildError !== null) throw new Error(buildError);
    try {
      const resolved = proofBinary(cli);
      if (resolved === null) throw new Error("no Blood proof binary resolved");
      bin = resolved;
      return bin;
    } catch (error) {
      buildError = String(error);
      throw error;
    }
  };

  it("writer admission on the real ledger schema is refused (expression indexes)", () => {
    const scratch = scratchCopy();
    try {
      const refused = runProof(getBin(), ["open-check", scratch.db]);
      expect(refused.status).toBe(1);
      expect(refused.fields.error).toBe("Error.Unsupported");
      const compatible = scratchCopy({ compatible: true });
      try {
        const admitted = runProof(getBin(), ["open-check", compatible.db]);
        expect(admitted.status).toBe(0);
        expect(admitted.fields.open).toBe("ok");
      } finally {
        compatible.cleanup();
      }
    } finally {
      scratch.cleanup();
    }
  });

  it("reader constructor reads the unmodified ledger schema and leaves its bytes identical", () => {
    const scratch = scratchCopy();
    try {
      const before = hashDbFiles(scratch.db);
      const read = runProof(getBin(), ["read-count", scratch.db, "pos-1"]);
      expect(read.status).toBe(0);
      expect(read.fields.count).toBe("0");
      expect(hashDbFiles(scratch.db)).toBe(before);
    } finally {
      scratch.cleanup();
    }
  });

  it("non-FTS5 virtual tables (vec_memory surrogate) refuse writer admission", () => {
    const dir = mkdtempSync(join(tmpdir(), "bsqlite-writer-proof-rtree-"));
    try {
      const dbPath = join(dir, "rtree.sqlite");
      const db = new Database(dbPath);
      try {
        db.exec("CREATE VIRTUAL TABLE demo USING rtree(id, minX, maxX);");
        db.exec("INSERT INTO demo VALUES (1, 1, 2);");
      } finally {
        db.close();
      }
      const refused = runProof(getBin(), ["open-check", dbPath]);
      expect(refused.status).toBe(1);
      expect(refused.fields.error).toBe("Error.Unsupported");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("probe: WAL switch, rollback, committed transaction, ledger row copy, integrity and export_bytes backup", () => {
    const scratch = scratchCopy({ compatible: true });
    try {
      const backup = join(scratch.dir, "backup.sqlite");
      const result = runProof(getBin(), ["probe", scratch.db, backup]);
      expect(result.stderr).toBe("");
      expect(result.status).toBe(0);
      expect(result.fields).toMatchObject({
        open: "ok",
        fk_default: "0",
        journal_before: "delete",
        journal_after: "wal",
        rolled_back: "0",
        commit_changes: "1",
        update_changes: "1",
        commit_value: "v2",
        position_copy_changes: "1",
        integrity: "ok",
        backup_written: "yes",
      });
      expect(Number(result.fields.backup_bytes)).toBeGreaterThan(0);
      expect(integrity(scratch.db)).toBe("ok");
      expect(integrity(backup)).toBe("ok");
      expect(metadataCount(scratch.db, "__proof_commit__")).toBe(0);
      expect(metadataCount(scratch.db, "__proof_txn__")).toBe(0);
    } finally {
      scratch.cleanup();
    }
  });

  it("reader path leaves the database and WAL bytes unchanged", () => {
    const scratch = scratchCopy({ compatible: true });
    try {
      expect(runProof(getBin(), ["probe", scratch.db, join(scratch.dir, "b.sqlite")]).status).toBe(
        0,
      );
      const before = hashDbFiles(scratch.db);
      const read = runProof(getBin(), ["read-count", scratch.db, "pos-1"]);
      expect(read.status).toBe(0);
      expect(read.fields.count).toBe("0");
      expect(hashDbFiles(scratch.db)).toBe(before);
    } finally {
      scratch.cleanup();
    }
  });

  it("SIGKILL mid-transaction: committed WAL row survives, uncommitted row rolls back", async () => {
    const scratch = scratchCopy({ compatible: true });
    try {
      const { child, exited } = await spawnProof(getBin(), ["crash-txn", scratch.db, "30000"]);
      expect(existsSync(`${scratch.db}-wal`)).toBe(true);
      child.kill("SIGKILL");
      await exited;
      expect(integrity(scratch.db)).toBe("ok");
      expect(metadataCount(scratch.db, "__proof_wal_committed__")).toBe(1);
      expect(metadataCount(scratch.db, "__proof_wal_uncommitted__")).toBe(0);
      const db = new Database(scratch.db);
      try {
        db.exec("PRAGMA wal_checkpoint(TRUNCATE);");
      } finally {
        db.close();
      }
      expect(integrity(scratch.db)).toBe("ok");
    } finally {
      scratch.cleanup();
    }
  });

  it("WAL: bun:sqlite reads a Blood-committed row while the writer connection is still open", async () => {
    const scratch = scratchCopy({ compatible: true });
    try {
      const { child, exited } = await spawnProof(getBin(), ["wal-commit", scratch.db, "1500"]);
      expect(metadataCount(scratch.db, "__proof_wal_committed__")).toBe(1);
      expect(child.exitCode).toBeNull();
      expect(await exited).toBe(0);
      expect(integrity(scratch.db)).toBe("ok");
    } finally {
      scratch.cleanup();
    }
  });

  it("writer lock: bun:sqlite writer is blocked (BUSY) while Blood holds BEGIN IMMEDIATE", async () => {
    const scratch = scratchCopy({ compatible: true });
    try {
      const probe = runProof(getBin(), ["probe", scratch.db, join(scratch.dir, "b.sqlite")]);
      expect(probe.status).toBe(0);
      const { child, exited } = await spawnProof(getBin(), ["hold-lock", scratch.db, "1200"]);
      const db = new Database(scratch.db);
      try {
        db.exec("PRAGMA busy_timeout = 100;");
        expect(() =>
          db.exec(
            "INSERT OR REPLACE INTO metadata (key, value, updated_at) VALUES ('__ts_probe__', 'x', 0);",
          ),
        ).toThrow(/locked|busy/i);
        const read = db.query("SELECT COUNT(*) AS n FROM positions").get() as { n: number };
        expect(read.n).toBeGreaterThan(0);
      } finally {
        db.close();
      }
      child.kill("SIGKILL");
      await exited;
      expect(integrity(scratch.db)).toBe("ok");
      expect(metadataCount(scratch.db, "__proof_hold__")).toBe(0);
    } finally {
      scratch.cleanup();
    }
  });

  it("concurrent Blood and TS writers serialize without lost updates", async () => {
    const scratch = scratchCopy({ compatible: true });
    try {
      const probe = runProof(getBin(), ["probe", scratch.db, join(scratch.dir, "b.sqlite")]);
      expect(probe.status).toBe(0);
      const blood = await spawnProof(getBin(), ["increment", scratch.db, "40"]);
      const ts = tsIncrement(scratch.db, 60);
      const code = await blood.exited;
      expect(code).toBe(0);
      expect(blood.stdout()).toContain("increments=40");
      expect(ts.done).toBe(60);
      const db = new Database(scratch.db, { readonly: true });
      try {
        const row = db
          .query("SELECT CAST(value AS INTEGER) AS v FROM metadata WHERE key = '__proof_counter__'")
          .get() as { v: number };
        expect(row.v).toBe(100);
      } finally {
        db.close();
      }
      expect(integrity(scratch.db)).toBe("ok");
    } finally {
      scratch.cleanup();
    }
  });

  it("backup/restore: export_bytes snapshot restores to a clean ledger copy", () => {
    const scratch = scratchCopy({ compatible: true });
    try {
      const backup = join(scratch.dir, "backup.sqlite");
      const result = runProof(getBin(), ["probe", scratch.db, backup]);
      expect(result.status).toBe(0);
      const restored = join(scratch.dir, "restored.sqlite");
      copyFileSync(backup, restored);
      expect(integrity(restored)).toBe("ok");
      const read = runProof(getBin(), ["read-count", restored, "pos-1"]);
      expect(read.status).toBe(0);
      expect(read.fields.count).toBe("0");
    } finally {
      scratch.cleanup();
    }
  });

  it("VACUUM through the bsqlite writer keeps the schema intact", () => {
    const scratch = scratchCopy({ compatible: true });
    try {
      const result = runProof(getBin(), ["vacuum", scratch.db]);
      expect(result.status).toBe(0);
      expect(result.fields).toMatchObject({ vacuum: "ok", integrity: "ok" });
      expect(integrity(scratch.db)).toBe("ok");
    } finally {
      scratch.cleanup();
    }
  });
});
