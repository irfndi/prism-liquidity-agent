/**
 * Wave 9A: local EVM keystore, Base/BSC chain contexts and the
 * `prism wallet --chain evm` CLI surface.
 *
 * Failure modes this suite pins:
 *  - a generated keystore is mode 0600 and the private key never reaches
 *    stdout/stderr or the returned value;
 *  - overwrite is refused without --force and replaces the file with --force;
 *  - EVM_PRIVATE_KEY wins over the keystore, an invalid value fails closed
 *    (never silently falling back to the file), and errors never echo it;
 *  - a tampered/malformed keystore, an insecure live-mode mode, and the zero
 *    key are all refused;
 *  - Base/BSC descriptors carry the canonical settlement/wrapped tokens and
 *    chain ids, and the read-only RPC context fails closed on a chain-id
 *    mismatch while never leaking the URL in CLI output;
 *  - the three EVM keys are registered as env-only config (secret/url
 *    classifications) in sorted order.
 */
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import fs from "fs";
import os from "os";
import path from "path";
import { fileURLToPath } from "url";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import {
  generateEvmWalletFile,
  getEvmWalletKeystorePath,
  resolveEffectiveEvmWallet,
} from "../engine/evm-wallet-keystore.js";
import {
  EVM_BASE_BSC_CHAINS,
  createBaseBscReadOnlyContext,
  formatEvmFundingSummary,
} from "../engine/chains/evm-base-bsc.js";
import {
  KNOWN_CONFIG_KEYS,
  isEnvOnlyConfigKey,
  isSecretConfigKey,
  isUrlConfigKey,
} from "../engine/config/fields.js";
import { SECRET_ENV_KEYS, redactSecrets } from "../engine/logger.js";
import { RPC_SECRET_ENV_KEYS } from "../engine/rpc-url.js";
import type { JsonValue } from "../engine/types.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CLI = path.join(__dirname, "..", "cli", "index.ts");

interface CliResult {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
}

function decode(value: Uint8Array): string {
  return new TextDecoder().decode(value);
}

function isolatedCliEnv(configDir: string, extra: Record<string, string> = {}) {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value !== undefined) env[key] = value;
  }
  for (const key of [
    "PRISM_CONFIG_DIR",
    "PRISM_CALLER_CWD",
    "WALLET_PRIVATE_KEY",
    "EVM_PRIVATE_KEY",
    "BASE_RPC_URL",
    "BSC_RPC_URL",
  ]) {
    delete env[key];
  }
  env.PRISM_CONFIG_DIR = configDir;
  env.HOME = configDir;
  for (const [key, value] of Object.entries(extra)) env[key] = value;
  return env;
}

function runCli(args: readonly string[], env: Record<string, string>): CliResult {
  const result = Bun.spawnSync([process.execPath, "--no-env-file", CLI, ...args], {
    env,
    stdout: "pipe",
    stderr: "pipe",
  });
  return {
    exitCode: result.exitCode ?? 1,
    stdout: decode(result.stdout),
    stderr: decode(result.stderr),
  };
}

interface KeystoreFile {
  readonly address: string;
  readonly privateKey: string;
}

function readKeystore(keystorePath: string): KeystoreFile {
  // SAFETY: the file was written by generateEvmWalletFile under test.
  const parsed = JSON.parse(fs.readFileSync(keystorePath, "utf8")) as KeystoreFile;
  return parsed;
}

interface FakeRpc {
  readonly fetchImpl: (input: string, init?: RequestInit) => Promise<Response>;
  readonly calls: string[];
}

function fakeRpc(resultFor: (method: string) => JsonValue): FakeRpc {
  const calls: string[] = [];
  const fetchImpl = async (_input: string, init?: RequestInit): Promise<Response> => {
    const text = await new Response(init?.body ?? null).text();
    // SAFETY: the client under test always sends a JSON-RPC object body.
    const body = JSON.parse(text) as { method?: string };
    const method = body.method ?? "";
    calls.push(method);
    return new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result: resultFor(method) }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  };
  return { fetchImpl, calls };
}

describe("engine/evm-wallet-keystore", () => {
  let dir: string;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "prism-evm-wallet-"));
    process.env.PRISM_CONFIG_DIR = dir;
  });

  afterEach(() => {
    delete process.env.PRISM_CONFIG_DIR;
    delete process.env.EVM_PRIVATE_KEY;
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("writes a 0600 keystore and returns only the public address and path", () => {
    const generated = generateEvmWalletFile();
    expect(generated.address).toMatch(/^0x[0-9a-fA-F]{40}$/);
    expect(generated.keystorePath).toBe(path.join(dir, "evm-wallet.json"));
    expect(Object.keys(generated).sort()).toEqual(["address", "keystorePath"]);

    const stored = readKeystore(generated.keystorePath);
    expect(stored.address.toLowerCase()).toBe(generated.address.toLowerCase());
    expect(stored.privateKey).toMatch(/^0x[0-9a-fA-F]{64}$/);
    expect(JSON.stringify(generated)).not.toContain(stored.privateKey);
    if (process.platform !== "win32") {
      expect(fs.statSync(generated.keystorePath).mode & 0o777).toBe(0o600);
    }
  });

  it("refuses to overwrite an existing keystore unless force is set", () => {
    const first = generateEvmWalletFile();
    const original = fs.readFileSync(first.keystorePath, "utf8");
    expect(() => generateEvmWalletFile()).toThrow(/already exists[\s\S]*--force/);
    expect(fs.readFileSync(first.keystorePath, "utf8")).toBe(original);

    const second = generateEvmWalletFile({ force: true });
    expect(second.address).not.toBe(first.address);
    expect(readKeystore(second.keystorePath).address).toBe(second.address);
  });

  it("returns null when neither EVM_PRIVATE_KEY nor a keystore exists", () => {
    expect(
      resolveEffectiveEvmWallet({ env: {}, keystorePath: path.join(dir, "missing.json") }),
    ).toBeNull();
  });

  it("resolves the keystore identity without exposing the key", () => {
    const generated = generateEvmWalletFile();
    const resolved = resolveEffectiveEvmWallet({
      env: {},
      keystorePath: generated.keystorePath,
    });
    expect(resolved).toEqual({ address: generated.address, source: "keystore" });
    expect(JSON.stringify(resolved)).not.toContain(readKeystore(generated.keystorePath).privateKey);
  });

  it("prefers a valid EVM_PRIVATE_KEY over the keystore", () => {
    const generated = generateEvmWalletFile();
    const envKey = generatePrivateKey();
    const envAddress = privateKeyToAccount(envKey).address;
    const resolved = resolveEffectiveEvmWallet({
      env: { EVM_PRIVATE_KEY: envKey },
      keystorePath: generated.keystorePath,
    });
    expect(resolved).toEqual({ address: envAddress, source: "env" });
    expect(JSON.stringify(resolved)).not.toContain(envKey.slice(2));
  });

  it.each([
    ["missing 0x prefix", `${"ab".repeat(32)}`],
    ["short key", "0x1234"],
    ["non-hex key", `0x${"g".repeat(64)}`],
    ["zero key", `0x${"0".repeat(64)}`],
    ["scalar above the curve order", `0x${"f".repeat(64)}`],
  ])("fails closed on an invalid EVM_PRIVATE_KEY (%s) without falling back", (_label, badKey) => {
    const generated = generateEvmWalletFile();
    const resolved = resolveEffectiveEvmWallet({
      env: { EVM_PRIVATE_KEY: badKey },
      keystorePath: generated.keystorePath,
    });
    expect(resolved).toEqual({
      address: "",
      source: "env",
      error: "EVM_PRIVATE_KEY is set but invalid (expected 0x + 64 hex chars).",
    });
    expect(JSON.stringify(resolved)).not.toContain(badKey);
  });

  it("fails closed when the stored address does not match the private key", () => {
    const generated = generateEvmWalletFile();
    const stored = readKeystore(generated.keystorePath);
    fs.writeFileSync(
      generated.keystorePath,
      JSON.stringify({ ...stored, address: `0x${"1".repeat(40)}` }, null, 2),
    );
    const resolved = resolveEffectiveEvmWallet({
      env: {},
      keystorePath: generated.keystorePath,
    });
    expect(resolved?.address).toBe("");
    expect(resolved?.source).toBe("keystore");
    expect(resolved?.error).toContain("does not match its private key");
  });

  it("fails closed on a malformed keystore file", () => {
    const keystorePath = path.join(dir, "evm-wallet.json");
    fs.writeFileSync(keystorePath, "{ not json");
    const resolved = resolveEffectiveEvmWallet({ env: {}, keystorePath });
    expect(resolved?.address).toBe("");
    expect(resolved?.error).toContain("unreadable or malformed");
  });

  it("refuses a group/world-readable keystore in live mode and warns in paper mode", () => {
    if (process.platform === "win32") return;
    const generated = generateEvmWalletFile();
    fs.chmodSync(generated.keystorePath, 0o644);

    expect(() =>
      resolveEffectiveEvmWallet({
        env: {},
        keystorePath: generated.keystorePath,
        live: true,
      }),
    ).toThrow(`chmod 600 ${generated.keystorePath}`);

    const paper = resolveEffectiveEvmWallet({
      env: {},
      keystorePath: generated.keystorePath,
    });
    expect(paper).toEqual({ address: generated.address, source: "keystore" });
  });

  it("resolves the default keystore path under the profile config dir", () => {
    expect(getEvmWalletKeystorePath()).toBe(path.join(dir, "evm-wallet.json"));
  });
});

describe("engine/chains/evm-base-bsc descriptors", () => {
  it("pins Base and BSC canonical settlement, wrapped-native and RPC metadata", () => {
    const base = EVM_BASE_BSC_CHAINS.base;
    expect(base.chainId).toBe("base");
    expect(base.eip155ChainId).toBe(8453);
    expect(base.rpcEnvKey).toBe("BASE_RPC_URL");
    expect(base.nativeAsset).toEqual({ symbol: "ETH", decimals: 18 });
    expect(base.settlementToken).toEqual({
      symbol: "USDC",
      address: "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913",
      decimals: 6,
      requiresZeroResetApprove: false,
    });
    expect(base.wrappedNative).toEqual({
      symbol: "WETH",
      address: "0x4200000000000000000000000000000000000006",
      decimals: 18,
    });
    expect(base.microCanaryFundingHint).toBe("~$20 USDC + ~$5 ETH (gas)");

    const bsc = EVM_BASE_BSC_CHAINS.bsc;
    expect(bsc.chainId).toBe("bsc");
    expect(bsc.eip155ChainId).toBe(56);
    expect(bsc.rpcEnvKey).toBe("BSC_RPC_URL");
    expect(bsc.nativeAsset).toEqual({ symbol: "BNB", decimals: 18 });
    expect(bsc.settlementToken).toEqual({
      symbol: "USDT",
      address: "0x55d398326f99059ff775485246999027b3197955",
      decimals: 18,
      requiresZeroResetApprove: true,
    });
    expect(bsc.wrappedNative).toEqual({
      symbol: "WBNB",
      address: "0xbb4cdb9cbd36b01bd1cbaebf2de08d9173bc095c",
      decimals: 18,
    });
    expect(bsc.microCanaryFundingHint).toBe("~$20 USDT + ~$5 BNB (gas)");
  });

  it("formats the micro-canary funding summary with both RPC env keys", () => {
    const address = `0x${"a".repeat(40)}`;
    const summary = formatEvmFundingSummary(address);
    for (const expected of [
      address,
      "USDC",
      "USDT",
      "ETH",
      "BNB",
      "~$20",
      "~$5",
      "BASE_RPC_URL",
      "BSC_RPC_URL",
      "8453",
      "56",
    ]) {
      expect(summary).toContain(expected);
    }
  });

  it("verifies eth_chainId against the Base and BSC descriptors", async () => {
    const baseRpc = fakeRpc((method) => (method === "eth_chainId" ? "0x2105" : null));
    const base = createBaseBscReadOnlyContext("base", {
      rpcUrl: "https://base-rpc.example.invalid",
      fetchImpl: baseRpc.fetchImpl,
    });
    expect(await base.readChainId()).toBe(8453);

    const bscRpc = fakeRpc((method) => (method === "eth_chainId" ? "0x38" : null));
    const bsc = createBaseBscReadOnlyContext("bsc", {
      rpcUrl: "https://bsc-rpc.example.invalid",
      fetchImpl: bscRpc.fetchImpl,
    });
    expect(await bsc.readChainId()).toBe(56);
  });

  it("fails closed on a chain-id mismatch before any other read", async () => {
    const rpc = fakeRpc((method) => (method === "eth_chainId" ? "0x38" : "0xdeadbeef"));
    const base = createBaseBscReadOnlyContext("base", {
      rpcUrl: "https://wrong-chain.example.invalid",
      fetchImpl: rpc.fetchImpl,
    });
    expect(await base.readChainId()).toBeNull();
    rpc.calls.length = 0;
    expect(await base.readBaseFeePerGasWei()).toBeNull();
    expect(rpc.calls).toEqual(["eth_chainId"]);
    expect(await base.call("0x833589fcd6edb6e08f4c7c32d4f71b54bda02913", "0x70a08231")).toBeNull();
  });

  it("reads base fee and eth_call only after the chain id verifies", async () => {
    const rpc = fakeRpc((method) => {
      if (method === "eth_chainId") return "0x2105";
      if (method === "eth_getBlockByNumber") return { baseFeePerGas: "0x3b9aca00" };
      if (method === "eth_call") return "0x0000000000000000000000000000000000000001";
      return null;
    });
    const context = createBaseBscReadOnlyContext("base", {
      rpcUrl: "https://base-rpc.example.invalid",
      fetchImpl: rpc.fetchImpl,
    });
    expect(await context.readBaseFeePerGasWei()).toBe(1_000_000_000n);
    expect(await context.call("0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913", "0x70a08231")).toBe(
      "0x0000000000000000000000000000000000000001",
    );
  });

  it("rejects an invalid RPC URL at construction and a malformed address without a call", async () => {
    expect(() => createBaseBscReadOnlyContext("base", { rpcUrl: "not-a-url" })).toThrow(
      /missing or invalid/,
    );
    const rpc = fakeRpc((method) => (method === "eth_chainId" ? "0x2105" : null));
    const context = createBaseBscReadOnlyContext("base", {
      rpcUrl: "https://base-rpc.example.invalid",
      fetchImpl: rpc.fetchImpl,
    });
    expect(await context.call("not-an-address", "0x")).toBeNull();
    expect(rpc.calls).toEqual([]);
  });
});

describe("config registration for the EVM keys", () => {
  it("registers the three keys in the sorted known-config registry", () => {
    for (const key of ["BASE_RPC_URL", "BSC_RPC_URL", "EVM_PRIVATE_KEY"]) {
      expect(KNOWN_CONFIG_KEYS).toContain(key);
    }
    expect([...KNOWN_CONFIG_KEYS]).toEqual([...KNOWN_CONFIG_KEYS].sort());
    expect(new Set(KNOWN_CONFIG_KEYS).size).toBe(KNOWN_CONFIG_KEYS.length);
  });

  it("classifies the EVM key as an env-only secret and both RPC URLs as env-only URLs", () => {
    expect(isSecretConfigKey("EVM_PRIVATE_KEY")).toBe(true);
    expect(isUrlConfigKey("BASE_RPC_URL")).toBe(true);
    expect(isUrlConfigKey("BSC_RPC_URL")).toBe(true);
    for (const key of ["EVM_PRIVATE_KEY", "BASE_RPC_URL", "BSC_RPC_URL"]) {
      expect(isEnvOnlyConfigKey(key)).toBe(true);
    }
  });
});

describe("prism wallet --chain evm (CLI)", () => {
  let configDir: string;

  beforeEach(() => {
    configDir = fs.mkdtempSync(path.join(os.tmpdir(), "prism-evm-wallet-cli-"));
  });

  afterEach(() => {
    delete process.env.PRISM_CONFIG_DIR;
    fs.rmSync(configDir, { recursive: true, force: true });
  });

  it("generates an EVM wallet without printing the private key", () => {
    const env = isolatedCliEnv(configDir);
    const result = runCli(["wallet", "generate", "--chain", "evm"], env);
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain("✓ New EVM wallet created");

    const keystorePath = path.join(configDir, "evm-wallet.json");
    const stored = readKeystore(keystorePath);
    expect(result.stdout).toContain(stored.address);
    expect(result.stdout).toContain(keystorePath);
    expect(result.stdout).toContain("BASE_RPC_URL");
    expect(result.stdout).toContain("BSC_RPC_URL");
    expect(result.stdout).not.toContain(stored.privateKey);
    expect(result.stderr).not.toContain(stored.privateKey);
    if (process.platform !== "win32") {
      expect(fs.statSync(keystorePath).mode & 0o777).toBe(0o600);
    }

    const again = runCli(["wallet", "generate", "--chain", "evm"], env);
    expect(again.exitCode).toBe(1);
    expect(again.stderr).toContain("--force");

    const forced = runCli(["wallet", "generate", "--chain", "evm", "--force"], env);
    expect(forced.exitCode).toBe(0);
    expect(readKeystore(keystorePath).address).not.toBe(stored.address);
  }, 120_000);

  it("shows the keystore address, env precedence and never the secret", () => {
    const env = isolatedCliEnv(configDir);
    expect(runCli(["wallet", "generate", "--chain", "evm"], env).exitCode).toBe(0);
    const stored = readKeystore(path.join(configDir, "evm-wallet.json"));

    const keystoreShow = runCli(["wallet", "show", "--chain", "evm"], env);
    expect(keystoreShow.exitCode).toBe(0);
    expect(keystoreShow.stdout.trim()).toBe(stored.address);
    expect(keystoreShow.stderr).toContain("(source: keystore");

    const envKey = generatePrivateKey();
    const envAddress = privateKeyToAccount(envKey).address;
    const envShow = runCli(["wallet", "show", "--chain", "evm"], {
      ...env,
      EVM_PRIVATE_KEY: envKey,
    });
    expect(envShow.exitCode).toBe(0);
    expect(envShow.stdout.trim()).toBe(envAddress);
    expect(envShow.stderr).toContain("(source: EVM_PRIVATE_KEY environment variable)");
    expect(`${envShow.stdout}${envShow.stderr}`).not.toContain(envKey);
  }, 120_000);

  it("rejects an invalid EVM_PRIVATE_KEY and an unknown chain cleanly", () => {
    const env = isolatedCliEnv(configDir);
    expect(runCli(["wallet", "generate", "--chain", "evm"], env).exitCode).toBe(0);
    const badKey = "0xdeadbeef";
    const invalid = runCli(["wallet", "show", "--chain", "evm"], {
      ...env,
      EVM_PRIVATE_KEY: badKey,
    });
    expect(invalid.exitCode).toBe(1);
    expect(invalid.stderr).toContain("EVM_PRIVATE_KEY is set but invalid");
    expect(`${invalid.stdout}${invalid.stderr}`).not.toContain(badKey);

    const unknown = runCli(["wallet", "show", "--chain", "polygon"], env);
    expect(unknown.exitCode).toBe(1);
    expect(unknown.stderr).toContain("Unknown wallet chain 'polygon'");

    const unknownGenerate = runCli(["wallet", "generate", "--chain", "polygon"], env);
    expect(unknownGenerate.exitCode).toBe(1);
    expect(unknownGenerate.stderr).toContain("Unknown wallet chain 'polygon'");
  }, 120_000);

  it("reports unconfigured RPC endpoints on --check-rpc without printing URLs", () => {
    const env = isolatedCliEnv(configDir);
    expect(runCli(["wallet", "generate", "--chain", "evm"], env).exitCode).toBe(0);

    const check = runCli(["wallet", "show", "--chain", "evm", "--check-rpc"], env);
    expect(check.exitCode).toBe(0);
    expect(check.stdout).toContain("BASE_RPC_URL not configured");
    expect(check.stdout).toContain("BSC_RPC_URL not configured");
    expect(check.stdout).not.toContain("http");

    const solanaCheck = runCli(["wallet", "show", "--chain", "solana", "--check-rpc"], env);
    expect(solanaCheck.exitCode).toBe(1);
    expect(solanaCheck.stderr).toContain("--check-rpc is only valid with --chain evm");
  }, 120_000);

  it("hardens keystore atomic replace, rejects non-string address / curve-order n / cleartext remote HTTP, and redacts EVM env secrets", () => {
    // 1. Atomic --force replacement tightens loose 0644 permissions to 0600.
    const keystorePath = path.join(configDir, "evm-wallet.json");
    const initial = generateEvmWalletFile({ keystorePath });
    if (process.platform !== "win32") {
      fs.chmodSync(keystorePath, 0o644);
    }
    const replaced = generateEvmWalletFile({ keystorePath, force: true });
    expect(replaced.address).not.toBe(initial.address);
    if (process.platform !== "win32") {
      expect(fs.statSync(keystorePath).mode & 0o777).toBe(0o600);
    }

    // 2. Non-string address field in keystore fails closed instead of skipping verification.
    const validKey = generatePrivateKey();
    fs.writeFileSync(keystorePath, JSON.stringify({ address: 12345, privateKey: validKey }), {
      mode: 0o600,
    });
    const badAddr = resolveEffectiveEvmWallet({ keystorePath, env: {} });
    expect(badAddr?.address).toBe("");
    expect(badAddr?.error).toContain("unreadable or malformed");

    // 3. Exact secp256k1 curve order `n` is rejected.
    const curveOrderN = "0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141";
    const orderResult = resolveEffectiveEvmWallet({
      keystorePath: path.join(configDir, "absent.json"),
      env: { EVM_PRIVATE_KEY: curveOrderN },
    });
    expect(orderResult?.address).toBe("");
    expect(orderResult?.error).toContain("invalid");

    // 4. Cleartext remote HTTP and credentialed loopback HTTP are rejected; credential-free loopback HTTP works.
    expect(() =>
      createBaseBscReadOnlyContext("base", { rpcUrl: "http://rpc.example.com/v1/secret-key" }),
    ).toThrow(/missing or invalid/);
    expect(() =>
      createBaseBscReadOnlyContext("bsc", { rpcUrl: "http://127.0.0.1:8545/?api-key=secret" }),
    ).toThrow(/missing or invalid/);
    expect(() =>
      createBaseBscReadOnlyContext("base", { rpcUrl: "http://127.0.0.1:8545" }),
    ).not.toThrow();

    // 5. Log redaction masks EVM_PRIVATE_KEY, BASE_RPC_URL, and BSC_RPC_URL.
    expect(SECRET_ENV_KEYS).toContain("EVM_PRIVATE_KEY");
    expect(RPC_SECRET_ENV_KEYS).toContain("BASE_RPC_URL");
    expect(RPC_SECRET_ENV_KEYS).toContain("BSC_RPC_URL");
    const prevKey = process.env.EVM_PRIVATE_KEY;
    const prevBase = process.env.BASE_RPC_URL;
    const prevBsc = process.env.BSC_RPC_URL;
    const syntheticKey = generatePrivateKey();
    const syntheticBase = "https://base-rpc.example.test/secret-base-token-1234";
    const syntheticBsc = "https://bsc-rpc.example.test/secret-bsc-token-5678";
    try {
      process.env.EVM_PRIVATE_KEY = syntheticKey;
      process.env.BASE_RPC_URL = syntheticBase;
      process.env.BSC_RPC_URL = syntheticBsc;
      const redacted = redactSecrets(
        `key=${syntheticKey} base=${syntheticBase} bsc=${syntheticBsc}`,
      );
      expect(redacted).not.toContain(syntheticKey);
      expect(redacted).not.toContain("secret-base-token-1234");
      expect(redacted).not.toContain("secret-bsc-token-5678");
    } finally {
      if (prevKey === undefined) delete process.env.EVM_PRIVATE_KEY;
      else process.env.EVM_PRIVATE_KEY = prevKey;
      if (prevBase === undefined) delete process.env.BASE_RPC_URL;
      else process.env.BASE_RPC_URL = prevBase;
      if (prevBsc === undefined) delete process.env.BSC_RPC_URL;
      else process.env.BSC_RPC_URL = prevBsc;
    }
  });
});
