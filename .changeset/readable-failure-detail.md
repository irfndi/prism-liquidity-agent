---
"prism-liquidity-agent": patch
---

fix(errors): name the real failure on swap, rebalance and fee-conversion errors instead of `[object Object]`.

Solana reports on-chain failures as plain objects (`{ InstructionError: [2, { Custom: 6001 }] }`),
and the old formatter fell back to `String(value)` for anything that was not an `Error`, so a failed
atomic rebalance logged `Failed to atomically rebalance position: [object Object]` and a failed fee
conversion logged the generic `swapToken failed: …`. `engine/errors.ts` now renders a non-Error
failure structurally (bounded JSON, prototype tag when unserializable) through `errorDetailText`, and
`underlyingErrorMessage` walks the `.cause` chain preferring the deepest readable detail — an Error
message or that structural form — so the rebalance path, the fee-conversion legs
(`claims-and-rewards`, `live-claim-fees`), the ENTER wrapper, the swap quote/confirm wrappers and the
rebalance-simulation warning all carry the actual cause.

Swap simulation failures also carry the simulation's program log tail (`programLogTail` keeps the last
lines and drops compute-unit/return trailers): `Swap simulation failed: {"InstructionError":[…]}; logs:
Program log: AnchorError … / … failed: custom program error: 0x1771`. The confirmation path renders a
structured `TransactionError` the same way instead of `[object Object]`. Message text for Errors keeps
its `ErrorName: message` shape, so existing operator regexes and tests are unaffected.
