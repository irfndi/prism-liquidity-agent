---
"prism-liquidity-agent": minor
---

Blood: flip the Token-2022 raw-mint safety screen (`token2022` kernel family) to the Blood kernel as the primary computation and delete the duplicated TypeScript `screenToken2022Mint` reject predicate plus the duplicate raw-byte parser. `engine/token2022-screen.ts` keeps only the decode-only `decodeToken2022Mint` projection (TLV parsing, per-entry `config_unsafe` inputs, reject-reason diagnostics); the adapter per-mint read and batch prefetch call the async kernel directly. The screen fails closed (no mint declared safe, reported as a transient screen-unavailable failure so live ENTER rejects, paper skips and no persistent exclusion is written) when the Blood binary is missing, the worker crashes or times out, or the response is malformed or partial. The committed fixture expectations, parity script and Lean vectors remain the frozen oracle.
