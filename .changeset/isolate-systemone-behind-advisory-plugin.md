---
"prism-liquidity-agent": patch
---

Isolate the default-off System One advisory surface behind the `AdvisoryPlugin` seam (`#889`): the engine runtime now talks to an optional `AdvisoryHost` loaded only through a guarded dynamic import when `SYSTEMONE_ENABLED=true`, so the default engine path imports and executes no System One module. System One wiring (shadow consult, deferred batch queue, budget reservation, verdict persistence/linkage, gate hydration, retention, DB close-annotation hook) moved into `engine/cycle/systemone-plugin.ts`; config normalization moved to the neutral `engine/config/advisory-settings.ts`; the Blood report kernel moved to `engine/systemone-report-kernel.ts`. Behaviour unchanged.
