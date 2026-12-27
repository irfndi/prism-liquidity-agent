/**
 * Per-pool-cycle decisions fetched in one batched Blood kernel round-trip and
 * consumed by the synchronous entry-pipeline helpers. Every field is optional:
 * when the worker/shadow flags are off (or the batch fell open) the helpers
 * run their existing TypeScript oracle unchanged.
 */
export interface BloodEntryKernelDecisions {
  readonly runnerProvenance?: { readonly launch: boolean; readonly notLaunch: boolean } | undefined;
  readonly solBidResearchActive?: boolean | undefined;
  readonly entryBand?:
    | { readonly dipOffset: number; readonly halfWidth: number; readonly fits: boolean }
    | undefined;
}
