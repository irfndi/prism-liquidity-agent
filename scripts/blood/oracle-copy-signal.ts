// Frozen fixture-authoring copy of the copy-signal policy kernels (Blizz
// verdict disqualification, boost inclusion, follower-action mapping).
//
// The production TypeScript mirrors (`isBlizzDisqualified`,
// `blizzBoostIncluded`, and the inline action mapping in
// `compileFollowerCopySignalV2`) were retired when the family became Blood
// primary (Phase 4 batch 19). The committed fixture table
// (`native/blood/fixtures/copy-signal-cases.json`) is the contract; this
// module keeps the parity gate and fixture generator independent of both the
// live Blood path and the deleted mirrors.

export type CopySignalVerdictCode =
  | "copy_small"
  | "copy_buys_set_stops"
  | "watch"
  | "do_not_copy"
  | "no_data";

/** Blizz verdict string -> fixture/kernel integer code (0 = unknown). */
export function blizzVerdictCodeNumberOracle(
  code: CopySignalVerdictCode | null | undefined,
): number {
  if (code === "copy_small") return 1;
  if (code === "copy_buys_set_stops") return 2;
  if (code === "watch") return 3;
  if (code === "do_not_copy") return 4;
  if (code === "no_data") return 5;
  return 0;
}

/** Frozen copy of the retired `isBlizzDisqualified` predicate. */
export function isBlizzDisqualifiedOracle(code: CopySignalVerdictCode | null | undefined): boolean {
  return code === "do_not_copy";
}

/** Frozen copy of the retired `blizzBoostIncluded` predicate. */
export function blizzBoostIncludedOracle(
  allowlisted: boolean,
  code: CopySignalVerdictCode | null | undefined,
): boolean {
  return allowlisted && !isBlizzDisqualifiedOracle(code);
}

/** Frozen copy of the retired `copy_signal_v2_follower_action` action map. */
export function followerActionCodeOracle(
  localExit: boolean,
  validSignal: boolean,
  creatorAction: number,
): number {
  if (localExit) return 4;
  if (!validSignal) return 0;
  if (creatorAction >= 1 && creatorAction <= 4) return creatorAction;
  return 0;
}

/** Integer row forms matching `native/blood/copy_signal_kernels.blood`. */
export function blizzVerdictDisqualifiesCodeOracle(code: number): boolean {
  return code === 4;
}

export function blizzBoostIncludedCodeOracle(allowlisted: boolean, code: number): boolean {
  return allowlisted && !blizzVerdictDisqualifiesCodeOracle(code);
}
