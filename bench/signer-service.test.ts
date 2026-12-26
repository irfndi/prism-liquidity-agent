import { describe, it, expect } from "vitest";
import { createPublicKey, verify } from "node:crypto";
import * as Effect from "effect/Effect";
import bs58 from "bs58";
import {
  ComputeBudgetProgram,
  Keypair,
  SystemProgram,
  Transaction,
  TransactionMessage,
  VersionedTransaction,
} from "@solana/web3.js";
import {
  LocalKeypairSigner,
  LocalKeypairSignerLive,
  SignerLoadError,
  SignerService,
} from "../engine/signer-service.js";

const RECENT_BLOCKHASH = "11111111111111111111111111111111";

function legacyTransfer(from: Keypair, lamports = 1): Transaction {
  return new Transaction({ feePayer: from.publicKey, recentBlockhash: RECENT_BLOCKHASH }).add(
    SystemProgram.transfer({
      fromPubkey: from.publicKey,
      toPubkey: Keypair.generate().publicKey,
      lamports,
    }),
  );
}

function versionedMessage(from: Keypair): VersionedTransaction {
  const message = new TransactionMessage({
    payerKey: from.publicKey,
    recentBlockhash: RECENT_BLOCKHASH,
    instructions: [ComputeBudgetProgram.setComputeUnitLimit({ units: 200_000 })],
  }).compileToV0Message();
  return new VersionedTransaction(message);
}

function verifyEd25519(publicKey: Uint8Array, message: Uint8Array, signature: Uint8Array): boolean {
  // Ed25519 SubjectPublicKeyInfo DER prefix for a raw 32-byte public key.
  const spki = Buffer.concat([
    Buffer.from("302a300506032b6570032100", "hex"),
    Buffer.from(publicKey),
  ]);
  const key = createPublicKey({ key: spki, format: "der", type: "spki" });
  return verify(null, message, key, signature);
}

describe("LocalKeypairSigner", () => {
  it("loads a base58 secret key and signs a legacy transaction verifiably", async () => {
    const keypair = Keypair.generate();
    const signer = await Effect.runPromise(
      LocalKeypairSigner.fromSecretKeyBase58(bs58.encode(keypair.secretKey)),
    );

    expect(signer.address).toBe(keypair.publicKey.toBase58());
    expect(signer.publicKey.toBase58()).toBe(keypair.publicKey.toBase58());

    const transaction = legacyTransfer(keypair);
    const signed = await Effect.runPromise(signer.signTransaction(transaction));
    expect(signed).toBe(transaction);
    expect(signed.verifySignatures()).toBe(true);
  });

  it("signs a versioned transaction with a verifiable Ed25519 signature", async () => {
    const keypair = Keypair.generate();
    const signer = LocalKeypairSigner.fromKeypair(keypair);
    const transaction = versionedMessage(keypair);

    const signed = await Effect.runPromise(signer.signTransaction(transaction));
    expect(signed).toBe(transaction);
    expect(
      verifyEd25519(
        keypair.publicKey.toBytes(),
        signed.message.serialize(),
        signed.signatures[0] ?? new Uint8Array(),
      ),
    ).toBe(true);
  });

  it("signs every transaction in order via signAllTransactions", async () => {
    const keypair = Keypair.generate();
    const signer = LocalKeypairSigner.fromKeypair(keypair);
    const legacy = legacyTransfer(keypair);
    const versioned = versionedMessage(keypair);

    const signed = await Effect.runPromise(signer.signAllTransactions([legacy, versioned]));
    expect(signed).toHaveLength(2);
    const signedLegacy = signed[0];
    const signedVersioned = signed[1];
    if (
      !(signedLegacy instanceof Transaction) ||
      !(signedVersioned instanceof VersionedTransaction)
    ) {
      throw new Error("expected signed transactions to retain their original types");
    }
    expect(signedLegacy.verifySignatures()).toBe(true);
    expect(
      verifyEd25519(
        keypair.publicKey.toBytes(),
        signedVersioned.message.serialize(),
        signedVersioned.signatures[0] ?? new Uint8Array(),
      ),
    ).toBe(true);
  });

  it("fails closed with a typed error when the secret key cannot be decoded", async () => {
    let caught: Error | null = null;
    try {
      await Effect.runPromise(LocalKeypairSigner.fromSecretKeyBase58("not-a-valid-secret-key"));
    } catch (cause) {
      caught = cause instanceof Error ? cause : new Error(String(cause));
    }
    if (!(caught instanceof SignerLoadError)) {
      throw new Error("expected SignerLoadError for an undecodable secret key");
    }
    expect(caught.kind).toBe("invalid-secret-key");
  });

  it("provides a signer through the SignerService Effect layer", async () => {
    const keypair = Keypair.generate();
    const address = await Effect.runPromise(
      Effect.gen(function* () {
        const signer = yield* SignerService;
        const transaction = legacyTransfer(keypair);
        yield* signer.signTransaction(transaction);
        expect(transaction.verifySignatures()).toBe(true);
        return signer.address;
      }).pipe(Effect.provide(LocalKeypairSignerLive(bs58.encode(keypair.secretKey)))),
    );
    expect(address).toBe(keypair.publicKey.toBase58());
  });
});
