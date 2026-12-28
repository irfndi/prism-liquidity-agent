#!/usr/bin/env bun
/**
 * Test-only stand-in for `prism-blood-kernels serve` when the real binary is
 * unavailable (CI test shards carry no Blood toolchain). It answers the
 * Blood-primary `exit-ta-guards` / `ta_enter_blocked` kernel from the frozen
 * fixture law (`enabled && known && (extended_top || broken_support)`) and the
 * Blood-primary `shortfall` / `settlement_shortfall_blocks` kernel from its
 * frozen integer law; it rejects every other family, which stays behind the
 * opt-in worker flag in tests.
 */
import { createInterface } from "node:readline";

interface TaEnterCase {
  name: string;
  enabled: boolean;
  known: boolean;
  extended_top: boolean;
  broken_support: boolean;
}

interface ShortfallCase {
  name: string;
  spot_fixed: number;
  quoted_fixed: number;
  max_bps: number;
}

interface ServeRequest {
  id?: string;
  family?: string;
  args?: string;
}

function shortfallRow(c: ShortfallCase) {
  const spot = BigInt(c.spot_fixed);
  const quoted = BigInt(c.quoted_fixed);
  const maxBps = BigInt(c.max_bps);
  return {
    name: c.name,
    blocked: spot !== 0n && quoted < spot && maxBps * spot < (spot - quoted) * 10_000n,
  };
}

function shortfallRows(request: ServeRequest) {
  // SAFETY: the caller's request schema is the repo's own shortfall fixture document.
  const args = JSON.parse(request.args ?? "{}") as { cases?: ShortfallCase[] };
  return (args.cases ?? []).map(shortfallRow);
}

function taEnterRows(request: ServeRequest) {
  // SAFETY: the caller's request schema is the repo's own exit-ta-guards fixture document.
  const args = JSON.parse(request.args ?? "{}") as { ta_enter_blocked?: TaEnterCase[] };
  return (args.ta_enter_blocked ?? []).map((c) => ({
    family: "ta_enter_blocked",
    name: c.name,
    blocks: c.enabled && c.known && (c.extended_top || c.broken_support),
  }));
}

function responseFor(id: string | null, family: string, request: ServeRequest): string {
  if (family === "shortfall") {
    return JSON.stringify({ id, family, ok: true, result: JSON.stringify(shortfallRows(request)) });
  }
  if (family === "exit-ta-guards") {
    return JSON.stringify({ id, family, ok: true, result: JSON.stringify(taEnterRows(request)) });
  }
  return JSON.stringify({
    id,
    family,
    ok: false,
    error: { code: "unknown_family", message: "shim covers exit-ta-guards and shortfall only" },
  });
}

function handleLine(line: string): string | null {
  const trimmed = line.trim();
  if (trimmed.length === 0) return null;
  let request: ServeRequest;
  try {
    // SAFETY: test-only serve shim; fields are defaulted below and validated per family.
    request = JSON.parse(trimmed) as ServeRequest;
  } catch {
    return JSON.stringify({ id: null, family: "", ok: false });
  }
  return responseFor(request.id ?? null, request.family ?? "", request);
}

const rl = createInterface({ input: process.stdin });
rl.on("line", (line) => {
  const response = handleLine(line);
  if (response !== null) process.stdout.write(`${response}\n`);
});
