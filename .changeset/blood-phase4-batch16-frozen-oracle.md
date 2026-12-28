---
"prism-liquidity-agent": patch
---

Blood: freeze the remaining Blood-primary parity harness oracles. The `entry-band`, `runner-guards` and `sol-bid` fixture generators and parity scripts now use frozen fixture-authoring copies (`scripts/blood/oracle-entry-band.ts`, `oracle-runner-guards.ts`, `oracle-sol-bid.ts`) and compare Blood against the committed fixture expectations instead of importing the live TypeScript helpers; the committed fixtures are unchanged and remain byte-for-byte reproducible. Remove the stale companion-card generator path from the parity workflow and document the frozen oracle map in `docs/blood-migration.md`. The open batch 6 cooldown family is left untouched.
