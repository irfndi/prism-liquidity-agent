---
"prism-liquidity-agent": minor
---

A derived capital policy now owns the entry ticket, and the entry-cap diagnostic
reads the bounds the execution tail actually enforces.

Measured on a $127 paper book (HOME-363, tree `be4a7d1`): with the shipped 5 %
per-position percentage the derived policy could not enter once — 30
consecutive `[entry-size]` refusals and 0 entries in 22 minutes — while its own
audit row advertised a $43.72 ticket. Two clamps did it: the sizing path took the
minimum of the derived ticket and the fixed percentage ceiling ($6.35), and the
shared execution tail re-applied that same percentage to the finalized decision.
The derived ticket then sat below the policy's own measured-overhead floor, so
the policy could only ever shrink a trade, never size one.

- An enabled, derived policy now supplies the ENTER ceiling (`resolvePolicyEntryCeilingUsd`), and the global per-entry percentage ceiling stands down while the policy is derived: its per-position percentage is that percentage and its floor is measured, both already clamped by the static per-ticket ceiling. Policy off, or a refused policy, leaves the percentage ceiling exactly as it was.
- The entry-cap diagnostic takes the engine's effective minimum ticket and entry ceiling when the caller supplies them, so a small book is diagnosed against the floor the tail enforces (naming the derived floor) instead of a static $10 floor the engine was not applying, and its remedy can actually be followed.

Behaviour is unchanged at every book whose derived ticket already sits under the
percentage ceiling, and wherever the policy is off.
