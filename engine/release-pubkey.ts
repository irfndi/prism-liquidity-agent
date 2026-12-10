/**
 * Armored GPG public key used to verify release tarball signatures
 * (`prism update`, cli/update.ts). Empty until the maintainer:
 *
 *   1. Generates a keypair (`gpg --quick-generate-key "Prism Releases <...>"`)
 *   2. Sets the `GPG_PRIVATE_KEY` repo secret (release.yml signing step
 *      activates automatically and publishes `release-pubkey.asc` + `.asc`
 *      signature assets)
 *   3. Pastes the PUBLIC key block below and publishes its fingerprint
 *      out-of-band (release notes) so users can cross-check it
 *
 * While empty, updates proceed on the same-origin SHA-256 only and say so
 * honestly ("signature not checked"). Once a key is embedded here,
 * verification is fail-closed: a missing/invalid signature or a missing
 * `gpg` binary refuses the install.
 */
export const RELEASE_GPG_PUBKEY = "";
