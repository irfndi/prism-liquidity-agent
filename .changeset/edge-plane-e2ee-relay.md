---
"prism-liquidity-agent": minor
---

Add the opt-in E2EE agent relay (#896 Phase 2B): X25519 + HKDF-SHA256 + AES-256-GCM envelopes, an Ed25519 operator command signer with a strict 5-minute expiry and nonce replay guard, `prism relay pair|status|unpair`, and a Cloudflare `AgentRelayDO` that forwards only opaque authenticated ciphertext over hibernating WebSockets. Local trading is unchanged and the relay is never required.
