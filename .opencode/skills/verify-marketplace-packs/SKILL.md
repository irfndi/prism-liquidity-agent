---
name: verify-marketplace-packs
description: Check the marketplace config-pack and copy-signal v2 invariants (strict strategy allowlist, paper-trading forced true at install, Ed25519 envelope verification, local EXIT sovereignty, weight only scaling the follower local cap down, fail-open invalid/expired/replayed signals, feedId binding, future-skew envelope retention) plus the opt-in Blizz wallet-quality overlay (do_not_copy-only disqualification of the bounded boost, fail-open on unknown/failed verdicts, EXIT untouched) against TLA+ fixed/buggy configs, Lean laws/parity vectors, and the real tests. Use when touching engine/config-pack.ts, engine/copy-signal-v2.ts, engine/copy-signal-feed.ts, engine/blizz-wallet-service.ts, cli/copy-feed.ts, cli/blizz.ts, native/tla/CopySignalV2AndPack*, native/lean copy_signal_v2_*, config_pack_install_ok, blizz_* kernels/Laws, or bench/config-pack.test.ts, bench/copy-signal-v2.test.ts, bench/blizz-wallet-filter.test.ts, bench/lean-parity.test.ts.
---

# Verify marketplace config packs and copy-signal v2

## The promise

- **Config packs are paper-first and strictly allowlisted.**
  `buildConfigPack` / `verifyConfigPack` reject forbidden keys (wallet/RPC/
  provider credentials, infra/authority/live-trading keys, URLs/paths/secrets),
  any `AUTONOMOUS_TOKEN_MODE` other than `off`/`shadow`, and
  `PAPER_TRADING = false`. `preparePackInstallToml` ALWAYS writes
  `PAPER_TRADING = true` at the installed profile layer.
- **Pack signatures and calendar dates are fail-closed.** Packs are Ed25519
  signed over the versioned domain separator plus the canonical sha256 digest;
  tamper, digest mismatch, wrong trusted key, and engine incompatibility are
  rejected. ISO calendar dates validate the `YYYY-MM-DD` calendar triple
  independently of timezone offset (`2026-12-20T00:30:00+02:00` is valid,
  `2026-02-30...` is rejected).
- **Copy-signal v2 envelopes are signed and verified fail-closed.**
  Ed25519 over the canonical payload, strict schema/field bounds, expiry,
  future-skew allowance, optional `expectedFeedId` binding, and monotonic
  per-feed replay `seq` (failed checks never advance the replay guard).
- **Follower sovereignty.** `compileFollowerCopySignalV2`: `weight` is a
  fraction of the follower's local cap (basis points in `(0, 10000]`), scaling
  the cap DOWN only — `effectiveCap <= localCap`; out-of-range weights and
  invalid signals yield 0. Local EXIT always wins over creator
  ENTER/HOLD/REBALANCE/EXIT. Unverified/expired/replayed signals fail open
  (`action: null`) unless local EXIT is active. Creator EXIT maps to EXIT at
  confidence 1. Trusted feed maintenance preserves accepted future-skewed
  envelopes within `maxFutureSkewMs` on POST and GET and prunes expired
  envelopes plus retention/`maxEntries` overflow (overflow keeps the newest
  rows by `observedAt`, not arrival order). `/health` clamps a future-skewed
  newest envelope's age to 0 (never a negative `ageMs`) and stays honest for
  empty/stale feeds.
- **Offline CLI modes honour `--feed-id`.** Both `--verify-signal` and
  `--compile-signal` bind `expectedFeedId` when `--feed-id` is supplied and
  reject a valid envelope signed for another feed. `--verify-pack --profile`
  diffs the follower's current profile against the prepared
  `preparePackInstallToml` output so forced `PAPER_TRADING = true` appears as a
  change (not a removal).

- **Live consumer verifies before trusting.** `CopySignalLive` verifies each
  fetched `v2Signals` envelope once per fetch against the env-only pinned
  trust (`COPY_SIGNALS_V2_PUBKEYS` any-of + `COPY_SIGNALS_V2_FEED_ID`, both
  secret-classified/redacted and pack/TOML/DB-forbidden), binds
  `creatorWallet` to `COPY_SIGNAL_WALLETS` before crypto, and enforces
  expiry, 60s future-skew, staleness, and a DB-persisted per-feed replay
  high-water mark (`copy_signal_v2_last_seq:<feedId>`; no `DbService` →
  fail-closed). Verified non-EXIT signals join the bounded boost; ENTER
  `weight` clamps an explicit `positionSizeUsd` DOWN to
  `min(MAX_ENTRY_SIZE_USD, ×weight)` pre-risk; creator EXIT is a
  logged/reasoning hint only and a local EXIT decision is byte-identical.
  Unpinned/invalid/expired/replayed envelopes fail open at cap 0 with a
  warning + reason — never a silent no-op, never bypassing risk.
- **Blizz overlay removes at most the boost.** With
  `BLIZZ_WALLET_ASSESS_ENABLED` + env-only `BLIZZ_API_KEY`, a KNOWN Blizz
  `do_not_copy` verdict excludes that allowlisted wallet from the bounded
  ≤0.05 boost (`CopySignalResult.blizzDisqualifiedWallets`, v1 signals count
  as ignored). `watch`/`no_data`/unknown verdicts and every transport/parse
  failure fail OPEN to the legacy boost (a zero-usable 200 response backs off
  60s like a transport failure; a partial response caches with missing wallets
  unknown); the v2 cap clamp, creator EXIT hint,
  replay consumption, and local EXIT byte-identity are unaffected. Blizz
  grades coin-trading wallets, not DLMM LP skill.

## The harm if it breaks

A config pack is executable strategy configuration. Accepting a forbidden key
or live `AUTONOMOUS_TOKEN_MODE` lets a creator-signed third-party profile drive
live/canary capital or inject credentials/infra overrides; allowing
`PAPER_TRADING = false` or showing a misleading diff can switch an operator to
live trading against intent. A copy-signal v2 bug that lets a creator signal
exceed the follower's local cap, override the follower's local EXIT, or bypass
signature/expiry/feed binding/replay checks gives remote signals sizing or
exit authority over local funds; dropping accepted future-skewed envelopes
makes a POST return 202 while GET forgets the signal.

## Where the property lives

- `engine/config-pack.ts` — pack schema/signature/digest validation
  (`buildConfigPack`, `verifyConfigPack`), strict profile allowlist
  (`forbiddenProfileKeyReason`, `validateProfileEntry`), offset-independent ISO
  calendar date check (`isValidIsoCalendarDate`), forced paper install
  (`preparePackInstallToml`), deterministic diff (`diffConfigPack`).
- `engine/copy-signal-v2.ts` — Ed25519 canonical sign/verify, expiry/future
  skew, feed binding, replay guard, follower compilation
  (`compileFollowerCopySignalV2`, `compileVerifiedEnvelope`,
  `clampSignalWeight`, default `DEFAULT_COPY_SIGNAL_V2_MAX_FUTURE_SKEW_MS`).
  The Blizz verdict predicates and the follower action map dispatch the Blood
  `copy-signal` kernels (`engine/blood-copy-signal-kernels.ts`, Phase 4 batch
  19); the live consumer's async Blizz boost-inclusion path lives in
  `engine/copy-trading-signals.ts`.
- `engine/copy-signal-feed.ts` — HTTP feed routes, additive v2 acceptance,
  `pruneV2Envelopes` (retention + expiry + `maxFutureSkewMs`, newest-by-
  `observedAt` overflow), `evaluateHealth` (non-negative age for accepted
  future-skewed envelopes), plus the v1 `prune` path.
- `cli/copy-feed.ts` — local server + offline sign/verify/compile/verify-pack
  modes (`--feed-id` binding in verify/compile; prepared-TOML diff preview;
  SIGINT/SIGTERM pruning passes `v2.maxFutureSkewMs`).
- Formal:
  - `native/tla/CopySignalV2AndPack.tla` with `CopySignalV2AndPackFixed.cfg`
    (must pass) and negative controls
    `CopySignalV2ExitOverrideBuggy.cfg` (`LocalExitAlwaysSovereign`),
    `CopySignalV2CapScaleUpBuggy.cfg` (`EffectiveCapWithinLocalCap`),
    `ConfigPackLiveBypassBuggy.cfg` (`UnsafePackNeverInstalled`),
    `BlizzFilterInvertBuggy.cfg` (`DisqualifiedWalletExcludedFromBoost`), and
    `BlizzFailClosedBuggy.cfg` (`BlizzFailureFailsOpen`), registered in
    `scripts/tla-verify.sh`.
  - `native/lean/PrismFormal/Kernels.lean` — `copy_signal_v2_effective_cap`,
    `copy_signal_v2_follower_action`, `config_pack_install_ok`,
    `blizz_verdict_disqualifies`, `blizz_boost_included`.
  - `native/lean/PrismFormal/Laws.lean` — cap never above local cap;
    invalid/out-of-range weight zero; local EXIT sovereignty; invalid fail-open;
    creator EXIT mapping; pack rejection on forbidden key/non-paper token
    mode/`PAPER_TRADING=false`; installed `PAPER_TRADING` always true; Blizz
    disqualifies iff code 4, unknown codes never disqualify, non-allowlisted
    wallets never included.
  - `native/lean/Main.lean` dispatch + differential parity vectors in
    `bench/lean-parity.test.ts` against the compiled `prism-kernels` exe.
- `engine/copy-trading-signals.ts` — live consumer: pinned any-of key +
  feedId + creator-wallet binding, expiry/future-skew/staleness re-checks,
  DB-persisted replay (`verifyBatch`), `summarizeCopySignalV2`,
  `applyCopySignalV2ToDecision` (downward ENTER clamp, creator-EXIT hint,
  local EXIT byte-identical), applied pre-risk in
  `engine/cycle/live-decision-risk.ts`;
  `DbService` is wired in `engine/program.ts` `buildLayer`.
- `engine/blizz-wallet-service.ts` — Blizz assess client/parser
  (`parseBlizzAssessResponse`, sequential ≤10 batches, 15s/20s budgets,
  HTTPS-or-loopback key sending, fail-open) and the pure predicates
  `isBlizzDisqualified` / `blizzBoostIncluded`; `cli/blizz.ts` is the
  read-only operator surface. The consumer cache (15min TTL, 60s failure
  backoff, url|period|enabled|wallets key) lives in the `CopySignalLive`
  closure in `engine/copy-trading-signals.ts`.
- Behavioural tests: `bench/config-pack.test.ts`,
  `bench/copy-signal-v2.test.ts`, `bench/copy-signal-feed.test.ts`,
  `bench/copy-signal-feed-v2.tear.ts`, `bench/copy-signal-v2-live.test.ts`,
  `bench/copy-trading-signals.test.ts`,
  `bench/copy-signal-live-trust-boundary.test.ts`,
  `bench/blizz-wallet-filter.test.ts`, `bench/blizz-wallet-filter.tear.ts`.

## Run the check

```bash
bun run verify:tla && bun run verify:lean && \
  LEAN_BIN=native/lean/.lake/build/bin/prism-kernels LEAN_PARITY_REQUIRED=1 \
  bun run test -- bench/config-pack.test.ts bench/copy-signal-v2.test.ts bench/copy-signal-feed.test.ts bench/copy-signal-feed-v2.tear.ts bench/copy-signal-v2-live.test.ts bench/copy-trading-signals.test.ts bench/copy-signal-live-trust-boundary.test.ts bench/blizz-wallet-filter.test.ts bench/lean-parity.test.ts
```

Pass: every `CopySignalV2AndPack*` / `CopySignalV2*Buggy` / `ConfigPackLiveBypassBuggy`
line reports `ok`; Lean builds with zero `sorry`; `prism-kernels main` prints
`300`; all listed test files pass with 0 skipped.

## Failure map

- `LocalExitAlwaysSovereign` → local EXIT precedence drifted in
  `compileFollowerCopySignalV2` / `copy_signal_v2_follower_action`.
- `InvalidSignalFailsOpen` / `InvalidSignalCapZero` → fail-open verification or
  cap-zero behavior drifted; check `resolveEnvelopeInput`,
  `compileVerifiedEnvelope`, `copy_signal_v2_effective_cap`.
- `CreatorExitMapsToExit` → creator EXIT mapping or confidence-1 hint drifted.
- `EffectiveCapWithinLocalCap` → weight scaling drifted (must be
  `min(localCap, localCap * weight)` with out-of-range weights rejected/zeroed;
  never a USD override).
- `UnsafePackNeverInstalled` → allowlist / token-mode / paper-first rejection
  drifted in `validateProfileEntry` / `forbiddenProfileKeyReason`.
- `InstalledPaperTradingAlwaysTrue` → `preparePackInstallToml` stopped forcing
  `PAPER_TRADING = true` or the kernel's forced paper flag regressed.
- `bench/lean-parity.test.ts` mismatch → TS boundary changed without updating
  the Lean kernel/Main dispatch or units (cap cents, weight bps).
- `bench/config-pack.test.ts` failure → signature/digest/date validation,
  forced install TOML, or diff preview (must diff prepared install TOML).
- `bench/copy-signal-v2.test.ts` failure → replay guard, feedId binding,
  future-skew pruning on POST/GET, CLI `--feed-id`, or follower sovereignty
  drifted.
- `bench/copy-signal-v2-live.test.ts` failure → live consumer drifted:
  pinned-trust/feedId/creator-wallet binding, expiry/future-skew, persisted
  replay seeding, downward ENTER clamp, or creator-EXIT hint/local-EXIT
  sovereignty in `verifyBatch` / `summarizeCopySignalV2` /
  `applyCopySignalV2ToDecision`.
- `DisqualifiedWalletExcludedFromBoost` → a known `do_not_copy` wallet is
  being boost-included; check the Blizz filter in `buildCopyBoostResult` /
  `blizzBoostIncluded`.
- `BlizzFailureFailsOpen` → a fetch failure is excluding wallets (fail-closed
  drift) or the 60s negative cache is poisoning the boost set.
- `BlizzUnknownNeverDisqualifies` → an unknown verdict string, missing entry,
  or period mismatch is being treated as disqualifying.
- `BlizzOverlayNeverAffectsExit` → the overlay changed a local EXIT outcome.
- `bench/blizz-wallet-filter.test.ts` failure → Blizz parse/fetch, cache TTL,
  config classification, or CLI envelope drifted.

## Scratch-break proof

Temporarily flip `ExitOverrideBug = TRUE` in
`CopySignalV2ExitOverrideBuggy.cfg` to confirm only
`LocalExitAlwaysSovereign` fails; flip `CapScaleUpBug = TRUE` to confirm only
`EffectiveCapWithinLocalCap` fails; flip `ConfigPackLiveBypassBug = TRUE` to
confirm only `UnsafePackNeverInstalled` fails; flip `BlizzFilterInvertBug =
TRUE` to confirm only `DisqualifiedWalletExcludedFromBoost` fails; flip
`BlizzFailClosedBug = TRUE` to confirm only `BlizzFailureFailsOpen` fails. Or
break the corresponding TS guard (`localExit` precedence, out-of-range weight
zero, pack rejection, Blizz do_not_copy-only inclusion) and confirm the
behavioural/parity tests catch it. Restore before commit.

## Scope limits

The TLA+ model abstracts Ed25519 signatures, TOML parsing and HTTP transport
into `signalState`/boolean inputs and enumerates the pure decision tables; it
does not model cryptographic timing, server sockets, or storage I/O. Lean
kernels quantize money to integer cents and weights to basis points; they do
not model floats, JSON parsing, or signature bytes. Behavioural tests cover
the cryptographic envelope, CLI modes, feed routes, and calendar dates.

## Last confirmed in sync

2026-12-21 — Blizz wallet-quality overlay: `engine/blizz-wallet-service.ts`
(do_not_copy-only disqualification, fail-open parsing/fetch, sequential
≤10 batches, HTTPS-or-loopback key sending), consumer closure cache
(15min TTL, 60s failure backoff) in `engine/copy-trading-signals.ts`, and
read-only `prism blizz assess` (`cli/blizz.ts`). Extended
`CopySignalV2AndPack.tla` with `BlizzFilterInvertBuggy.cfg` /
`BlizzFailClosedBuggy.cfg` negative controls and Lean
`blizz_verdict_disqualifies` / `blizz_boost_included` kernels + laws +
parity vectors (`bun run verify:tla`, `bun run verify:lean`,
`bench/blizz-wallet-filter.test.ts`, `bench/blizz-wallet-filter.tear.ts`
all green). Envelope crypto, pack install, and the earlier invariants
above are unchanged.

2026-12-21 — live consumer wiring: env-only pinned trust
(`COPY_SIGNALS_V2_PUBKEYS`/`COPY_SIGNALS_V2_FEED_ID`, secret-classified,
pack-forbidden), any-of Ed25519 + feedId + creator-wallet binding,
expiry/future-skew/staleness, DB-persisted replay high-water mark with
fail-closed fallback, downward-only ENTER clamp, creator-EXIT hint-only
semantics (`bench/copy-signal-v2-live.test.ts`,
`bench/config-core.test.ts`). Envelope crypto, follower compilation, Lean
kernels/laws, and TLA+ models unchanged.

2026-12-20 — added Lean kernels/laws + differential parity vectors, TLA+
`CopySignalV2AndPack` fixed + three negative-control configs, the
`verify-marketplace-packs` skill, future-skew envelope retention, CLI
`--feed-id` verify/compile binding, prepared-install-TOML diff preview, and
timezone-offset-independent ISO calendar date validation. Re-checked
2026-12-20 after clamping future-skew `/health` ages to 0 and keeping newest
rows by `observedAt` on retention overflow (`bench/copy-signal-feed-v2.tear.ts`,
`bench/copy-signal-feed.test.ts`, `bench/copy-signal-v2.test.ts`); the
signature/expiry/replay/cap/EXIT/pack bounds above are unchanged.
