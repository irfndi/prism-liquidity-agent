---
"prism-liquidity-agent": minor
---

Add the `small-predicates` Blood kernel family and make it Blood primary: max-position-age/fee-starvation exits, single-sided OOR-above profit lock and chase guard, per-token position cap, UTC session window gate, and consecutive-loss kill-switch streak/trips. The family ships 77 fixture rows, a frozen integer oracle/generator/parity module, Lean twins and laws, Blood kernel tests, and worker-absent failure policies per gate (fail-safe for EXITs and cooldown arming, fail-closed for the per-token ENTER cap and enabled session gate). The mirrored TypeScript predicates are deleted; float USD/percent quantization, mint-id mapping, text labels and pool grouping stay TypeScript.
