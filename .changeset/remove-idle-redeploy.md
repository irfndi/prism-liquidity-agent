---
"prism-liquidity-agent": minor
---

Remove the idle-redeploy lane (never deployed a position, structurally inert)

The per-cycle idle-capital redeploy pass is deleted: the module, its candidate
capture, its dispatcher, its sizing profile and its four configuration keys
(the enabled flag, the threshold and the two size ceilings) are gone. The lane
could never fire — its capture site only accepted a pool already at its
per-pool position cap while the allocation gate refuses exactly that state, so
every measured arm produced lane rows and zero dispatches (49 rows, 0
dispatches in a 15-minute paper arm). Removal is behaviour-neutral for every
other ENTER lane; the shared execution tail, the multi-position machinery and
the risk gates are untouched.
