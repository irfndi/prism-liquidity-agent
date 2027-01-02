---
"prism-liquidity-agent": patch
---

Point the public install and onboarding entry points at the Prism web edge: every documented
`install.sh` URL (`docs/install.md`, `docs/agent-harness.md`, `.agents/skills/prism-install.md`,
`llms.txt`, the `scripts/install.sh` usage header, and the Prism skill — which also carried an
`irfandi` typo) and the one-line `START.md` playbook URL (`START.md` + its contract test) now use
`https://prism.irfndi.workers.dev/install.sh` and
`https://prism.irfndi.workers.dev/START.md` instead of `raw.githubusercontent.com`. Third-party
toolchain URLs (Blood, elan, Bun) are unchanged.
