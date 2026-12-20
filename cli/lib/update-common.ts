/** Shared update runtime helpers: logger, options, abort error, child processes. */
import { homedir } from "os";
import { join } from "path";
import { createLogger } from "../../engine/logger.js";

export const logger = createLogger("update");

/** Parsed flags of the update command (commander supplies the option bag). */
export interface UpdateOptions {
  checkOnly?: boolean;
  checkPolicy?: boolean;
  channel?: string;
  canary?: boolean;
  skipSmokeTest?: boolean;
  json?: boolean;
  force?: boolean;
}

export const SMOKE_TIMEOUT_MS = 60_000;
export const BUILD_TIMEOUT_MS = 600_000;

export class UpdateAbort extends Error {
  constructor(
    message: string,
    readonly exitCode = 1,
  ) {
    super(message);
    this.name = "UpdateAbort";
  }
}

function resolveBin(name: string): string {
  const resolved = Bun.which(name);
  if (!resolved) {
    const hint =
      name === "bun" || name === "bunx"
        ? "Ensure Bun is installed and on your PATH."
        : "Ensure it is installed and on your PATH.";
    throw new UpdateAbort(`${name} not found in PATH. ${hint}`);
  }
  return resolved;
}

export function resolveInstallDir(): string {
  return process.env.PRISM_INSTALL_DIR ?? join(homedir(), ".prism");
}

export function resolveWrapperBin(): string {
  const fromEnv = process.env.PRISM_WRAPPER_BIN;
  if (fromEnv) return fromEnv;
  const fromPath = Bun.which("prism");
  if (fromPath) return fromPath;
  return join(homedir(), ".local", "bin", "prism");
}

export function runCommand(
  name: string,
  args: string[],
  options?: { cwd?: string; timeout?: number },
): void {
  const bin = resolveBin(name);
  const spawnOpts: Bun.SpawnOptions.SpawnSyncOptions<"inherit", "inherit", "inherit"> = {
    stdin: "inherit",
    stdout: "inherit",
    stderr: "inherit",
  };
  if (options?.cwd) spawnOpts.cwd = options.cwd;
  if (options?.timeout) spawnOpts.timeout = options.timeout;
  const result = Bun.spawnSync([bin, ...args], spawnOpts);
  if (!result.success) {
    const cwdMsg = options?.cwd ? ` in ${options.cwd}` : "";
    throw new UpdateAbort(
      `Command failed: ${name} ${args.join(" ")}${cwdMsg} (exit ${result.exitCode})`,
    );
  }
}

export function runCommandOutput(
  name: string,
  args: string[],
  options?: { cwd?: string; timeout?: number },
): string {
  const bin = resolveBin(name);
  const spawnOpts: Bun.SpawnOptions.SpawnSyncOptions<"inherit", "pipe", "inherit"> = {
    stdin: "inherit",
    stdout: "pipe",
    stderr: "inherit",
  };
  if (options?.cwd) spawnOpts.cwd = options.cwd;
  if (options?.timeout) spawnOpts.timeout = options.timeout;
  const result = Bun.spawnSync([bin, ...args], spawnOpts);
  if (!result.success) {
    const cwdMsg = options?.cwd ? ` in ${options.cwd}` : "";
    throw new UpdateAbort(
      `Command failed: ${name} ${args.join(" ")}${cwdMsg} (exit ${result.exitCode})`,
    );
  }
  return result.stdout.toString().trim();
}
