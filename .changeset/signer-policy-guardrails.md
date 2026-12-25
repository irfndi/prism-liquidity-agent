---
"prism-liquidity-agent": minor
---

Add `PolicyGuardedSigner` (#551 Slice 2), a fail-closed wrapper around the `Signer` boundary that inspects every legacy and versioned transaction before signing:

- **Strict program allowlist** — System Program, SPL Token, Token-2022, Associated Token Program, Compute Budget, Memo v1/v2, Meteora DLMM and Jupiter v6, plus caller-supplied `extraProgramIds`. Unknown programs fail closed with `SignerPolicyViolationError` before the inner signer runs.
- **Address lookup table fail-closed** — a versioned instruction whose `programIdIndex` points into an unresolved lookup table is rejected unless resolved lookup accounts are supplied and verified.
- **Authority-change rejection** — SystemProgram `assign` / `assignWithSeed` against the signer wallet and SPL Token / Token-2022 `SetAuthority` against signer-controlled accounts are rejected (with per-account explicit opt-in for SetAuthority targets).
- **Per-transaction native SOL outflow cap** — signer-funded transfers (and account-creation rent) are capped at `maxNativeSolOutflowLamports` (default 50 SOL); self-transfers do not count.

`LocalKeypairSignerLive` now provides a policy-guarded signer through `SignerService` (with optional policy overrides), and violations carry exact `code`, `programId`, `opcode`, `lamports` and `instructionIndex` audit fields.
