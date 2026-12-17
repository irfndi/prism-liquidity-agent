---
"prism-liquidity-agent": patch
---

Corroborate Data API TVL-drop exits against on-chain reserve TVL: a transient Data API TVL glitch while pool reserves are intact (observed as a $103.6k → $57.6k → $103.6k bounce with unchanged price/bins in paper A/B) no longer triggers a capital-protection EXIT. A failed or unusable on-chain corroboration read fails open to the existing exit, and genuine on-chain drains still exit.
