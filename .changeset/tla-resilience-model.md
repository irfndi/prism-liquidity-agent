---
"prism-liquidity-agent": patch
---

Bring the Resilience TLA+ model in line with the runtime RPC classes (`isCircuitBreakerFailure` strikes rate-limit/timeout/endpoint only; capability, auth/quota and local errors never strike; `isRetriableError` also retries timeouts; terminal rate-limit/auth failures park the leg via `RateLimitCooldown`, a parked leg rotates or rejects without a call when every leg is parked), add six negative controls pinning each exclusion/fragment, and harden `scripts/tla-verify.sh`: registry/per-spec preflight before any run, a per-config timeout (`TLA_PER_CONFIG_TIMEOUT_S`, default 120s), and an accurate first-violation comment for everystate's halt-at-first semantics. Formal/script-only; no runtime behavior change.
