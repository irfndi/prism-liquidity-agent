---
"prism-liquidity-agent": patch
---

Fix live Jupiter multi-hop swaps being rejected before signing. A multi-hop quote (`Pilly -> PUMP -> SOL`) builds wallet-owned ATAs for its intermediate hop mints, and the swap-transaction verifier only accepted ATAs for the input, output and SOL mints — so a valid `Pilly/SOL` settlement sale stranded the token as `terminal` on attempt 1 with `instruction 2: associated token mint pumpCmXq... is not a quoted swap mint`.

The quote now records its declared route intermediate mints (`routePlan` hop mints plus Jupiter's `additionalIntermediateTokens`) and, for each hop mint, the atomic spend ceiling from the route's step input amounts. Both the v1 and Jupiter V2 verifiers accept an ATA of an intermediate mint only when the quote declared that mint and the ATA owner is the wallet itself (never the configured recipient, a fee account, or any third-party owner); wallet ATAs of those mints may be created, closed back to the wallet, and moved only between the wallet's own accounts. Simulation additionally permits an intermediate mint's hop transfer out of the wallet's temporary ATA only within the quoted per-mint amount, so an unquoted mint, a recipient/fee destination, or a spend beyond the route still fails closed. `expectedOutputDestinations` remains exclusively the real output mint.

No `onlyDirectRoutes=true` re-quote is added on a verification miss: the settlement sale is already bound to a validated quote, and silently substituting a different economic route mid-flight would be worse than failing closed. Targeted tests cover the wallet-owned PUMP ATA on both token programs, the unquoted-mint rejection, wallet-only intermediate ownership, output-destination diversion, and the v2 path.
