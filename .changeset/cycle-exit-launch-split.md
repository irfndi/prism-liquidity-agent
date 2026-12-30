---
"prism-liquidity-agent": patch
---

Split the launch-mode exit lifecycle and runner scale-in helpers out of `engine/cycle/live-exit-evaluation.ts` into a new `engine/cycle/live-exit-launch.ts` factory (`createLaunchExitHelpers`), shrinking the exit-evaluation module below the file-size ratchet with behavior unchanged (#889 slice 16).
