/**
 * Pure close-range planning for Meteora DLMM Pro positions.
 *
 * A position opened on-chain can end up with ZERO funded liquidity when the
 * follow-up `addLiquidity` transaction fails (live incident: `PoolError 6037`
 * from an empty `closePosition.tickRanges`). `closePosition` still has to burn
 * the position NFT + token accounts and refund rent, so it needs EVERY
 * initialized slot range — not just the funded ones. Liquidity removal stays
 * restricted to funded slots: with no funded slot there is nothing to withdraw.
 *
 * No I/O and no SDK import: the planner is ordered, deduplicated, and
 * validated so the SDK's `tickRanges` contract cannot be fed an empty set.
 */

/** One initialized position-array slot as read from chain. */
export interface DlmmProCloseSlot {
  readonly index: number;
  readonly tickLowerId: number;
  readonly tickUpperId: number;
  readonly liquidityAtomic: string;
}

/** A tick range accepted by the SDK's `closePosition.tickRanges`. */
interface DlmmProCloseRange {
  readonly tickLowerId: number;
  readonly tickUpperId: number;
}

export interface DlmmProCloseRangePlan {
  /** Slots holding liquidity, in position-array order; empty = nothing to remove. */
  readonly fundedSlots: ReadonlyArray<DlmmProCloseSlot>;
  /** Every initialized slot range, deduplicated and ascending by lower tick. */
  readonly closeRanges: ReadonlyArray<DlmmProCloseRange>;
}

function requireSlot(slot: DlmmProCloseSlot, index: number): void {
  const { tickLowerId, tickUpperId, liquidityAtomic } = slot;
  if (!Number.isSafeInteger(slot.index) || slot.index < 0) {
    throw new Error(`[dlmm-pro-live] closePosition refused: slot ${index} index is unreadable`);
  }
  if (!Number.isSafeInteger(tickLowerId) || !Number.isSafeInteger(tickUpperId)) {
    throw new Error(
      `[dlmm-pro-live] closePosition refused: slot ${index} ticks must be safe integers`,
    );
  }
  if (tickLowerId >= tickUpperId) {
    throw new Error(
      `[dlmm-pro-live] closePosition refused: slot ${index} requires lower < upper ` +
        `(got ${tickLowerId}..${tickUpperId})`,
    );
  }
  if (!/^\d+$/.test(liquidityAtomic)) {
    throw new Error(`[dlmm-pro-live] closePosition refused: slot ${index} liquidity is unreadable`);
  }
}

/**
 * Plan a close: `fundedSlots` feed `removeLiquidity` (empty = skip the removal
 * transaction), while `closeRanges` carries every initialized slot so a
 * zero-liquidity orphan can still burn + refund rent instead of throwing the
 * SDK's `tickRanges must have 1..=POSITION_MAX_RANGE entries` error.
 */
export function planDlmmProCloseRanges(
  slots: ReadonlyArray<DlmmProCloseSlot>,
): DlmmProCloseRangePlan {
  if (slots.length === 0) {
    throw new Error("[dlmm-pro-live] closePosition refused: position has no initialized slots");
  }
  const fundedSlots: Array<DlmmProCloseSlot> = [];
  const byRange = new Map<string, DlmmProCloseRange>();
  for (let index = 0; index < slots.length; index += 1) {
    const slot = slots[index];
    if (slot === undefined) continue;
    requireSlot(slot, index);
    if (BigInt(slot.liquidityAtomic) > 0n) fundedSlots.push(slot);
    const key = `${slot.tickLowerId}:${slot.tickUpperId}`;
    if (!byRange.has(key)) {
      byRange.set(key, { tickLowerId: slot.tickLowerId, tickUpperId: slot.tickUpperId });
    }
  }
  const closeRanges = [...byRange.values()].sort(
    (left, right) => left.tickLowerId - right.tickLowerId || left.tickUpperId - right.tickUpperId,
  );
  return { fundedSlots, closeRanges };
}
