// Lean parity harness: spawns the `prism-kernels` CLI (compiled from
// native/lean/Main.lean against PrismFormal/Kernels.lean) with kernel name +
// argv args. Fixed-point mapping: TS floats x100 via Math.round (so 1.2 ->
// 120), thousandths via toMilli. Skip (don't fail) when the exe is absent,
// with a one-time warning so the skip is never silent locally; UNLESS
// LEAN_PARITY_REQUIRED=1 (set by the lean-proof / formal-proof jobs) —
// then a missing/mismatched exe fails closed instead of skipping.

import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const LAKE_EXE = join(
  fileURLToPath(new URL(".", import.meta.url)),
  "../native/lean/.lake/build/bin/prism-kernels",
);

let resolvedBin: string | undefined | null = null;

function resolveLeanBin(): string | undefined {
  // $LEAN_BIN is authoritative when set (incl. "false" to disable probes);
  // otherwise the Lake build output, then PATH.
  const candidates =
    process.env.LEAN_BIN !== undefined ? [process.env.LEAN_BIN] : [LAKE_EXE, "prism-kernels"];
  for (const c of candidates) {
    if (!c) continue;
    if (c.includes("/")) {
      if (existsSync(c)) return c;
      continue;
    }
    for (const dir of (process.env.PATH ?? "").split(":")) {
      if (dir && existsSync(join(dir, c))) return join(dir, c);
    }
  }
  return undefined;
}

/** True when the caller demanded a real Lean parity run (CI proof jobs). */
function isLeanParityRequired(): boolean {
  return process.env.LEAN_PARITY_REQUIRED === "1";
}

let warnedLeanUnavailable = false;

/**
 * False when the `prism-kernels` exe is missing — callers must skip, not fail.
 * Outside the required (CI proof-job) mode a missing exe warns ONCE so a local
 * run never silently passes with the whole parity suite skipped; in required
 * mode it throws instead (CI behavior is unchanged).
 */
export function isLeanAvailable(): boolean {
  if (resolvedBin === null) {
    resolvedBin = resolveLeanBin();
    if (resolvedBin !== undefined) {
      try {
        const out = execFileSync(resolvedBin, ["main"], { encoding: "utf8", timeout: 30_000 });
        if (out.trim() !== "300") resolvedBin = undefined;
      } catch {
        resolvedBin = undefined;
      }
    }
  }
  if (resolvedBin === undefined && isLeanParityRequired()) {
    throw new Error(
      "LEAN_PARITY_REQUIRED=1 but prism-kernels is missing or did not answer 300 — build native/lean and set LEAN_BIN",
    );
  }
  if (resolvedBin === undefined && !warnedLeanUnavailable) {
    warnedLeanUnavailable = true;
    // process.stderr.write, not console.warn: Vitest's console interception
    // hides collection-time output attached to a skipped suite, which is
    // exactly where this warning must be visible.
    process.stderr.write(
      "[lean-parity] WARNING: prism-kernels not found — Lean parity tests will be SKIPPED locally " +
        "(this run does not prove TS/Lean parity). Build it with `bun run verify:lean` " +
        "(native/lean/.lake/build/bin/prism-kernels) or set LEAN_BIN; CI proof jobs set " +
        "LEAN_PARITY_REQUIRED=1 and fail closed instead.\n",
    );
  }
  return resolvedBin !== undefined;
}

/** TS float -> hundredths Nat literal, e.g. 1.2 -> "120n". */
export function toNat(v: number): string {
  return `${Math.round(v * 100)}n`;
}

/**
 * TS float -> thousandths Nat literal, e.g. 0.565 -> "565n".
 *
 * Used by the entry-momentum kernels: at hundredths a 2-bin drift on a 20-bin
 * reference at the default 0.05 weight is 0.005 and truncates to zero, so the
 * kernel would disagree with `normalEntryConfidence` on the smallest real
 * momentum either side of the trip line.
 */
export function toMilli(v: number): string {
  return `${Math.round(v * 1000)}n`;
}

function splitArgs(inner: string): string[] {
  const args: string[] = [];
  let depth = 0;
  let cur = "";
  for (const ch of inner) {
    if (ch === "(") depth += 1;
    if (ch === ")") depth -= 1;
    if (ch === "," && depth === 0) {
      args.push(cur.trim());
      cur = "";
    } else {
      cur += ch;
    }
  }
  if (cur.trim() !== "" || args.length > 0) args.push(cur.trim());
  return args;
}

function parseProbeExpr(expr: string) {
  const m = /^K\.([A-Za-z_]\w*)\(([\s\S]*)\)$/.exec(expr.trim());
  if (!m) throw new Error(`unparseable kernel probe expression: ${JSON.stringify(expr)}`);
  const args = splitArgs(m[2] ?? "").map((tok) => {
    if (tok === "True{}") return "true";
    if (tok === "False{}") return "false";
    // Signed integer literals (e.g. `-2n`) feed Int-valued kernels such as
    // rebalanceDirectionOk; Nat probes still reject "-" on the Lean side.
    const digits = /^(-?\d+)n$/.exec(tok)?.[1] ?? (/^-?\d+$/.test(tok) ? tok : undefined);
    if (digits !== undefined) return digits;
    // Quoted string literals feed enum-valued kernels (e.g. supervisedHold
    // modes/actions: "supervised", "ENTER").
    const quoted = /^"([A-Za-z0-9_]+)"$/.exec(tok)?.[1];
    if (quoted !== undefined) return quoted;
    throw new Error(`unsupported probe arg (literals only): ${JSON.stringify(tok)}`);
  });
  return { kernel: m[1] ?? "", args };
}

function runProbe(expr: string): string {
  if (!isLeanAvailable()) {
    throw new Error("prism-kernels unavailable (call isLeanAvailable first)");
  }
  const bin = resolvedBin;
  if (bin == null) throw new Error("prism-kernels unavailable (call isLeanAvailable first)");
  const { kernel, args } = parseProbeExpr(expr);
  const out = execFileSync(bin, [kernel, ...args], {
    encoding: "utf8",
    timeout: 60_000,
  });
  return out.trim();
}

/** Run a Nat-valued kernel expression, e.g. `K.clamp_thr(1392n, 30n, 300n)`. */
export function runLeanNat(expr: string): bigint {
  const out = runProbe(expr);
  if (!/^\d+$/.test(out)) throw new Error(`unparseable kernels Nat output: ${JSON.stringify(out)}`);
  return BigInt(out);
}

/** Run a string-encoded kernel result, used by pair-valued probes. */
export function runLeanText(expr: string): string {
  return runProbe(expr);
}

/** Run a Bool-valued kernel expression, e.g. `K.enter_blocked(True{}, False{}, 20n, 30n)`. */
export function runLeanBool(expr: string): boolean {
  const out = runProbe(expr);
  if (out === "true") return true;
  if (out === "false") return false;
  throw new Error(`unparseable kernels Bool output: ${JSON.stringify(out)}`);
}
