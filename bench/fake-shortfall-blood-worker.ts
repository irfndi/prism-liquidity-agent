/**
 * Test harness only: a tiny stand-in for the `prism-blood-kernels serve`
 * worker that answers the `shortfall` family with the frozen integer
 * predicate plus the `ops-market-guards` families the settlement path calls.
 * Test suites that drive guarded settlement cycles need a deciding worker
 * when the real Blood toolchain is not installed (CI test shards); when a
 * real binary is available it is used unchanged.
 */
import { chmodSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { bloodBinaryPath } from "../engine/blood-binary-path.js";

const FAKE_WORKER_SOURCE = `#!/usr/bin/env bun
const decoder = new TextDecoder();
let buffer = "";
const shortfallRows = (cases) =>
  cases.map((c) => {
    const spot = BigInt(c.spot_fixed ?? 0);
    const quoted = BigInt(c.quoted_fixed ?? 0);
    const maxBps = BigInt(c.max_bps ?? 0);
    const blocked =
      spot !== 0n && quoted < spot && maxBps * spot < (spot - quoted) * 10000n;
    return { name: c.name, blocked };
  });
const feeCeiling = (hasConfig, base, dynamic) => {
  if (!hasConfig) return 200;
  const configured = base + dynamic + 100;
  return configured > 200 ? configured : 200;
};
const opsRows = (doc) => {
  const rows = [];
  for (const c of doc.halt_blocks_enter ?? []) {
    rows.push({ family: "halt_blocks_enter", name: c.name, blocks: c.action === "ENTER" && c.halted });
  }
  for (const c of doc.pool_count_blocks_enter ?? []) {
    rows.push({
      family: "pool_count_blocks_enter",
      name: c.name,
      blocks: c.action === "ENTER" && c.pool_present && c.max_per_pool <= c.open_in_pool,
    });
  }
  for (const c of doc.halt_armed ?? []) {
    rows.push({
      family: "halt_armed",
      name: c.name,
      halts: c.rolling_neg && c.threshold_mag_c < c.rolling_mag_c,
    });
  }
  for (const c of doc.halt_armed_since ?? []) {
    rows.push({
      family: "halt_armed_since",
      name: c.name,
      halts: c.has_post && c.rolling_neg && c.threshold_mag_c < c.rolling_mag_c,
    });
  }
  for (const c of doc.rwa_market_hours ?? []) {
    const blockEnter = c.enabled && c.is_rwa && !c.market_open;
    rows.push({
      family: "rwa_market_hours",
      name: c.name,
      block_enter: blockEnter,
      exit: blockEnter && c.has_open_position,
    });
  }
  for (const c of doc.volume_auth_fee_ceiling ?? []) {
    rows.push({
      family: "volume_auth_fee_ceiling",
      name: c.name,
      ceiling_bps: feeCeiling(c.has_config, c.base_bps, c.dynamic_bps),
    });
  }
  for (const c of doc.volume_auth_fee_outlier ?? []) {
    const ceiling = feeCeiling(c.has_config, c.base_bps, c.dynamic_bps);
    rows.push({
      family: "volume_auth_fee_outlier",
      name: c.name,
      outlier: c.measured && (c.fee_bps < 2 || c.fee_bps > ceiling),
    });
  }
  for (const c of doc.resolve_probe_aux ?? []) {
    let chosen = c.floor ?? null;
    let done = false;
    for (const entry of c.probes ?? []) {
      if (done) break;
      if (entry.outcome === 2) {
        chosen = entry.chunk;
        done = true;
      } else if (entry.outcome === 1) {
        chosen = entry.chunk;
      }
    }
    rows.push({ family: "resolve_probe_aux", name: c.name, chunk: chosen });
  }
  for (const c of doc.settlement_retry_state ?? []) {
    const state = c.expired ? 0 : c.prepared_no_sig ? 2 : c.transient ? 1 : 0;
    rows.push({ family: "settlement_retry_state", name: c.name, state });
  }
  return rows;
};
const probeRows = (cases) =>
  cases.map((c) => {
    const amount = BigInt(c.amount ?? 0);
    const divisor = BigInt(c.divisor ?? 1);
    const previous = BigInt(c.previous ?? 0);
    const chunk = amount / divisor;
    const usable = chunk > 0n && chunk < amount && chunk !== previous;
    const chunks = [2n, 4n, 8n]
      .map((d) => amount / d)
      .filter((probe) => probe > 0n && probe < amount)
      .map((probe) => Number(probe));
    return {
      name: c.name,
      chunk: Number(chunk),
      remainder: Number(amount - chunk),
      usable,
      chunks,
    };
  });
const txPriorityRows = (cases) =>
  cases.map((c) => {
    const cu = BigInt(c.cu_limit ?? 0);
    const maxFee = BigInt(c.max_fee ?? 0);
    const requested = BigInt(c.requested ?? 0);
    const maxAllowed = cu > 0n ? (maxFee * 1000000n) / cu : 0n;
    let micro = requested < maxAllowed ? requested : maxAllowed;
    if (micro < 0n) micro = 0n;
    const lamports = (cu * micro) / 1000000n;
    return { name: c.name, micro_lamports: Number(micro), lamports: Number(lamports) };
  });
const rowsFor = (family, args) => {
  if (family === "shortfall") return shortfallRows(args.cases ?? []);
  if (family === "ops-market-guards") return opsRows(args);
  if (family === "probe") return probeRows(args.cases ?? []);
  if (family === "tx-priority") return txPriorityRows(args.cases ?? []);
  throw new Error("unsupported fake blood family: " + family);
};
const reply = (line) => {
  const req = JSON.parse(line);
  if (req.batch !== undefined) {
    const results = req.batch.map((item) => {
      try {
        const rows = rowsFor(item.family, JSON.parse(item.args));
        return { family: item.family, ok: true, result: JSON.stringify(rows) };
      } catch (error) {
        return {
          family: item.family,
          ok: false,
          error: { code: "kernel_error", message: String(error?.message ?? error) },
        };
      }
    });
    process.stdout.write(
      JSON.stringify({ id: req.id ?? null, ok: true, results, count: results.length }) + "\\n",
    );
    return;
  }
  const args = JSON.parse(req.args);
  const rows = rowsFor(req.family, args);
  process.stdout.write(
    JSON.stringify({
      id: req.id,
      family: req.family,
      ok: true,
      result: JSON.stringify(rows),
    }) + "\\n",
  );
};
process.stdin.on("data", (chunk) => {
  buffer += decoder.decode(chunk, { stream: true });
  let newline = buffer.indexOf("\\n");
  while (newline >= 0) {
    const line = buffer.slice(0, newline).trim();
    buffer = buffer.slice(newline + 1);
    if (line.length > 0) reply(line);
    newline = buffer.indexOf("\\n");
  }
});
`;

let cachedPath: string | null = null;

/**
 * Point `PRISM_BLOOD_BIN` at a fake shortfall worker unless a real Blood
 * binary already resolves. Safe to call from multiple suites in one process.
 */
export function ensureFakeShortfallBloodBinary(): string | null {
  if (bloodBinaryPath(process.env) !== null) return process.env["PRISM_BLOOD_BIN"] ?? null;
  if (cachedPath === null) {
    const dir = mkdtempSync(join(tmpdir(), "prism-fake-shortfall-blood-"));
    const path = join(dir, "prism-blood-kernels");
    writeFileSync(path, FAKE_WORKER_SOURCE, "utf8");
    chmodSync(path, 0o755);
    cachedPath = path;
  }
  process.env["PRISM_BLOOD_BIN"] = cachedPath;
  return cachedPath;
}
