---
"prism-liquidity-agent": patch
---

Port the new risk/watchdog/settlement pure-integer predicates (payoff-ratio guard, severe and fresh-observation loss-cap confirmation, watchdog mark-cache bypass, and the bounded quote-impact cap clamp) into the Blood `small-predicates` family with Lean twins, law pins and fixture parity tests; the payoff and watchdog predicates dispatch through Blood primary with documented fail-safe policies. Settlement quote-impact wiring awaits the bounded EXIT ceiling request field from PR #1244.
