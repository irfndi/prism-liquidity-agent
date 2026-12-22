---
"prism-liquidity-agent": minor
---

AX-CAP: replace the fixed capital constants with a derived capital policy. Total deployment was
`MAX_OPEN_POSITIONS` times `MAX_ENTRY_SIZE_USD` — $1,500 whether the wallet held $5k or $500k — because
neither configured percentage bound it. A new pure module (`engine/capital-policy.ts`) derives, per cycle
from live equity and MEASURED fixed entry overhead:

- ticket = clamp(equity × per-position pct, overhead floor, static ticket ceiling)
- deployed ceiling = equity × deployed pct
- max positions = clamp(floor(deployed ceiling / ticket), 1, static position ceiling)
- min ticket floor = fixed overhead × multiple / (1 − prep slippage), with fixed overhead measured from the
  executor's own rent lock, entry transaction buffer and wSOL wrap buffer at the cycle SOL price

Every existing static value survives as a clamp or safety ceiling and is only ever tightened, never
loosened. With the percentages unset the policy reports "off" and the engine is bit-identical to before.

Degenerate input refuses loudly instead of trading a fallback ticket: zero/negative/unmeasured equity, an
unmeasured overhead component, or a static ceiling below the overhead floor each produce a named refusal
code. One audit row per cycle records the inputs (equity, percentages, measured overhead, which clamp
bound) and the outputs, or the refusal reason — derived sizing is never silent. Slot gates now read one
runtime accessor, so no lane can re-read the raw configured count and bypass the policy.

A paper A/B at equal risk budget (identical universe, allocation cap, TVL fraction and fee APR; the policy
is the only variable) shows deployment tracking equity instead of standing still: $5,000 equity deploys
$4,000 across 8 pools versus $1,500 across 3, and $25,000 equity deploys $18,750 versus the same $1,500.

The money-path constant inventory (what should be derived next and what must stay fixed, one-line reason
each) ships in `reports/capital-policy-inventory.md`.
