---
"prism-liquidity-agent": minor
---

Non-custodial Sign-In With Solana (SIWS / CAIP-122) and RFC 8628 device-flow auth CLI + edge routes (#896 Phase 2A).

- Cloudflare API worker gains `/v1/auth/nonce`, `/v1/auth/siws/verify`, RFC 8628 `/v1/auth/device/start|approve|poll`, and session management (`GET /v1/auth/whoami`, `GET /v1/auth/sessions`, `DELETE /v1/auth/sessions/:id`, `POST /v1/auth/sessions/:id/revoke`) with migration `0019_siws_auth.sql`. Sessions store only SHA-256 bearer-token hashes; nonces are 60s single-use (atomic D1 consume, KV fallback); Ed25519 verification uses native Web Crypto and fails closed on malformed base58/bytes, expired timestamps, domain/URI/nonce mismatch, replayed nonces, and unknown scopes (`telemetry:write`, `alerts:write`, `relay:agent`, `signals:publish`, `signals:subscribe`).
- Local client (`engine/siws-auth.ts`) signs canonical CAIP-122 messages with a dedicated Ed25519 identity keypair at `~/.config/prism/identity-keypair.json` (mode 0600, atomic write — never the trading wallet), persists scoped sessions at `~/.config/prism/auth-session.json` (mode 0600), and requires an explicit `PRISM_API_URL` (zero hardcoded workers.dev URLs). Local trading stays 100% offline/unregistered when unconfigured.
- CLI (`cli/auth.ts`, registered in `cli/index.ts`): `prism login --siws|--device` with `--scopes`/`--api-url`/`--json` (bare `prism login` keeps the existing API-key path), `prism logout` (best-effort edge revoke + local session removal), and `prism auth whoami|sessions|revoke`.
- Tests: `bench/siws-auth.test.ts` (identity keypair 0600, CAIP-122 signing/verification round-trip, session store, fail-closed unconfigured URL, mocked edge client calls, loopback CLI E2E) and `cloudflare/workers/api/auth-siws.test.ts` (valid/replayed/tampered/expired/domain/nonce/scope cases, RFC 8628 lifecycle, cross-subject revocation denial, body caps, rate limits). No Cloudflare deployment or data destruction.
