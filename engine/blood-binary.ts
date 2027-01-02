import { execFile, execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { bloodBinaryPath } from "./blood-binary-path.js";
import { bloodChildEnv, type BloodPassEnvRejection } from "./blood-custody.js";
import { createLogger } from "./logger.js";

/**
 * Shared Blood binary resolution and frame runner for the CLI renderers
 * (`prism tui`, `prism scan-diag`, `prism backtest`, the companion cards) and
 * the bot router.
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

const log = createLogger("BloodBinary");

function noteChildEnvRejections(rejected: readonly BloodPassEnvRejection[]): void {
  if (rejected.length === 0) return;
  log.warn(JSON.stringify({ event: "blood_child_env_rejected", rejected }));
}

/** One-shot renderers/query runners get the same allowlisted child env. */
function frameChildEnv(): Readonly<Record<string, string>> {
  const { env, rejected } = bloodChildEnv(process.env);
  noteChildEnvRejections(rejected);
  return env;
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
    execFileSync(binary, [subcommand, input, output], {
      timeout: 5_000,
      stdio: "pipe",
      input: "",
      env: frameChildEnv(),
    });
    const frame = readFileSync(output, "utf8");
    return frame.length > 0 ? frame : null;
  } catch {
    return null;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/**
 * Run a read-only Blood SQLite query subcommand over a database path: the
 * binary opens the database reader-only and writes its JSON document to the
 * output path (`<subcommand> DB.sqlite OUT.json`). Returns null when the binary
 * is missing, refuses, or writes nothing.
 */
export function bloodSqliteQueryText(
  binary: string,
  subcommand: string,
  dbPath: string,
  timeoutMs = 30_000,
  extraArgs: ReadonlyArray<string> = [],
): string | null {
  let dir: string;
  try {
    dir = mkdtempSync(join(tmpdir(), "prism-blood-query-"));
  } catch {
    return null;
  }
  try {
    const output = join(dir, "rows.json");
    execFileSync(binary, [subcommand, dbPath, output, ...extraArgs], {
      timeout: timeoutMs,
      stdio: "pipe",
      input: "",
      env: frameChildEnv(),
    });
    const text = readFileSync(output, "utf8");
    return text.length > 0 ? text : null;
  } catch {
    return null;
  } finally {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // Best effort: a leftover temp directory must not fail a fallback read.
    }
  }
}

/**
 * Async sibling of `bloodSqliteQueryText`: spawns the binary without blocking
 * the event loop. Used by the live HTTP read path so a hung kernel cannot
 * stall the Bun server; a missing binary, spawn error, non-zero exit or
 * timeout resolves `null` so the caller falls back.
 */
export function bloodSqliteQueryTextAsync(
  binary: string,
  subcommand: string,
  dbPath: string,
  timeoutMs = 2_000,
  extraArgs: ReadonlyArray<string> = [],
): Promise<string | null> {
  return new Promise((resolve) => {
    let dir: string;
    try {
      dir = mkdtempSync(join(tmpdir(), "prism-blood-query-"));
    } catch {
      resolve(null);
      return;
    }
    const output = join(dir, "rows.json");
    execFile(
      binary,
      [subcommand, dbPath, output, ...extraArgs],
      { timeout: timeoutMs, encoding: "utf8", env: frameChildEnv() },
      (error) => {
        if (error) {
          rm(dir, { recursive: true, force: true }).catch(() => {});
          resolve(null);
          return;
        }
        readFile(output, "utf8")
          .then((text) => resolve(text.length > 0 ? text : null))
          .catch(() => resolve(null))
          .finally(() => {
            rm(dir, { recursive: true, force: true }).catch(() => {});
          });
      },
    );
  });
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
