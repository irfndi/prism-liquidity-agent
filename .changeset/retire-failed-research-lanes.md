---
"prism-liquidity-agent": patch
---

Classify every Tier 2 research lane against real evidence in `docs/config-audit.md` and record the classification in `RESEARCH_LANE_AUDITS`. Retire the failed bid-ask flip (-80% paper) and support-anchored range (-94.6% fee retention) lanes: their live/paper/replay wiring and tests are removed, and all `BIDASK_FLIP_*` / `SUPPORT_RANGE_*` keys move to `RETIRED_CONFIG_KEYS` so existing profiles keep loading. The Lean support-range parity oracle moves to `scripts/blood/oracle-support-range.ts`; no active lane, bundled profile, or live/canary default changes.
