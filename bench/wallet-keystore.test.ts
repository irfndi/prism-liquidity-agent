import { describe, it, expect, beforeEach, afterEach } from "vitest";
import * as Effect from "effect/Effect";
import fs from "fs";
import os from "os";
import path from "path";
import { Keypair } from "@solana/web3.js";
import bs58 from "bs58";
import { loadKeystoreSecretKeyBase58, getWalletKeystorePath } from "../engine/wallet-keystore.js";
import { ConfigService, ConfigLive } from "../engine/config-service.js";
import type { AppConfig } from "../engine/config-service.js";

async function loadConfig(): Promise<AppConfig> {
  return Effect.runPromise(Effect.provide(ConfigService, ConfigLive, { local: true }));
}

function writeKeystore(keypair: Keypair): void {
  fs.writeFileSync(
    getWalletKeystorePath(),
    JSON.stringify({
      pubkey: keypair.publicKey.toBase58(),
      secretKey: Array.from(keypair.secretKey),
    }),
  );
}

describe("wallet-keystore", () => {
  let dir: string;
  const originalPaperTrading = process.env.PAPER_TRADING;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "prism-ks-"));
    process.env.PRISM_CONFIG_DIR = dir;
  });

  afterEach(() => {
    delete process.env.PRISM_CONFIG_DIR;
    delete process.env.WALLET_PRIVATE_KEY;
    if (originalPaperTrading === undefined) delete process.env.PAPER_TRADING;
    else process.env.PAPER_TRADING = originalPaperTrading;
    fs.rmSync(dir, { recursive: true, force: true });
  });

  describe("loadKeystoreSecretKeyBase58", () => {
    it("loads the keystore secret key as base58", () => {
      const keypair = Keypair.generate();
      writeKeystore(keypair);
      expect(loadKeystoreSecretKeyBase58()).toBe(bs58.encode(keypair.secretKey));
    });

    it("returns null when no keystore exists", () => {
      expect(loadKeystoreSecretKeyBase58()).toBeNull();
    });

    it("returns null for a malformed keystore", () => {
      fs.writeFileSync(getWalletKeystorePath(), "{ this is not json");
      expect(loadKeystoreSecretKeyBase58()).toBeNull();
    });
  });

  describe("live-mode keystore permission enforcement", () => {
    it.each([
      ["0o644", 0o644],
      ["0o640", 0o640],
      ["0o604", 0o604],
    ])("refuses a %s keystore in live mode with chmod 600 remediation", (_label, mode) => {
      if (process.platform === "win32") return;
      const keypair = Keypair.generate();
      writeKeystore(keypair);
      const keystorePath = getWalletKeystorePath();
      fs.chmodSync(keystorePath, mode);

      let thrown: Error | null = null;
      try {
        loadKeystoreSecretKeyBase58({ live: true });
      } catch (error) {
        thrown = error instanceof Error ? error : new Error(String(error));
      }
      expect(thrown).not.toBeNull();
      expect(thrown?.message).toContain(`chmod 600 ${keystorePath}`);
      expect(thrown?.message).toContain(`0${mode.toString(8)}`);

      // Paper mode stays tolerant: warns and still loads the key.
      expect(loadKeystoreSecretKeyBase58()).toBe(bs58.encode(keypair.secretKey));
    });

    it("accepts an owner-only 0600 keystore in live mode", () => {
      if (process.platform === "win32") return;
      const keypair = Keypair.generate();
      writeKeystore(keypair);
      fs.chmodSync(getWalletKeystorePath(), 0o600);
      expect(loadKeystoreSecretKeyBase58({ live: true })).toBe(bs58.encode(keypair.secretKey));
    });

    it("fails live config load on a readable keystore, then succeeds after chmod 600", async () => {
      if (process.platform === "win32") return;
      const keypair = Keypair.generate();
      writeKeystore(keypair);
      const keystorePath = getWalletKeystorePath();
      fs.chmodSync(keystorePath, 0o644);
      process.env.PAPER_TRADING = "false";
      delete process.env.WALLET_PRIVATE_KEY;

      await expect(loadConfig()).rejects.toThrow(`chmod 600 ${keystorePath}`);

      fs.chmodSync(keystorePath, 0o600);
      const config = await loadConfig();
      expect(config.walletPrivateKey).toBe(bs58.encode(keypair.secretKey));
    });
  });

  describe("engine config wallet resolution", () => {
    it("falls back to the keystore when WALLET_PRIVATE_KEY is unset", async () => {
      const keypair = Keypair.generate();
      writeKeystore(keypair);
      delete process.env.WALLET_PRIVATE_KEY;

      const config = await loadConfig();
      expect(config.walletPrivateKey).toBe(bs58.encode(keypair.secretKey));
    });

    it("prefers WALLET_PRIVATE_KEY over the keystore", async () => {
      writeKeystore(Keypair.generate());
      const envKeypair = Keypair.generate();
      const envKey = bs58.encode(envKeypair.secretKey);
      process.env.WALLET_PRIVATE_KEY = envKey;

      const config = await loadConfig();
      expect(config.walletPrivateKey).toBe(envKey);
    });

    it("is empty when neither env nor keystore is present", async () => {
      delete process.env.WALLET_PRIVATE_KEY;
      const config = await loadConfig();
      expect(config.walletPrivateKey).toBe("");
    });
  });
});
