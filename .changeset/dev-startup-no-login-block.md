---
"prism-liquidity-agent": patch
---

Stop `prism dev` from blocking startup on online credential validation.

- `prism dev` now reads stored credentials offline (`requireRegistered(false)`) instead of calling `/v1/login` with a 5s timeout on the startup critical path. Registered installs no longer stall up to 5s before the engine starts when the Prism API is unreachable or slow; the opt-in `dev_start` telemetry ping still uses the stored key and reports its own failure.
- Adds `bench/cli-dev-startup.test.ts` covering offline credential read, unregistered local-first silence, and telemetry opt-in ping behavior.
