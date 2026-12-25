import fs from "fs";
import path from "path";
import bs58 from "bs58";
import { getPrismUserConfigDir } from "./paths.js";
import { createLogger } from "./logger.js";
const log = createLogger("wallet-keystore");

/**
 * Path to the non-custodial local keystore written by `prism wallet generate|import`.
 * Lives in the user config dir (respects PRISM_CONFIG_DIR, never the source tree) so the
 * CLI that writes it and the engine that reads it always agree on the same file.
 */
export function getWalletKeystorePath(): string {
  return path.join(getPrismUserConfigDir(), "wallet.json");
}

const warnedPermissionPaths = new Set<string>();

interface KeystorePermissionOptions {
  /**
   * Live trading refuses a group/world-readable keystore instead of warning.
   * Paper/dry-run callers keep the historical warn-only behavior.
   */
  readonly live?: boolean;
}

function insecureKeystoreMessage(keystorePath: string, mode: number): string {
  return (
    `${keystorePath} has insecure permissions 0${mode.toString(8)} ` +
    `(group/world accessible). Run: chmod 600 ${keystorePath}`
  );
}

/**
 * Reject (live) or warn about (paper) a POSIX keystore readable by group/other.
 * Windows ACLs are not represented by the POSIX mode bits, so the check is
 * skipped there.
 */
export function checkKeystorePermissions(
  keystorePath: string,
  options: KeystorePermissionOptions = {},
): void {
  if (process.platform === "win32") return;
  let mode: number;
  try {
    mode = fs.statSync(keystorePath).mode & 0o777;
  } catch {
    // Permission probe is best-effort; unreadable files fail later safely.
    return;
  }
  if ((mode & 0o077) === 0) return;
  if (options.live === true) {
    throw new Error(
      `[wallet-keystore] ${insecureKeystoreMessage(keystorePath, mode)} ` +
        "Live trading refuses to start with a readable keystore.",
    );
  }
  const warningKey = `${keystorePath}:${mode}`;
  if (warnedPermissionPaths.has(warningKey)) return;
  warnedPermissionPaths.add(warningKey);
  log.warn(`[wallet-keystore] WARNING: ${insecureKeystoreMessage(keystorePath, mode)}`);
}

/**
 * Load the keystore's secret key as a base58 string (the format config.walletPrivateKey
 * expects). Returns null when the keystore is absent, unreadable, or malformed — the
 * engine treats that as "no keystore key" and the caller falls back accordingly.
 *
 * In live mode an insecure (group/world-readable) keystore throws with the
 * remediation path instead of silently continuing; paper mode warns only.
 */
export function loadKeystoreSecretKeyBase58(
  options: KeystorePermissionOptions = {},
): string | null {
  const keystorePath = getWalletKeystorePath();
  if (!fs.existsSync(keystorePath)) return null;
  checkKeystorePermissions(keystorePath, options);
  try {
    // SAFETY: The surrounding runtime boundary establishes the asserted contract before this value is consumed.
    const data = JSON.parse(fs.readFileSync(keystorePath, "utf-8")) as { secretKey?: unknown };
    if (!Array.isArray(data.secretKey) || data.secretKey.length !== 64) return null;
    if (
      !data.secretKey.every((value): value is number => {
        if (Object.prototype.toString.call(value) !== "[object Number]") return false;
        // SAFETY: the Number tag check above proves a number primitive.
        const byte = value as number;
        return Number.isInteger(byte) && byte >= 0 && byte <= 255;
      })
    ) {
      return null;
    }
    return bs58.encode(Uint8Array.from(data.secretKey));
  } catch {
    return null;
  }
}
