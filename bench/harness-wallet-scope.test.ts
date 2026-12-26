/**
 * Wallet-address resolution in the harness read model (#578 review).
 *
 * The lazified `@solana/web3.js` import introduced a shape this file pins: an
 * SDK LOAD FAILURE must never be reported as "no wallet, therefore paper". The
 * site is not cosmetic — the derived address scopes the candidates, execution
 * operations, settlement jobs and safety-pause reads, and a wrong-scope read
 * comes back `ok` with `safetyPauseReadFailed: false`, i.e. indistinguishable
 * from a clean paper run.
 *
 * Three bugs these tests catch, in order:
 *   1. a live agent's read model is emitted with the `paper` wallet scope when
 *      the SDK failed to load (silent live -> simulated downgrade);
 *   2. the reason for that fallback is dropped, so nothing downstream can tell
 *      an unset wallet from an unloadable SDK;
 *   3. the healthy path stops deriving the configured wallet's real address.
 */
import { describe, it, expect } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import * as Effect from "effect/Effect";
import * as ManagedRuntime from "effect/ManagedRuntime";
import bs58 from "bs58";
import { Keypair } from "@solana/web3.js";
import { DbLive } from "../engine/db-service.js";
import { DbService } from "../engine/services.js";
import { defaultAppConfig } from "./helpers.js";
import { readHarnessReadModel } from "../engine/harness-read-model.js";
import { walletScopeFor } from "../engine/wallet-scope.js";

const LOAD_FAILURE = {
  kind: "sdk-load-failed" as const,
  message:
    "@solana/web3.js failed to load, so the configured wallet address cannot be derived: boom",
};

describe("walletScopeFor", () => {
  it("fails a LIVE agent when the SDK failed to load instead of reporting paper", () => {
    expect(walletScopeFor(LOAD_FAILURE, false)).toEqual({
      kind: "fail",
      message: `${LOAD_FAILURE.message}; refusing to report a paper-scoped read for a live agent`,
    });
  });

  it("lets a paper agent proceed but keeps the reason on the model", () => {
    expect(walletScopeFor(LOAD_FAILURE, true)).toEqual({
      kind: "use",
      walletAddress: null,
      walletAddressError: LOAD_FAILURE.message,
    });
  });

  it("fails a LIVE agent on an undecodable configured key instead of reading paper", () => {
    // Same wording the effective-key check already reports, minus its period.
    const UNDECODABLE_KEY_REASON =
      "WALLET_PRIVATE_KEY is set but could not be decoded as a base58 private key";
    expect(walletScopeFor({ kind: "unparseable" }, false)).toEqual({
      kind: "fail",
      message: `${UNDECODABLE_KEY_REASON}; refusing to report a paper-scoped read for a live agent`,
    });
    expect(walletScopeFor({ kind: "unparseable" }, true)).toEqual({
      kind: "use",
      walletAddress: null,
      walletAddressError: UNDECODABLE_KEY_REASON,
    });
  });

  it("reports no error for an unset wallet or a derived address", () => {
    expect(walletScopeFor({ kind: "unset" }, false)).toEqual({
      kind: "use",
      walletAddress: null,
      walletAddressError: null,
    });
    expect(
      walletScopeFor(
        { kind: "address", address: "So11111111111111111111111111111111111111112" },
        false,
      ),
    ).toEqual({
      kind: "use",
      walletAddress: "So11111111111111111111111111111111111111112",
      walletAddressError: null,
    });
  });
});

describe("readHarnessReadModel wallet derivation", () => {
  it("derives the configured wallet's address and reports no derivation error", async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "prism-wallet-derive-"));
    const dbPath = path.join(home, "prism.db");
    const runtime = ManagedRuntime.make(DbLive(dbPath));
    try {
      const db = await runtime.runPromise(
        Effect.gen(function* () {
          return yield* DbService;
        }),
      );
      const keypair = Keypair.generate();
      const config = defaultAppConfig({
        agentInstanceId: "primary",
        paperTrading: true,
        walletPrivateKey: bs58.encode(keypair.secretKey),
      });
      const model = await Effect.runPromise(
        readHarnessReadModel({ db, config, dbPath, now: Date.now() }),
      );
      expect(model.walletAddressError).toBeNull();
      expect(model.autonomous.walletAddress).toBe(keypair.publicKey.toBase58());
    } finally {
      await runtime.dispose();
      fs.rmSync(home, { recursive: true, force: true });
    }
  });
});
