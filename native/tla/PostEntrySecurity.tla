---- MODULE PostEntrySecurity ----
\* Formal model of the continuous post-entry security re-check for held
\* positions (Issue #554 Track 1, PR #1335), 1:1 with:
\*   engine/post-entry-security-recheck.ts  evaluatePostEntrySecurityRecheck /
\*                                          evaluateFreeze / POST_ENTRY_SECURITY_TAG
\*   engine/cycle/post-entry-security-gate.ts evaluatePostEntrySecurityExit
\*   engine/cycle/live-exit-evaluation.ts   pushPostEntrySecurityExit (augments a
\*                                          pre-existing EXIT reason, single decision)
\*   engine/cycle/program-policy.ts         classifyExitCooldownTrigger (via
\*                                          internal isLossClassCooldownExit: the
\*                                          [post-entry-security] tag is a
\*                                          loss-class exit -> long "loss-cap"
\*                                          cooldown floored against
\*                                          MIN_REENTRY_COOLDOWN_MS)
\*
\* Abstraction boundary: the TS evaluator evaluates both legs (tokenX, tokenY)
\* and allows simultaneous signals across classes; this spec models a single
\* representative leg with mutually exclusive non-freeze flag classes
\* (`FlagKinds`) to verify precedence, tri-state freeze deferral, exemptions,
\* existing-EXIT tag preservation, and loss-cap cooldown arming at zero
\* `MinReentryCooldown` (when `LossCapCooldown > 0`).
\*
\* Precedence (identical to the evaluator):
\*   1. Blacklist (Data API is_blacklisted OR local/deployer hit) — NEVER
\*      exempted by stablecoin allowlist, verified flags, or provider outages.
\*   2. Jupiter audit.isSus — checked BEFORE any verified exemption.
\*   3. GoPlus contract-level hard risk — checked BEFORE any verified exemption.
\*   4. Untrusted freeze authority — only on a POSITIVE freeze signal
\*      (freezeSignal = "enabled"); disabled/unknown never charge a leg. A
\*      freeze-enabled leg is EXEMPT when stablecoin = TRUE, datapiVerif =
\*      "verified", or jupVerif = "verified". A tri-state provider OUTAGE
\*      (datapiVerif = "unknown" OR jupVerif = "unknown") DEFERS freeze-only
\*      liquidation (fail-safe). Only a non-stablecoin leg with BOTH
\*      verification sources confirmed "unverified" forces "untrusted-freeze".
\*   5. smartScreening = TRUE (FREEZE_SMART_SCREENING) exempts freeze-only legs
\*      entirely (matching pre-entry admission of unknown freeze legs), while
\*      blacklist/hard-risk keep their force-EXIT teeth.
\*
\* The model is a multi-cycle held-position lifecycle:
\*   ~open -> Enter (open' = TRUE) -> Check (one security re-check per cycle:
\*   any positive signal emits/augments a single EXIT decision carrying the
\*   [post-entry-security] tag and arms the long "loss-cap" cooldown; a clean
\*   non-exiting check can advance via NextCycle to run another Check on a
\*   later cycle) -> CloseExit -> CooldownClear (the long horizon elapses) ->
\*   Enter again.
\*
\* Switches (all FALSE = fixed production policy; each TRUE isolates exactly
\* one negative control):
\*   AllowBlacklistExempt           TRUE = blacklist hit exempted by stablecoin/
\*                                        verified leg
\*                                        (BlacklistAlwaysExits fails)
\*   AllowHardRiskExempt            TRUE = Jupiter isSus / GoPlus hard-risk
\*                                        exempted when datapiVerif = "verified"
\*                                        (HardRiskBeatsVerified fails)
\*   LiquidateOnProviderOutage      TRUE = freeze leg liquidates when a provider
\*                                        verification is "unknown" instead of
\*                                        deferring (ProviderOutageDefersFreezeExit fails)
\*   IgnoreFreezeExemption          TRUE = stablecoin/verified freeze leg not
\*                                        exempt (StablecoinOrVerifiedFreezeExempt fails)
\*   DropSecurityTagOnExistingExit  TRUE = a pre-existing hot-window EXIT keeps
\*                                        its reason and drops the security tag
\*                                        (SecurityExitArmsCooldownAtZeroMin fails)
\*
\* Run:
\*   bunx everystate -config PostEntrySecurityFixed.cfg PostEntrySecurity.tla
\*   bunx everystate -config PostEntrySecurityBlacklistExemptBuggy.cfg PostEntrySecurity.tla
\*   bunx everystate -config PostEntrySecurityHardRiskExemptBuggy.cfg PostEntrySecurity.tla
\*   bunx everystate -config PostEntrySecurityOutageLiquidateBuggy.cfg PostEntrySecurity.tla
\*   bunx everystate -config PostEntrySecurityFreezeExemptBuggy.cfg PostEntrySecurity.tla
\*   bunx everystate -config PostEntrySecurityCooldownLostBuggy.cfg PostEntrySecurity.tla

EXTENDS Integers

CONSTANTS
  MaxSteps,                        \* bounded action steps
  MinReentryCooldown,              \* MIN_REENTRY_COOLDOWN_MS (0 in the model)
  LossCapCooldown,                 \* LOSS_CAP_COOLDOWN_MS (> 0 in the model)
  AllowBlacklistExempt,            \* defect: blacklist exempted by stablecoin/verified
  AllowHardRiskExempt,             \* defect: hard risk exempted by datapi verified
  LiquidateOnProviderOutage,       \* defect: freeze leg liquidates on unknown provider
  IgnoreFreezeExemption,           \* defect: stablecoin/verified freeze not exempt
  DropSecurityTagOnExistingExit    \* defect: pre-existing EXIT drops security tag

MaxInt(a, b) == IF a >= b THEN a ELSE b

\* Mirrors blood-exit-pipeline.ts: loss-cap trigger floors LossCapCooldown
\* against MinReentryCooldown (when LossCapCooldown > 0); non-loss exits use
\* only MinReentryCooldown.
EffectiveCooldown(isSecExit) ==
  IF isSecExit /\ LossCapCooldown > 0
  THEN MaxInt(LossCapCooldown, MinReentryCooldown)
  ELSE MinReentryCooldown

VerificationStatuses == {"verified", "unverified", "unknown"}
FreezeSignals == {"enabled", "disabled", "unknown"}
SignalKinds == {"datapi-blacklisted", "blacklist-hit", "jupiter-sus",
                "goplus-hard-risk", "untrusted-freeze"}
ExitReasons == {"none", "hot-timebox", "security-exit"}
FlagKinds == {"none", "datapi-black", "local-black", "jupiter-sus", "goplus-hard"}

\* The fixed security verdict for one observation record, 1:1 with
\* evaluatePostEntrySecurityRecheck. Precedence: blacklist (never exempted) ->
\* Jupiter isSus -> GoPlus hard risk -> freeze-only check.
Verdict(obs) ==
  LET blacklistHit ==
        ((obs.fl = "datapi-black") \/ (obs.fl = "local-black")) /\
        ~(AllowBlacklistExempt /\ (obs.st \/ obs.dv = "verified"))
      hardRiskHit ==
        (obs.fl = "jupiter-sus" \/ obs.fl = "goplus-hard") /\
        ~(AllowHardRiskExempt /\ obs.dv = "verified")
      freezeHit ==
        obs.fs = "enabled" /\ ~obs.sm /\
        (IgnoreFreezeExemption \/ ~(obs.st \/ obs.dv = "verified" \/ obs.jv = "verified")) /\
        ((obs.dv /= "unknown" /\ obs.jv /= "unknown") \/ LiquidateOnProviderOutage)
  IN IF blacklistHit
     THEN (IF obs.fl = "datapi-black" THEN "datapi-blacklisted" ELSE "blacklist-hit")
     ELSE IF hardRiskHit
     THEN (IF obs.fl = "jupiter-sus" THEN "jupiter-sus" ELSE "goplus-hard-risk")
     ELSE IF freezeHit THEN "untrusted-freeze"
     ELSE "none"

VARIABLES
  open,                 \* a position is currently held
  datapiVerif,          \* Data API is_verified tri-state for the freeze leg
  jupVerif,             \* Jupiter isVerified tri-state for the freeze leg
  freezeSignal,         \* normalized freeze authority signal for the leg
  isStablecoin,         \* leg is in STABLECOIN_MINTS (allowlist exemption)
  smartScreening,       \* FREEZE_SMART_SCREENING
  flags,                \* blacklist / hard-risk signal class (or "none")
  checked,              \* this cycle's security re-check has run
  securitySignal,       \* last security verdict kind (or "none")
  exitReason,           \* single decision reason: "none" | "hot-timebox" | "security-exit"
  lastExitWasSecurity,  \* the most recent closed EXIT carried [post-entry-security]
  cooldownArmed,        \* long "loss-cap" cooldown armed on close
  steps                 \* bounded step counter

vars ==
  <<open, datapiVerif, jupVerif, freezeSignal, isStablecoin, smartScreening,
    flags, checked, securitySignal, exitReason, lastExitWasSecurity,
    cooldownArmed, steps>>

Init ==
  /\ open = FALSE
  /\ datapiVerif = "unknown"
  /\ jupVerif = "unknown"
  /\ freezeSignal = "unknown"
  /\ isStablecoin = FALSE
  /\ smartScreening = FALSE
  /\ flags = "none"
  /\ securitySignal = "none"
  /\ exitReason = "none"
  /\ checked = FALSE
  /\ lastExitWasSecurity = FALSE
  /\ cooldownArmed = FALSE
  /\ steps = 0

\* ENTER a held position when flat and outside a cooldown.
Enter ==
  /\ steps < MaxSteps
  /\ ~open
  /\ ~cooldownArmed
  /\ open' = TRUE
  /\ exitReason' = "none"
  /\ checked' = FALSE
  /\ securitySignal' = "none"
  /\ lastExitWasSecurity' = FALSE
  /\ steps' = steps + 1
  /\ UNCHANGED <<datapiVerif, jupVerif, freezeSignal, isStablecoin,
                 smartScreening, flags, cooldownArmed>>

\* One post-entry security re-check for the held position: choose any fresh
\* input record, compute the verdict, record it, and (when positive) emit a
\* SINGLE EXIT decision carrying the security tag. A pre-existing hot-window
\* EXIT keeps one decision whose reason is augmented with the security tag
\* (confidence 1) so the long loss-cap cooldown applies on close; the
\* DropSecurityTagOnExistingExit defect models losing that tag on the merge.
Check ==
  /\ steps < MaxSteps
  /\ open
  /\ ~checked
  /\ \E obs \in { [ dv |-> dv, jv |-> jv, fs |-> fs, st |-> st, sm |-> sm,
                     fl |-> fl, he |-> he ]
                  : dv \in VerificationStatuses, jv \in VerificationStatuses,
                    fs \in FreezeSignals, st, sm, he \in BOOLEAN,
                    fl \in FlagKinds }:
       /\ LET verdict == Verdict(obs)
              taggedDecision ==
                verdict /= "none" /\ ~(obs.he /\ DropSecurityTagOnExistingExit)
          IN /\ datapiVerif' = obs.dv
             /\ jupVerif' = obs.jv
             /\ freezeSignal' = obs.fs
             /\ isStablecoin' = obs.st
             /\ smartScreening' = obs.sm
             /\ flags' = obs.fl
             /\ securitySignal' = verdict
             /\ exitReason' =
                  IF taggedDecision THEN "security-exit"
                  ELSE IF obs.he THEN "hot-timebox"
                  ELSE "none"
             /\ checked' = TRUE
       /\ steps' = steps + 1
  /\ UNCHANGED <<open, lastExitWasSecurity, cooldownArmed>>

\* Advance a clean, non-exiting held position into the next scan cycle so a
\* subsequent Check can observe newly arriving security signals (preserving
\* any queued EXIT by guarding on exitReason = "none").
NextCycle ==
  /\ steps < MaxSteps
  /\ open
  /\ checked
  /\ exitReason = "none"
  /\ checked' = FALSE
  /\ datapiVerif' = "unknown"
  /\ jupVerif' = "unknown"
  /\ freezeSignal' = "unknown"
  /\ isStablecoin' = FALSE
  /\ smartScreening' = FALSE
  /\ flags' = "none"
  /\ securitySignal' = "none"
  /\ steps' = steps + 1
  /\ UNCHANGED <<open, exitReason, lastExitWasSecurity, cooldownArmed>>

\* Apply the queued single EXIT decision (close the position): arm cooldown
\* iff EffectiveCooldown(exitReason = "security-exit") > 0, matching
\* blood-exit-pipeline.ts where loss-cap floors LossCapCooldown against
\* MinReentryCooldown.
CloseExit ==
  /\ steps < MaxSteps
  /\ open
  /\ checked
  /\ exitReason /= "none"
  /\ LET isSec == (exitReason = "security-exit")
     IN /\ open' = FALSE
        /\ checked' = FALSE
        /\ lastExitWasSecurity' = isSec
        /\ cooldownArmed' = (cooldownArmed \/ (EffectiveCooldown(isSec) > 0))
        /\ exitReason' = "none"
        /\ securitySignal' = "none"
        /\ steps' = steps + 1
  /\ UNCHANGED <<datapiVerif, jupVerif, freezeSignal, isStablecoin,
                 smartScreening, flags>>

\* The long loss-cap cooldown horizon elapses, allowing a subsequent Enter.
CooldownClear ==
  /\ steps < MaxSteps
  /\ ~open
  /\ cooldownArmed
  /\ cooldownArmed' = FALSE
  /\ lastExitWasSecurity' = FALSE
  /\ steps' = steps + 1
  /\ UNCHANGED <<datapiVerif, jupVerif, freezeSignal, isStablecoin,
                 smartScreening, flags, checked, securitySignal, exitReason,
                 open>>

Stutter == UNCHANGED vars

Next ==
  \/ Enter
  \/ Check
  \/ NextCycle
  \/ CloseExit
  \/ CooldownClear
  \/ Stutter

Spec == Init /\ [][Next]_vars

TypeOK ==
  /\ open \in BOOLEAN
  /\ datapiVerif \in VerificationStatuses
  /\ jupVerif \in VerificationStatuses
  /\ freezeSignal \in FreezeSignals
  /\ isStablecoin \in BOOLEAN
  /\ smartScreening \in BOOLEAN
  /\ flags \in FlagKinds
  /\ checked \in BOOLEAN
  /\ securitySignal \in SignalKinds \union {"none"}
  /\ exitReason \in ExitReasons
  /\ lastExitWasSecurity \in BOOLEAN
  /\ cooldownArmed \in BOOLEAN
  /\ steps \in 0..MaxSteps

\* 1. A blacklist hit (Data API is_blacklisted or local/deployer hit) ALWAYS
\* produces a security EXIT, even on a stablecoin/verified leg or during a
\* provider outage. Violated by AllowBlacklistExempt = TRUE.
BlacklistAlwaysExits ==
  (open /\ checked /\ (flags = "datapi-black" \/ flags = "local-black")) =>
    (securitySignal \in {"datapi-blacklisted", "blacklist-hit"})

\* 2. Jupiter audit.isSus and GoPlus contract-level hard-risk ALWAYS force a
\* security EXIT, even when datapiVerif = "verified" or a provider is "unknown".
\* Violated by AllowHardRiskExempt = TRUE.
HardRiskBeatsVerified ==
  (open /\ checked /\ (flags = "jupiter-sus" \/ flags = "goplus-hard")) =>
    (securitySignal \in {"jupiter-sus", "goplus-hard-risk"})

\* 3. With smartScreening = FALSE and no blacklist/hardRisk, a freeze-enabled
\* non-stablecoin leg NEVER exits on a provider outage (datapiVerif =
\* "unknown" OR jupVerif = "unknown"): the verdict defers, never liquidates.
\* Violated by LiquidateOnProviderOutage = TRUE.
ProviderOutageDefersFreezeExit ==
  (open /\ checked /\ freezeSignal = "enabled" /\ ~smartScreening /\ flags = "none" /\
   ~isStablecoin /\ (datapiVerif = "unknown" \/ jupVerif = "unknown")) =>
    (securitySignal /= "untrusted-freeze")

\* 4. A freeze-only leg that is a stablecoin OR has a confirmed "verified"
\* source never forces a security EXIT. Violated by IgnoreFreezeExemption.
StablecoinOrVerifiedFreezeExempt ==
  (open /\ checked /\ flags = "none" /\
   (isStablecoin \/ datapiVerif = "verified" \/ jupVerif = "verified") /\
   freezeSignal = "enabled") =>
    (securitySignal /= "untrusted-freeze")

\* 5. A [post-entry-security]-tagged EXIT always preserves its security tag
\* (INCLUDING when a pre-existing hot-window timebox EXIT is already queued)
\* and arms the long loss-cap cooldown on close when LossCapCooldown > 0 even
\* at MinReentryCooldown = 0.
\* Violated by DropSecurityTagOnExistingExit = TRUE.
SecurityExitArmsCooldownAtZeroMin ==
  /\ ((open /\ checked /\ securitySignal /= "none") =>
        (exitReason = "security-exit" /\
         (LossCapCooldown > 0 => EffectiveCooldown(TRUE) > 0)))
  /\ ((~open /\ lastExitWasSecurity /\ LossCapCooldown > 0) => cooldownArmed)

\* (Non-vacuity is verified directly on the explored graph at MaxSteps = 5:
\* every signal kind, clean-cycle -> NextCycle -> later-cycle positive Check ->
\* CloseExit, provider-outage deferral, pre-existing hot-exit augmentation,
\* close-time cooldown arming, CooldownClear, and post-cooldown re-entry are
\* all reachable.)


====
