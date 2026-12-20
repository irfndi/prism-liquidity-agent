import { describe, it, expect } from "vitest";
import fs from "fs";
import os from "os";
import path from "path";
import { fileURLToPath } from "url";
import { Keypair } from "@solana/web3.js";
import bs58 from "bs58";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CLI = path.join(__dirname, "..", "cli", "index.ts");

function isolatedChildEnv(env: Record<string, string>) {
  // Resolve the keystore from the isolated HOME (getPrismUserConfigDir falls back to
  // $HOME/.config/prism), not the developer's real config dir.
  const childEnv: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value !== undefined) childEnv[key] = value;
  }
  delete childEnv.PRISM_CONFIG_DIR;
  delete childEnv.PRISM_CALLER_CWD;
  delete childEnv.WALLET_PRIVATE_KEY;
  for (const [key, value] of Object.entries(env)) {
    if (value !== undefined) childEnv[key] = value;
  }
  return childEnv;
}

function runWalletShow(env: Record<string, string>) {
  return Bun.spawnSync([process.execPath, CLI, "wallet", "show"], {
    env: isolatedChildEnv(env),
    stdout: "pipe",
    stderr: "pipe",
  });
}

function runWalletImport(args: string[], env: Record<string, string>) {
  return Bun.spawnSync([process.execPath, CLI, "wallet", "import", ...args], {
    env: isolatedChildEnv(env),
    stdout: "pipe",
    stderr: "pipe",
  });
}

async function runWalletImportStdin(
  secretJson: string,
  env: Record<string, string>,
): Promise<{ readonly exitCode: number; readonly stdout: string; readonly stderr: string }> {
  const proc = Bun.spawn([process.execPath, CLI, "wallet", "import", "--stdin"], {
    env: isolatedChildEnv(env),
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
  });
  void proc.stdin.write(`${secretJson}\n`);
  void proc.stdin.end();
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { exitCode, stdout, stderr };
}

function makeIsolatedHome(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "prism-wallet-import-test-"));
}

function keystorePath(home: string): string {
  return path.join(home, ".config", "prism", "wallet.json");
}

function readImportedPubkey(home: string): string {
  // SAFETY: wallet.json here was written by the wallet import under test in this test.
  const walletData = JSON.parse(fs.readFileSync(keystorePath(home), "utf8")) as {
    pubkey?: string;
  };
  if (!walletData.pubkey) throw new Error("imported wallet.json has no pubkey");
  return walletData.pubkey;
}

function decode(buffer: Uint8Array): string {
  return new TextDecoder().decode(buffer);
}

// A deliberately INVALID WALLET_PRIVATE_KEY: the hyphen is not in the base58 alphabet, so
// bs58.decode throws (exercising the "env key present but invalid" path). It is kept a
// low-entropy, obviously-placeholder string so secret scanners (e.g. GitGuardian's
// "Generic High Entropy Secret" rule) do not mistake it for a hardcoded credential.
const INVALID_BASE58_PRIVATE_KEY = "invalid-key";

// Write a keystore wallet in an isolated HOME so the engine-equivalent resolution can be
// exercised without touching the developer's real ~/.config/prism.
function makeIsolatedKeystore() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "prism-wallet-test-"));
  const walletDir = path.join(home, ".config", "prism");
  fs.mkdirSync(walletDir, { recursive: true });
  const keypair = Keypair.generate();
  fs.writeFileSync(
    path.join(walletDir, "wallet.json"),
    JSON.stringify({
      pubkey: keypair.publicKey.toBase58(),
      secretKey: Array.from(keypair.secretKey),
    }),
    { mode: 0o600 },
  );
  return { home, keystorePubkey: keypair.publicKey.toBase58() };
}

describe("wallet show (effective wallet resolution)", () => {
  it("errors on a set-but-invalid WALLET_PRIVATE_KEY instead of silently showing the keystore", () => {
    const { home, keystorePubkey } = makeIsolatedKeystore();
    try {
      const result = runWalletShow({ HOME: home, WALLET_PRIVATE_KEY: INVALID_BASE58_PRIVATE_KEY });
      const stdout = decode(result.stdout);
      const stderr = decode(result.stderr);

      // The engine resolves the wallet to null when the env key is invalid; `wallet show`
      // must match that rather than report the (different) keystore pubkey.
      expect(result.exitCode).not.toBe(0);
      expect(stderr).toContain("could not be decoded");
      expect(stdout).not.toContain(keystorePubkey);
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  it("prefers a valid WALLET_PRIVATE_KEY over the keystore", () => {
    const { home, keystorePubkey } = makeIsolatedKeystore();
    try {
      const envKeypair = Keypair.generate();
      const result = runWalletShow({
        HOME: home,
        WALLET_PRIVATE_KEY: bs58.encode(envKeypair.secretKey),
      });
      const stdout = decode(result.stdout);
      const stderr = decode(result.stderr);

      expect(result.exitCode).toBe(0);
      expect(stdout).toContain(envKeypair.publicKey.toBase58());
      expect(stdout).not.toContain(keystorePubkey);
      expect(stderr).toContain("(source: WALLET_PRIVATE_KEY environment variable)");
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  it("shows the keystore pubkey as the effective wallet when no env key is set", () => {
    const { home, keystorePubkey } = makeIsolatedKeystore();
    try {
      const {
        WALLET_PRIVATE_KEY: _walletKey,
        PRISM_CONFIG_DIR: _configDir,
        ...envBase
      } = process.env;
      const env: Record<string, string> = {};
      for (const [key, value] of Object.entries(envBase)) {
        if (value !== undefined) env[key] = value;
      }
      env.HOME = home;
      const result = Bun.spawnSync([process.execPath, CLI, "wallet", "show"], {
        env,
        stdout: "pipe",
        stderr: "pipe",
      });
      const stdout = decode(result.stdout);
      const stderr = decode(result.stderr);

      expect(result.exitCode).toBe(0);
      expect(stdout).toContain(keystorePubkey);
      // The engine loads this keystore as its wallet fallback, so it IS the effective
      // signing wallet when no WALLET_PRIVATE_KEY is set.
      expect(stderr).toContain("(source: keystore");
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  });
});

describe("wallet import (secret never via argv)", () => {
  it("rejects inline keypair JSON on argv without echoing the secret or writing a wallet", () => {
    const home = makeIsolatedHome();
    try {
      const keypair = Keypair.generate();
      const secretJson = JSON.stringify(Array.from(keypair.secretKey));
      const result = runWalletImport([secretJson], { HOME: home });
      const stdout = decode(result.stdout);
      const stderr = decode(result.stderr);

      expect(result.exitCode).not.toBe(0);
      expect(stderr).toContain("Inline keypair JSON via argv is not accepted");
      expect(stderr).toContain("--file");
      expect(stderr).toContain("--stdin");
      expect(`${stdout}\n${stderr}`).not.toContain(secretJson);
      expect(fs.existsSync(keystorePath(home))).toBe(false);
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  it("rejects a positional path that is not an existing keypair file", () => {
    const home = makeIsolatedHome();
    try {
      const missing = path.join(home, "nope.json");
      const result = runWalletImport([missing], { HOME: home });
      const stderr = decode(result.stderr);

      expect(result.exitCode).not.toBe(0);
      expect(stderr).toContain("--file");
      expect(stderr).toContain("--stdin");
      expect(fs.existsSync(keystorePath(home))).toBe(false);
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  it("imports from --file and writes a 0600 keystore", () => {
    const home = makeIsolatedHome();
    try {
      const keypair = Keypair.generate();
      const kpPath = path.join(home, "kp.json");
      fs.writeFileSync(kpPath, JSON.stringify(Array.from(keypair.secretKey)), { mode: 0o600 });

      const result = runWalletImport(["--file", kpPath], { HOME: home });
      const stdout = decode(result.stdout);
      const stderr = decode(result.stderr);

      expect(result.exitCode).toBe(0);
      expect(stdout).toContain(keypair.publicKey.toBase58());
      expect(readImportedPubkey(home)).toBe(keypair.publicKey.toBase58());
      if (process.platform !== "win32") {
        expect(fs.statSync(keystorePath(home)).mode & 0o777).toBe(0o600);
      }
      expect(stderr).not.toContain("Inline keypair JSON");
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  it("imports from a positional existing file path", () => {
    const home = makeIsolatedHome();
    try {
      const keypair = Keypair.generate();
      const kpPath = path.join(home, "kp.json");
      fs.writeFileSync(kpPath, JSON.stringify(Array.from(keypair.secretKey)), { mode: 0o600 });

      const result = runWalletImport([kpPath], { HOME: home });

      expect(result.exitCode).toBe(0);
      expect(readImportedPubkey(home)).toBe(keypair.publicKey.toBase58());
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  it("imports from piped --stdin", async () => {
    const home = makeIsolatedHome();
    try {
      const keypair = Keypair.generate();
      const secretJson = JSON.stringify(Array.from(keypair.secretKey));

      const result = await runWalletImportStdin(secretJson, { HOME: home });

      expect(result.exitCode).toBe(0);
      expect(result.stdout).toContain(keypair.publicKey.toBase58());
      expect(readImportedPubkey(home)).toBe(keypair.publicKey.toBase58());
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  });
});
