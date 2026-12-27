---
"prism-liquidity-agent": patch
---

Normalize `token_candidates` lifecycle timestamps: clear `enteredAt` on cooldown/rejection and `eligibleAt` on enter/cooldown so every transition leaves coherent fields.
