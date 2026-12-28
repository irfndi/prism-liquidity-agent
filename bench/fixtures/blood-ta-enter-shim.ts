#!/usr/bin/env bun
/**
 * Test-only stand-in for `prism-blood-kernels serve` when the real binary is
 * unavailable (CI test shards carry no Blood toolchain). It answers the
 * Blood-primary families used by unit tests from their frozen integer laws
 * (`exit-ta-guards` / `ta_enter_blocked`, `volume-auth`, `bin-utilization`)
 * over both single and batch NDJSON lines, and rejects every other family
 * (those stay behind the opt-in worker flag in tests).
 */
import { createInterface } from "node:readline";

interface TaEnterCase {
  name: string;
  enabled: boolean;
  known: boolean;
  extended_top: boolean;
  broken_support: boolean;
}

interface VolumeAuthCase {
  name: string;
  measured: boolean;
  auth_milli: number;
  floor_milli: number;
}

interface BinUtilizationCase {
  name: string;
  bin_known: boolean;
  active_count: number;
  total_bins: number;
  threshold_bps: number;
}

interface ServeRequest {
  id?: string;
  family?: string;
  args?: string;
  batch?: Array<{ family?: string; args?: string }>;
}

interface ServeResult {
  family: string;
  ok: boolean;
  result?: string;
  error?: { code: string; message: string };
}

function answer(family: string, rawArgs: string | undefined): ServeResult {
  if (family === "exit-ta-guards") {
    // SAFETY: the caller's request schema is the repo's own exit-ta-guards fixture document.
    const args = JSON.parse(rawArgs ?? "{}") as { ta_enter_blocked?: TaEnterCase[] };
    const rows = (args.ta_enter_blocked ?? []).map((c) => ({
      family: "ta_enter_blocked",
      name: c.name,
      blocks: c.enabled && c.known && (c.extended_top || c.broken_support),
    }));
    return { family, ok: true, result: JSON.stringify(rows) };
  }
  if (family === "volume-auth") {
    // SAFETY: the caller's request schema is the repo's own volume-auth fixture document.
    const args = JSON.parse(rawArgs ?? "{}") as { cases?: VolumeAuthCase[] };
    const rows = (args.cases ?? []).map((c) => ({
      name: c.name,
      passes: c.measured && c.auth_milli >= c.floor_milli,
      fires: c.measured && c.auth_milli < c.floor_milli,
    }));
    return { family, ok: true, result: JSON.stringify(rows) };
  }
  if (family === "bin-utilization") {
    // SAFETY: the caller's request schema is the repo's own bin-utilization fixture document.
    const args = JSON.parse(rawArgs ?? "{}") as { cases?: BinUtilizationCase[] };
    const rows = (args.cases ?? []).map((c) => ({
      name: c.name,
      below:
        c.bin_known && c.total_bins > 0 && c.active_count * 10_000 < c.threshold_bps * c.total_bins,
      above:
        c.bin_known && c.total_bins > 0 && c.active_count * 10_000 > c.threshold_bps * c.total_bins,
    }));
    return { family, ok: true, result: JSON.stringify(rows) };
  }
  return {
    family,
    ok: false,
    error: { code: "unknown_family", message: "shim covers Blood-primary test families only" },
  };
}

const rl = createInterface({ input: process.stdin });
rl.on("line", (line) => {
  const trimmed = line.trim();
  if (trimmed.length === 0) return;
  let request: ServeRequest;
  try {
    // SAFETY: test-only serve shim; fields are defaulted below and validated per family.
    request = JSON.parse(trimmed) as ServeRequest;
  } catch {
    process.stdout.write(`${JSON.stringify({ id: null, family: "", ok: false })}\n`);
    return;
  }
  const id = request.id ?? null;
  if (Array.isArray(request.batch)) {
    const results = request.batch.map((item) => answer(item.family ?? "", item.args));
    process.stdout.write(`${JSON.stringify({ id, ok: true, count: results.length, results })}\n`);
    return;
  }
  const family = request.family ?? "";
  const outcome = answer(family, request.args);
  if (outcome.ok) {
    process.stdout.write(`${JSON.stringify({ id, family, ok: true, result: outcome.result })}\n`);
  } else {
    process.stdout.write(`${JSON.stringify({ id, family, ok: false, error: outcome.error })}\n`);
  }
});
