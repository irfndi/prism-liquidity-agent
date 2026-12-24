#!/usr/bin/env bash
# Non-blocking tla-blood canary over Prism's money-path TLA+ specs.
#
# This is the cross-checker leg: everystate stays the blocking verify:tla gate
# (scripts/tla-verify.sh), while this script runs the same specs through
# tla-blood's pinned release binary and compares each verdict (exit code,
# status, first-violated invariant) and state count against the table below.
# A mismatch means the two checkers disagree — information, not a merge gate.
# See docs/tla-blood-canary.md.
#
# Usage: bash scripts/tla-blood-canary.sh
#   TLA_BLOOD_BIN                  path to the tla-blood binary (default: PATH,
#                                  then ~/.tla-blood/bin/tla-blood)
#   TLA_BLOOD_PER_CONFIG_TIMEOUT_S per-config wall-clock bound (default 60)
set -uo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
TLA_DIR="$ROOT/native/tla"
PER_CONFIG_TIMEOUT_S="${TLA_BLOOD_PER_CONFIG_TIMEOUT_S:-60}"

TB="${TLA_BLOOD_BIN:-}"
if [ -z "$TB" ]; then
  if command -v tla-blood >/dev/null 2>&1; then
    TB="$(command -v tla-blood)"
  elif [ -x "$HOME/.tla-blood/bin/tla-blood" ]; then
    TB="$HOME/.tla-blood/bin/tla-blood"
  fi
fi
if [ -z "$TB" ] || [ ! -x "$TB" ]; then
  echo "FAIL: tla-blood not found (set TLA_BLOOD_BIN or install to ~/.tla-blood/bin/tla-blood)" >&2
  exit 2
fi

# kind|spec|cfg|expected invariant ('-' for pass)|expected distinct states
EXPECTED=(
  "pass|SettlementPrefixProbe.tla|SettlementPrefixProbeFixed.cfg|-|19"
  "fail|SettlementPrefixProbe.tla|SettlementPrefixProbeStrandBuggy.cfg|NeverStrands|14"
  "fail|SettlementPrefixProbe.tla|SettlementPrefixProbeBudgetBuggy.cfg|ProbeBudget|20"
  "pass|SettlementLedger.tla|SettlementLedgerFixed.cfg|-|9"
  "fail|SettlementLedger.tla|SettlementLedgerBuggy.cfg|NoJobOnUnreadableLedger|9"
  "fail|Cooldown.tla|CooldownOorEscalationBuggy.cfg|OorEscalationEscalates|11"
  "fail|Cooldown.tla|CooldownLowYieldResetBuggy.cfg|LowYieldPreservesOorCount|12"
  "fail|Cooldown.tla|CooldownDensityBandBuggy.cfg|FeeDensityBandMonotone|3"
  "fail|Cooldown.tla|CooldownHorizonBuggy.cfg|HorizonMergeIsMax|395"
  "fail|Cooldown.tla|CooldownExitHorizonBuggy.cfg|HorizonMergeIsMax|12"
  "fail|Cooldown.tla|CooldownEnterBuggy.cfg|CooldownBlocksEnter|18"
  "fail|Cooldown.tla|CooldownExitBuggy.cfg|CooldownNeverBlocksExit|256"
  "fail|Cooldown.tla|CooldownLedgerBuggy.cfg|UnreadableLedgerBlocksEnter|9"
  "fail|Cooldown.tla|CooldownReadFailBuggy.cfg|ArmNeverShrinksOnReadError|61"
)

WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT

mismatches=0
rows=""

append_row() {
  rows="${rows}| $1 | $2 | $3 | $4 | $5 | $6 |
"
}

for entry in "${EXPECTED[@]}"; do
  IFS='|' read -r kind spec cfg expected_inv expected_distinct <<<"$entry"
  start=$(date +%s%N)
  out="$WORK/${cfg%.cfg}.json"
  (cd "$ROOT" && timeout "$PER_CONFIG_TIMEOUT_S" "$TB" "native/tla/$spec" --cfg "native/tla/$cfg" -json >"$out" 2>/dev/null)
  rc=$?
  end=$(date +%s%N)
  ms=$(( (end - start) / 1000000 ))

  if [ "$rc" -eq 124 ]; then
    printf 'MISMATCH %s: timed out after %ss\n' "$cfg" "$PER_CONFIG_TIMEOUT_S" >&2
    mismatches=$((mismatches + 1))
    append_row "$cfg" "$kind: $expected_inv" "timeout (rc 124)" "-" "${ms}ms" "MISMATCH"
    continue
  fi

  parsed="$(python3 -c '
import json, sys
try:
    d = json.load(open(sys.argv[1]))
    print("%s\t%s\t%s" % (d.get("status", ""), d.get("name", "") or "-", d.get("distinct", "")))
except Exception:
    print("\t\t")
' "$out" 2>/dev/null)"
  IFS=$'\t' read -r status name distinct <<<"$parsed"

  expected_desc="$kind: expect rc $( [ "$kind" = pass ] && echo 0 || echo 12 )"
  [ "$kind" = fail ] && expected_desc="$expected_desc, invariant $expected_inv"
  actual_desc="rc $rc, status ${status:-?}"
  [ "$kind" = fail ] && actual_desc="$actual_desc, $name"

  verdict="MATCH"
  if [ "$kind" = pass ]; then
    if [ "$rc" -ne 0 ] || [ "$status" != "ok" ] || [ "$distinct" != "$expected_distinct" ]; then
      verdict="MISMATCH"
    fi
  else
    if [ "$rc" -ne 12 ] || [ "$status" != "invariant" ] || [ "$name" != "$expected_inv" ] || [ "$distinct" != "$expected_distinct" ]; then
      verdict="MISMATCH"
    fi
  fi

  if [ "$verdict" = MISMATCH ]; then
    mismatches=$((mismatches + 1))
    printf 'MISMATCH %s: expected %s (distinct %s); got %s (distinct %s)\n' \
      "$cfg" "$expected_desc" "$expected_distinct" "$actual_desc" "${distinct:-?}" >&2
  else
    printf 'ok %-42s %s (distinct %s, %s)\n' "$cfg" "$kind" "$distinct" "${ms}ms"
  fi
  append_row "$cfg" "$expected_desc" "$actual_desc" "${distinct:-?}" "${ms}ms" "$verdict"
done

summary="### tla-blood canary (optional, non-blocking)

| Config | Expected | Actual | distinct states | Time | Verdict |
|---|---|---|---|---|---|
$rows
"

if [ -n "${GITHUB_STEP_SUMMARY:-}" ]; then
  printf '%s' "$summary" >>"$GITHUB_STEP_SUMMARY"
fi
printf '\n%s' "$summary"

if [ "$mismatches" -gt 0 ]; then
  echo "tla-blood canary: $mismatches of ${#EXPECTED[@]} configs differed from the expected table" >&2
  exit 1
fi
echo "tla-blood canary: all ${#EXPECTED[@]} configs match the expected verdict table"
