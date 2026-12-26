---
"prism-liquidity-agent": patch
---

Fix two anti-slop Oxlint false positives: exact mapped types are no longer classified as open dictionaries, and a locally bound `console` identifier is no longer reported as the global console.
