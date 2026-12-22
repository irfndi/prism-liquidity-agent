---
"prism-liquidity-agent": patch
---

Finish the promise-boundary migration: no `Effect.promise` remains anywhere in the engine or the CLI. `Effect.promise` types its error as `never`, so a rejection becomes a fiber defect that no `Effect.catch` can see, and a defect reaching the top of the scan cycle ends the engine process (`flushAndExit(1)`) instead of failing one pool — the same `unhandledRejection` handler also turns a defect inside a detached fiber into a process exit.

The ten remaining seam declarations `Effect<_, never>` over a promise boundary were the secondary-source and venue readers (`GeckoTerminal`, `DexScreener`, `Orca`, `Raydium`, `DLMM Pro` pool/batch stats). They documented "never throws" while nothing enforced it; one removed inner catch would have exited the daemon. All of them, plus the pool-OHLCV and TA reads, the Jupiter quote-error detail, the Jupiter V2 shadow probe, the Blizz copy-signal overlay, the version-policy fetch, the token-risk prefetch, the HTTP read-only endpoints, and the fallen-angel discovery pass, now cross a single `failOpenPromise` seam: the rejection lands on the typed channel as a `PromiseSeamError`, the documented fail-open value is returned, and the seam warns with its own label.

Behaviour change is limited to paths that previously could not happen at all: a rejecting seam now degrades to the value its contract already promised (empty stats, no candidates, no boost, stored policy) instead of exiting the process. The detached Jupiter V2 shadow probe also gets its own (previously unreachable) cause handler, so an advisory shadow comparison can no longer end a live run.

`bench/effect-promise-boundary.test.ts` now bans the constructor outright across every engine and CLI source (comment-only lines excluded, with negative controls), and pins `failOpenPromise` in three directions: the fail-open value on rejection, pass-through on success, and a synchronous throw in the thunk — the case `Effect.promise` turned into a defect.
