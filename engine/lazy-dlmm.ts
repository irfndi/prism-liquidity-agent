/**
 * Lazy Meteora DLMM SDK accessor.
 *
 * `@meteora-ag/dlmm` bundles the Anchor program and Solana SDK graph, so a
 * static import charges its evaluation (~170 ms) to every module that only
 * re-exports adapter types or helpers. Bun resolves the package's CJS interop
 * entry synchronously on first use instead, keeping the SDK out of cold
 * imports while preserving the synchronous helper contracts that call it.
 */
type DlmmModule = typeof import("@meteora-ag/dlmm");
type DlmmNamed = Omit<DlmmModule, "default">;
type DlmmRuntime = DlmmModule["default"] & DlmmNamed;

let cached: DlmmRuntime | null = null;

function dlmmRuntime(): DlmmRuntime {
  if (cached === null) {
    // SAFETY: Bun resolves @meteora-ag/dlmm's CJS interop entry, whose
    // module.exports is the DLMM class with every named export attached.
    cached = require("@meteora-ag/dlmm") as DlmmRuntime;
  }
  return cached;
}

export function dlmmClass(): DlmmModule["default"] {
  return dlmmRuntime();
}

export function dlmmNamed<K extends keyof DlmmNamed>(name: K): DlmmNamed[K] {
  const runtime: DlmmNamed = dlmmRuntime();
  return runtime[name];
}
