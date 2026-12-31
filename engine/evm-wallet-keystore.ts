import crypto from "crypto";
import fs from "fs";
import path from "path";
import { generatePrivateKey, privateKeyToAccount, type PrivateKeyAccount } from "viem/accounts";
import { getPrismUserConfigDir } from "./paths.js";
import { checkKeystorePermissions } from "./wallet-keystore.js";
import type { JsonValue } from "./types.js";

/**
 * Local, non-custodial EVM keystore.
 *
 * Mirrors the Solana keystore (`engine/wallet-keystore.ts`): the secret lives
 * only on this machine, in the user config dir with mode `0600`, and signing
 * happens locally through `viem/accounts`. Nothing here ever logs, returns or
 * syncs a private key — callers only receive the derived public address.
 * `EVM_PRIVATE_KEY` takes precedence over the file, exactly like
 * `WALLET_PRIVATE_KEY` does for the Solana wallet.
 */

export function getEvmWalletKeystorePath(): string {
  return path.join(getPrismUserConfigDir(), "evm-wallet.json");
}

const EVM_PRIVATE_KEY_RE = /^0x[0-9a-fA-F]{64}$/;
const EVM_ZERO_PRIVATE_KEY_RE = /^0x0{64}$/;

/**
 * Strict EVM private-key boundary: `0x` plus exactly 64 hex chars, non-zero,
 * and a scalar `viem/accounts` accepts. Returns null for every rejection and
 * never echoes the rejected value in an error or log line.
 */
function parseEvmPrivateKeyHex(raw: string): `0x${string}` | null {
  const trimmed = raw.trim();
  if (!EVM_PRIVATE_KEY_RE.test(trimmed) || EVM_ZERO_PRIVATE_KEY_RE.test(trimmed)) return null;
  // SAFETY: the regex above proves the `0x` + 64-hex shape the Hex type names.
  const candidate = trimmed as `0x${string}`;
  try {
    privateKeyToAccount(candidate);
  } catch {
    return null;
  }
  return candidate;
}

function isJsonObject(value: JsonValue): value is { readonly [key: string]: JsonValue } {
  return Object.prototype.toString.call(value) === "[object Object]";
}

function asString(value: JsonValue | undefined): string | null {
  if (value === undefined) return null;
  // SAFETY: the tag check establishes a string primitive before the read.
  return Object.prototype.toString.call(value) === "[object String]" ? (value as string) : null;
}

interface EvmKeystoreFile {
  readonly privateKey: `0x${string}`;
  /** Stored public address; null when the file omits it. */
  readonly address: string | null;
}

function readEvmKeystoreFile(keystorePath: string): EvmKeystoreFile | null {
  let data: JsonValue;
  try {
    // SAFETY: JSON.parse yields exactly JSON primitives/arrays/objects — JsonValue.
    data = JSON.parse(fs.readFileSync(keystorePath, "utf-8")) as JsonValue;
  } catch {
    return null;
  }
  if (!isJsonObject(data)) return null;
  const rawKey = asString(data["privateKey"]);
  if (rawKey === null) return null;
  const privateKey = parseEvmPrivateKeyHex(rawKey);
  if (privateKey === null) return null;
  if (data["address"] !== undefined && asString(data["address"]) === null) return null;
  return { privateKey, address: asString(data["address"]) };
}

interface ResolveEvmWalletOptions {
  /** Environment source; defaults to `process.env`. */
  readonly env?: Record<string, string | undefined> | undefined;
  /** Keystore file override (tests); defaults to `getEvmWalletKeystorePath()`. */
  readonly keystorePath?: string | undefined;
  /** Live mode refuses a group/world-readable keystore instead of warning. */
  readonly live?: boolean | undefined;
}

interface ResolvedEvmPrivateKey {
  readonly privateKey: `0x${string}`;
  readonly source: "env" | "keystore";
}

interface EvmPrivateKeyError {
  readonly source: "env" | "keystore";
  readonly error: string;
}

type EvmPrivateKeyResolution = ResolvedEvmPrivateKey | EvmPrivateKeyError | null;

function resolveEnvPrivateKey(
  env: Record<string, string | undefined>,
): ResolvedEvmPrivateKey | EvmPrivateKeyError | undefined {
  const envKey = env.EVM_PRIVATE_KEY?.trim();
  if (envKey === undefined || envKey.length === 0) return undefined;
  const parsed = parseEvmPrivateKeyHex(envKey);
  if (parsed === null) {
    return {
      source: "env",
      error: "EVM_PRIVATE_KEY is set but invalid (expected 0x + 64 hex chars).",
    };
  }
  return { source: "env", privateKey: parsed };
}

function resolveKeystorePrivateKey(options: ResolveEvmWalletOptions): EvmPrivateKeyResolution {
  const keystorePath = options.keystorePath ?? getEvmWalletKeystorePath();
  if (!fs.existsSync(keystorePath)) return null;
  // Live mode must die on an insecure keystore exactly like the Solana wallet
  // config load does; paper mode only warns and keeps the key usable.
  checkKeystorePermissions(keystorePath, { live: options.live === true });
  const file = readEvmKeystoreFile(keystorePath);
  if (file === null) {
    return {
      source: "keystore",
      error: `local EVM keystore ${keystorePath} is unreadable or malformed.`,
    };
  }
  const derivedAddress = privateKeyToAccount(file.privateKey).address;
  if (file.address !== null && file.address.toLowerCase() !== derivedAddress.toLowerCase()) {
    return {
      source: "keystore",
      error: `local EVM keystore ${keystorePath} address does not match its private key; refusing to use it.`,
    };
  }
  return { source: "keystore", privateKey: file.privateKey };
}

function resolveEvmPrivateKey(options: ResolveEvmWalletOptions): EvmPrivateKeyResolution {
  const env = options.env ?? process.env;
  return resolveEnvPrivateKey(env) ?? resolveKeystorePrivateKey(options);
}

interface EffectiveEvmWallet {
  /** Derived public address; empty string when `error` is set. */
  readonly address: `0x${string}` | "";
  readonly source: "env" | "keystore";
  readonly error?: string;
}

/**
 * Resolve the effective EVM wallet identity (never the secret): a strictly
 * valid `EVM_PRIVATE_KEY` first, then the `evm-wallet.json` keystore. Returns
 * null when neither exists; every malformed configured key or mismatched
 * keystore fails closed with `address: ""` and an error that never contains
 * the secret.
 */
export function resolveEffectiveEvmWallet(
  options: ResolveEvmWalletOptions = {},
): EffectiveEvmWallet | null {
  const resolved = resolveEvmPrivateKey(options);
  if (resolved === null) return null;
  if ("error" in resolved) {
    return { address: "", source: resolved.source, error: resolved.error };
  }
  try {
    return {
      address: privateKeyToAccount(resolved.privateKey).address,
      source: resolved.source,
    };
  } catch {
    return {
      address: "",
      source: resolved.source,
      error: "EVM private key could not be loaded as an account.",
    };
  }
}

interface LoadEvmLocalAccountOptions {
  /** Environment source; defaults to `process.env`. */
  readonly env?: Record<string, string | undefined> | undefined;
  /** Keystore file override (tests); defaults to `getEvmWalletKeystorePath()`. */
  readonly keystorePath?: string | undefined;
  /** Live mode refuses a group/world-readable keystore instead of warning. */
  readonly live?: boolean | undefined;
}

export type LoadedEvmLocalAccount =
  | {
      readonly ok: true;
      readonly account: PrivateKeyAccount;
      readonly source: "env" | "keystore";
    }
  | { readonly ok: false; readonly error: string };

/**
 * Load the effective EVM signer as a `viem/accounts` local account for
 * transaction signing. Uses the same resolution order as
 * `resolveEffectiveEvmWallet` (`EVM_PRIVATE_KEY` first, then the `evm-wallet.json`
 * keystore) and the same fail-closed rules: a malformed configured key never
 * falls back to the file, a mismatched keystore address is refused, and
 * `live: true` throws on a group/world-readable keystore file.
 *
 * The raw private key never appears in the returned value or in an error: the
 * caller gets only the signing account object (or a reason).
 */
export function loadEvmLocalAccount(
  options: LoadEvmLocalAccountOptions = {},
): LoadedEvmLocalAccount {
  let resolved: EvmPrivateKeyResolution;
  try {
    resolved = resolveEvmPrivateKey(options);
  } catch (cause) {
    return {
      ok: false,
      error: cause instanceof Error ? cause.message : "EVM keystore could not be loaded.",
    };
  }
  if (resolved === null) {
    return {
      ok: false,
      error:
        "no EVM signer configured: set EVM_PRIVATE_KEY or run 'prism wallet generate --chain evm'.",
    };
  }
  if ("error" in resolved) return { ok: false, error: resolved.error };
  try {
    return { ok: true, account: privateKeyToAccount(resolved.privateKey), source: resolved.source };
  } catch {
    return { ok: false, error: "EVM private key could not be loaded as a signing account." };
  }
}

interface GenerateEvmWalletOptions {
  /** Overwrite an existing keystore. Refused otherwise. */
  readonly force?: boolean | undefined;
  /** Keystore file override (tests); defaults to `getEvmWalletKeystorePath()`. */
  readonly keystorePath?: string | undefined;
}

interface GeneratedEvmWallet {
  readonly address: `0x${string}`;
  readonly keystorePath: string;
}

function isEexistError<T>(cause: T): boolean {
  if (!(cause instanceof Error) || !("code" in cause)) return false;
  // SAFETY: `cause instanceof Error && "code" in cause` establishes a NodeJS.ErrnoException.
  return (cause as NodeJS.ErrnoException).code === "EEXIST";
}

function writePrivateFileExclusive(targetPath: string, payload: string): void {
  const fd = fs.openSync(targetPath, "wx", 0o600);
  try {
    fs.writeSync(fd, payload, 0, "utf-8");
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  fs.chmodSync(targetPath, 0o600);
}

function writePrivateFileAtomicReplace(keystorePath: string, payload: string): void {
  const dir = path.dirname(keystorePath);
  const base = path.basename(keystorePath);
  const tmpPath = path.join(
    dir,
    `.${base}.${process.pid}.${crypto.randomBytes(8).toString("hex")}.tmp`,
  );
  try {
    writePrivateFileExclusive(tmpPath, payload);
    fs.renameSync(tmpPath, keystorePath);
  } catch (cause) {
    try {
      if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
    } catch {
      // Best-effort cleanup of the temporary keystore file.
    }
    throw cause;
  }
}

/**
 * Generate a fresh EVM wallet and write it to the local keystore with mode
 * `0600`. Non-force creation uses exclusive `wx` creation so concurrent runs
 * cannot overwrite each other; `--force` writes to a fresh `0600` temporary
 * file (`wx` + `fsync`) and atomically renames it over the keystore so a failed
 * write or previously loose mode never leaks or destroys the key.
 * Returns only the public address and path — the private key never leaves this
 * function.
 */
export function generateEvmWalletFile(options: GenerateEvmWalletOptions = {}): GeneratedEvmWallet {
  const keystorePath = options.keystorePath ?? getEvmWalletKeystorePath();
  const privateKey = generatePrivateKey();
  const address = privateKeyToAccount(privateKey).address;
  const payload = JSON.stringify({ address, privateKey }, null, 2);
  fs.mkdirSync(path.dirname(keystorePath), { recursive: true, mode: 0o700 });
  if (options.force === true) {
    writePrivateFileAtomicReplace(keystorePath, payload);
  } else {
    try {
      writePrivateFileExclusive(keystorePath, payload);
    } catch (cause) {
      if (isEexistError(cause)) {
        throw new Error(
          `EVM wallet already exists at ${keystorePath}. Use --force to overwrite it.`,
        );
      }
      throw cause;
    }
  }
  return { address, keystorePath };
}
