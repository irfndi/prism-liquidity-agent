---
"prism-liquidity-agent": minor
---

Wire real upstream telemetry into the opt-in early-token 8-gate launch filter (#554): parse DexScreener `txns.h24` counts and `priceChange.{m5,h1}` from the existing pair payload, derive RugCheck top-10 holder concentration for non-major legs, and fall back to DB snapshot 1h price change. Missing or invalid provider fields stay unknown and fail closed — never fabricated.
