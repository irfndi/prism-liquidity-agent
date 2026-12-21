# Blizz wallet-quality overlay

Prism can optionally consult [Blizz](https://blizz.id) wallet assessments before
applying the copy-signal confidence boost. This is an **advisory, fail-open**
filter over an already-bounded signal: it can only remove a wallet from the
boost set, never add authority anywhere.

## What Blizz grades — and what it does not

Blizz grades **coin-trading** wallets (memecoin cycles: entry quality, realised
P&L, loss cutting, copyability). It does **not** grade DLMM liquidity-provider
skill. A legitimate LP creator may have no pump.fun coin cycles at all, which
is why the overlay is deliberately narrow:

- Only a known `do_not_copy` verdict disqualifies a wallet.
- `copy_small`, `copy_buys_set_stops`, `watch`, `no_data`, unknown verdicts,
  and every transport/parse failure keep the legacy allowlisted behaviour.
- The maximum effect is losing the bounded copy-signal boost (≤0.05
  confidence). Local EXIT decisions, position sizing, deterministic gates,
  safety screening, the v2 ENTER cap clamp, creator EXIT hints, and replay
  consumption are never affected.
- The overlay never adds or removes wallets from `COPY_SIGNAL_WALLETS`; it
  only filters which allowlisted wallets contribute to a given pool's boost.
  Filtered v1 signals count as ignored, and the result names them in
  `blizzDisqualifiedWallets`.

There is no claim that a Blizz verdict predicts LP outcomes. It is a
cheap external quality signal with a deliberately tiny blast radius.

## Configuration

All four keys are opt-in (see `docs/environment.md` for the full rows):

- `BLIZZ_WALLET_ASSESS_ENABLED` — master switch, default `false`.
- `BLIZZ_API_KEY` — env/`.env`-only secret (`wallets:read` scope), redacted in
  config output, refused from config.toml/profiles/DB.
- `BLIZZ_API_URL` — env-only base URL, default `https://blizz.id/api/v1`.
  The key is sent only over HTTPS anywhere or loopback HTTP (local stubs);
  a remote cleartext URL omits the key and the overlay stays inert.
- `BLIZZ_WALLET_ASSESS_PERIOD_DAYS` — `7`, `14` (default), or `30`.

When enabled, assessments are fetched in sequential batches of at most 10
wallets (one Blizz fair-queue slot per batch), cached in the copy-signal
consumer for 15 minutes, and negative-cached for 60 seconds after a failure —
including an HTTP 200 with an unusable shape or period mismatch that assesses
none of the requested wallets. A partial response assessing at least one
requested wallet caches normally; missing wallets stay unknown (fail-open).
Fetches happen only when a pool would otherwise receive a boost.

## Privacy

Assessments send **public wallet addresses** and the period to `blizz.id`
over HTTPS. No keys, signatures, positions, or trade data are sent. If that
disclosure is unacceptable, leave the overlay disabled.

## Operator CLI

`prism blizz assess <wallet...>` is a read-only inspection command (no DB or
config writes):

```bash
prism blizz assess <wallet-address> [--period 7|14|30] [--json]
```

It prints the same verdicts the overlay consults (tier, gates, headline) and
exits 1 with a structured JSON error (`missing_api_key`, `access_denied`,
`invalid_wallet`, …) on failure. See `docs/cli.md`.

## Formal coverage

- `native/tla/CopySignalV2AndPack.tla` — Blizz invariants
  `DisqualifiedWalletExcludedFromBoost`, `BlizzFailureFailsOpen`,
  `BlizzUnknownNeverDisqualifies`, and `BlizzOverlayNeverAffectsExit`, with
  negative controls `BlizzFilterInvertBuggy.cfg` and
  `BlizzFailClosedBuggy.cfg` registered in `scripts/tla-verify.sh`.
- Lean kernels `blizz_verdict_disqualifies` and `blizz_boost_included`
  (`native/lean/PrismFormal/Kernels.lean`) with laws and differential parity
  vectors in `bench/lean-parity.test.ts`.
- Behavioural coverage: `bench/blizz-wallet-filter.test.ts` and
  `bench/blizz-wallet-filter.tear.ts`.
