---
"prism-liquidity-agent": patch
---

Security hardening from the deepsec audit:

- MCP `prism_feedback` is now read-only/draft-only: it never invokes `gh` or submits external GitHub issues (a human runs `prism feedback --github`), eliminating prompt-injected external writes and the blocking subprocess call.
- `PRISM_API_URL` overrides are validated fail-closed in engine alert delivery, proposal dispatch, engine status reporting, and cloud feedback (HTTPS, or HTTP only on loopback), so bearer credentials are never sent to an insecure endpoint.
- Secret redaction now covers the full configured secret-env set (including provider/Telegram/GitHub tokens and RPC URL lists) in error reports, sanitized feedback, and `/health` read-model errors.
- `prism setup` and `prism login` no longer accept secrets on argv: setup rejects credential-bearing `--rpc-url`/`--rpc-fallback-url` values and removed `--helius-key`/`--jupiter-api-key`; login reads the API key from `PRISM_API_KEY`, piped stdin, or a hidden prompt.
- Release downloads re-validate every redirect hop (manual redirect handling, bounded hops, HTTPS-or-loopback) and stop echoing malformed checksum bodies in errors.
- The v1 Jupiter swap verifier now inspects SPL Token/Token-2022 instructions (rejects Approve/ApproveChecked/SetAuthority/Burn/TransferFeeExtension/unknown tags, validates wallet-originated transfer destinations and checked output-recipient ATAs, restricts CloseAccount/WithdrawExcessLamports to the wallet); simulated balance deltas reject wallet token drains outside the quoted input/output mints; the v1 adapter passes the quote mints into verification.
