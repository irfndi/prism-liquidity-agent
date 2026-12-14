import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Database } from "bun:sqlite";
import { createDatabase } from "../engine/db.js";

const root = process.cwd();
// SAFETY: the checked-in screener fixture has a top-level payload object.
const fixture = JSON.parse(
  readFileSync(join(root, "native/rust/fixtures/screener-page.json"), "utf8"),
) as { payload: unknown };
const dir = mkdtempSync(join(tmpdir(), "prismd-paper-enter-e2e-"));
const dbPath = join(dir, "prism.db");
const seed = createDatabase(dbPath);
seed.close();

const server = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  fetch: async (request) => {
    const path = new URL(request.url).pathname;
    if (path === "/pools") return Response.json(fixture.payload);
    if (path === "/rpc") {
      // SAFETY: the prismd JSON-RPC stub request carries an optional id.
      const body = (await request.json()) as { id?: string | number };
      return Response.json({
        jsonrpc: "2.0",
        id: body.id ?? 1,
        error: { code: -32601, message: "E2E stub has no chain state" },
      });
    }
    if (path === "/datapi") return new Response("E2E stub outage", { status: 503 });
    return new Response("not found", { status: 404 });
  },
});

try {
  const baseUrl = `http://127.0.0.1:${server.port}`;
  const child = spawn(join(root, "native/rust/target/debug/prismd"), ["--ticks", "1"], {
    cwd: root,
    env: {
      ...process.env,
      SQLITE_DB_PATH: dbPath,
      PAPER_TRADING: "true",
      ENABLE_POOL_DISCOVERY: "true",
      METEORA_POOLS_URL: `${baseUrl}/pools`,
      SOLANA_RPC_URL: `${baseUrl}/rpc`,
      METEORA_DATA_API_URL: `${baseUrl}/datapi`,
      GECKO_TERMINAL_ENABLED: "false",
      PRISMD_HOST_LEDGER: "1",
      WALLET_PUBKEY: "",
      LEAN_BIN: "false",
      // Dummy Cloudflare credentials: the consult derives the real Workers AI
      // endpoint and fails open (401/offline → None) within the timeout.
      // The successful-parse path is covered by the Rust unit tests
      // (loopback stub via HttpSystemOne::with_endpoint).
      SYSTEMONE_ENABLED: "true",
      CLOUDFLARE_ACCOUNT_ID: "e2e-acct",
      CLOUDFLARE_API_TOKEN: "e2e-secret",
      SYSTEMONE_TIMEOUT_MS: "1000",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (chunk) => {
    stdout += String(chunk);
  });
  child.stderr.on("data", (chunk) => {
    stderr += String(chunk);
  });
  const code = await new Promise<number | null>((resolve, reject) => {
    child.on("error", reject);
    child.on("close", resolve);
  });
  if (code !== 0) throw new Error(`prismd exited ${code}: ${stderr}`);

  const tick = stdout.split("\n").find((line) => line.includes("[prismd] tick="));
  const decision = stdout.split("\n").find((line) => line.includes("[prismd] decision"));
  if (tick === undefined) throw new Error("prismd did not emit a tick line");
  if (!tick.includes("systemone=None")) throw new Error(tick);
  if (decision === undefined) throw new Error("prismd did not emit a decision line");
  if (!decision.includes("paper_enter=blocked")) throw new Error(decision);
  if (!decision.includes("paper_reason=bin-utilization-unknown")) throw new Error(decision);

  const db = new Database(dbPath, { readonly: true });
  // SAFETY: the host-owned shadow table projects one text decision column.
  const shadow = db
    .query("SELECT decision FROM prismd_shadow_log ORDER BY id DESC LIMIT 1")
    .get() as { decision: string } | null;
  // SAFETY: this aggregate query returns one row with a numeric count column.
  const positions = db.query("SELECT COUNT(*) AS count FROM positions").get() as { count: number };
  db.close();
  if (shadow === null || !shadow.decision.includes("paper_enter=blocked")) {
    throw new Error("host-owned shadow row is missing the paper ENTER verdict");
  }
  if (positions.count !== 0) throw new Error("Rust shadow mutated TS-owned positions");

  mkdirSync(join(root, ".audit"), { recursive: true });
  const artifactPath = join(root, ".audit/prismd-paper-enter.json");
  writeFileSync(
    artifactPath,
    `${JSON.stringify({ tick, decision, shadow: shadow.decision, positions: positions.count }, null, 2)}\n`,
    { mode: 0o600 },
  );
  console.log(`PASS: ${decision}`);
  console.log(`Artifact: ${artifactPath}`);
} finally {
  await server.stop(true);
  rmSync(dir, { recursive: true, force: true });
}
