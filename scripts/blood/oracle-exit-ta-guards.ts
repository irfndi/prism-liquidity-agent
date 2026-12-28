// Frozen fixture-authoring oracle for the net-new `exit-ta-guards`
// subkernels wired in Phase 4 batch 27. Mirrors the retired live helpers:
// `isDustExit` (engine/cycle/program-policy.ts) and the other predicates that
// moved to `engine/position-loss-cap-replay.ts` / `engine/ta-exhaustion-replay.ts`
// / `engine/hold-policy-replay.ts`.
export function oracleIsDustExit(
  dustExitUsd: number | undefined,
  currentValueUsd: number,
): boolean {
  return (dustExitUsd ?? 0) > 0 && currentValueUsd < (dustExitUsd ?? 0);
}
