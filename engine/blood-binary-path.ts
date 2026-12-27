import { existsSync } from "node:fs";
import { delimiter, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const BLOOD_BINARY_NAME = "prism-blood-kernels";
const MODULE_DIR = dirname(fileURLToPath(import.meta.url));

/**
 * Shared Blood binary resolution for the renderers and the opt-in kernel
 * worker. Order: PRISM_BLOOD_BIN, bundled lib, PATH, then the local parity
 * build at native/blood/.out/prism-blood-kernels.
 */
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
    if (existsSync(candidate)) return candidate;
  }
  return null;
}

export function bloodBinaryPath(
  env: Readonly<Record<string, string | undefined>> = process.env,
): string | null {
  const explicit = env["PRISM_BLOOD_BIN"];
  if (explicit !== undefined && explicit.length > 0) return existsSync(explicit) ? explicit : null;
  for (const candidate of bundledCandidates(env)) {
    if (existsSync(candidate)) return candidate;
  }
  const fromPath = onPath(env);
  if (fromPath !== null) return fromPath;
  const built = join(MODULE_DIR, "..", "native/blood/.out", BLOOD_BINARY_NAME);
  return existsSync(built) ? built : null;
}
