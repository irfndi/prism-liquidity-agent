import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

/**
 * Shared Blood binary resolution and frame runner for the CLI renderers
 * (`prism tui`, `prism scan-diag`, `prism backtest`).
 *
 * Binary resolution order (first hit wins):
 *   1. `PRISM_BLOOD_BIN` — explicit override; if set but absent, resolution fails
 *      rather than silently picking another binary.
 *   2. Bundled — `$PRISM_INSTALL_DIR/lib/prism-blood-kernels` (set by the prism
 *      wrapper) and `<install root>/lib/prism-blood-kernels` relative to this module
 *      in a release bundle.
 *   3. `prism-blood-kernels` on `PATH`.
 *   4. Development fallback — `native/blood/.out/prism-blood-kernels` (the parity
 *      build produced by `bun run scripts/blood/parity.ts --build`).
 */

const BLOOD_BINARY_NAME = "prism-blood-kernels";

const MODULE_DIR = dirname(fileURLToPath(import.meta.url));

function isFile(path: string): boolean {
  return existsSync(path);
}

function bundledCandidates(env: Readonly<Record<string, string | undefined>>): string[] {
  const candidates: string[] = [];
  const installDir = env["PRISM_INSTALL_DIR"];
  if (installDir !== undefined && installDir.length > 0) {
    candidates.push(join(installDir, "lib", BLOOD_BINARY_NAME));
  }
  candidates.push(join(MODULE_DIR, "..", "lib", BLOOD_BINARY_NAME));
  return candidates;
}

function onPath(env: Readonly<Record<string, string | undefined>>): string | null {
  const pathEnv = env["PATH"];
  if (pathEnv === undefined || pathEnv.length === 0) return null;
  for (const dir of pathEnv.split(delimiter)) {
    if (dir.length === 0) continue;
    const candidate = join(dir, BLOOD_BINARY_NAME);
    if (isFile(candidate)) return candidate;
  }
  return null;
}

function bloodBinaryPath(
  env: Readonly<Record<string, string | undefined>> = process.env,
): string | null {
  const explicit = env["PRISM_BLOOD_BIN"];
  if (explicit !== undefined && explicit.length > 0) return isFile(explicit) ? explicit : null;
  for (const candidate of bundledCandidates(env)) {
    if (isFile(candidate)) return candidate;
  }
  const fromPath = onPath(env);
  if (fromPath !== null) return fromPath;
  const built = join(MODULE_DIR, "..", "native/blood/.out", BLOOD_BINARY_NAME);
  return isFile(built) ? built : null;
}

/**
 * Run one Blood frame over a JSON payload. The payload goes over a temp file and the
 * frame comes back as text (the golden-frame contract: no clock, no DB, no state).
 * Returns null when the binary is missing, refuses, or writes nothing.
 */
export function bloodFrameText(
  binary: string,
  subcommand: string,
  payloadJson: string,
): string | null {
  const dir = mkdtempSync(join(tmpdir(), "prism-blood-frame-"));
  try {
    const input = join(dir, "input.json");
    const output = join(dir, "frame.txt");
    writeFileSync(input, payloadJson);
    execFileSync(binary, [subcommand, input, output], { timeout: 5_000, stdio: "pipe" });
    const frame = readFileSync(output, "utf8");
    return frame.length > 0 ? frame : null;
  } catch {
    return null;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

export const BLOOD_BINARY_ACTIONS =
  "Release installs: reinstall Prism so its bundled lib/prism-blood-kernels is present, or set PRISM_BLOOD_BIN. " +
  "Source checkouts: build it with `bun run scripts/blood/parity.ts --build`.";

/** Resolve the Blood binary or fail with the two supported repair paths. */
export function requireBloodBinary(
  command: string,
  hint: string,
  env: Readonly<Record<string, string | undefined>> = process.env,
): string {
  const binary = bloodBinaryPath(env);
  if (binary === null) {
    throw new Error(
      `${command} requires the Blood renderer binary (prism-blood-kernels), but none was found. ${BLOOD_BINARY_ACTIONS} ${hint}`,
    );
  }
  return binary;
}

/**
 * Render a required Blood frame, failing honestly when the binary does not resolve or
 * cannot render. The message names the two supported repair paths and the JSON escape
 * hatch, so a release user and a source-checkout user both get an actionable next step.
 */
export function requireBloodFrame(
  command: string,
  subcommand: string,
  payloadJson: string,
  jsonHint: string,
  env: Readonly<Record<string, string | undefined>> = process.env,
): string {
  const binary = requireBloodBinary(command, jsonHint, env);
  const frame = bloodFrameText(binary, subcommand, payloadJson);
  if (frame === null) {
    throw new Error(
      `${command} failed to render with the Blood binary at ${binary}. ${BLOOD_BINARY_ACTIONS} ${jsonHint}`,
    );
  }
  return frame.replace(/\n$/, "");
}
