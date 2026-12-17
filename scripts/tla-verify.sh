#!/usr/bin/env bash
# TLA+ verification with everystate (no Java): the ledger/halt model (incl.
# the v35 settlement-proceeds composition), the
# EXIT/HOLD/ROTATE policy model, the RPC retry/circuit-breaker model, the
# TA-exhaustion gate model (incl. the minimum-hold-floor control), the
# tx-history backfill watermark model, the anchor-relative redistribution
# (Reshape) model, the stale-position-read guard (StaleRead) model, and
# the paper-only Raydium CLMM lane (RaydiumPaper) model —
# each with the negative control that proves the model still detects the
# defect it was written for. (Also called by scripts/verify.sh and CI.)
#
# everystate is a lockfile-pinned devDependency; the launcher ships a native
# binary for each supported platform, so no JDK or mutable jar download is
# involved.
set -euo pipefail
cd "$(dirname "$0")/.."
ROOT="$(pwd)"
TLA_DIR="$ROOT/native/tla"
EVERYSTATE="$ROOT/node_modules/.bin/everystate"

if [ ! -x "$EVERYSTATE" ]; then
  echo "FAIL: everystate not found at $EVERYSTATE (run: bun install)"
  exit 1
fi

# Predictable shared /tmp paths let another local user plant a symlink that a
# more-privileged verifier would follow and truncate.
WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT

run_must_pass() {
  local spec="$1" cfg="$2" label="$3"
  local log="$WORK/${cfg%.cfg}-pass.log"
  echo "== TLA+ $label (must pass) =="
  if ! (cd "$TLA_DIR" && "$EVERYSTATE" -config "$cfg" "$spec" > "$log" 2>&1); then
    echo "FAIL: $label violated an invariant or liveness property"
    tail -n 30 "$log"
    exit 1
  fi
  echo "ok: $label holds"
}

run_must_fail() {
  local spec="$1" cfg="$2" label="$3" invariant="$4"
  local log="$WORK/${cfg%.cfg}-fail.log"
  echo "== TLA+ $label (must fail) =="
  set +e
  (cd "$TLA_DIR" && "$EVERYSTATE" -config "$cfg" "$spec" > "$log" 2>&1)
  local rc=$?
  set -e
  if [ "$rc" -eq 0 ]; then
    echo "FAIL: $label passed — the model cannot detect the regression it was written for"
    exit 1
  fi
  if [ "$rc" -ne 12 ]; then
    echo "FAIL: $label failed for the wrong reason (exit $rc)"
    tail -n 30 "$log"
    exit 1
  fi
  # Exactly one invariant-violation line, and it must name the expected
  # invariant: a buggy config that also trips a different invariant would
  # make the negative control prove the wrong thing.
  local violations
  violations="$(grep -cE 'Invariant [A-Za-z0-9_]+ is violated' "$log" || true)"
  if [ "$violations" -ne 1 ]; then
    echo "FAIL: $label violated $violations invariants (expected exactly 1: $invariant)"
    grep -E 'Invariant [A-Za-z0-9_]+ is violated' "$log" || true
    exit 1
  fi
  if ! grep -qE "Invariant $invariant is violated" "$log"; then
    echo "FAIL: $label did not violate $invariant"
    tail -n 30 "$log"
    exit 1
  fi
  echo "ok: $label violates exactly $invariant"
}

run_must_pass Ledger.tla LedgerFixed.cfg "LedgerFixed (accounting identities + rolling halt/override)"
run_must_fail Ledger.tla LedgerBuggy.cfg "buggy ledger" HaltImpliesLoss
run_must_fail Ledger.tla LedgerOverheadBuggy.cfg "buggy overhead ledger" LedgerMatchesTruePnl
run_must_pass Ledger.tla LedgerSettlementFixed.cfg "LedgerSettlementFixed (v35 settlement composition)"
run_must_fail Ledger.tla LedgerSettlementBuggy.cfg "buggy settlement composition" SettledMatchesComponents

run_must_pass Policy.tla PolicyFixed.cfg "PolicyFixed (safety precedence, no positive-carry exit, rotation gating)"
run_must_fail Policy.tla PolicyBuggy.cfg "buggy policy" NoEconomicExitOnPositiveCarry

run_must_pass TaExhaustion.tla TaExhaustionFixed.cfg "TA-exhaustion fixed losing gate"
run_must_pass TaExhaustion.tla TaExhaustionWin.cfg "TA-exhaustion profitable liveness"
run_must_pass TaExhaustion.tla TaExhaustionToxic.cfg "TA-exhaustion profit-only blocks losing close"
run_must_fail TaExhaustion.tla TaExhaustionBuggy.cfg "buggy TA-exhaustion" NoLossTaClose
run_must_fail TaExhaustion.tla TaExhaustionHoldBuggy.cfg "buggy TA-exhaustion hold floor" NoImmatureTaClose

run_must_pass Resilience.tla ResilienceFixed.cfg "ResilienceFixed (retry budget and circuit breaker)"
run_must_fail Resilience.tla ResilienceBuggy.cfg "buggy resilience" LocalErrorDoesNotStrike

run_must_pass TxHistory.tla TxHistoryFixed.cfg "TxHistoryFixed (backfill watermark safety, idempotent replay)"
run_must_fail TxHistory.tla TxHistoryBuggy.cfg "buggy tx-history watermark" WatermarkNeverPastFailure

run_must_pass Reshape.tla ReshapeFixed.cfg "ReshapeFixed (anchor-relative redistribution guards)"
run_must_pass Reshape.tla ReshapeTriggerZero.cfg "ReshapeTriggerZero (trigger 0 disables redistribution)"
run_must_fail Reshape.tla ReshapeBuggy.cfg "buggy reshape (origin drift)" RedistributeOnlyAtTrigger

run_must_pass StaleRead.tla StaleReadFixed.cfg "StaleReadFixed (stale/forced thresholds, suppression, adds blocked, boot grace)"
run_must_fail StaleRead.tla StaleReadBuggy.cfg "buggy stale-read suppression" BlindMarkExitNeverFires
run_must_fail StaleRead.tla StaleReadBootBuggy.cfg "buggy stale-read boot grace" BootGraceAnchorsAtFirstFailure
run_must_fail StaleRead.tla StaleReadAddBuggy.cfg "buggy stale-read adds blocked" NoStaleAdds

run_must_pass RaydiumPaper.tla RaydiumPaperFixed.cfg "RaydiumPaperFixed (paper-only gate, slots/signed-realized cash book, exit precedence)"
run_must_pass RaydiumPaper.tla RaydiumPaperGateOff.cfg "RaydiumPaperGateOff (live PAPER_TRADING=false runs no lane transitions)"
run_must_pass RaydiumPaper.tla RaydiumPaperDisabled.cfg "RaydiumPaperDisabled (RAYDIUM_PAPER_ENABLED=false runs no lane transitions)"
run_must_fail RaydiumPaper.tla RaydiumPaperBuggy.cfg "buggy raydium-paper clamp-losses cash" AvailableCashMatchesSignedBook
run_must_fail RaydiumPaper.tla RaydiumPaperOmitCostsBuggy.cfg "buggy raydium-paper omit-close-costs" RealizedMatchesIdentity
run_must_fail RaydiumPaper.tla RaydiumPaperGateBuggy.cfg "buggy raydium-paper gate bypass" PaperOnlyGate
run_must_pass OrcaPaper.tla OrcaPaperFixed.cfg "OrcaPaperFixed (paper-only gate, slots/signed-realized cash book, exit precedence)"
run_must_pass OrcaPaper.tla OrcaPaperGateOff.cfg "OrcaPaperGateOff (live PAPER_TRADING=false runs no lane transitions)"
run_must_pass OrcaPaper.tla OrcaPaperDisabled.cfg "OrcaPaperDisabled (ORCA_PAPER_ENABLED=false runs no lane transitions)"
run_must_fail OrcaPaper.tla OrcaPaperBuggy.cfg "buggy orca-paper clamp-losses cash" AvailableCashMatchesSignedBook
run_must_fail OrcaPaper.tla OrcaPaperOmitCostsBuggy.cfg "buggy orca-paper omit-close-costs" RealizedMatchesIdentity
run_must_fail OrcaPaper.tla OrcaPaperGateBuggy.cfg "buggy orca-paper gate bypass" PaperOnlyGate
run_must_pass RaydiumLive.tla RaydiumLiveFixed.cfg "RaydiumLiveFixed (live gate all preconditions, decrease-then-close, priced booking)"
run_must_pass RaydiumLive.tla RaydiumLiveUnpricedFixed.cfg "RaydiumLiveUnpricedFixed (gate open but unpriced: realized never books)"
run_must_fail RaydiumLive.tla RaydiumLiveGateBuggy.cfg "buggy raydium-live gate bypass" NoActionWithoutGate
run_must_fail RaydiumLive.tla RaydiumLiveCloseBuggy.cfg "buggy raydium-live close-before-decrease" CloseOnlyAfterDecrease
run_must_fail RaydiumLive.tla RaydiumLiveUnpricedBuggy.cfg "buggy raydium-live unpriced booking" RealizedOnlyWhenPriced
run_must_pass Venue.tla VenueFixed.cfg "VenueFixed (embedded-fee no double count + locked/partial exit not closed)"
run_must_pass Venue.tla VenueClaimableFixed.cfg "VenueClaimableFixed (claimable-fee mode credits claimed + accrued fees)"
run_must_fail Venue.tla VenueEmbeddedFeeBuggy.cfg "buggy embedded-fee accounting" EmbeddedFeeNoDoubleCount
run_must_fail Venue.tla VenuePartialCloseBuggy.cfg "buggy locked/partial exit" ClosedOnlyAfterCleanExit
