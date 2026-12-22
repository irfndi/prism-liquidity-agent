---
"prism-liquidity-agent": patch
---

Static analysis: route every engine log line through the logger and ban the two
escape hatches that let the gap reopen.

34 engine modules and 161 call sites wrote to the console directly, so their
lines reached stdout with no level, no component tag, no secret redaction and no
JSONL audit-trail row. All of them now emit through `createLogger(component)`
(`logger` from `cycle-support` inside the cycle modules), so a cycle's warn/error
output lands in `logs/engine.log` and the audit trail with the component that
produced it. Message text and payloads are unchanged. Three exemptions keep the
console deliberately: the logger's own stdout sink, the module that patches
`console.warn` to drop a noisy SDK warning, and the direct-execution guard that
runs before any logging exists.

The logger's echo is now level-faithful — info lines emit on `console.info`
instead of `console.log`, so an info line is distinguishable from a debug line on
stdout, and cycle-observing harnesses keep matching the line they always watched.
The scan-cycle-complete marker is matched as a suffix of the formatted line,
since the logger prefixes its echo, through one shared test helper.

Two new Oxlint rules keep both closures closed: `anti-slop/no-explicit-any`
rejects the `any` type keyword wherever a value's contract belongs, and
`anti-slop/no-console` (scoped to `engine/**` by an override, CLI output is
user-facing stdout by design) rejects direct console use. Each ships with
RuleTester cases in the existing Node-only lint-rule suite and with CLI negative
controls in the plugin-bundle test, so a rule that stops reporting fails the gate
instead of passing silently.

The 14 `any` annotations that remained were all in test helpers; each is replaced
by a real type, a JSON-value contract, a properly generic Effect layer helper, or
a single SAFETY-justified assertion at the fixture boundary.
