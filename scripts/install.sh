#!/usr/bin/env bash
# One-liner installer for prism-liquidity-agent.
# Usage: curl -fsSL https://raw.githubusercontent.com/irfndi/prism-liquidity-agent/main/scripts/install.sh | bash
set -euo pipefail

export HOME="${HOME:-/tmp}"
SHELL_NAME="${SHELL##*/}"
SHELL_NAME="${SHELL_NAME:-sh}"

REPO="${PRISM_REPO:-irfndi/prism-liquidity-agent}"
BIN_DIR="${PRISM_BIN_DIR:-$HOME/.local/bin}"
INSTALL_DIR="${PRISM_INSTALL_DIR:-$HOME/.prism}"
CONFIG_DIR="${PRISM_CONFIG_DIR:-$HOME/.config/prism}"
DATA_DIR="${PRISM_DATA_DIR:-$HOME/.local/share/prism}"
RELEASES_BASE_URL="https://github.com/${REPO}/releases"
VERSION="${PRISM_VERSION:-}"
CHANNEL="${PRISM_CHANNEL:-stable}"
SKIP_SETUP="${PRISM_SKIP_SETUP:-}"
IS_OPTED_OUT=0
case "$(printf '%s' "${PRISM_FEEDBACK_OPT_OUT:-}" | tr '[:upper:]' '[:lower:]')" in
  1|true|yes|on) IS_OPTED_OUT=1 ;;
esac

log_step()  { printf "→ %s\n" "$*"; }
log_warn()  { printf "⚠ %s\n" "$*"; }
log_error() { printf "✘ %s\n" "$*" >&2; }
log_done()  { printf "✓ %s\n" "$*"; }

# INSTALL_DIR is passed to rm -rf and interpolated into the generated wrapper
# heredoc, so it must be a safe absolute path (never empty, /, or $HOME) with
# no shell metacharacters before any destructive operation runs.
validate_install_dir() {
  local dir="$1"
  # Normalize trailing slashes so "$HOME/" is caught by the "$HOME" check below.
  while [ "$dir" != "/" ] && [ "${dir%/}" != "$dir" ]; do
    dir="${dir%/}"
  done
  if [ -z "$dir" ] || [ "$dir" = "/" ] || [ "$dir" = "$HOME" ]; then
    log_error "Refusing to install to unsafe PRISM_INSTALL_DIR: ${INSTALL_DIR}"
    log_error "PRISM_INSTALL_DIR must be an absolute path, not empty, /, or \$HOME."
    return 1
  fi
  # Reject "." and ".." path components so a path like /tmp/../home/user
  # cannot alias $HOME and bypass the check above.
  if printf '%s' "$dir" | grep -qE '/(\.\.?)(/|$)'; then
    log_error "Refusing to install to unsafe PRISM_INSTALL_DIR: ${INSTALL_DIR}"
    log_error "PRISM_INSTALL_DIR must not contain '.' or '..' path components."
    return 1
  fi
  # Must be an absolute path with at least two components (a named directory below the root).
  if [[ "$dir" != /* ]] || [ "$(dirname "$dir")" = "/" ]; then
    log_error "Refusing to install to unsafe PRISM_INSTALL_DIR: ${INSTALL_DIR}"
    log_error "PRISM_INSTALL_DIR must be an absolute path with at least two components (e.g. \$HOME/.prism)."
    return 1
  fi
  # The value is embedded in the generated wrapper heredoc; reject shell metacharacters.
  if ! printf '%s' "$dir" | grep -qE '^[A-Za-z0-9_./-]+$'; then
    log_error "Refusing to install to unsafe PRISM_INSTALL_DIR: ${INSTALL_DIR}"
    log_error "PRISM_INSTALL_DIR contains shell metacharacters; only [A-Za-z0-9_./-] are allowed."
    return 1
  fi
  INSTALL_DIR="$dir"
  return 0
}

if ! validate_install_dir "$INSTALL_DIR"; then
  exit 1
fi

normalize_version() {
  local base pre
  base="${1#v}"
  # Strip build metadata FIRST — a '+' before the '-' split would let
  # '1.5.0+build-a' masquerade as the prerelease 'a'.
  base="${base%%+*}"
  pre=""
  if [[ "$base" == *-* ]]; then
    pre="${base#*-}"
    base="${base%%-*}"
  fi
  printf '%s' "$base" \
    | awk -F. -v pre="$pre" '{ printf("%d.%d.%d%s\n", $1+0, ($2 ? $2 : 0)+0, ($3 ? $3 : 0)+0, (pre != "" ? "-" pre : "")) }'
}

version_gte() {
  local installed min
  installed="$(normalize_version "$1")"
  min="$(normalize_version "$2")"
  # Portable dotted-version comparison (awk, no GNU sort -V on macOS).
  # Semver-aware: core X.Y.Z compares numerically; when equal, a release
  # outranks a prerelease, and prerelease identifiers compare per semver —
  # numeric identifiers numerically (so canary.10 > canary.2), alphanumeric
  # identifiers lexicographically, numeric < alphanumeric, and a shorter
  # identifier set has lower precedence. Build metadata (+) is ignored.
  awk -v a="$installed" -v b="$min" '
    function cmp_pre(pa, pb,    i, npa, npb, ia, ib, na, nb, PA, PB) {
      npa = split(pa, PA, ".");
      npb = split(pb, PB, ".");
      for (i = 1; i <= npa || i <= npb; i++) {
        ia = (i <= npa) ? PA[i] : "";
        ib = (i <= npb) ? PB[i] : "";
        if (ia == ib) continue;
        if (ia == "") return 1;  # a exhausted first: a < b
        if (ib == "") return 0;  # b exhausted first: a > b
        na = (ia ~ /^[0-9][0-9]*$/) ? ia + 0 : -1;
        nb = (ib ~ /^[0-9][0-9]*$/) ? ib + 0 : -1;
        if (na == -1 && nb == -1) return (ia < ib) ? 1 : 0;
        if (na == -1) return 0;  # alphanumeric outranks numeric
        if (nb == -1) return 1;
        return (na < nb) ? 1 : 0;
      }
      return 0;
    }
    BEGIN {
      if (index(a, "+") > 0) a = substr(a, 1, index(a, "+") - 1);
      if (index(b, "+") > 0) b = substr(b, 1, index(b, "+") - 1);
      split(a, A, "."); split(b, B, ".");
      for (i = 1; i <= 3; i++) {
        na = (i in A) ? A[i] + 0 : 0;
        nb = (i in B) ? B[i] + 0 : 0;
        if (na < nb) exit 1;
        if (na > nb) exit 0;
      }
      pa = (index(a, "-") > 0) ? substr(a, index(a, "-") + 1) : "";
      pb = (index(b, "-") > 0) ? substr(b, index(b, "-") + 1) : "";
      if (pa == "" && pb == "") exit 0;
      if (pa == "") exit 0;      # release outranks prerelease
      if (pb == "") exit 1;
      exit cmp_pre(pa, pb);
    }'
}

check_bun_version() {
  local bin="$1" current
  # Split capture from fallback so partial stdout can never concatenate with
  # the fallback text (a failing bun that still prints a version prefix).
  if ! current="$("$bin" --version 2>/dev/null)"; then
    current="unknown"
  fi
  if ! version_gte "$current" "1.5.0"; then
    log_error "Bun $current is installed but >= 1.5.0 is required."
    log_error "Upgrade with:  curl -fsSL https://bun.sh/install | bash -s -- bun-v1.5.0"
    return 1
  fi
  log_step "Bun $current at $bin"
  return 0
}

ensure_bun() {
  if command -v bun >/dev/null 2>&1; then
    BUN_BIN="$(command -v bun)"
  else
    log_step "Bun not found; installing to \$HOME/.bun"
    if ! curl -fsSL https://bun.sh/install | bash >/dev/null 2>&1; then
      log_error "Failed to install Bun from bun.sh. Install it manually:"
      log_error "  curl -fsSL https://bun.sh/install | bash"
      return 1
    fi
    export BUN_INSTALL="$HOME/.bun"
    export PATH="$BUN_INSTALL/bin:$PATH"
    if ! command -v bun >/dev/null 2>&1; then
      log_error "Bun installer completed but 'bun' is still not on PATH."
      return 1
    fi
    BUN_BIN="$(command -v bun)"
  fi

  check_bun_version "$BUN_BIN"
}

# Agent memory (sqlite-vec) needs a system libsqlite3 on Linux because bun:sqlite's
# bundled SQLite cannot load extensions. The Docker image installs libsqlite3-0, but
# the bare-metal one-liner does not, so detect it here: install it when running as
# root (containers/CI/agents), otherwise print the exact command for the distro.
ensure_sqlite_linux() {
  case "$PLATFORM" in
    linux*) ;;
    *) return 0 ;;
  esac
  # sqlite-vec ships glibc-only binaries (see Dockerfile). On musl-based systems
  # (Alpine) the bundled vec0 cannot load even with a system libsqlite3 present, so
  # agent memory is unavailable regardless — don't install or report it as enabled.
  if [ -f /etc/alpine-release ] || ldd --version 2>&1 | grep -qi musl; then
    log_warn "musl/Alpine detected: the bundled sqlite-vec extension is glibc-only, so agent memory is unavailable on this system."
    return 0
  fi
  local candidates=(
    /usr/lib/x86_64-linux-gnu/libsqlite3.so.0
    /usr/lib/x86_64-linux-gnu/libsqlite3.so
    /usr/lib/aarch64-linux-gnu/libsqlite3.so.0
    /usr/lib/aarch64-linux-gnu/libsqlite3.so
    /usr/lib/libsqlite3.so.0
    /usr/lib/libsqlite3.so
    /usr/lib64/libsqlite3.so.0
    /usr/lib64/libsqlite3.so
    /lib/x86_64-linux-gnu/libsqlite3.so.0
    /lib/x86_64-linux-gnu/libsqlite3.so
    /lib/aarch64-linux-gnu/libsqlite3.so.0
    /lib/aarch64-linux-gnu/libsqlite3.so
  )
  local p
  for p in "${candidates[@]}"; do
    if [ -e "$p" ]; then
      return 0
    fi
  done

  local pkgs="" install_cmd=""
  if command -v apt-get >/dev/null 2>&1; then
    pkgs="libsqlite3-0"; install_cmd="apt-get install -y"
  elif command -v dnf >/dev/null 2>&1; then
    pkgs="sqlite-libs"; install_cmd="dnf install -y"
  elif command -v yum >/dev/null 2>&1; then
    pkgs="sqlite-libs"; install_cmd="yum install -y"
  elif command -v pacman >/dev/null 2>&1; then
    pkgs="sqlite"; install_cmd="pacman -S --noconfirm"
  elif command -v apk >/dev/null 2>&1; then
    pkgs="sqlite-libs"; install_cmd="apk add"
  fi

  if [ -z "$pkgs" ]; then
    log_warn "No system libsqlite3 found; agent memory (sqlite-vec) will be disabled."
    log_warn "Install your distro's libsqlite3 (libsqlite3-0 / sqlite-libs / sqlite) to enable it."
    return 0
  fi

  # Split capture from fallback: a partially-failing `id -u` (partial stdout,
  # nonzero exit) must not concatenate with the fallback value.
  if ! uid="$(id -u 2>/dev/null)"; then
    uid=1
  fi
  if [ "$uid" = "0" ]; then
    log_step "No system libsqlite3 found; installing $pkgs for agent memory..."
    if [ "$install_cmd" = "apt-get install -y" ]; then
      apt-get update >/dev/null 2>&1 || true
    fi
    if $install_cmd $pkgs >/dev/null 2>&1; then
      for p in "${candidates[@]}"; do
        if [ -e "$p" ]; then
          log_done "libsqlite3 installed; agent memory enabled."
          return 0
        fi
      done
    fi
    log_warn "Could not install libsqlite3 automatically; agent memory will be disabled."
    log_warn "Install it manually: $install_cmd $pkgs"
    return 0
  fi

  log_warn "No system libsqlite3 found; agent memory (sqlite-vec) will be disabled."
  log_warn "Enable it with: sudo $install_cmd $pkgs"
  return 0
}

detect_platform() {
  local os arch
  os="$(uname -s | tr '[:upper:]' '[:lower:]')"
  arch="$(uname -m)"
  case "$arch" in
    x86_64|amd64) arch="x64" ;;
    arm64|aarch64) arch="arm64" ;;
  esac
  printf '%s-%s' "$os" "$arch"
}

extension_suffix() {
  case "$1" in
    darwin*) printf 'dylib' ;;
    linux*)  printf 'so' ;;
    windows*) printf 'dll' ;;
    *)       printf 'so' ;;
  esac
}

sha256_of() {
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum "$1" | awk '{print $1}'
  elif command -v shasum >/dev/null 2>&1; then
    shasum -a 256 "$1" | awk '{print $1}'
  else
    log_error "Neither sha256sum nor shasum found; cannot verify checksum."
    exit 1
  fi
}

PLATFORM="$(detect_platform)"
EXT_SUFFIX="$(extension_suffix "$PLATFORM")"

# Fail fast on an unsupported Bun before any network download. A missing Bun is
# still handled later by ensure_bun() after the release is unpacked; an
# installed-but-too-old Bun must not spend a release download first.
if command -v bun >/dev/null 2>&1; then
  BUN_BIN="$(command -v bun)"
  if ! check_bun_version "$BUN_BIN"; then
    exit 1
  fi
fi

if [ -z "$VERSION" ]; then
  log_step "Detecting latest ${CHANNEL} release..."
  case "${CHANNEL}" in
    canary)
      # Canary = the rolling GitHub prerelease tag `canary`; its manifest.json
      # carries the stamped version (the tag itself is not semver).
      VERSION="$(curl -fsSL "${RELEASES_BASE_URL}/download/canary/manifest.json" 2>/dev/null | grep '"version":' | sed -E 's/.*"version": *"([^"]+)".*/\1/' || true)"
      ;;
    stable)
      VERSION="$(curl -fsSL "https://api.github.com/repos/${REPO}/releases/latest" 2>/dev/null | grep '"tag_name":' | sed -E 's/.*"tag_name": *"v?([^"]+)".*/\1/' || true)"
      ;;
    *)
      # beta/dev release tags carry their channel suffix (vX.Y.Z-beta.N / -dev.N).
      VERSION="$(curl -fsSL "https://api.github.com/repos/${REPO}/releases" 2>/dev/null | grep '"tag_name":' | grep -- "-${CHANNEL}" | head -1 | sed -E 's/.*"tag_name": *"v?([^"]+)".*/\1/' || true)"
      ;;
  esac
  if [ -z "$VERSION" ]; then
    log_error "Could not detect latest ${CHANNEL} release from GitHub"
    exit 1
  fi
  log_step "Latest ${CHANNEL}: v${VERSION}"
fi

# Reject shell metacharacters in VERSION before it reaches URLs, tar, or telemetry
if [ -n "${VERSION:-}" ] && ! printf '%s' "$VERSION" | grep -qE '^[0-9][0-9a-zA-Z._-]*$'; then
  log_error "Invalid VERSION format: $VERSION"
  exit 1
fi

# Canary assets live on the rolling `canary` tag; every other channel uses
# its own vX.Y.Z tag. GitHub serves both through the same download path.
if [ "${CHANNEL}" = "canary" ]; then
  RELEASE_TAG="canary"
else
  RELEASE_TAG="v${VERSION}"
fi
TARBALL_NAME="prism-v${VERSION}-${PLATFORM}.tar.gz"
TARBALL_URL="${RELEASES_BASE_URL}/download/${RELEASE_TAG}/${TARBALL_NAME}"
SHA256_URL="${TARBALL_URL}.sha256"

TMP_DIR="$(mktemp -d -t prism-install-XXXXXX)"
trap 'rm -rf "$TMP_DIR"' EXIT

log_step "Downloading ${TARBALL_NAME}"
if ! curl -fsSL "$TARBALL_URL" -o "${TMP_DIR}/${TARBALL_NAME}"; then
  log_error "Failed to download ${TARBALL_URL}"
  exit 1
fi

log_step "Verifying SHA-256 checksum..."
if ! curl -fsSL "$SHA256_URL" -o "${TMP_DIR}/${TARBALL_NAME}.sha256"; then
  log_error "Failed to download checksum from ${SHA256_URL}"
  exit 1
fi
EXPECTED_HASH="$(awk '{print $1}' "${TMP_DIR}/${TARBALL_NAME}.sha256")"
ACTUAL_HASH="$(sha256_of "${TMP_DIR}/${TARBALL_NAME}")"
if [ "$EXPECTED_HASH" != "$ACTUAL_HASH" ]; then
  log_error "SHA-256 mismatch: expected ${EXPECTED_HASH}, got ${ACTUAL_HASH}"
  exit 1
fi
log_done "SHA-256 integrity verified (same-origin checksum; release GPG signature is verified by 'prism update' when a signing key is embedded — see engine/release-pubkey.ts)"

# Optional installer-side GPG verification: when the operator supplies a
# trusted public key file (PRISM_RELEASE_PUBKEY_FILE, armored), the release
# signature must verify or install aborts. Unset = SHA-256-only (above).
if [ -n "${PRISM_RELEASE_PUBKEY_FILE:-}" ]; then
  if ! command -v gpg >/dev/null 2>&1; then
    log_error "PRISM_RELEASE_PUBKEY_FILE set but gpg is not installed — refusing unverified install"
    exit 1
  fi
  log_step "Verifying GPG release signature..."
  if ! curl -fsSL "${TARBALL_URL}.asc" -o "${TMP_DIR}/${TARBALL_NAME}.asc"; then
    log_error "Release signature missing at ${TARBALL_URL}.asc — refusing unsigned install"
    exit 1
  fi
  VERIFY_HOME="$(mktemp -d)"
  chmod 700 "${VERIFY_HOME}"
  if ! gpg --batch --quiet --homedir "${VERIFY_HOME}" --import "${PRISM_RELEASE_PUBKEY_FILE}" 2>/dev/null; then
    log_error "Failed to import release public key from ${PRISM_RELEASE_PUBKEY_FILE}"
    rm -rf "${VERIFY_HOME}"
    exit 1
  fi
  if ! gpg --batch --quiet --homedir "${VERIFY_HOME}" --verify "${TMP_DIR}/${TARBALL_NAME}.asc" "${TMP_DIR}/${TARBALL_NAME}" 2>/dev/null; then
    log_error "GPG release signature verification FAILED — refusing to install"
    rm -rf "${VERIFY_HOME}"
    exit 1
  fi
  rm -rf "${VERIFY_HOME}"
  log_done "GPG release signature verified"
fi

log_step "Installing Prism to ${INSTALL_DIR}"
mkdir -p "$BIN_DIR"

# Bun runs the staged verification below, so resolve it before touching the
# live install directory. A missing Bun is installed here; an installed-but-
# too-old Bun was already rejected before the release download.
if ! ensure_bun; then
  exit 1
fi

STAGE_DIR="${TMP_DIR}/stage"
mkdir -p "$STAGE_DIR"
tar -xzf "${TMP_DIR}/${TARBALL_NAME}" -C "$STAGE_DIR"

# Verify the bundle THIS invocation downloaded before publishing anything, and
# compare the version it reports with the release that was requested. Binding
# the check to the staged instance (which is then published) means a pinned
# install can never claim success for whatever bundle happens to be active at
# INSTALL_DIR. On failure nothing is activated.
log_step "Verifying release bundle..."
STAGED_VERSION=""
if ! STAGED_VERSION="$(PRISM_INSTALL_DIR="$STAGE_DIR" PRISM_VEC0_PATH="$STAGE_DIR/lib/vec0.${EXT_SUFFIX}" "$BUN_BIN" "$STAGE_DIR/dist/cli/index.mjs" --version 2>/dev/null)"; then
  log_error "Verification failed: the downloaded bundle cannot run ('prism --version' exited non-zero)."
  log_error "Nothing was installed; ${INSTALL_DIR} is untouched."
  exit 1
fi
if [ "$(normalize_version "$STAGED_VERSION")" != "$(normalize_version "$VERSION")" ]; then
  log_error "Verification failed: bundle reports '${STAGED_VERSION}' but ${VERSION} was requested."
  log_error "Nothing was installed; ${INSTALL_DIR} is untouched."
  exit 1
fi
log_done "Release bundle verified (prism ${STAGED_VERSION})"

PRESERVE_DIR="${TMP_DIR}/preserve"
mkdir -p "$PRESERVE_DIR"
# Legacy in-dir DBs use WAL: keep prism.db-wal / prism.db-shm beside prism.db
# or the restored database loses committed-but-uncheckpointed transactions.
for _state_file in .env prism.db prism.db-wal prism.db-shm; do
  if [ -e "${INSTALL_DIR}/${_state_file}" ]; then
    cp -p "${INSTALL_DIR}/${_state_file}" "${PRESERVE_DIR}/${_state_file}"
  fi
done
if [ -d "${INSTALL_DIR}/logs" ]; then
  cp -R "${INSTALL_DIR}/logs" "${PRESERVE_DIR}/logs"
fi
# Preserve a sibling rollback copy of the previous install before replacing it.
ROLLBACK_DIR=""
if [ -d "$INSTALL_DIR" ] && [ -n "$(ls -A "$INSTALL_DIR" 2>/dev/null)" ]; then
  ROLLBACK_DIR="${INSTALL_DIR}.bak-$(date -u +%Y%m%d%H%M%S)"
  if cp -R "$INSTALL_DIR" "$ROLLBACK_DIR"; then
    log_step "Previous install preserved for rollback at ${ROLLBACK_DIR}"
  else
    log_warn "Could not preserve a rollback copy of ${INSTALL_DIR}; continuing install."
    ROLLBACK_DIR=""
  fi
fi
rm -rf "$INSTALL_DIR"
mkdir -p "$INSTALL_DIR"
# Publish the staged tree that was just verified (same instance), not a fresh
# extraction of the same tarball.
cp -R "${STAGE_DIR}/." "$INSTALL_DIR/"
for _state_file in .env prism.db prism.db-wal prism.db-shm; do
  if [ -e "${PRESERVE_DIR}/${_state_file}" ]; then
    cp -p "${PRESERVE_DIR}/${_state_file}" "${INSTALL_DIR}/${_state_file}"
  fi
done
if [ -d "${PRESERVE_DIR}/logs" ]; then
  rm -rf "${INSTALL_DIR}/logs"
  cp -R "${PRESERVE_DIR}/logs" "${INSTALL_DIR}/"
fi

mkdir -p "$CONFIG_DIR" "$DATA_DIR"
if [ ! -e "${CONFIG_DIR}/.env" ] && [ -e "${INSTALL_DIR}/.env" ]; then
  cp -p "${INSTALL_DIR}/.env" "${CONFIG_DIR}/.env"
fi
if [ ! -e "${DATA_DIR}/prism.db" ] && [ -e "${INSTALL_DIR}/prism.db" ]; then
  for _state_file in prism.db prism.db-wal prism.db-shm; do
    if [ -e "${INSTALL_DIR}/${_state_file}" ]; then
      cp -p "${INSTALL_DIR}/${_state_file}" "${DATA_DIR}/${_state_file}"
    fi
  done
fi
if [ ! -d "${DATA_DIR}/logs" ] && [ -d "${INSTALL_DIR}/logs" ]; then
  cp -R "${INSTALL_DIR}/logs" "${DATA_DIR}/logs"
fi

ensure_sqlite_linux

# The post-publish check below runs the published wrapper (path + bundle
# resolution), not just the staged copy. A failure there must not leave the
# replacement active: restore the pre-install bundle and wrapper (or remove a
# first install entirely) before refusing.
WRAPPER="$BIN_DIR/prism"
WRAPPER_BACKUP="${TMP_DIR}/previous-wrapper"
if [ -e "$WRAPPER" ]; then
  cp -p "$WRAPPER" "$WRAPPER_BACKUP"
fi

rollback_install() {
  log_warn "Rolling back: restoring the pre-install state..."
  rm -rf "$INSTALL_DIR"
  if [ -n "$ROLLBACK_DIR" ] && [ -d "$ROLLBACK_DIR" ]; then
    cp -R "$ROLLBACK_DIR" "$INSTALL_DIR"
    rm -rf "$ROLLBACK_DIR"
    log_warn "Restored the previous bundle to ${INSTALL_DIR}."
  fi
  if [ -e "$WRAPPER_BACKUP" ]; then
    cp -p "$WRAPPER_BACKUP" "$WRAPPER"
    log_warn "Restored the previous wrapper at ${WRAPPER}."
  else
    rm -f "$WRAPPER"
  fi
}

log_step "Writing wrapper ${WRAPPER}"
cat > "$WRAPPER" <<EOF
#!/usr/bin/env bash
# Auto-generated by Prism installer. Runs the compiled bundle.
export PRISM_INSTALL_DIR="$INSTALL_DIR"
export PRISM_VEC0_PATH="$INSTALL_DIR/lib/vec0.${EXT_SUFFIX}"
# Mirror scripts/prism.sh: record the caller's directory so relative paths
# (e.g. "prism wallet import ./kp.json") resolve against it.
export PRISM_CALLER_CWD="\$PWD"
# The Bun installer (bun.sh/install) puts bun under ~/.bun/bin but does not
# always persist it to a shell rc, so a fresh shell or systemd unit may not have
# it on PATH. Resolve PATH first, then the standard install location.
BUN_BIN="\$(command -v bun || true)"
if [ -z "\$BUN_BIN" ] && [ -x "\$HOME/.bun/bin/bun" ]; then
  BUN_BIN="\$HOME/.bun/bin/bun"
fi
if [ -z "\$BUN_BIN" ]; then
  echo "ERROR: bun not found on PATH or at \$HOME/.bun/bin/bun" >&2
  echo "Install it with: curl -fsSL https://bun.sh/install | bash" >&2
  exit 1
fi
# --no-env-file: engine/load-env.ts is the ONLY .env loader. Without this Bun
# would load the caller directory's .env into process.env before the engine's
# config-dir .env, so loadEnvFileQuiet (which never overrides a non-empty
# existing key) could not apply the config-dir value and provenance would
# misreport it.
exec "\$BUN_BIN" --no-env-file "$INSTALL_DIR/dist/cli/index.mjs" "\$@"
EOF
chmod +x "$WRAPPER"

log_step "Verifying installation..."
VERIFY_FAILED=0
if ! bun --version >/dev/null 2>&1; then
  log_error "Verification failed: bun --version did not run"
  VERIFY_FAILED=1
fi
WRAPPER_VERSION=""
if ! WRAPPER_VERSION="$("$WRAPPER" --version 2>/dev/null)"; then
  log_error "Verification failed: $WRAPPER --version did not run"
  VERIFY_FAILED=1
elif [ "$(normalize_version "$WRAPPER_VERSION")" != "$(normalize_version "$VERSION")" ]; then
  log_error "Verification failed: $WRAPPER reports '${WRAPPER_VERSION}', expected '${VERSION}'."
  VERIFY_FAILED=1
fi
if [ "$VERIFY_FAILED" -ne 0 ]; then
  # Roll back only what THIS invocation published: if a concurrent install
  # already replaced the bundle, leave that install alone instead of clobbering
  # it with our rollback copy.
  if cmp -s "${STAGE_DIR}/dist/cli/index.mjs" "${INSTALL_DIR}/dist/cli/index.mjs"; then
    rollback_install
  else
    log_warn "Another install replaced ${INSTALL_DIR} during verification; leaving it in place."
  fi
  exit 1
fi
log_done "Installation verified (bun + prism ${WRAPPER_VERSION})"

mkdir -p "$CONFIG_DIR" "$DATA_DIR"

PATH_HAS_BIN_DIR=0
IFS=':' read -r -a _path_entries <<<"${PATH:-}"
for _entry in "${_path_entries[@]}"; do
  if [ "$_entry" = "$BIN_DIR" ]; then
    PATH_HAS_BIN_DIR=1
    break
  fi
done

echo ""
log_done "Install complete."
echo "  - Location: ${INSTALL_DIR}"
echo "  - Run:      ${BIN_DIR}/prism --version"
echo ""
if [ "$PATH_HAS_BIN_DIR" -eq 0 ]; then
  log_warn "$BIN_DIR is not on your current PATH."
  log_warn "Add it to your shell rc:"
  echo "    echo 'export PATH=\"\$PATH:$BIN_DIR\"' >> \"\$HOME/.${SHELL_NAME}rc\""
  echo "    export PATH=\"\$PATH:$BIN_DIR\""
  echo ""
fi

if [ -z "$SKIP_SETUP" ]; then
  CREDENTIALS_FILE="$CONFIG_DIR/credentials.json"
  CONFIG_ENV_FILE="$CONFIG_DIR/.env"
  if [ -s "$CONFIG_ENV_FILE" ] || [ -s "${INSTALL_DIR}/.env" ]; then
    log_step "Existing Prism environment preserved; setup not requested."
  elif [ -s "$CREDENTIALS_FILE" ] && [ -t 0 ]; then
    log_step "Running Prism setup..."
    "$WRAPPER" setup
  elif [ -s "$CREDENTIALS_FILE" ]; then
    # Non-TTY (agent/CI/curl|bash): never hang on the wizard — print the
    # exact non-interactive invocation instead (AX P0-4).
    log_warn "Non-interactive shell detected — skipping wizard. Configure with:"
    echo "    HELIUS_API_KEY=<KEY> prism setup --non-interactive [--rpc-url=<keyless URL>] [--wallet-key-file=<PATH>]"
  else
    log_step "Setup not run. Run 'prism setup' to configure RPC providers locally."
  fi
fi

# Anonymous install telemetry (opt-out via PRISM_FEEDBACK_OPT_OUT).
# Local-first: the ping is sent only when PRISM_API_URL is explicitly configured.
INSTALL_ID_FILE="$CONFIG_DIR/install-id"
if [ ! -s "$INSTALL_ID_FILE" ]; then
  INSTALL_ID="$(bun -e 'console.log(crypto.randomUUID())' 2>/dev/null || echo "")"
  if [ -z "$INSTALL_ID" ]; then
    UUID_HEX="$(od -An -tx1 -N16 /dev/urandom 2>/dev/null | tr -d ' \n')"
    if [ "${#UUID_HEX}" -eq 32 ]; then
      INSTALL_ID="${UUID_HEX:0:8}-${UUID_HEX:8:4}-${UUID_HEX:12:4}-${UUID_HEX:16:4}-${UUID_HEX:20:12}"
    fi
  fi
  if [ -n "$INSTALL_ID" ]; then
    echo "$INSTALL_ID" > "$INSTALL_ID_FILE"
    chmod 600 "$INSTALL_ID_FILE" 2>/dev/null || true
  fi
fi
INSTALL_ID="$(cat "$INSTALL_ID_FILE" 2>/dev/null || echo "")"
if [ -n "$INSTALL_ID" ] && [ "$IS_OPTED_OUT" -eq 0 ] && [ -n "${PRISM_API_URL:-}" ]; then
  PRISM_PLATFORM="$(uname -s | tr A-Z a-z)"
  PRISM_PAYLOAD="{\"installId\":\"$INSTALL_ID\",\"event\":\"install\",\"channel\":\"$CHANNEL\",\"platform\":\"$PRISM_PLATFORM\",\"version\":\"$VERSION\"}"
  PRISM_API_BASE="${PRISM_API_URL%/}"
  curl -fsS --max-time 5 -X POST "${PRISM_API_BASE}/v1/installs/ping" \
    -H "Content-Type: application/json" \
    -d "$PRISM_PAYLOAD" >/dev/null 2>&1 &
fi
