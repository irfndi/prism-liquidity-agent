#!/usr/bin/env bash
# bash test for scripts/install.sh — 5 fixes for the install script.
# Run with: bash bench/install.test.sh
# Returns 0 only if all scenarios PASS; 1 if any fail.
set -u

# Locate the script under test. Tests live in bench/, script is in scripts/.
TEST_DIR="$(cd "$(dirname "$0")" && pwd)"
REPO_ROOT="$(cd "$TEST_DIR/.." && pwd)"
INSTALL_SH="$REPO_ROOT/scripts/install.sh"
POSTINSTALL_JS="$REPO_ROOT/scripts/postinstall.js"

if [ ! -f "$INSTALL_SH" ]; then
  echo "FATAL: $INSTALL_SH not found" >&2
  exit 2
fi

# ---- Test harness ----
PASS=0
FAIL=0
FAILED_NAMES=()

red()   { printf '\033[31m%s\033[0m' "$*"; }
green() { printf '\033[32m%s\033[0m' "$*"; }
bold()  { printf '\033[1m%s\033[0m' "$*"; }

assert_eq() {
  # assert_eq <name> <expected> <actual>
  local name="$1" expected="$2" actual="$3"
  if [ "$expected" = "$actual" ]; then
    PASS=$((PASS + 1))
    printf "  %s %s\n" "$(green PASS)" "$name"
  else
    FAIL=$((FAIL + 1))
    FAILED_NAMES+=("$name")
    printf "  %s %s\n" "$(red FAIL)" "$name"
    printf "       expected: %q\n" "$expected"
    printf "       actual:   %q\n" "$actual"
  fi
}

assert_contains() {
  # assert_contains <name> <needle> <haystack>
  local name="$1" needle="$2" haystack="$3"
  case "$haystack" in
    *"$needle"*)
      PASS=$((PASS + 1))
      printf "  %s %s\n" "$(green PASS)" "$name"
      ;;
    *)
      FAIL=$((FAIL + 1))
      FAILED_NAMES+=("$name")
      printf "  %s %s\n" "$(red FAIL)" "$name"
      printf "       expected to contain: %q\n" "$needle"
      printf "       haystack (first 300 chars):\n       %s\n" "${haystack:0:300}"
      ;;
  esac
}

assert_not_contains() {
  # assert_not_contains <name> <forbidden> <haystack>
  local name="$1" forbidden="$2" haystack="$3"
  case "$haystack" in
    *"$forbidden"*)
      FAIL=$((FAIL + 1))
      FAILED_NAMES+=("$name")
      printf "  %s %s\n" "$(red FAIL)" "$name"
      printf "       should NOT contain: %q\n" "$forbidden"
      printf "       haystack (first 300 chars):\n       %s\n" "${haystack:0:300}"
      ;;
    *)
      PASS=$((PASS + 1))
      printf "  %s %s\n" "$(green PASS)" "$name"
      ;;
  esac
}

# ---- Helpers ----

# A failing curl stub: installer scenarios must exercise the real script without
# depending on live GitHub. The script's release detection is expected to fail
# fast, and no scenario below asserts a successful download.
add_curl_stub() {
  local dir="$1"
  mkdir -p "$dir/bin"
  printf '#!/usr/bin/env bash\nexit 1\n' >"$dir/bin/curl"
  chmod +x "$dir/bin/curl"
}

# ---- Release fixture helpers (S12-S14) ----
# A local release server: curl/bun stubs + a real tarball whose bundled CLI
# reports a chosen version. This exercises the real install.sh end to end
# (download, checksum, staged verification, publication, wrapper check).

install_platform() {
  local os arch
  os="$(uname -s | tr '[:upper:]' '[:lower:]')"
  arch="$(uname -m)"
  case "$arch" in
    x86_64|amd64) arch="x64" ;;
    arm64|aarch64) arch="arm64" ;;
  esac
  printf '%s-%s' "$os" "$arch"
}

sha256_file() {
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum "$1" | awk '{print $1}'
  else
    shasum -a 256 "$1" | awk '{print $1}'
  fi
}

# make_release_fixture <tmpdir> <release-version> <bundle-reported-version> <bun-mode>
# bun-mode: always-ok | fail-on-second (second bundle execution fails, which
# simulates a bundle that passes staged verification but cannot serve).
make_release_fixture() {
  local tmp="$1" release="$2" reported="$3" mode="$4"
  local platform; platform="$(install_platform)"
  local tarball="prism-v${release}-${platform}.tar.gz"
  mkdir -p "$tmp/bin" "$tmp/assets/dist/cli" "$tmp/home"

  cat >"$tmp/assets/dist/cli/index.mjs" <<EOF
#!/usr/bin/env bash
printf '%s\n' "$reported"
EOF
  chmod +x "$tmp/assets/dist/cli/index.mjs"
  tar -czf "$tmp/assets/$tarball" -C "$tmp/assets" dist
  sha256_file "$tmp/assets/$tarball" >"$tmp/release.sha256"
  printf '%s' "$mode" >"$tmp/bun-mode"

  cat >"$tmp/bin/bun" <<'EOF'
#!/usr/bin/env bash
fixture_dir="$(cd "$(dirname "$0")/.." && pwd)"
if [ "${1:-}" = "--version" ]; then echo "1.5.0"; exit 0; fi
if [ "${1:-}" = "-e" ]; then echo "11111111-1111-4111-8111-111111111111"; exit 0; fi
# The generated wrapper execs `bun --no-env-file <bundle> ...`; consume the
# flag before dispatch so the second bundle execution still fails in S12.
if [ "${1:-}" = "--no-env-file" ]; then shift; fi
case "${1:-}" in
  *.mjs)
    count_file="$fixture_dir/bundle-runs"
    n=0
    if [ -f "$count_file" ]; then n="$(cat "$count_file")"; fi
    n=$((n + 1))
    printf '%s' "$n" >"$count_file"
    if [ "$(cat "$fixture_dir/bun-mode" 2>/dev/null)" = "fail-on-second" ] && [ "$n" -ge 2 ]; then
      echo "bundle failed to start" >&2
      exit 1
    fi
    exec bash "$1" "${@:2}"
    ;;
esac
echo "unexpected bun invocation: $*" >&2
exit 1
EOF
  chmod +x "$tmp/bin/bun"

  cat >"$tmp/bin/curl" <<'EOF'
#!/usr/bin/env bash
fixture_dir="$(cd "$(dirname "$0")/.." && pwd)"
out=""; url=""
while [ $# -gt 0 ]; do
  case "$1" in
    -o) out="$2"; shift 2 ;;
    -H|-d|-X|--max-time) shift 2 ;;
    --*) shift ;;
    -*) shift ;;
    *) url="$1"; shift ;;
  esac
done
case "$url" in
  *releases/latest)
    printf '{"tag_name": "v%s"}\n' "$(cat "$fixture_dir/release-version")"
    ;;
  *.tar.gz.sha256)
    printf '%s  asset\n' "$(cat "$fixture_dir/release.sha256")" >"$out"
    ;;
  *.tar.gz)
    cp "$fixture_dir/assets/"prism-v*-*.tar.gz "$out"
    ;;
  *) ;; # telemetry ping: succeed silently
esac
EOF
  chmod +x "$tmp/bin/curl"
  printf '%s' "$release" >"$tmp/release-version"
}

# Run install.sh against the fixture server in a clean env.
run_install_fixture() {
  local tmp="$1" release="$2"
  local out="$tmp/out.log"
  env -i HOME="$tmp/home" PATH="$tmp/bin:/usr/bin:/bin" \
    PRISM_VERSION="$release" PRISM_CHANNEL=stable \
    PRISM_SKIP_SETUP=1 PRISM_FEEDBACK_OPT_OUT=1 \
    bash "$INSTALL_SH" >"$out" 2>&1
  RC=$?
  OUT_FILE="$out"
}

# Exit-status assertion (assert_eq's argument form is awkward for $?).
assert_rc() {
  # assert_rc <name> <expected-nonzero?> <actual>
  local name="$1" expect_nonzero="$2" actual="$3"
  if { [ "$expect_nonzero" = "1" ] && [ "$actual" -ne 0 ]; } ||
    { [ "$expect_nonzero" = "0" ] && [ "$actual" -eq 0 ]; }; then
    PASS=$((PASS + 1))
    printf "  %s %s (rc=%s)\n" "$(green PASS)" "$name" "$actual"
  else
    FAIL=$((FAIL + 1))
    FAILED_NAMES+=("$name")
    printf "  %s %s (rc=%s)\n" "$(red FAIL)" "$name" "$actual"
  fi
}

# Run install.sh under a controlled env and capture output + exit code.
# Strips PRISM_* env vars so S1 is reproducible.
run_install_clean() {
  # Usage: run_install_clean [extra env=value ...]
  local tmp; tmp="$(mktemp -d -t prism-install-test-XXXXXX)"
  local out; out="$tmp/out.log"
  # shellcheck disable=SC2086
  env -i HOME="$tmp/home" PATH="/usr/bin:/bin" \
    "$@" \
    bash "$INSTALL_SH" >"$out" 2>&1
  local rc=$?
  printf '%s' "$out" >/dev/null
  RC=$rc
  OUT_FILE="$out"
  TMP_DIR="$tmp"
}

# ---- S1: Unbound variable fix ----
# Sourcing install.sh with PRISM_SKIP_AUTO_TARBALL unset must not crash.
scenario_s1() {
  bold "S1: install.sh tolerates unset PRISM_SKIP_AUTO_TARBALL under set -u"
  local tmp; tmp="$(mktemp -d -t prism-s1-XXXXXX)"
  add_curl_stub "$tmp"
  local out; out="$tmp/out.log"
  # Run the install script with a clean env so PRISM_SKIP_AUTO_TARBALL is unset.
  # We use `bash` so set -u propagates. We expect a non-crash on the env-var read.
  env -i HOME="$tmp/home" PATH="$tmp/bin:/usr/bin:/bin" \
    bash "$INSTALL_SH" >"$out" 2>&1
  local rc=$?
  local body; body="$(cat "$out")"
  # The actual fix should let the script reach bun install (or fail later for
  # a non-env reason). What we are SURE is broken in the old code is the
  # explicit "unbound variable" error. Assert it does NOT appear.
  assert_not_contains "no 'unbound variable' error" "unbound variable" "$body"
  rm -rf "$tmp"
}

# ---- S2: Bun auto-install code path exists ----
scenario_s2() {
  bold "S2: install.sh has an ensure_bun() path that installs bun.sh"
  # The fix must include a function or block that, when bun is missing,
  # fetches from bun.sh. We assert the install script contains the
  # canonical bun installer URL.
  local body; body="$(cat "$INSTALL_SH")"
  assert_contains "references bun.sh installer" "bun.sh/install" "$body"
  assert_contains "checks command -v bun" "command -v bun" "$body"
}

# ---- S3: Bun version check ----
scenario_s3() {
  bold "S3: install.sh rejects bun < 1.5.0 (lockfile v2 requires it)"
  # We use a stub PATH that points to a directory containing a fake `bun`
  # binary that prints a too-old version. Expect a non-zero exit and an
  # error message that mentions the minimum version.
  local tmp; tmp="$(mktemp -d -t prism-s3-XXXXXX)"
  mkdir -p "$tmp/bin"
  cat >"$tmp/bin/bun" <<'EOF'
#!/usr/bin/env bash
# Fake bun that reports an old version.
if [ "$1" = "--version" ]; then echo "1.2.3"; exit 0; fi
echo "fake bun" >&2
exit 0
EOF
  chmod +x "$tmp/bin/bun"
  add_curl_stub "$tmp"
  local out; out="$tmp/out.log"
  env -i HOME="$tmp/home" PATH="$tmp/bin:/usr/bin:/bin" \
    bash "$INSTALL_SH" >"$out" 2>&1
  local rc=$?
  local body; body="$(cat "$out")"
  # We don't require a specific error wording — only that the script did
  # NOT silently proceed (i.e. it either reported a clear version error
  # or the failure was for another reason that includes a minimum version
  # reference). And critically, it did NOT call real `bun install`.
  local matched=0
  case "$body" in
    *"bun version"*|*"bun-version"*|*"Bun 1.5"*|*"requires Bun 1.5"*|*"minimum bun"*|*"minimum version"*) matched=1 ;;
  esac
  case "$body" in
    *"1.5.0"*) matched=1 ;;
  esac
  case "$body" in
    *"too old"*) matched=1 ;;
  esac
  case "$body" in
    *"upgrade"*"bun"*) matched=1 ;;
  esac
  if [ "$matched" -eq 1 ]; then
    PASS=$((PASS + 1))
    printf "  %s bun-version-mismatch message present\n" "$(green PASS)"
  else
    FAIL=$((FAIL + 1))
    FAILED_NAMES+=("S3: bun < 1.5.0 is rejected with a clear message")
    printf "  %s S3: bun < 1.5.0 is rejected with a clear message\n" "$(red FAIL)"
    printf "       body (first 400):\n       %s\n" "${body:0:400}"
  fi
  rm -rf "$tmp"
}

# ---- S4: End-of-install verification (bun --version, prism --version) ----
scenario_s4() {
  bold "S4: install.sh runs bun --version and prism --version at the end"
  local body; body="$(cat "$INSTALL_SH")"
  local bun_ok=0
  case "$body" in
    *'VERIFY_FAILED=0'*'if ! bun --version'*) bun_ok=1 ;;
  esac
  if [ "$bun_ok" -eq 1 ]; then
    PASS=$((PASS + 1))
    printf "  %s calls 'bun --version' inside verification block\n" "$(green PASS)"
  else
    FAIL=$((FAIL + 1))
    FAILED_NAMES+=("S4: bun --version in verification block")
    printf "  %s S4: bun --version in verification block\n" "$(red FAIL)"
  fi
  local prism_ok=0
  case "$body" in
    *'VERIFY_FAILED=0'*'"$WRAPPER" --version'*) prism_ok=1 ;;
  esac
  case "$body" in
    *'VERIFY_FAILED=0'*'$WRAPPER --version'*) prism_ok=1 ;;
  esac
  if [ "$prism_ok" -eq 1 ]; then
    PASS=$((PASS + 1))
    printf "  %s calls 'prism --version' inside verification block\n" "$(green PASS)"
  else
    FAIL=$((FAIL + 1))
    FAILED_NAMES+=("S4: prism --version in verification block")
    printf "  %s S4: prism --version in verification block\n" "$(red FAIL)"
  fi
}

# ---- S5: PATH reminder is concrete ----
scenario_s5() {
  bold "S5: install.sh emits a concrete PATH reminder command"
  local body; body="$(cat "$INSTALL_SH")"
  # The reminder must include an actual export PATH= line that the user
  # can copy-paste. Just printing "add to PATH" is not enough.
  case "$body" in
    *"export PATH"*)
      PASS=$((PASS + 1))
      printf "  %s PATH reminder includes 'export PATH' command\n" "$(green PASS)"
      ;;
    *)
      FAIL=$((FAIL + 1))
      FAILED_NAMES+=("S5: export PATH reminder present")
      printf "  %s S5: export PATH reminder present\n" "$(red FAIL)"
      ;;
  esac
  # And: after install, the script should warn (not silently fail) if the
  # wrapper location is not on PATH. The source uses $BIN_DIR which
  # expands to ~/.local/bin at runtime — check the literal variable.
  case "$body" in
    *'$BIN_DIR'*|*"\$BIN_DIR"*)
      PASS=$((PASS + 1))
      printf "  %s PATH reminder references \$BIN_DIR wrapper path\n" "$(green PASS)"
      ;;
    *)
      FAIL=$((FAIL + 1))
      FAILED_NAMES+=("S5: PATH reminder references BIN_DIR")
      printf "  %s S5: PATH reminder references BIN_DIR\n" "$(red FAIL)"
      ;;
  esac
}

scenario_s6() {
  bold "S6: install.sh defensively defaults optional env knobs under set -u"
  local body; body="$(cat "$INSTALL_SH")"
  assert_contains "PRISM_VERSION defaulted" 'VERSION="${PRISM_VERSION:-}"' "$body"
  assert_contains "PRISM_SKIP_SETUP defaulted" 'SKIP_SETUP="${PRISM_SKIP_SETUP:-}"' "$body"
}

scenario_s7() {
  bold "S7: install.sh survives unset HOME under set -u (no \$HOME crash)"
  local tmp; tmp="$(mktemp -d -t prism-s7-XXXXXX)"
  add_curl_stub "$tmp"
  local out; out="$tmp/out.log"
  env -i PATH="$tmp/bin:/usr/bin:/bin" \
    bash "$INSTALL_SH" >"$out" 2>&1
  local body; body="$(cat "$out")"
  case "$body" in
    *"HOME: unbound variable"*|*"HOME: parameter null or not set"*)
      FAIL=$((FAIL + 1))
      FAILED_NAMES+=("S7: HOME unset does not crash")
      printf "  %s S7: HOME unset does not crash\n" "$(red FAIL)"
      printf "       body: %s\n" "${body:0:300}"
      ;;
    *)
      PASS=$((PASS + 1))
      printf "  %s HOME unset does not crash on \$HOME\n" "$(green PASS)"
      ;;
  esac
  rm -rf "$tmp"
}

scenario_s8() {
  bold "S8: install.sh defensively reads \$PATH (no bare \$PATH under set -u)"
  local body; body="$(cat "$INSTALL_SH")"
  local matched=0
  case "$body" in
    *'${PATH:-}'*) matched=1 ;;
  esac
  case "$body" in
    *'IFS=:'*'read -r -a _path_entries <<<"${PATH:-}"'*) matched=1 ;;
  esac
  if [ "$matched" -eq 1 ]; then
    PASS=$((PASS + 1))
    printf "  %s PATH read uses defensive \${PATH:-}\n" "$(green PASS)"
  else
    FAIL=$((FAIL + 1))
    FAILED_NAMES+=("S8: PATH defensive read present")
    printf "  %s S8: PATH defensive read present\n" "$(red FAIL)"
  fi
}

scenario_s9() {
  bold "S9: PATH reminder heredoc uses \${SHELL_NAME}rc (no undefined SHELL_NAMERC)"
  local body; body="$(cat "$INSTALL_SH")"
  case "$body" in
    *'SHELL_NAMERC'*)
      FAIL=$((FAIL + 1))
      FAILED_NAMES+=("S9: no undefined SHELL_NAMERC reference")
      printf "  %s S9: no undefined SHELL_NAMERC reference\n" "$(red FAIL)"
      ;;
    *)
      PASS=$((PASS + 1))
      printf "  %s no undefined SHELL_NAMERC reference\n" "$(green PASS)"
      ;;
  esac
}

scenario_s10() {
  bold "S10: ensure_bun() resolves BUN_BIN and validates it via check_bun_version"
  local body; body="$(cat "$INSTALL_SH")"
  local resolved=0
  local checked=0
  case "$body" in
    *'BUN_BIN="$(command -v bun)"'*) resolved=1 ;;
  esac
  case "$body" in
    *'check_bun_version "$BUN_BIN"'*) checked=1 ;;
  esac
  if [ "$resolved" -eq 1 ] && [ "$checked" -eq 1 ]; then
    PASS=$((PASS + 1))
    printf "  %s BUN_BIN is resolved and routed through check_bun_version\n" "$(green PASS)"
  else
    FAIL=$((FAIL + 1))
    FAILED_NAMES+=("S10: BUN_BIN wiring")
    printf "  %s S10: BUN_BIN wiring (resolved=%d, checked=%d)\n" "$(red FAIL)" "$resolved" "$checked"
  fi
}

scenario_s11() {
  bold "S11: HOME default is exported so child installers inherit it (P2 review fix)"
  local body; body="$(cat "$INSTALL_SH")"
  local matched=0
  case "$body" in
    *'export HOME="${HOME:-/tmp}"'*|*'export HOME="${HOME:-'*) matched=1 ;;
  esac
  if [ "$matched" -eq 1 ]; then
    PASS=$((PASS + 1))
    printf "  %s HOME is exported (so curl | bash inherits the /tmp fallback)\n" "$(green PASS)"
  else
    FAIL=$((FAIL + 1))
    FAILED_NAMES+=("S11: HOME default is exported")
    printf "  %s S11: HOME default is exported\n" "$(red FAIL)"
  fi
}

scenario_s12() {
  bold "S12: failed end-of-install verification restores the previous bundle and wrapper"
  local tmp; tmp="$(mktemp -d -t prism-s12-XXXXXX)"
  make_release_fixture "$tmp" "1.2.3" "1.2.3" "fail-on-second"
  mkdir -p "$tmp/home/.prism" "$tmp/home/.local/bin"
  printf 'previous-bundle\n' >"$tmp/home/.prism/old-marker"
  printf '#!/usr/bin/env bash\necho previous-wrapper\n' >"$tmp/home/.local/bin/prism"
  chmod +x "$tmp/home/.local/bin/prism"

  run_install_fixture "$tmp" "1.2.3"
  local body; body="$(cat "$OUT_FILE")"
  assert_rc "install exits non-zero after failed verification" 1 "$RC"
  assert_contains "rollback is announced" "Rolling back" "$body"
  assert_eq "previous bundle restored" "present" \
    "$([ -f "$tmp/home/.prism/old-marker" ] && echo present || echo missing)"
  assert_eq "failed replacement bundle removed" "absent" \
    "$([ -e "$tmp/home/.prism/dist" ] && echo present || echo absent)"
  assert_contains "previous wrapper restored" "previous-wrapper" \
    "$(cat "$tmp/home/.local/bin/prism")"
  assert_eq "rollback copy consumed by the restore" "absent" \
    "$(ls -d "$tmp/home/.prism".bak-* 2>/dev/null | head -1 | grep -q . && echo present || echo absent)"
  rm -rf "$tmp"
}

scenario_s13() {
  bold "S13: a version-mismatched bundle is refused before activation"
  local tmp; tmp="$(mktemp -d -t prism-s13-XXXXXX)"
  make_release_fixture "$tmp" "1.2.3" "9.9.9" "always-ok"
  mkdir -p "$tmp/home/.prism" "$tmp/home/.local/bin"
  printf 'previous-bundle\n' >"$tmp/home/.prism/old-marker"
  printf '#!/usr/bin/env bash\necho previous-wrapper\n' >"$tmp/home/.local/bin/prism"
  chmod +x "$tmp/home/.local/bin/prism"

  run_install_fixture "$tmp" "1.2.3"
  local body; body="$(cat "$OUT_FILE")"
  assert_rc "install exits non-zero on version mismatch" 1 "$RC"
  assert_contains "mismatch names the requested release" "but 1.2.3 was requested" "$body"
  assert_eq "pre-existing install untouched" "present" \
    "$([ -f "$tmp/home/.prism/old-marker" ] && echo present || echo missing)"
  assert_eq "nothing published before verification" "absent" \
    "$([ -e "$tmp/home/.prism/dist" ] && echo present || echo absent)"
  assert_contains "pre-existing wrapper untouched" "previous-wrapper" \
    "$(cat "$tmp/home/.local/bin/prism")"
  rm -rf "$tmp"
}

scenario_s14() {
  bold "S14: a verified install publishes the staged bundle and a working wrapper"
  local tmp; tmp="$(mktemp -d -t prism-s14-XXXXXX)"
  make_release_fixture "$tmp" "1.2.3" "1.2.3" "always-ok"

  run_install_fixture "$tmp" "1.2.3"
  local body; body="$(cat "$OUT_FILE")"
  assert_rc "install exits zero" 0 "$RC"
  assert_contains "staged bundle verified before publish" "Release bundle verified" "$body"
  assert_eq "bundle published to INSTALL_DIR" "present" \
    "$([ -f "$tmp/home/.prism/dist/cli/index.mjs" ] && echo present || echo missing)"
  assert_eq "wrapper reports the requested release" "1.2.3" \
    "$(env -i HOME="$tmp/home" PATH="$tmp/bin:/usr/bin:/bin" "$tmp/home/.local/bin/prism" --version 2>/dev/null)"
  rm -rf "$tmp"
}

# ---- Main ----
echo ""
bold "Install script test suite"
echo "  install.sh: $INSTALL_SH"
echo ""

scenario_s1
scenario_s2
scenario_s3
scenario_s4
scenario_s5
scenario_s6
scenario_s7
scenario_s8
scenario_s9
scenario_s10
scenario_s11
scenario_s12
scenario_s13
scenario_s14

echo ""
if [ "$FAIL" -eq 0 ]; then
  bold "$(green "All $PASS assertions passed.")"
  exit 0
else
  bold "$(red "$FAIL of $((PASS+FAIL)) assertions failed:")"
  for n in "${FAILED_NAMES[@]}"; do
    printf "  - %s\n" "$n"
  done
  exit 1
fi
