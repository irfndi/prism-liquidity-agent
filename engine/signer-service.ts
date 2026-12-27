import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import bs58 from "bs58";
import type { Keypair, PublicKey, VersionedTransaction } from "@solana/web3.js";
import {
  PolicyGuardedSigner,
  SignerPolicyViolationError,
  type SignableTransaction,
  type Signer,
  type SignerPolicyOptions,
} from "./signer-policy.js";

/**
 * Pluggable transaction-signing boundary (issue #551, M0).
 *
 * Adapter code should depend on this contract instead of holding a raw
 * `@solana/web3.js` `Keypair`. The local keypair implementation below is the
 * only signer wired today; delegated policy signers (Turnkey/Privy/Squads)
 * and hardware signers land later behind the same interface.
 */

export type { SignableTransaction, Signer } from "./signer-policy.js";

export class SignerService extends Context.Service<SignerService, Signer>()("SignerService") {}

export type SignerLoadFailureKind = "sdk-load-failed" | "invalid-secret-key";

export class SignerLoadError extends Error {
  readonly kind: SignerLoadFailureKind;

  constructor(kind: SignerLoadFailureKind, message: string) {
    super(message);
    this.name = "SignerLoadError";
    this.kind = kind;
  }
}

function toError(cause: unknown): Error {
  if (cause instanceof SignerPolicyViolationError) return cause;
  return cause instanceof Error ? cause : new Error(String(cause));
}

function isVersionedTransaction(
  transaction: SignableTransaction,
): transaction is VersionedTransaction {
  return "version" in transaction;
}

function signTransactionWithKeypair(keypair: Keypair, transaction: SignableTransaction): void {
  if (isVersionedTransaction(transaction)) {
    transaction.sign([keypair]);
  } else {
    // `Transaction.sign` REPLACES the signature array with the supplied
    // signers, discarding co-signatures an SDK builder requires (e.g. the
    // ephemeral position-NFT mint keypair a DLMM Pro open transaction must
    // carry). `partialSign` merges the wallet signature into the existing set,
    // so the policy guard can sign without destroying other required signers.
    transaction.partialSign(keypair);
  }
}

/**
 * Local keystore signer backed by a `@solana/web3.js` `Keypair`.
 *
 * `@solana/web3.js` is loaded lazily in `fromSecretKeyBase58`, keeping this
 * module off the cold-start SDK graph (issue #578).
 */
export class LocalKeypairSigner implements Signer {
  readonly address: string;
  readonly publicKey: PublicKey;
  private readonly keypair: Keypair;

  private constructor(keypair: Keypair) {
    this.keypair = keypair;
    this.publicKey = keypair.publicKey;
    this.address = keypair.publicKey.toBase58();
  }

  static fromKeypair(keypair: Keypair): LocalKeypairSigner {
    return new LocalKeypairSigner(keypair);
  }

  static fromSecretKeyBase58(
    secretKeyBase58: string,
  ): Effect.Effect<LocalKeypairSigner, SignerLoadError> {
    return Effect.gen(function* () {
      const sdk = yield* Effect.tryPromise({
        try: () => import("@solana/web3.js"),
        catch: (cause) => new SignerLoadError("sdk-load-failed", toError(cause).message),
      });
      return yield* Effect.try({
        try: () =>
          LocalKeypairSigner.fromKeypair(sdk.Keypair.fromSecretKey(bs58.decode(secretKeyBase58))),
        catch: (cause) => new SignerLoadError("invalid-secret-key", toError(cause).message),
      });
    });
  }

  readonly signTransaction = <T extends SignableTransaction>(
    transaction: T,
  ): Effect.Effect<T, Error> =>
    Effect.try({
      try: () => {
        signTransactionWithKeypair(this.keypair, transaction);
        return transaction;
      },
      catch: toError,
    });

  readonly signAllTransactions = <T extends SignableTransaction>(
    transactions: ReadonlyArray<T>,
  ): Effect.Effect<ReadonlyArray<T>, Error> =>
    Effect.forEach(transactions, (transaction) => this.signTransaction(transaction), {
      concurrency: 1,
    });
}

export function LocalKeypairSignerLive(
  secretKeyBase58: string,
  policy: SignerPolicyOptions = {},
): Layer.Layer<SignerService, SignerLoadError, never> {
  return Layer.effect(
    SignerService,
    LocalKeypairSigner.fromSecretKeyBase58(secretKeyBase58).pipe(
      Effect.map((signer) => new PolicyGuardedSigner(signer, policy)),
    ),
  );
}
