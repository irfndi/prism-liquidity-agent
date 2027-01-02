#!/usr/bin/env bash
# TLA+ verification with everystate (100% native, ZERO Java): the ledger/halt
# model (incl. the v35 settlement-proceeds composition), the Settlement model
# (v39 direct-leg + v35 fallback behind the overhead-cover gate, sibling-wait
# and confirmed-jobs finalization, actualization plan gate/residual/negative
# flag, dyadic chunk conservation), PositionsRisk (multi-pool x
# multi-position caps/exposure/cooldown/EXIT precedence), Proposals (queue
# transitions/expiry/replace/queue-full/structural gates/mode application),
# ProposalConsumption (3-valued consumed marker + pendingVerification hold),
# TxLanding (processed provisional, durable errors, proven expiry, refusal
# isolation), DailyDrawdownLatch (recovery-only resolution, unknown SOL hold,
# resolve/arm exclusivity),
# Cooldown (OOR escalation, fee-density band, breaker/kill-switch horizon
# merge, stale-close breaker arm guard, cooldown ENTER-only blocking,
# failed-ledger-read ENTER gate, failed existing-cooldown-read arm deferral),
# SystemOneBudget (atomic check+reserve and local-refusal rollback),
# SettlementLedger (failed ledger read creates no orphan job), the
# fee-conversion lineage model (active claim inventory reserved from the orphan
# sweep, a terminal sale replacing the claim-time booking exactly once), the
# EXIT/HOLD/ROTATE policy model,
# the RPC retry/circuit-breaker model, the circuit-breaker half-open trial
# ownership model (stale completed execution cannot clear another probe's
# claim), the TA-exhaustion gate model (incl.
# the minimum-hold-floor control), the tx-history backfill watermark model,
# the anchor-relative redistribution (Reshape) model, the stale-position-read
# guard (StaleRead, incl. mark-provenance peak/accrual/launch gates and
# forced-exit liveness) model, the mark-independent W15 fast-EXIT
# (depeg/drain/session/timebox/fee-IL) precedence model, the runner
# dip-entry lifecycle (fill evidence +
# net-bleed/chase-up/relist gates), the launch stale out-of-range no-fee
# exit (enabled + OOR duration + fresh measured datapi dust fees + priority),
# the Jupiter Swap V2 quote→verify→compare→fallback
# state machine, the marketplace copy-signal v2 + config pack model, the
# paper-only Raydium/Orca/DLMM Pro lanes, the Raydium CLMM live seam, the
# DLMM Pro live seam (ENTER gate, EXIT sovereignty, loss-cap/timeout limit
# cancel, 1..45 multi-range bound), and Venue
# VersionPolicy (enter-only halt, fail-open, non-ENTER never blocked),
# MarketStage (crash blocks ENTER only, thin throttles only, unknown/disabled
# never block), WaveRidingExit (security/hard-loss-cap exits, monotonic
# peak, floor ratchet, unknown fail-closed), NetEvEntryGate (unknown
# fail-closed, below-MinNet Net-EV, fee/cost floor incl. measured zero cost,
# ENTER chains to open, EXIT sovereign), CapitalPolicy (refused never enters,
# ticket floor/ceiling, deployed cap, EXIT sovereign under refusal), and
# WinAwareChurnCap (loss/unpriced fail closed to baseCap, entries never exceed
# effective cap, EXIT never blocked by churn cap), and PostEntrySecurity
# (blacklist never exempted, hard-risk beats verified, provider outage defers
# freeze-only liquidation, stablecoin/verified freeze exempt, security-tagged
# EXIT arms the long loss-cap cooldown at MinReentryCooldown = 0 including on a
# pre-existing hot-window EXIT), NormalBidAskFlip (unfilled below-spot bid
# never chases/prematurely locks, sovereign phase-1 EXITs override active maker
# Ask, Ask strictly above active bin, timeout forces taker EXIT, filled bid
# OOR-above lock unblocked when enabled), the filled-position time stop
# (NormalBidAskFilledTimebox: zero-limit inert, unfilled/recovered never exit,
# age monotone), and EvmCanaryLane (one 1-slot lane
# over a non-empty operator allowlist, unknown-broadcast block until
# reconcile, daily entry/loss/gas caps gating ENTER only, closes booked once
# with the seat vacated, sovereign EXIT under a disabled switch, a cleared
# allowlist, exhausted caps, an armed cooldown and a diverging paper shadow),
# each with the negative control that proves
# the model still detects the defect it was written for.
# (Also called by scripts/verify.sh and CI.)
#
# everystate is a lockfile-pinned devDependency; the launcher ships a native
# binary for each supported platform, so no JDK or mutable jar download is
# involved. Every .cfg under native/tla/ MUST be registered and executed here.
set -euo pipefail
cd "$(dirname "$0")/.."
ROOT="$(pwd)"
TLA_DIR="$ROOT/native/tla"
EVERYSTATE="$ROOT/node_modules/.bin/everystate"
EXECUTED_CFGS=()

if [ ! -x "$EVERYSTATE" ]; then
  echo "FAIL: everystate not found at $EVERYSTATE (run: bun install)"
  exit 1
fi

# Per-config wall-clock bound (seconds; override with TLA_PER_CONFIG_TIMEOUT_S
# for a slow box or a state-heavy config). A config that exceeds it fails by
# name instead of hanging the whole gate forever.
TLA_PER_CONFIG_TIMEOUT_S="${TLA_PER_CONFIG_TIMEOUT_S:-120}"
# Per-config search threads (everystate `-workers`). The two heaviest configs
# (ProposalsFixed, SettlementFixed) dominate the serial tail, and parallel
# search cuts them ~3.6x on top of the outer pool. Set to 1 to disable.
TLA_EVERYSTATE_WORKERS="${TLA_EVERYSTATE_WORKERS:-auto}"
case "$TLA_PER_CONFIG_TIMEOUT_S" in
  ''|*[!0-9]*)
    echo "FAIL: TLA_PER_CONFIG_TIMEOUT_S must be a positive integer (got: $TLA_PER_CONFIG_TIMEOUT_S)"
    exit 1
    ;;
esac
if command -v timeout >/dev/null 2>&1; then
  TIMEOUT_CMD=(timeout "$TLA_PER_CONFIG_TIMEOUT_S")
else
  TIMEOUT_CMD=()
fi

# Registry preflight (fail fast, before any config runs): every .cfg on disk
# must be registered exactly once in this script, and every .tla spec must
# have at least one must-pass and one must-fail registration — a spec with
# only passes proves nothing, and a spec with only fails never proves the
# fixed model holds. The end-of-run check below re-verifies EXECUTED_CFGS.
SCRIPT_PATH="$ROOT/scripts/tla-verify.sh"
ACTUAL_PRE="$(cd "$TLA_DIR" && ls -1 *.cfg | LC_ALL=C sort)"
REGISTERED_PRE="$(sed -nE 's/^run_must_(pass|fail)[[:space:]]+[^[:space:]]+[[:space:]]+([A-Za-z0-9_]+\.cfg).*/\2/p' "$SCRIPT_PATH" | LC_ALL=C sort)"
if [ "$ACTUAL_PRE" != "$REGISTERED_PRE" ]; then
  echo "FAIL: native/tla/ configs and scripts/tla-verify.sh registrations differ (preflight)"
  echo "--- on disk ---"
  printf '%s\n' "$ACTUAL_PRE"
  echo "--- registered ---"
  printf '%s\n' "$REGISTERED_PRE"
  exit 1
fi
REGISTERED_COUNT="$(printf '%s\n' "$REGISTERED_PRE" | grep -c . || true)"
UNIQUE_COUNT="$(printf '%s\n' "$REGISTERED_PRE" | LC_ALL=C sort -u | grep -c . || true)"
if [ "$REGISTERED_COUNT" != "$UNIQUE_COUNT" ]; then
  echo "FAIL: duplicate config registrations in scripts/tla-verify.sh"
  printf '%s\n' "$REGISTERED_PRE" | LC_ALL=C sort | uniq -d
  exit 1
fi
for spec_path in "$TLA_DIR"/*.tla; do
  spec_name="$(basename "$spec_path")"
  pass_n="$(grep -c "^run_must_pass $spec_name " "$SCRIPT_PATH" || true)"
  fail_n="$(grep -c "^run_must_fail $spec_name " "$SCRIPT_PATH" || true)"
  if [ "$pass_n" -lt 1 ] || [ "$fail_n" -lt 1 ]; then
    echo "FAIL: $spec_name needs >=1 must-pass and >=1 must-fail registration (pass=$pass_n fail=$fail_n)"
    exit 1
  fi
done
echo "== TLA+ registry preflight ok: $REGISTERED_COUNT configs, every spec has pass+fail =="

# Predictable shared /tmp paths let another local user plant a symlink that a
# more-privileged verifier would follow and truncate.
WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT

# Every registration below is queued and executed by a bounded worker pool
# (TLA_JOBS, default: every core). The configs are independent model checks,
# so wall time drops from the serial sum of all 168 runs to roughly the
# slowest single config. Results replay in registration order, so output and
# exit semantics match the serial run.
JOB_MODE=()
JOB_SPEC=()
JOB_CFG=()
JOB_LABEL=()
JOB_INVARIANT=()

run_must_pass() {
  local spec="$1" cfg="$2" label="$3"
  EXECUTED_CFGS+=("$cfg")
  JOB_MODE+=("pass")
  JOB_SPEC+=("$spec")
  JOB_CFG+=("$cfg")
  JOB_LABEL+=("$label")
  JOB_INVARIANT+=("")
}

run_must_fail() {
  local spec="$1" cfg="$2" label="$3" invariant="$4"
  EXECUTED_CFGS+=("$cfg")
  JOB_MODE+=("fail")
  JOB_SPEC+=("$spec")
  JOB_CFG+=("$cfg")
  JOB_LABEL+=("$label")
  JOB_INVARIANT+=("$invariant")
}

run_job() {
  local i="$1"
  local mode="${JOB_MODE[$i]}" spec="${JOB_SPEC[$i]}" cfg="${JOB_CFG[$i]}" label="${JOB_LABEL[$i]}" invariant="${JOB_INVARIANT[$i]}"
  local log="$WORK/job-$i.log"
  local out="$WORK/job-$i.out"
  set +e
  (cd "$TLA_DIR" && "${TIMEOUT_CMD[@]}" "$EVERYSTATE" -workers "$TLA_EVERYSTATE_WORKERS" -config "$cfg" "$spec" > "$log" 2>&1)
  local rc=$?
  set -e
  {
    if [ "$mode" = "pass" ]; then
      echo "== TLA+ $label (must pass) =="
      if [ "$rc" -eq 124 ]; then
        echo "FAIL: $label timed out after ${TLA_PER_CONFIG_TIMEOUT_S}s (per-config timeout TLA_PER_CONFIG_TIMEOUT_S)"
        tail -n 30 "$log"
        return 1
      fi
      if [ "$rc" -ne 0 ]; then
        echo "FAIL: $label violated an invariant or liveness property"
        tail -n 30 "$log"
        return 1
      fi
      echo "ok: $label holds"
      return 0
    fi
    echo "== TLA+ $label (must fail) =="
    if [ "$rc" -eq 0 ]; then
      echo "FAIL: $label passed — the model cannot detect the regression it was written for"
      return 1
    fi
    if [ "$rc" -eq 124 ]; then
      echo "FAIL: $label timed out after ${TLA_PER_CONFIG_TIMEOUT_S}s (per-config timeout TLA_PER_CONFIG_TIMEOUT_S)"
      tail -n 30 "$log"
      return 1
    fi
    if [ "$rc" -ne 12 ]; then
      echo "FAIL: $label failed for the wrong reason (exit $rc)"
      tail -n 30 "$log"
      return 1
    fi
    # everystate halts at the FIRST violated invariant (exit 12), so the log
    # holds exactly one violation line: the first-found one. It must name the
    # expected invariant. Defects are constructed to violate only their target
    # invariant; if another invariant were found first, this check fails and
    # the control is proving the wrong thing. (This does not prove the buggy
    # model violates no other invariant in unexplored states — everystate
    # stopped at the first counterexample.)
    local violations
    violations="$(grep -cE 'Invariant [A-Za-z0-9_]+ is violated' "$log" || true)"
    if [ "$violations" -ne 1 ]; then
      echo "FAIL: $label reported $violations violation lines (expected exactly 1 first-found: $invariant)"
      grep -E 'Invariant [A-Za-z0-9_]+ is violated' "$log" || true
      return 1
    fi
    if ! grep -qE "Invariant $invariant is violated" "$log"; then
      echo "FAIL: $label did not violate $invariant"
      tail -n 30 "$log"
      return 1
    fi
    echo "ok: $label first-violates $invariant"
    return 0
  } > "$out"
}

run_must_pass Ledger.tla LedgerFixed.cfg "LedgerFixed (accounting identities + rolling halt/override)"
run_must_fail Ledger.tla LedgerBuggy.cfg "buggy ledger" HaltImpliesLoss
run_must_fail Ledger.tla LedgerOverheadBuggy.cfg "buggy overhead ledger" LedgerMatchesTruePnl
run_must_pass Ledger.tla LedgerSettlementFixed.cfg "LedgerSettlementFixed (v35 settlement composition)"
run_must_fail Ledger.tla LedgerSettlementBuggy.cfg "buggy settlement composition" SettledMatchesComponents

run_must_pass Policy.tla PolicyFixed.cfg "PolicyFixed (safety precedence, no positive-carry exit, rotation gating)"
run_must_fail Policy.tla PolicyBuggy.cfg "buggy policy" NoEconomicExitOnPositiveCarry

run_must_pass VersionPolicy.tla VersionPolicyFixed.cfg "VersionPolicyFixed (enter-only halt, non-ENTER never blocked, fail-open)"
run_must_fail VersionPolicy.tla VersionPolicyExitBlockBuggy.cfg "buggy version policy EXIT block" NoNonEnterActionBlocked
run_must_fail VersionPolicy.tla VersionPolicyFailClosedBuggy.cfg "buggy version policy fail-closed" FailOpenNeverBlocksEnter

run_must_pass MarketStage.tla MarketStageFixed.cfg "MarketStageFixed (crash blocks ENTER only, thin throttles only, unknown/growth/reversal/disabled never block)"
run_must_fail MarketStage.tla MarketStageExitBlockBuggy.cfg "buggy market-stage EXIT block" NoNonEnterActionBlocked
run_must_fail MarketStage.tla MarketStageUnknownBlocksBuggy.cfg "buggy market-stage unknown stage blocks ENTER" UnknownStageNeverBlocks
run_must_fail MarketStage.tla MarketStageThinNoThrottleBuggy.cfg "buggy market-stage thin does not throttle" ThinStageThrottlesOnly

run_must_pass JupiterSwapV2.tla JupiterSwapV2Fixed.cfg "JupiterSwapV2Fixed (off/shadow never submit, fee caps, RFQ immutability, fallback)"
run_must_fail JupiterSwapV2.tla JupiterSwapV2FeeCapBypassBuggy.cfg "buggy jupiter-v2 v1 ComputeBudget fee-cap bypass" SubmittedOnlyWithValidFeeCap
run_must_fail JupiterSwapV2.tla JupiterSwapV2RfqMutatedBuggy.cfg "buggy jupiter-v2 mutated RFQ bytes" SubmittedOnlyUnmutatedRfq

run_must_pass CopySignalV2AndPack.tla CopySignalV2AndPackFixed.cfg "CopySignalV2AndPackFixed (local EXIT sovereign, cap only scales down, invalid signals fail open, unsafe packs rejected)"
run_must_fail CopySignalV2AndPack.tla CopySignalV2ExitOverrideBuggy.cfg "buggy copy-signal v2 local-exit override" LocalExitAlwaysSovereign
run_must_fail CopySignalV2AndPack.tla CopySignalV2CapScaleUpBuggy.cfg "buggy copy-signal v2 cap scale-up" EffectiveCapWithinLocalCap
run_must_fail CopySignalV2AndPack.tla ConfigPackLiveBypassBuggy.cfg "buggy config pack live bypass" UnsafePackNeverInstalled
run_must_fail CopySignalV2AndPack.tla BlizzFilterInvertBuggy.cfg "buggy blizz filter invert (known do_not_copy included in boost)" DisqualifiedWalletExcludedFromBoost
run_must_fail CopySignalV2AndPack.tla BlizzFailClosedBuggy.cfg "buggy blizz fail-closed fetch (failure excludes wallet)" BlizzFailureFailsOpen

run_must_pass TaExhaustion.tla TaExhaustionFixed.cfg "TA-exhaustion fixed losing gate"
run_must_pass TaExhaustion.tla TaExhaustionWin.cfg "TA-exhaustion profitable liveness"
run_must_pass TaExhaustion.tla TaExhaustionToxic.cfg "TA-exhaustion profit-only blocks losing close"
run_must_fail TaExhaustion.tla TaExhaustionBuggy.cfg "buggy TA-exhaustion" NoLossTaClose
run_must_fail TaExhaustion.tla TaExhaustionHoldBuggy.cfg "buggy TA-exhaustion hold floor" NoImmatureTaClose

run_must_pass Resilience.tla ResilienceFixed.cfg "ResilienceFixed (retry budget, circuit breaker, parked-leg rotation/rejection)"
run_must_fail Resilience.tla ResilienceBuggy.cfg "buggy resilience local strike" LocalErrorDoesNotStrike
run_must_fail Resilience.tla ResilienceCapabilityBuggy.cfg "buggy resilience capability strike" CapabilityNeverStrikes
run_must_fail Resilience.tla ResilienceAuthQuotaBuggy.cfg "buggy resilience auth-quota strike" AuthQuotaNeverStrikes
run_must_fail Resilience.tla ResilienceParkedCallBuggy.cfg "buggy resilience parked-leg call" ParkedLegNeverCalled
run_must_fail Resilience.tla ResilienceAllParkedBuggy.cfg "buggy resilience all-parked call" AllParkedRejectsWithoutCall
run_must_fail Resilience.tla ResilienceTimeoutBuggy.cfg "buggy resilience timeout not retried" TimeoutRetriedWithinBudget
run_must_fail Resilience.tla ResilienceAuthNoParkBuggy.cfg "buggy resilience auth-quota no park" AuthQuotaTerminalParksLeg

run_must_pass CircuitBreakerOwnership.tla CircuitBreakerOwnershipFixed.cfg "CircuitBreakerOwnershipFixed (only half-open trial owner releases claim)"
run_must_fail CircuitBreakerOwnership.tla CircuitBreakerOwnershipBuggy.cfg "buggy CircuitBreaker stale completion clears half-open trial" HalfOpenSingleProbe

run_must_pass TxHistory.tla TxHistoryFixed.cfg "TxHistoryFixed (backfill watermark safety, idempotent replay)"
run_must_fail TxHistory.tla TxHistoryBuggy.cfg "buggy tx-history watermark" WatermarkNeverPastFailure

run_must_pass Reshape.tla ReshapeFixed.cfg "ReshapeFixed (anchor-relative redistribution guards)"
run_must_pass Reshape.tla ReshapeTriggerZero.cfg "ReshapeTriggerZero (trigger 0 disables redistribution)"
run_must_fail Reshape.tla ReshapeBuggy.cfg "buggy reshape (origin drift)" RedistributeOnlyAtTrigger

run_must_pass StaleRead.tla StaleReadFixed.cfg "StaleReadFixed (stale/forced thresholds, suppression, adds blocked, boot grace, mark-provenance peak/accrual/launch gates, timebox, forced-exit liveness)"
run_must_fail StaleRead.tla StaleReadBuggy.cfg "buggy stale-read suppression" BlindMarkExitNeverFires
run_must_fail StaleRead.tla StaleReadBootBuggy.cfg "buggy stale-read boot grace" BootGraceAnchorsAtFirstFailure
run_must_fail StaleRead.tla StaleReadAddBuggy.cfg "buggy stale-read adds blocked" NoStaleAdds
run_must_fail StaleRead.tla StaleReadPeakBuggy.cfg "buggy stale-read equity peak on unknown mark" UnknownMarkNeverRaisesPeak
run_must_fail StaleRead.tla StaleReadAccrualBuggy.cfg "buggy stale-read fee accrual on unknown mark" StaleNeverAccrues
run_must_fail StaleRead.tla StaleReadLaunchTpBuggy.cfg "buggy stale-read launch TP on unknown mark" LaunchTpNeverOnUnknownMark
run_must_fail StaleRead.tla StaleReadLaunchDrawdownBuggy.cfg "buggy stale-read launch drawdown on stale/unknown mark" LaunchDrawdownNeverOnUnknownMark
run_must_fail StaleRead.tla StaleReadTimeboxBuggy.cfg "buggy stale-read timebox suppression" TimeboxNeverSuppressedWhileStale
run_must_fail StaleRead.tla StaleReadForcedBuggy.cfg "buggy stale-read forced-exit block" NoForcedExitBlocked

run_must_pass W15FastExit.tla W15FastExitFixed.cfg "W15FastExitFixed (mark-independent depeg/drain/session/timebox/fee-IL exits fire under stale/hostile gates, EXIT always approved)"
run_must_fail W15FastExit.tla W15FastExitSuppWhileStaleBuggy.cfg "buggy W15 fast-exit suppressed while stale" MarkIndependentExitNeverSuppressed
run_must_fail W15FastExit.tla W15FastExitGateBlockBuggy.cfg "buggy W15 fast-exit blocked by ENTER-only gates/cooldown" MarkIndependentExitNeverSuppressed

run_must_pass FeeDecayExit.tla FeeDecayExitFixed.cfg "FeeDecayExitFixed (normal lane + measured fees + min age + positive peak + strict decay + hold-bias suppression + capital precedence)"
run_must_fail FeeDecayExit.tla FeeDecayExitDisabledBuggy.cfg "buggy fee-decay disabled gate" FeeDecayRequiresEnabled
run_must_fail FeeDecayExit.tla FeeDecayExitUnmeasuredBuggy.cfg "buggy fee-decay unmeasured fees" FeeDecayRequiresMeasured
run_must_fail FeeDecayExit.tla FeeDecayExitLaneBuggy.cfg "buggy fee-decay launch/hot lane" FeeDecayNormalLaneOnly
run_must_fail FeeDecayExit.tla FeeDecayExitPeakBuggy.cfg "buggy fee-decay zero peak" FeeDecayRequiresPositivePeak
run_must_fail FeeDecayExit.tla FeeDecayExitMinAgeBuggy.cfg "buggy fee-decay premature min-age" FeeDecayRespectsMinAge
run_must_fail FeeDecayExit.tla FeeDecayExitDecayBuggy.cfg "buggy fee-decay non-decayed fees" FeeDecayImpliesDecayed
run_must_fail FeeDecayExit.tla FeeDecayExitHoldBiasBuggy.cfg "buggy fee-decay hold-bias suppression" FeeDecayHoldBiasSuppressed
run_must_fail FeeDecayExit.tla FeeDecayExitPriorityBuggy.cfg "buggy fee-decay capital precedence" FeeDecayNeverPreemptsCapital

run_must_pass LaunchStaleNoFee.tla LaunchStaleNoFeeFixed.cfg "LaunchStaleNoFeeFixed (enabled, OOR duration, fresh measured dust fees, priority)"
run_must_fail LaunchStaleNoFee.tla LaunchStaleNoFeeDisabledBuggy.cfg "buggy stale-no-fee disabled gate" StaleNoFeeRequiresEnabled
run_must_fail LaunchStaleNoFee.tla LaunchStaleNoFeeInRangeBuggy.cfg "buggy stale-no-fee in-range fire" StaleNoFeeRequiresOutOfRange
run_must_fail LaunchStaleNoFee.tla LaunchStaleNoFeeMinDurationBuggy.cfg "buggy stale-no-fee within grace" StaleNoFeeRespectsMinOorDuration
run_must_fail LaunchStaleNoFee.tla LaunchStaleNoFeeUnmeasuredBuggy.cfg "buggy stale-no-fee unmeasured fees" StaleNoFeeRequiresMeasuredFees
run_must_fail LaunchStaleNoFee.tla LaunchStaleNoFeeStaleStateBuggy.cfg "buggy stale-no-fee stale state" StaleNoFeeRequiresFreshState
run_must_fail LaunchStaleNoFee.tla LaunchStaleNoFeeHealthyFeesBuggy.cfg "buggy stale-no-fee healthy fees" StaleNoFeeImpliesDustFees
run_must_fail LaunchStaleNoFee.tla LaunchStaleNoFeePriorityBuggy.cfg "buggy stale-no-fee priority preempt" StaleNoFeeYieldsToHigherPriority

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
run_must_pass DlmmProPaper.tla DlmmProPaperFixed.cfg "DlmmProPaperFixed (fail-closed access, close-failure blocks entry, reset generation guards stale refresh)"
run_must_fail DlmmProPaper.tla DlmmProPaperAccessBuggy.cfg "buggy dlmm-pro-paper access bypass" NoUnsafeEntry
run_must_fail DlmmProPaper.tla DlmmProPaperCloseFailBuggy.cfg "buggy dlmm-pro-paper failed-close entry" FailedCloseBlocksEntry
run_must_fail DlmmProPaper.tla DlmmProPaperResetRaceBuggy.cfg "buggy dlmm-pro-paper reset race resurrection" NoStaleResurrection
run_must_pass DlmmProLive.tla DlmmProLiveFixed.cfg "DlmmProLiveFixed (ENTER gate, EXIT sovereignty, loss-cap/timeout cancel, 1..45 ranges)"
run_must_fail DlmmProLive.tla DlmmProLiveEnterBypassBuggy.cfg "buggy dlmm-pro enter gate bypass" LiveGateRequiredForEnter
run_must_fail DlmmProLive.tla DlmmProLiveExitBlockedBuggy.cfg "buggy dlmm-pro exit blocked by enter gate" ExitSovereignty
run_must_fail DlmmProLive.tla DlmmProLiveOrphanLimitBuggy.cfg "buggy dlmm-pro orphaned limit order after loss cap" LossCapCancelsLimitOrder
run_must_pass RaydiumLive.tla RaydiumLiveFixed.cfg "RaydiumLiveFixed (live gate all preconditions, decrease-then-close, priced booking)"
run_must_pass RaydiumLive.tla RaydiumLiveUnpricedFixed.cfg "RaydiumLiveUnpricedFixed (gate open but unpriced: realized never books)"
run_must_fail RaydiumLive.tla RaydiumLiveGateBuggy.cfg "buggy raydium-live gate bypass" NoActionWithoutGate
run_must_fail RaydiumLive.tla RaydiumLiveCloseBuggy.cfg "buggy raydium-live close-before-decrease" CloseOnlyAfterDecrease
run_must_fail RaydiumLive.tla RaydiumLiveUnpricedBuggy.cfg "buggy raydium-live unpriced booking" RealizedOnlyWhenPriced
run_must_pass Venue.tla VenueFixed.cfg "VenueFixed (embedded-fee no double count + locked/partial exit not closed)"
run_must_pass Venue.tla VenueClaimableFixed.cfg "VenueClaimableFixed (claimable-fee mode credits claimed + accrued fees)"
run_must_fail Venue.tla VenueEmbeddedFeeBuggy.cfg "buggy embedded-fee accounting" EmbeddedFeeNoDoubleCount
run_must_fail Venue.tla VenuePartialCloseBuggy.cfg "buggy locked/partial exit" ClosedOnlyAfterCleanExit

run_must_pass Settlement.tla SettlementFixed.cfg "SettlementFixed (v39/v35 direct-leg once, overhead-cover gate, sibling wait + confirmed jobs, actualization gate/residual/negative flag, dyadic chunks)"
run_must_fail Settlement.tla SettlementDoubleCountBuggy.cfg "buggy settlement double-count" SettledCompositionMatches
run_must_fail Settlement.tla SettlementSiblingBuggy.cfg "buggy settlement premature sibling finalization" NoPrematureFinalization
run_must_fail Settlement.tla SettlementChunkBuggy.cfg "buggy settlement chunk drift" ChunkConservation
run_must_fail Settlement.tla SettlementClaimBuggy.cfg "buggy settlement claim race (submit while rival holds lease)" NoSubmitWithoutClaim
run_must_fail Settlement.tla SettlementPauseBuggy.cfg "buggy settlement pause re-read overwrites unpersisted latch" UnpersistedPauseStaysArmed
run_must_fail Settlement.tla SettlementUnconfirmedJobBuggy.cfg "buggy settlement unconfirmed-job finalization" FinalizeRequiresConfirmedJobs
run_must_fail Settlement.tla SettlementOverheadCoverBuggy.cfg "buggy settlement overhead-cover drop" OverheadCoverGate
run_must_fail Settlement.tla SettlementActualizationDriftBuggy.cfg "buggy settlement actualization residual drift" ActualizationResidualIdentity
run_must_fail Settlement.tla SettlementActualizationGateBuggy.cfg "buggy settlement actualization gate drop" ActualizationGateRespected
run_must_fail Settlement.tla SettlementNegativeResidualBuggy.cfg "buggy settlement negative-residual flag suppress" NegativeResidualFlagged
run_must_pass Settlement.tla SettlementExpiryFixed.cfg "SettlementExpiryFixed (blockhash expiry recovery only after finalized height + status proof)"
run_must_fail Settlement.tla SettlementExpiryRaceBuggy.cfg "buggy settlement blockhash-expiry race (re-broadcast while unconfirmed)" NoUnprovenExpiryRecovery

# SettlementPrefixProbe: the dyadic sale-impact prefix walk (½, ¼, ⅛) is bounded
# to three extra quotes and never strands a quotable remainder (the dust floor
# sells anyway), and a partial prefix is strictly smaller than the full amount.
run_must_pass SettlementPrefixProbe.tla SettlementPrefixProbeFixed.cfg "SettlementPrefixProbeFixed (three-quote budget, never strands, proper prefix, full size only when within cap)"
run_must_fail SettlementPrefixProbe.tla SettlementPrefixProbeStrandBuggy.cfg "buggy settlement prefix probe discarding the ⅛ dust floor" NeverStrands
run_must_fail SettlementPrefixProbe.tla SettlementPrefixProbeBudgetBuggy.cfg "buggy settlement prefix probe fourth extra quote" ProbeBudget

run_must_pass PositionsRisk.tla PositionsRiskFixed.cfg "PositionsRiskFixed (per-pool/global caps, aggregate exposure, EXIT precedence, cooldown, no re-entry)"
run_must_fail PositionsRisk.tla PositionsRiskPoolCapBuggy.cfg "buggy positions per-pool cap" PoolCountWithinCap
run_must_fail PositionsRisk.tla PositionsRiskTotalCapBuggy.cfg "buggy positions total-open cap" TotalOpenWithinCap
run_must_fail PositionsRisk.tla PositionsRiskExposureBuggy.cfg "buggy positions exposure cap" PoolExposureWithinCap
run_must_fail PositionsRisk.tla PositionsRiskExitGateBuggy.cfg "buggy positions EXIT gate" ExitAlwaysAllowed
run_must_fail PositionsRisk.tla PositionsRiskRebalanceGateBuggy.cfg "buggy positions REBALANCE gate" EnterOnlyGatesNeverBlockRebalance
run_must_fail PositionsRisk.tla PositionsRiskCooldownBuggy.cfg "buggy positions cooldown ENTER" CooldownBlocksEnter
run_must_fail PositionsRisk.tla PositionsRiskReentryBuggy.cfg "buggy positions same-cycle re-entry" NoSameCycleReentry

run_must_pass Proposals.tla ProposalsFixed.cfg "ProposalsFixed (queue transitions/expiry/replace/queue-full, structural gates, mode rule)"
run_must_fail Proposals.tla ProposalsStaleApproveBuggy.cfg "buggy proposals stale approve" StaleProposalNeverApproved
run_must_fail Proposals.tla ProposalsReplaceApprovedBuggy.cfg "buggy proposals replace approved" ApprovedProposalNeverReplaced
run_must_fail Proposals.tla ProposalsQueueFullBuggy.cfg "buggy proposals queue overflow" QueueFullRejectsInsert
run_must_fail Proposals.tla ProposalsExitDowngradeBuggy.cfg "buggy proposals EXIT downgrade" ExitNeverDowngraded
run_must_fail Proposals.tla ProposalsNonEnterPromotionBuggy.cfg "buggy proposals non-ENTER promotion" NonEnterNeverPromoted
run_must_fail Proposals.tla ProposalsAutonomousApplyBuggy.cfg "buggy proposals autonomous apply" AutonomousNeverApplies

run_must_pass ProposalConsumption.tla ProposalConsumptionFixed.cfg "ProposalConsumptionFixed (3-valued marker, fail-closed unknown read, marker-write failure blocks re-dispatch)"
run_must_fail ProposalConsumption.tla ProposalConsumptionUnknownBuggy.cfg "buggy proposal unknown-marker replay" AtMostOnceExecution
run_must_fail ProposalConsumption.tla ProposalConsumptionMarkerWriteBuggy.cfg "buggy proposal ignored marker-write failure" AtMostOnceExecution

run_must_pass TxLanding.tla TxLandingFixed.cfg "TxLandingFixed (processed provisional, durable errors, proven expiry, already-processed evidence, refusal isolation)"
run_must_fail TxLanding.tla TxLandingProcessedErrorBuggy.cfg "buggy tx-landing processed-error terminal" NoDuplicateSubmitAfterProvisionalError
run_must_fail TxLanding.tla TxLandingRefusalBuggy.cfg "buggy tx-landing refusal fallback" RefusalWithholdsReadPool
run_must_fail TxLanding.tla TxLandingPostExpiryReadBuggy.cfg "buggy tx-landing expiry without post-expiry read" ExpiredOnlyWhenProvenNonExecution

run_must_pass DailyDrawdownLatch.tla DailyDrawdownLatchFixed.cfg "DailyDrawdownLatchFixed (recovery-only resolution, unknown SOL hold, resolve/arm exclusivity)"
run_must_fail DailyDrawdownLatch.tla DailyDrawdownLatchRolloverBuggy.cfg "buggy drawdown rollover resolve" ResolvedImpliesRecovered

run_must_pass Cooldown.tla CooldownFixed.cfg "CooldownFixed (OOR escalation, density band, OOR count preserved, max horizon merge, ENTER-only block)"
run_must_fail Cooldown.tla CooldownOorEscalationBuggy.cfg "buggy cooldown OOR escalation" OorEscalationEscalates
run_must_fail Cooldown.tla CooldownLowYieldResetBuggy.cfg "buggy cooldown low-yield OOR reset" LowYieldPreservesOorCount
run_must_fail Cooldown.tla CooldownDensityBandBuggy.cfg "buggy cooldown density band" FeeDensityBandMonotone
run_must_fail Cooldown.tla CooldownHorizonBuggy.cfg "buggy cooldown horizon merge" HorizonMergeIsMax
run_must_fail Cooldown.tla CooldownExitHorizonBuggy.cfg "buggy cooldown exit horizon replace" HorizonMergeIsMax
run_must_fail Cooldown.tla CooldownEnterBuggy.cfg "buggy cooldown ENTER block" CooldownBlocksEnter
run_must_fail Cooldown.tla CooldownExitBuggy.cfg "buggy cooldown EXIT block" CooldownNeverBlocksExit
run_must_pass Cooldown.tla CooldownLedgerFixed.cfg "CooldownLedgerFixed (failed closed-ledger read blocks ENTER, EXIT independent)"
run_must_fail Cooldown.tla CooldownLedgerBuggy.cfg "buggy cooldown ledger read fallback" UnreadableLedgerBlocksEnter
run_must_pass Cooldown.tla CooldownReadFailFixed.cfg "CooldownReadFailFixed (failed existing-cooldown read defers arms, horizon never shrinks)"
run_must_fail Cooldown.tla CooldownReadFailBuggy.cfg "buggy cooldown arm on read error" ArmNeverShrinksOnReadError
run_must_pass Cooldown.tla CooldownStaleCloseFixed.cfg "CooldownStaleCloseFixed (stale closes never retroactively arm the breaker)"
run_must_fail Cooldown.tla CooldownStaleCloseBuggy.cfg "buggy cooldown stale-close retroactive arm" StaleCloseNeverArms

# CooldownMergeTie: two positions exiting ONE pool in one cycle both write the
# pool row (an INSERT OR REPLACE). Every writer merges by MAX horizon and a
# horizon TIE keeps the reason already persisted, so a second exit cannot
# relabel an active OOR cooldown as low-yield and erase the escalation history.
run_must_pass CooldownMergeTie.tla CooldownMergeTieFixed.cfg "CooldownMergeTieFixed (max horizon, max OOR count, tie keeps persisted reason)"
run_must_fail CooldownMergeTie.tla CooldownMergeTieBuggy.cfg "buggy cooldown merge tie rewrites reason" TieKeepsPersistedReason
run_must_fail CooldownMergeTie.tla CooldownMergeTieShrinkBuggy.cfg "buggy cooldown merge shorter horizon replaces" HorizonIsMax

run_must_pass SystemOneBudget.tla SystemOneBudgetFixed.cfg "SystemOneBudgetFixed (atomic check+reserve, local-refusal rollback)"
run_must_fail SystemOneBudget.tla SystemOneBudgetBuggy.cfg "buggy System One split check/reserve" BudgetCapRespected

run_must_pass SettlementLedger.tla SettlementLedgerFixed.cfg "SettlementLedgerFixed (failed ledger read creates no orphan job, readable empty ledger permits)"
run_must_fail SettlementLedger.tla SettlementLedgerBuggy.cfg "buggy settlement ledger fallback" NoJobOnUnreadableLedger

run_must_pass FeeConversionLineage.tla FeeConversionLineageFixed.cfg "FeeConversionLineageFixed (active fee inventory reserved, terminal sale replaces the claim booking once)"
run_must_fail FeeConversionLineage.tla FeeConversionLineageSweepActiveBuggy.cfg "fee lineage sweeps still-queued claim inventory" PendingInventoryNeverSwept
run_must_fail FeeConversionLineage.tla FeeConversionLineageSkipDebitBuggy.cfg "fee lineage double count (proceeds plus booking)" InventoryCountedOnce
run_must_fail FeeConversionLineage.tla FeeConversionLineageDoubleDebitBuggy.cfg "fee lineage debit applied twice on refinalize" DebitAtMostOnce

run_must_pass NetBleed.tla NetBleedFixed.cfg "NetBleedFixed (in-range, genuine observation, known strictly-negative signed net)"
run_must_pass NetBleed.tla NetBleedWin.cfg "NetBleedWin (genuine in-range negative-carry runner eventually closes)"
run_must_fail NetBleed.tla NetBleedGraceOnlyBuggy.cfg "buggy net-bleed grace-only above-range kill" NetBleedRequiresInRange
run_must_fail NetBleed.tla NetBleedNoGraceBuggy.cfg "buggy net-bleed no observation/grace" NetBleedNeedsObservation
run_must_fail NetBleed.tla NetBleedClampZeroBuggy.cfg "buggy net-bleed clamped-zero floor" NetBleedImpliesNegativeNet
run_must_fail NetBleed.tla NetBleedUnknownVotesBuggy.cfg "buggy net-bleed unknown inputs vote" NetBleedUnknownQuiet

run_must_pass RunnerDipLifecycle.tla RunnerDipLifecycleFixed.cfg "RunnerDipLifecycleFixed (dip fill evidence, net-bleed/chase-up/relist gates)"
run_must_fail RunnerDipLifecycle.tla DipNetBleedUnfilledBuggy.cfg "buggy dip net-bleed unfilled" UnfilledNeverFeeExited
run_must_fail RunnerDipLifecycle.tla DipChaseFilledBuggy.cfg "buggy dip chase-up filled" ChaseUpOnlyProvablyUnfilled
run_must_fail RunnerDipLifecycle.tla DipRelistUnfilledBuggy.cfg "buggy dip relist unfilled" RelistOnlyFilled

run_must_pass RwaMarketHours.tla RwaMarketHoursFixed.cfg "RwaMarketHoursFixed (closed RWA blocks ENTER + exits open positions, mark-independent)"
run_must_pass RwaMarketHours.tla RwaMarketHoursOpenFixed.cfg "RwaMarketHoursOpenFixed (open US session allows ENTER, no EXIT)"
run_must_fail RwaMarketHours.tla RwaMarketHoursIgnoreEnterBuggy.cfg "buggy rwa guard ignores closed-session ENTER block" ClosedRwaBlocksEnter
run_must_fail RwaMarketHours.tla RwaMarketHoursExitWithoutOpenBuggy.cfg "buggy rwa guard exits without an open position" ExitRequiresOpenPosition
run_must_fail RwaMarketHours.tla RwaMarketHoursBlockWhenOpenBuggy.cfg "buggy rwa guard blocks open-session ENTER" OpenSessionNeverBlocks

# EvmMicroCanary: the Base/BSC EVM live micro-canary contract (size and slot
# caps, exact-only approvals incl. the BSC USDT non-zero reset, eth_call
# preflight before every submit, strictly sequential nonces, and EXIT
# sovereignty while the live switch is off / gas is high / the book is full).
run_must_pass EvmMicroCanary.tla EvmMicroCanaryFixed.cfg "EvmMicroCanaryFixed (size/slot caps, exact allowance, preflight, strict nonces, EXIT sovereignty)"
run_must_fail EvmMicroCanary.tla EvmMicroCanarySizeCapBuggy.cfg "buggy EVM canary size cap" SizeCapRespected
run_must_fail EvmMicroCanary.tla EvmMicroCanarySlotCapBuggy.cfg "buggy EVM canary slot cap" SlotCapRespected
run_must_fail EvmMicroCanary.tla EvmMicroCanaryUnlimitedApproveBuggy.cfg "buggy EVM canary unlimited approval" NoUnlimitedApprove
run_must_fail EvmMicroCanary.tla EvmMicroCanarySkipPreflightBuggy.cfg "buggy EVM canary skipped preflight" PreflightBeforeSubmit
run_must_fail EvmMicroCanary.tla EvmMicroCanaryNonceGapBuggy.cfg "buggy EVM canary nonce gap" NonceStrictlySequential
run_must_fail EvmMicroCanary.tla EvmMicroCanaryExitBlockedBuggy.cfg "buggy EVM canary blocked exit" ExitNeverBlocked

# EvmCanaryLane: the autonomous EVM micro-canary LANE policy above that
# contract (Wave 9C-1) — one 1-slot lane over a non-empty operator allowlist,
# unknown mint broadcasts blocking new opens until reconciled, daily
# entry/loss/gas caps gating ENTER only, closes booked exactly once with the
# seat vacated, and EXIT sovereignty under a disabled lane switch, a cleared
# allowlist, exhausted caps, an armed cooldown and a diverging paper shadow.
run_must_pass EvmCanaryLane.tla EvmCanaryLaneFixed.cfg "EvmCanaryLaneFixed (one slot, allowlist, pending block, daily caps, booked-once close, sovereign EXIT)"
run_must_fail EvmCanaryLane.tla EvmCanaryLaneDoubleOpenBuggy.cfg "buggy EVM canary lane double open" AtMostOneOpen
run_must_fail EvmCanaryLane.tla EvmCanaryLaneExitBlockedBuggy.cfg "buggy EVM canary lane exit blocked by paper shadow" ExitAlwaysAllowed
run_must_fail EvmCanaryLane.tla EvmCanaryLanePendingOpenBuggy.cfg "buggy EVM canary lane opens while a broadcast is pending" UnknownMintBlocksOpen
run_must_fail EvmCanaryLane.tla EvmCanaryLaneDisabledEntryBuggy.cfg "buggy EVM canary lane enters while disabled" NoOpenWhenDisabled
run_must_fail EvmCanaryLane.tla EvmCanaryLaneLossCapBuggy.cfg "buggy EVM canary lane enters past the daily loss cap" LossCapBlocksEntryOnly
run_must_fail EvmCanaryLane.tla EvmCanaryLaneRetainSlotBuggy.cfg "buggy EVM canary lane retains a closed seat" ClosedOnce
run_must_fail EvmCanaryLane.tla EvmCanaryLaneAllowlistBuggy.cfg "buggy EVM canary lane enters without the allowlist" NoOpenWithoutPools

# WaveRidingExit: the wave-riding exit state machine (#554), 1:1 with
# engine/wave-riding-exit.ts and engine/cycle/wave-riding-exit-gate.ts. A fixed
# machine always exits on a post-entry security breach or hard loss cap
# (pnlBps <= -HardStopBps, never gated behind minHold/armed/trailing), keeps
# peak monotonic while open, never loosens an armed trailing floor, and fails
# closed on unknown observations (ratchet untouched, hold-unknown).
run_must_pass WaveRidingExit.tla WaveRidingExitFixed.cfg "WaveRidingExitFixed (security/hard-loss-cap exits, monotonic peak, floor ratchet, unknown fail-closed)"
run_must_fail WaveRidingExit.tla WaveRidingExitSecurityBuggy.cfg "buggy wave-riding security breach suppressed when armed/pre-minHold" SecurityBreachAlwaysExits
run_must_fail WaveRidingExit.tla WaveRidingExitHardStopBuggy.cfg "buggy wave-riding hard loss cap gated behind minHold" HardStopAlwaysExits
run_must_fail WaveRidingExit.tla WaveRidingExitPeakRegressBuggy.cfg "buggy wave-riding peak regresses to current pnl" PeakMonotonic
run_must_fail WaveRidingExit.tla WaveRidingExitFloorLoosenBuggy.cfg "buggy wave-riding armed floor loosens on pullback" FloorNeverLoosens
run_must_fail WaveRidingExit.tla WaveRidingExitUnknownMutateBuggy.cfg "buggy wave-riding unknown observation mutates state/exits" UnknownObsPreservesState

# NetEvEntryGate: the unified Net-EV entry gate (#1319 Wave 5), 1:1 with
# engine/net-ev-entry.ts. Unknown inputs fail closed, below-MinNet Net-EV and
# low fee/cost ratio (incl. measured zero cost with zero fees) never enter,
# ENTER chains into a real open position, and a due EXIT is never blocked by
# the ENTER-only gate.
run_must_pass NetEvEntryGate.tla NetEvEntryGateFixed.cfg "NetEvEntryGateFixed (unknown fail-closed, below-MinNet rejected, fee/cost floor incl. zero cost, EXIT sovereign)"
run_must_fail NetEvEntryGate.tla NetEvEntryGateUnknownBuggy.cfg "buggy net-ev unknown inputs enter" UnknownNeverEnters
run_must_fail NetEvEntryGate.tla NetEvEntryGateBelowMinNetBuggy.cfg "buggy net-ev below-MinNet Net-EV enters" BelowMinNetNeverEnters
run_must_fail NetEvEntryGate.tla NetEvEntryGateLowRatioBuggy.cfg "buggy net-ev low fee/cost ratio enters" LowRatioNeverEnters
run_must_fail NetEvEntryGate.tla NetEvEntryGateExitBlockedBuggy.cfg "buggy net-ev blocks due EXIT" ExitNeverBlockedByNetEv

# CapitalPolicy: the AX-CAP derived capital policy (Issue #888, PR #1310 /
# #1326), 1:1 with engine/capital-policy.ts and engine/capital-policy-integer.ts.
# A refused policy never admits a new ENTER, a derived ticket respects the
# effective floor and the static/deployed ceilings, ticket * maxPositions respects the
# deployed cap, and an open position needing EXIT is never suppressed when
# equity drops and the policy becomes refused.
run_must_pass CapitalPolicy.tla CapitalPolicyFixed.cfg "CapitalPolicyFixed (refused never enters, ticket floor/ceiling, deployed cap, EXIT sovereign under refusal)"
run_must_fail CapitalPolicy.tla CapitalPolicyRefusedEnterBuggy.cfg "buggy capital policy allows ENTER while refused" RefusedNeverEnters
run_must_fail CapitalPolicy.tla CapitalPolicyFloorBuggy.cfg "buggy capital policy ignores ticket floor" TicketRespectsFloor
run_must_fail CapitalPolicy.tla CapitalPolicyCeilingBuggy.cfg "buggy capital policy ignores ticket ceiling" TicketRespectsCeiling
run_must_fail CapitalPolicy.tla CapitalPolicyDeployedCapBuggy.cfg "buggy capital policy ignores deployed cap" DeployedRespectsCap
run_must_fail CapitalPolicy.tla CapitalPolicyExitBlockedBuggy.cfg "buggy capital policy blocks EXIT on refusal" ExitNeverBlockedByCapitalRefusal

# WinAwareChurnCap: the win-aware daily churn cap (PR #1312), 1:1 with
# engine/churn-guard.ts resolveEffectiveDailyChurnCap. Only a measured win
# elevates the cap to winCap; loss/unpriced/none fail closed to baseCap, no
# ENTER exceeds the effective cap (even on a winning streak), and a due EXIT
# is never blocked by the churn cap.
run_must_pass WinAwareChurnCap.tla WinAwareChurnCapFixed.cfg "WinAwareChurnCapFixed (loss/unpriced fail closed, entries within effective cap, EXIT never blocked)"
run_must_fail WinAwareChurnCap.tla WinAwareChurnCapLossBonusBuggy.cfg "buggy churn cap applies win bonus after a loss" LossNeverGetsWinBonus
run_must_fail WinAwareChurnCap.tla WinAwareChurnCapUnpricedBonusBuggy.cfg "buggy churn cap applies win bonus on unpriced/none" UnpricedNeverGetsWinBonus
run_must_fail WinAwareChurnCap.tla WinAwareChurnCapExceedBuggy.cfg "buggy churn cap allows ENTER beyond effective cap" EntriesNeverExceedEffectiveCap
run_must_fail WinAwareChurnCap.tla WinAwareChurnCapExitBlockedBuggy.cfg "buggy churn cap blocks due EXIT" ExitNeverBlockedByChurnCap

# PostEntrySecurity: the continuous post-entry security re-check for held
# positions (Issue #554 Track 1, PR #1335), 1:1 with
# engine/post-entry-security-recheck.ts, engine/cycle/post-entry-security-gate.ts,
# engine/cycle/live-exit-evaluation.ts pushPostEntrySecurityExit and
# engine/cycle/program-policy.ts classifyExitCooldownTrigger. A blacklist hit
# is never exempted, Jupiter isSus / GoPlus hard risk beat a verified Data API
# flag, a provider outage ("unknown") defers freeze-only liquidation, a
# stablecoin or verified freeze leg is exempt, a [post-entry-security] EXIT
# keeps its tag on a pre-existing hot-window EXIT and arms the long loss-cap
# cooldown at MIN_REENTRY_COOLDOWN_MS = 0, blocking immediate re-entry.
run_must_pass PostEntrySecurity.tla PostEntrySecurityFixed.cfg "PostEntrySecurityFixed (blacklist never exempted, hard risk beats verified, outage defers freeze, stablecoin/verified exempt, security tag arms loss-cap cooldown at zero min)"
run_must_fail PostEntrySecurity.tla PostEntrySecurityBlacklistExemptBuggy.cfg "buggy post-entry security exempts blacklist on stablecoin/verified leg" BlacklistAlwaysExits
run_must_fail PostEntrySecurity.tla PostEntrySecurityHardRiskExemptBuggy.cfg "buggy post-entry security exempts hard risk when datapi verified" HardRiskBeatsVerified
run_must_fail PostEntrySecurity.tla PostEntrySecurityOutageLiquidateBuggy.cfg "buggy post-entry security liquidates freeze on provider outage" ProviderOutageDefersFreezeExit
run_must_fail PostEntrySecurity.tla PostEntrySecurityFreezeExemptBuggy.cfg "buggy post-entry security ignores freeze exemption" StablecoinOrVerifiedFreezeExempt
run_must_fail PostEntrySecurity.tla PostEntrySecurityCooldownLostBuggy.cfg "buggy post-entry security drops tag on pre-existing exit (cooldown lost)" SecurityExitArmsCooldownAtZeroMin

# NormalBidAskFlip: abstract lifecycle model of the normal-lane Below-Spot SOL
# Bid -> Maker-Unwind Ask Flip (positionMode "normal-bidask" +
# MAKER_UNWIND_ENABLED + SINGLE_SIDED_OOR_ABOVE_EXIT_ENABLED with matured
# grace), aligned with engine/normal-bidask-lifecycle.ts,
# engine/cycle/live-maker-unwind-wiring.ts, engine/cycle/live-exit-evaluation.ts
# and engine/cycle/live-rebalance-evaluation.ts. Unfilled above-band bids are
# never chased or prematurely locked, phase-1 security/loss-cap EXITs override
# an active Ask, the Ask lower edge is strictly above the active bin, timeout
# forces the taker EXIT, and a filled bid recovering above its band is never
# blocked from taking the OOR-above profit lock.
run_must_pass NormalBidAskFlip.tla NormalBidAskFlipFixed.cfg "NormalBidAskFlipFixed (unfilled no chase/lock, sovereign override, Ask above active, timeout taker exit, filled OOR-above lock)"
run_must_fail NormalBidAskFlip.tla NormalBidAskFlipUnfilledChaseBuggy.cfg "buggy normal-bidask unfilled chase/premature lock" UnfilledBidNeverChasesOrPrematureLocks
run_must_fail NormalBidAskFlip.tla NormalBidAskFlipSovereignSuppressBuggy.cfg "buggy normal-bidask sovereign exit suppressed in maker Ask" SecurityOrLossCapAlwaysOverridesMakerAsk
run_must_fail NormalBidAskFlip.tla NormalBidAskFlipAskAtActiveBuggy.cfg "buggy normal-bidask Ask placed at active bin" MakerAskStrictlyAboveActive
run_must_fail NormalBidAskFlip.tla NormalBidAskFlipAskTimeoutBuggy.cfg "buggy normal-bidask Ask timeout fallback dropped" MakerAskTimeoutForcesTakerExit
run_must_fail NormalBidAskFlip.tla NormalBidAskFlipFilledLockBlockedBuggy.cfg "buggy normal-bidask filled bid blocked from OOR-above lock" FilledBidNeverBlockedFromOorAboveLock

# NormalBidAskFilledTimebox: exhaustive decision-table model of the opt-in
# filled-position time stop (`NORMAL_BIDASK_FILLED_MAX_HOLD_HOURS`), aligned
# with engine/normal-bidask-lifecycle.ts `filledTimeboxExitFires`, the Lean
# `filled_timebox_exit` laws and the Blood `filled_timebox_exit` kernel. A
# zero limit is inert, an unfilled or recovered bid never exits, EXIT needs
# the age threshold, and an older unrecovered fill never relaxes back to HOLD.
run_must_pass NormalBidAskFilledTimebox.tla NormalBidAskFilledTimeboxFixed.cfg "NormalBidAskFilledTimeboxFixed (default-off inert, guards active, monotone age)"
run_must_pass NormalBidAskFilledTimebox.tla NormalBidAskFilledTimeboxOnFixed.cfg "NormalBidAskFilledTimeboxOnFixed (armed: only unrecovered filled exits at/after limit)"
run_must_fail NormalBidAskFilledTimebox.tla NormalBidAskFilledTimeboxMaxHoldOffBuggy.cfg "buggy normal-bidask filled timebox zero limit not inert" DefaultOffInert
run_must_fail NormalBidAskFilledTimebox.tla NormalBidAskFilledTimeboxUnfilledBuggy.cfg "buggy normal-bidask filled timebox closes an unfilled bid" UnfilledNeverExits
run_must_fail NormalBidAskFilledTimebox.tla NormalBidAskFilledTimeboxRecoveredBuggy.cfg "buggy normal-bidask filled timebox closes a recovered bid" RecoveredNeverExits
run_must_fail NormalBidAskFilledTimebox.tla NormalBidAskFilledTimeboxAgeWindowBuggy.cfg "buggy normal-bidask filled timebox relaxes older EXIT to HOLD" FilledTimeboxAgeMonotone

TLA_JOBS="${TLA_JOBS:-}"
if [ -z "$TLA_JOBS" ]; then
  TLA_JOBS="$(nproc 2>/dev/null || getconf _NPROCESSORS_ONLN 2>/dev/null || echo 4)"
fi
case "$TLA_JOBS" in
  ''|*[!0-9]*|0)
    echo "FAIL: TLA_JOBS must be a positive integer (got: $TLA_JOBS)"
    exit 1
    ;;
esac

echo "== TLA+ running ${#JOB_CFG[@]} configs with $TLA_JOBS parallel workers =="
for i in "${!JOB_CFG[@]}"; do
  run_job "$i" &
  while [ "$(jobs -rp | wc -l)" -ge "$TLA_JOBS" ]; do
    wait -n || true
  done
done
wait || true

FAILED=0
for i in "${!JOB_CFG[@]}"; do
  if [ -f "$WORK/job-$i.out" ]; then
    cat "$WORK/job-$i.out"
    if grep -q '^FAIL:' "$WORK/job-$i.out"; then
      FAILED=1
    fi
  else
    echo "FAIL: ${JOB_LABEL[$i]} produced no result"
    FAILED=1
  fi
done
if [ "$FAILED" -ne 0 ]; then
  exit 1
fi

# Registry completeness (executed set): every .cfg under native/tla/ must
# have been registered and executed above. The preflight at the top already
# checks the registrations statically; this re-checks what actually ran. An
# unregistered config would silently drop a model or a negative control.
ACTUAL_CFGS="$(cd "$TLA_DIR" && ls -1 *.cfg | LC_ALL=C sort)"
REGISTERED_CFGS="$(printf '%s\n' "${EXECUTED_CFGS[@]}" | LC_ALL=C sort)"
if [ "$ACTUAL_CFGS" != "$REGISTERED_CFGS" ]; then
  echo "FAIL: native/tla/ configs and scripts/tla-verify.sh registrations differ"
  echo "--- on disk ---"
  printf '%s\n' "$ACTUAL_CFGS"
  echo "--- registered ---"
  printf '%s\n' "$REGISTERED_CFGS"
  exit 1
fi
echo "== TLA+ registry complete: ${#EXECUTED_CFGS[@]} configs executed, 0 Java =="
