---
"prism-liquidity-agent": patch
---

Fix runner-lane provenance and scale-in top-up legs: `launchRunner` is now set only for actual launch/runner lane entries (dispatcher-resolved), not from any dip offset, so normal-lane TA/TP-rearm entries no longer inherit runner scale-in, bonus-stage or chase-up behavior; runner scale-in top-ups now size and pass the leg that actually funds the target band (token Y for wholly below-market dip bands, token X above market, split when centered) and credit the matching cost-basis fields, with legacy guarded checks requiring launch position mode.
