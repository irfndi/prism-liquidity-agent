/**
 * Per-pool-cycle decisions fetched in one batched Blood kernel round-trip and
 * consumed by the synchronous entry-pipeline helpers. `runnerProvenance`,
 * `solBidResearchActive` and `entryBand` are Blood primary: absent decisions
 * (worker unavailable) fail closed — provenance false, research lane inactive
 * and runner-band geometry refused — instead of funding unverified geometry.
 */
export interface BloodEntryKernelDecisions {
  readonly runnerProvenance?: { readonly launch: boolean; readonly notLaunch: boolean } | undefined;
  readonly solBidResearchActive?: boolean | undefined;
  readonly solBidEntryAdmitted?: boolean | undefined;
  /** Blood `sol-bid` `width` verdict for the research band candidate. */
  readonly solBidWidth?:
    | { readonly binCount: number; readonly maxWidthBins: number; readonly ok: boolean }
    | undefined;
  readonly entryBand?:
    | { readonly dipOffset: number; readonly halfWidth: number; readonly fits: boolean }
    | undefined;
}
