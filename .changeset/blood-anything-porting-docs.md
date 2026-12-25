---
"prism-liquidity-agent": patch
---

Document `blood-anything` as an optional TypeScript→Blood porting/verification aid (#890 follow-up).

- `docs/blood-migration.md` records the evaluated `blood-anything` workflow (plan → convert/manual port → record/props → differential gate), its narrow scalar-contract coverage on Prism's kernels (`manual`/`outside_contract` only), hard boundaries (drafts never bypass fixture parity, negative controls, Blood law checks, `verify:blood`, Lean/TLA+ proofs, or the `native/rust/` freeze; planning is read-only, execution is unsandboxed; verification is sampled, not proof), the Blood 0.0.19 vs pinned 0.0.23 compatibility caveat tied to `bun run blood:check-latest`, and similar tools (`QromaDigital/blood-anything`, `cmdr-chara/blood-anything`).
- `AGENTS.md` notes `blood-anything` as optional porting/verification tooling with no repo dependency.
