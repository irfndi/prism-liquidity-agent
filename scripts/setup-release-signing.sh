#!/usr/bin/env bash
# One-time setup for release tarball GPG signing (AX-Q).
#
# Generates a sign-only ed25519 keypair (if none exists for the marker
# identity), then prints the PUBLIC key block to paste into
# engine/release-pubkey.ts plus the exact steps to activate CI signing.
# The private key NEVER leaves this machine except via the explicit
# `gh secret set` step below (which you run yourself after review).
#
# Usage: scripts/setup-release-signing.sh [identity-email]
set -euo pipefail

IDENTITY="${1:-releases@irfndi.github.io}"
NAME="Prism Releases"
MARKER="Prism Releases <${IDENTITY}>"

command -v gpg >/dev/null 2>&1 || { echo "ERROR: gpg not found — install gnupg first" >&2; exit 1; }

if gpg --list-secret-keys "${MARKER}" >/dev/null 2>&1; then
  echo "Existing signing key found for ${MARKER} — reusing (no new key generated)."
else
  echo "Generating sign-only ed25519 keypair for ${MARKER} (no passphrase; protect this key)…"
  gpg --batch --pinentry-mode loopback --passphrase "" \
    --quick-generate-key "${MARKER}" ed25519 sign never
fi

FPR="$(gpg --with-colons --list-keys "${MARKER}" | awk -F: '/^fpr:/{print $10; exit}')"
echo
echo "Key fingerprint : ${FPR}"
echo "Publish this fingerprint out-of-band (release notes) so users can"
echo "cross-check the embedded key."
echo
echo "── Paste into engine/release-pubkey.ts (RELEASE_GPG_PUBKEY) ──"
gpg --armor --export "${MARKER}"
echo "── end public key ──"
echo
echo "Then activate CI signing (private key goes ONLY to the repo secret):"
echo "  gpg --armor --export-secret-keys ${MARKER} | gh secret set GPG_PRIVATE_KEY"
echo "  # commit the pubkey change, bump, tag — release.yml signs automatically"
echo "  # when the secret exists and publishes release-pubkey.asc as an asset."
echo
echo "Verify locally after embedding:"
echo "  prism update --check-only   # (signature path engages on real updates)"
