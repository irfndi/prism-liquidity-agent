// Shared host projection for the ops / market-guard Blood parity fixture
// (`scripts/blood/gen-ops-market-guard-fixtures.ts` and
// `scripts/blood/parity-ops-market-guards.ts`).
//
// The dyadic-sale probe outcome codes are the one outcome enum both sides
// project the fixture rows through: the generator encodes probe names to the
// kernel's integer codes, the parity checker decodes them back for the TS
// oracle. Keeping one mapping keeps the two directions aligned.
export type ProbeOutcomeName = "failed" | "breaching" | "withinCap";

export function outcomeCode(name: ProbeOutcomeName): number {
  if (name === "failed") return 0;
  if (name === "breaching") return 1;
  return 2;
}

export function outcomeName(code: number): ProbeOutcomeName | null {
  if (code === 0) return "failed";
  if (code === 1) return "breaching";
  if (code === 2) return "withinCap";
  return null;
}
