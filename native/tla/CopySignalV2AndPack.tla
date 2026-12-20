---- MODULE CopySignalV2AndPack ----
\* Formal model of the marketplace local foundations (issue #500, Wave 6B-3):
\*   engine/copy-signal-v2.ts   compileFollowerCopySignalV2 /
\*     compileVerifiedEnvelope (bounded weight scaling, local EXIT sovereignty,
\*     fail-open invalid/expired/replayed signals, creator EXIT mapping)
\*   engine/copy-signal-feed.ts pruneV2Envelopes / feed v2 maintenance
\*   engine/config-pack.ts      validateProfileEntry / buildConfigPack /
\*     verifyConfigPack / preparePackInstallToml (strict allowlist, non-paper
\*     AUTONOMOUS_TOKEN_MODE rejected, PAPER_TRADING=false rejected, installed
\*     PAPER_TRADING always forced true)
\*
\* Safety invariants:
\*   1. LocalExitAlwaysSovereign        local EXIT always wins over any creator
\*                                      signal (ENTER/HOLD/REBALANCE/EXIT).
\*   2. InvalidSignalFailsOpen          unverified/expired/replayed signals
\*                                      fail open to null (no hint) unless the
\*                                      follower's own local EXIT is active.
\*   3. CreatorExitMapsToExit           valid creator EXIT maps to follower EXIT.
\*   4. EffectiveCapWithinLocalCap      a signal's weight only scales the
\*                                      follower's local cap DOWN, never above it.
\*   5. InvalidSignalCapZero            invalid signals can never grant sizing.
\*   6. UnsafePackNeverInstalled        forbidden key, non-paper
\*                                      AUTONOMOUS_TOKEN_MODE, or
\*                                      PAPER_TRADING=false is never installed.
\*   7. InstalledPaperTradingAlwaysTrue any installed profile always emits
\*                                      PAPER_TRADING = true.
\*
\* Defect constants (each isolates exactly one invariant):
\*   ExitOverrideBug            valid creator signals override local EXIT
\*                              -> violates LocalExitAlwaysSovereign.
\*   CapScaleUpBug              out-of-range weight (>10000 bps) scales the cap
\*                              above localCap -> violates
\*                              EffectiveCapWithinLocalCap.
\*   ConfigPackLiveBypassBug    install accepts unsafe packs -> violates
\*                              UnsafePackNeverInstalled.
\*
\* Run:
\*   bunx everystate -config CopySignalV2AndPackFixed.cfg CopySignalV2AndPack.tla
\*   bunx everystate -config CopySignalV2ExitOverrideBuggy.cfg CopySignalV2AndPack.tla
\*   bunx everystate -config CopySignalV2CapScaleUpBuggy.cfg CopySignalV2AndPack.tla
\*   bunx everystate -config ConfigPackLiveBypassBuggy.cfg CopySignalV2AndPack.tla

EXTENDS Naturals, TLC

CONSTANTS
  ExitOverrideBug,       \* defect: creator can override local EXIT
  CapScaleUpBug,         \* defect: out-of-range weight scales cap above localCap
  ConfigPackLiveBypassBug \* defect: install accepts forbidden/live/paper-false pack

SignalStates == {"valid", "unverified", "expired", "replayed"}
CreatorActions == {"ENTER", "HOLD", "REBALANCE", "EXIT"}
FollowerActions == {"null"} \cup CreatorActions
LocalCaps == {0, 50, 500}
WeightBps == {0, 1, 2500, 10000, 20000}

VARIABLES
  localExit,             \* follower's own EXIT decision is active
  signalState,           \* verified/fresh/not-replayed = "valid", else failure
  creatorAction,         \* creator's hint action
  followerAction,        \* compiled follower action ("null" = fail open)
  localCap,              \* follower local entry cap in cents
  weightBps,             \* signal weight in basis points (valid range 1..10000)
  effectiveCap,          \* follower effective entry cap in cents
  forbiddenKey,          \* pack profile contains a forbidden key
  nonPaperTokenMode,     \* AUTONOMOUS_TOKEN_MODE is not off/shadow
  paperTradingFalse,     \* PAPER_TRADING=false present in the pack profile
  installAccepted,       \* pack install accepted after validation
  installedPaperTrading  \* PAPER_TRADING value written at install

vars == <<localExit, signalState, creatorAction, followerAction, localCap,
          weightBps, effectiveCap, forbiddenKey, nonPaperTokenMode,
          paperTradingFalse, installAccepted, installedPaperTrading>>

\* Local EXIT always wins. Fixed: no creator signal overrides it. Buggy build
\* lets a valid non-EXIT creator signal replace the follower's local EXIT.
FollowerAction ==
  IF localExit /\ ~(ExitOverrideBug /\ signalState = "valid" /\ creatorAction /= "EXIT")
  THEN "EXIT"
  ELSE IF signalState /= "valid" THEN "null"
  ELSE creatorAction

\* Fixed build rejects out-of-range weights (>10000) and invalid signals to 0;
\* buggy build lets an out-of-range weight scale above the local cap.
CapOutOfRange ==
  signalState /= "valid" \/ weightBps = 0 \/ (~CapScaleUpBug /\ weightBps > 10000)

EffectiveCap ==
  IF CapOutOfRange THEN 0 ELSE (localCap * weightBps) \div 10000

PackUnsafe == forbiddenKey \/ nonPaperTokenMode \/ paperTradingFalse

InstallAccepted ==
  IF ConfigPackLiveBypassBug THEN TRUE ELSE ~PackUnsafe

\* preparePackInstallToml ALWAYS writes PAPER_TRADING=true at the install layer.
InstalledPaperTrading == TRUE

Init ==
  /\ localExit \in BOOLEAN
  /\ signalState \in SignalStates
  /\ creatorAction \in CreatorActions
  /\ localCap \in LocalCaps
  /\ weightBps \in WeightBps
  /\ forbiddenKey \in BOOLEAN
  /\ nonPaperTokenMode \in BOOLEAN
  /\ paperTradingFalse \in BOOLEAN
  /\ followerAction = FollowerAction
  /\ effectiveCap = EffectiveCap
  /\ installAccepted = InstallAccepted
  /\ installedPaperTrading = InstalledPaperTrading

\* Pure decision table: re-evaluate the derived outputs for the observed inputs.
Next ==
  /\ followerAction' = FollowerAction
  /\ effectiveCap' = EffectiveCap
  /\ installAccepted' = InstallAccepted
  /\ installedPaperTrading' = InstalledPaperTrading
  /\ UNCHANGED <<localExit, signalState, creatorAction, localCap, weightBps,
                 forbiddenKey, nonPaperTokenMode, paperTradingFalse>>

Spec == Init /\ [][Next]_vars

TypeInvariant ==
  /\ localExit \in BOOLEAN
  /\ signalState \in SignalStates
  /\ creatorAction \in CreatorActions
  /\ followerAction \in FollowerActions
  /\ localCap \in LocalCaps
  /\ weightBps \in WeightBps
  /\ effectiveCap \in Nat
  /\ forbiddenKey \in BOOLEAN
  /\ nonPaperTokenMode \in BOOLEAN
  /\ paperTradingFalse \in BOOLEAN
  /\ installAccepted \in BOOLEAN
  /\ installedPaperTrading \in BOOLEAN

\* 1. Follower local EXIT is sovereign: no creator signal overrides it.
LocalExitAlwaysSovereign == localExit => followerAction = "EXIT"

\* 2. Unverified/expired/replayed signals fail open to null unless local EXIT.
InvalidSignalFailsOpen ==
  (signalState /= "valid" /\ ~localExit) => followerAction = "null"

\* 3. A valid creator EXIT maps to follower EXIT.
CreatorExitMapsToExit ==
  (signalState = "valid" /\ creatorAction = "EXIT") => followerAction = "EXIT"

\* 4. A signal's weight only scales the follower's local cap DOWN.
EffectiveCapWithinLocalCap == effectiveCap <= localCap

\* 5. Invalid signals can never grant entry sizing.
InvalidSignalCapZero == signalState /= "valid" => effectiveCap = 0

\* 6. A forbidden key, non-paper AUTONOMOUS_TOKEN_MODE, or PAPER_TRADING=false
\*    pack is never installed.
UnsafePackNeverInstalled == PackUnsafe => ~installAccepted

\* 7. Any installed profile always forces PAPER_TRADING=true.
InstalledPaperTradingAlwaysTrue == installedPaperTrading = TRUE

====
