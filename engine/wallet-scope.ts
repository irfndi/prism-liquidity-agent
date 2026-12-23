/**
 * Wallet-scope decision for the harness read model (#578 review).
 *
 * Lives in its own module because it is the one piece of the lazified wallet
 * derivation that must be unit-testable: the SDK load failure it reacts to
 * cannot be produced through `readHarnessReadModel` without mocking a module.
 */

/** Why the wallet address could not be derived, when it could not. */
export type WalletAddressResolution =
  | { readonly kind: "address"; readonly address: string }
  | { readonly kind: "unset" }
  | { readonly kind: "unparseable" }
  | { readonly kind: "sdk-load-failed"; readonly message: string };

/** Wallet scope a read model may report, or the failure that must stop it. */
export type WalletScope =
  | {
      readonly kind: "use";
      readonly walletAddress: string | null;
      readonly walletAddressError: string | null;
    }
  | { readonly kind: "fail"; readonly message: string };

export const SDK_LOAD_FAILED_REASON =
  "@solana/web3.js failed to load, so the configured wallet address cannot be derived";

/**
 * Decide the wallet scope for a read model from the derivation outcome.
 *
 * Fail CLOSED for a live agent when the SDK load failed: the `paper` wallet
 * namespace would otherwise scope candidates, operations, settlements and the
 * safety pause to the wrong account, and `safetyPauseReadFailed: false` would
 * present that wrong-scope emptiness as a clean read. A paper agent may still
 * read its own namespace, but the returned model carries the reason so nothing
 * can mistake it for a deliberate paper run.
 */
export function walletScopeFor(
  resolution: WalletAddressResolution,
  paperTrading: boolean,
): WalletScope {
  if (resolution.kind === "sdk-load-failed") {
    if (!paperTrading) {
      return {
        kind: "fail",
        message: `${resolution.message}; refusing to report a paper-scoped read for a live agent`,
      };
    }
    return { kind: "use", walletAddress: null, walletAddressError: resolution.message };
  }
  return {
    kind: "use",
    walletAddress: resolution.kind === "address" ? resolution.address : null,
    walletAddressError: null,
  };
}
