# Marketplace Local Foundations: Config Packs and Copy-Signal v2

Wave 6B-3 (Part of #500) adds the local-first cryptographic foundations for the
Creator & Copy-LP Marketplace. Everything here runs inside the local Prism
binary: **zero Cloudflare deployments, zero cloud/billing calls, and nothing
auto-enables live trading.**

- **Mode A — signed strategy config packs:** `engine/config-pack.ts`
- **Mode B — signed copy-signal v2 wire envelope:** `engine/copy-signal-v2.ts`
- **Additive feed/CLI integration:** `engine/copy-signal-feed.ts`, `cli/copy-feed.ts`
- **Tests:** `bench/config-pack.test.ts`, `bench/copy-signal-v2.test.ts`

## Mode A — Signed Strategy Config Packs

A schema-v1 pack is a versioned, creator-signed TOML profile plus metadata:

```json
{
  "schemaVersion": 1,
  "packId": "sol-runner-conservative",
  "version": "1.0.0",
  "title": "Conservative SOL runner",
  "description": "Optional notes",
  "creatorHandle": "@alice",
  "creatorPubkeyPem": "-----BEGIN PUBLIC KEY-----\n...\n-----END PUBLIC KEY-----\n",
  "minEngineVersion": "0.8.0",
  "createdAt": "2026-12-20T00:00:00.000Z",
  "changelog": "Optional changelog",
  "profileToml": "SCAN_INTERVAL_MS = 60000\n...",
  "sha256": "64-lowercase-hex-characters",
  "signature": "base64-ed25519-signature-over-the-sha256-digest"
}
```

### Canonical digest and signature

- `profileToml` is parsed through `engine/config-toml.ts` and re-emitted as a
  deterministic, key-sorted, sanitized TOML text by `buildConfigPack`.
- The SHA-256 digest (`sha256`) is computed over deterministic canonical JSON
  of the unsigned pack fields (sorted keys, excluding `sha256` and
  `signature`).
- `signature` is the Ed25519 signature over the versioned domain separator
  `prism-config-pack-v1:` followed by the UTF-8 hex digest string using
  `node:crypto`. `creatorPubkeyPem` is always derived from the supplied
  Ed25519 private key during `buildConfigPack`; verification also accepts the
  public key as a raw 32-byte Ed25519 key in base64 or hex (or base64 DER).
- `verifyConfigPack(rawPack, { currentEngineVersion, trustedPubkeyPem? })`
  never throws on untrusted input. It validates schema, calendar date
  (`createdAt` must be a real ISO date with a standard four-digit year in
  1970-9999), engine compatibility
  (`currentEngineVersion >= minEngineVersion`), profile safety, digest match,
  and signature (optionally pinned to `trustedPubkeyPem`). It returns either
  `{ ok: true, pack, parsedKeys }` or `{ ok: false, code, reason }`. ISO
  `createdAt` validation checks the local calendar triple independently of the
  timezone offset, so `2026-12-20T00:30:00+02:00` is accepted while
  `2026-02-30T00:30:00+02:00` is rejected.

### Strict strategy allowlist and paper-first invariant

Pack profiles are accepted only for known, non-secret strategy keys and fail
closed (reject, never silently strip) on:

- wallet/private keys (`WALLET_*`, `*PRIVATE_KEY*`),
- provider credentials and secrets (`HELIUS_*`, `*API_KEY*`, `*SECRET*`,
  `*TOKEN`),
- RPC and infra/authority keys (`RPC_*`, `*_RPC_*`, `CLOUDFLARE_*`,
  `TELEGRAM_*`, `AGENT_*` harness authority/identity keys, `VERSION_POLICY_*`,
  `FORCE_UPDATE_*`, `UPDATE_*`, `PRISM_*`),
- live-trading enables (`LIVE_*`, `RAYDIUM_LIVE_ENABLED`,
  `PAPER_MODE_EXIT_LIVE`),
- URLs, endpoints, paths, files, directories, hosts, ports, and values that
  embed `://`, secret-looking parameters, or absolute/home/env paths.

**Paper-first:** a pack can never disable paper trading. `PAPER_TRADING=false`
is rejected by `buildConfigPack` and `verifyConfigPack` with
`paper_only_violation`. `AUTONOMOUS_TOKEN_MODE` is restricted to `off` or
`shadow` (case-insensitive); `canary`, `live`, and every other value are
rejected with `paper_only_violation` because they can execute live SOL-funded
entries and settlement sells. `preparePackInstallToml` always writes
`PAPER_TRADING = true` at the installed profile layer, even if the input tried
to set otherwise. Promoting a profile to live trading remains an explicit
local operator action outside packs.

### Local pack workflow

```ts
import { buildConfigPack, verifyConfigPack, diffConfigPack, preparePackInstallToml } from "./engine/config-pack.js";

const pack = buildConfigPack(input, ed25519PrivateKey);
const verdict = verifyConfigPack(pack, { currentEngineVersion: "0.8.0" });
if (verdict.ok) {
  const toml = preparePackInstallToml(verdict.pack); // PAPER_TRADING=true forced
  const preview = diffConfigPack(currentProfileToml, toml);
}
```

`diffConfigPack` is a pure deterministic preview returning sorted `{ added,
changed, removed }` arrays. Pass the prepared install TOML so a profile without
`PAPER_TRADING` (or with `PAPER_TRADING = false`) previews the forced
`PAPER_TRADING = true` change instead of a removal.

Offline verification is available locally through `cli/copy-feed.ts`:

```bash
prism copy-feed --verify-pack pack.json --current-version 0.8.0
prism copy-feed --verify-pack pack.json --profile config.toml
```

Optional flags: `--pack-pubkey-file <pem>` pins the trusted creator key. When
it is omitted, the command warns loudly in human output and prints
`trustedKeyPinned: false` plus a `warning` field in the JSON envelope
(`trustedKeyPinned: true` when pinned). The JSON envelope carries `ok`, `pack`,
`parsedKeys`, paper-forced `installToml`, and optional `diff`; the command
exits non-zero on rejection.

## Mode B — Copy-Signal v2 Signed Wire Envelope

Schema-v2 wire envelope:

```json
{
  "schemaVersion": 2,
  "feedId": "sol-runner-feed",
  "seq": 1,
  "creatorHandle": "@alice",
  "creatorWallet": "<solana-base58>",
  "poolAddress": "<solana-base58>",
  "action": "ENTER",
  "confidence": 0.8,
  "range": { "lowerBinId": -12, "upperBinId": 18 },
  "shape": "curve",
  "weight": 0.5,
  "observedAt": 1800000000000,
  "expiresAt": 1800000060000,
  "signature": "<base64-ed25519-signature>"
}
```

- `action` is one of `ENTER`, `HOLD`, `REBALANCE`, `EXIT`; `shape` (optional)
  is `spot`, `curve`, `bidask`, or `auto`; `weight` is an optional fraction in
  `(0, 1]` of the follower's local cap — **never a USD size**.
- `observedAt`/`expiresAt` are epoch-ms; `expiresAt` must be greater than
  `observedAt`.
- Canonical signing payload: JSON with sorted keys, prefixed with the versioned
  domain separator `prism-copy-signal-v2:` (including `schemaVersion: 2`).
  `signCopySignalV2` produces the envelope; `verifyCopySignalV2` and
  `evaluateCopySignalV2` verify signature, schema, expiry (`nowMs > expiresAt`),
  future-skewed `observedAt` (default 60s), optional expected feed binding, and
  replay/out-of-order `seq` via `CopySignalReplayGuard` (only `seq > lastSeenSeq`
  is accepted; rejected signals never advance the guard).
- Unknown fields and invalid payloads are rejected rather than coerced.

### Follower sovereignty and fail-open compilation

`compileFollowerCopySignalV2(signal, context)` compiles a verified v2 signal
into a follower candidate:

- **Sizing cap only scales down:** `effectiveCapUsd = min(localCapUsd,
  localCapUsd * weight)`; a signal can never exceed the follower's local
  `MAX_ENTRY_SIZE_USD`-style cap.
- **Creator `EXIT`** maps to a follower EXIT hint at confidence `1.0`.
- **Local `EXIT` is always sovereign:** if the follower's own engine says
  `EXIT`, creator `ENTER`/`HOLD`/`REBALANCE` never downgrades or blocks it.
- **Fail-open:** feed outage (`feedHealthy: false`), missing/invalid/stale
  signals, failed verification verdicts, or unknown local caps return
  `action: null` so the local engine continues unimpeded. A raw (unverified)
  envelope requires both `publicKeyPem` and a finite `nowMs` in the compile
  context — omitting either fails open (`action: null`) rather than trusting a
  forged or expired envelope. A pre-verified `{ ok: true, envelope }` verdict
  is accepted explicitly, and expiry is still checked whenever `nowMs` is
  supplied.

### Feed and CLI integration (v1-compatible)

`engine/copy-signal-feed.ts` keeps the v1 HTTP contract intact (`GET/POST
/signals`, `GET /health`, bearer `COPY_SIGNALS_TOKEN`). When configured with a
trusted creator public key and replay guard, `POST /signals` also accepts
schema-v2 signed envelopes; `GET /signals` returns `{ signals, v2Signals? }`
and health counts both safely. Optional `expectedFeedId` (CLI `--feed-id <id>`)
binds the feed to a feed id: a valid creator-signed envelope for any other
`feedId` is rejected with 400 without advancing the replay guard. Without v2
configuration, v2 POSTs are rejected with 400 while all v1 behavior is unchanged.
Feed maintenance keeps v2 envelopes within the retention window and the
accepted future-skew allowance (`maxFutureSkewMs`), prunes expired envelopes,
and enforces `maxEntries`; SIGINT/SIGTERM shutdown prunes both v1 observations
and v2 envelopes with the same skew window.

`cli/copy-feed.ts` local modes:

```bash
# Serve v1 + verified v2 envelopes (enables POST v2 when pubkey is configured)
prism copy-feed --creator-pubkey-file creator.pub.pem --feed-id sol-runner-feed

# Offline producer/follower helpers
prism copy-feed --sign-signal payload.json --sign-key-file creator.key
prism copy-feed --verify-signal envelope.json --creator-pubkey-file creator.pub.pem --now-ms 1800000000000
prism copy-feed --compile-signal envelope.json --creator-pubkey-file creator.pub.pem --local-max-entry-size-usd 400 --now-ms 1800000000000
prism copy-feed --compile-signal envelope.json --creator-pubkey-file creator.pub.pem --local-exit --now-ms 1800000000000
```

Private keys are read only from a local file path supplied by the operator;
no wallet key is ever sent to a feed, logged, or required by the v1/v2 feed
server. Optional `--feed-id <id>` binds `--verify-signal` and `--compile-signal`
as well as the server, rejecting a valid envelope signed for another feed.

### Live consumer wiring (verification yes, execution authority no)

The engine's live consumer (`CopySignalLive`, `engine/copy-trading-signals.ts`)
now consumes `v2Signals` instead of ignoring them. On each feed fetch it
verifies every envelope exactly once (per-pool reads reuse the verified
batch, re-filtered against expiry/future-skew/staleness at read time):

- **Pinned trust (env-only):** `COPY_SIGNALS_V2_PUBKEYS` (comma-separated
  Ed25519 public keys — SPKI PEM with literal `\n` escapes, raw 32-byte
  hex/base64, or base64 SPKI DER; any-of) and `COPY_SIGNALS_V2_FEED_ID`.
  Both are classified secret/env-only: redacted in config output and
  rejected from `config.toml`, the DB sidecar, and config packs
  (`COPY_SIGNALS_V2_*` is pack-forbidden). Half-configured trust warns at
  startup and rejects fail-closed.
- **Bindings:** envelope `feedId` must equal the pinned feed id, and
  `creatorWallet` must be in `COPY_SIGNAL_WALLETS` (checked before crypto,
  so a non-allowlisted writer cannot poison the replay window).
- **Time/replay:** expiry, 60 s future-skew (the verifier default),
  `COPY_SIGNALS_STALE_MS`, and a strictly-increasing per-feed `seq` whose
  high-water mark persists in DB metadata as
  `copy_signal_v2_last_seq:<feedId>` across restarts. If `DbService` is
  unavailable, every v2 envelope is rejected fail-closed (cap zero) rather
  than trusting an in-memory-only guard.
- **Fail-closed, never silent:** unpinned/invalid/expired/replayed/unbound
  envelopes yield `action: null`, `effectiveCapUsd: 0`, a rejection count
  and code in the result (`ignored` includes them), and a warning log.

What verified signals may do live (pre-risk, with risk gates unchanged):

- Verified non-`EXIT` signals join the existing bounded confidence boost
  (hard cap `0.05`, `COPY_SIGNALS_MAX_BOOST`).
- A verified `ENTER` `weight` clamps an explicit `positionSizeUsd` DOWN to
  `min(localCapUsd, localCapUsd × weight)` where the local cap is
  `MAX_ENTRY_SIZE_USD`; it never raises a size. Sizeless decisions keep the
  existing downstream sizing caps.
- A verified creator `EXIT` is a **hint only**: logged and annotated in the
  decision reasoning, never forcing, upgrading, or downgrading the local
  action. A local `EXIT` decision is returned byte-identical (sovereignty).

Deliberately not live: position-targeted creator-`EXIT` execution and
range/shape authority. Those remain governed by
`compileFollowerCopySignalV2` and the offline `--compile-signal` mode until
a position-bound contract exists.

### Blizz wallet-quality overlay (optional)

With `BLIZZ_WALLET_ASSESS_ENABLED=true`, the live consumer may additionally
consult Blizz wallet assessments (`engine/blizz-wallet-service.ts`). Only a
known `do_not_copy` verdict removes an allowlisted wallet from the bounded
boost; `watch`, `no_data`, unknown verdicts, and all fetch failures fail open
to the legacy boost. The v2 cap clamp, creator EXIT hint, replay consumption,
and local EXIT sovereignty above are unchanged. Blizz grades coin-trading
wallets, not DLMM LP skill — see `docs/blizz-wallet-data.md`.

### Formal coverage

- `native/tla/CopySignalV2AndPack.tla` with `CopySignalV2AndPackFixed.cfg` and
  negative controls `CopySignalV2ExitOverrideBuggy.cfg`,
  `CopySignalV2CapScaleUpBuggy.cfg`, `ConfigPackLiveBypassBuggy.cfg`,
  `BlizzFilterInvertBuggy.cfg`, and `BlizzFailClosedBuggy.cfg`
  (registered in `scripts/tla-verify.sh`).
- Lean kernels `copy_signal_v2_effective_cap`,
  `copy_signal_v2_follower_action`, `config_pack_install_ok`,
  `blizz_verdict_disqualifies`, and `blizz_boost_included` in
  `native/lean/PrismFormal/Kernels.lean` with laws in `Laws.lean` and
  differential parity vectors in `bench/lean-parity.test.ts`.
- `verify-marketplace-packs` skill:
  `.opencode/skills/verify-marketplace-packs/SKILL.md`.
