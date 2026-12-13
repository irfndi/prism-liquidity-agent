/**
 * Minimal strict semver helpers replacing the `semver` package.
 *
 * `Bun.semver` only exposes `satisfies`/`order`, and both are lenient where
 * npm semver is strict: `Bun.semver.order` accepts `01.2.3`, `1.2.3-`,
 * `1.2.3-alpha..1` and unsafe integers that npm rejects, and
 * `Bun.semver.satisfies` returns true for garbage ranges (`latest`,
 * `not-a-range`). The auto-updater must not silently change ordering or
 * validity on malformed tags, so clean/valid/compare/coerce are local and
 * strict (npm parity, probed), and `satisfiesRange` validates its inputs
 * before delegating the range grammar to `Bun.semver.satisfies`.
 */

// Leading `=`/`v`/whitespace runs are stripped, mirroring npm's loose
// prefix handling in clean (`=v1.2.3`, `v 1.2.3`, `==1.2.3` all clean).
const PREFIX_RUN = /^[=v\s]+/;
const STRICT_RE =
  /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?$/;
const DIGITS_RE = /^\d+$/;

function isCanonicalCorePart(part: string): boolean {
  // No leading zeros (`01` invalid, `0` valid) and within the safe-integer
  // bound npm enforces on core components (`9007199254740992.0.0` invalid).
  if (part.length > 1 && part.startsWith("0")) return false;
  return Number.isSafeInteger(Number(part));
}

/**
 * npm `semver.clean` parity: trim, strip leading `=`/`v`, require a strict
 * `X.Y.Z` core (no leading zeros, safe integers), a well-formed prerelease
 * (dot-separated identifiers; numeric identifiers without leading zeros),
 * and drop any `+build` metadata. Null when not a valid strict version.
 */
function hasValidCore(match: RegExpExecArray): boolean {
  return [match[1], match[2], match[3]].every(
    (part) => part !== undefined && isCanonicalCorePart(part),
  );
}

function hasValidPrerelease(prerelease: string | undefined): boolean {
  if (prerelease === undefined) return true;
  return prerelease
    .split(".")
    .every((id) => !DIGITS_RE.test(id) || id.length === 1 || !id.startsWith("0"));
}

export function cleanVersion(input: string): string | null {
  const match = STRICT_RE.exec(input.trim().replace(PREFIX_RUN, ""));
  if (match === null || !hasValidCore(match) || !hasValidPrerelease(match[4])) return null;
  const core = `${match[1] ?? ""}.${match[2] ?? ""}.${match[3] ?? ""}`;
  return match[4] === undefined ? core : `${core}-${match[4]}`;
}

export function isValidVersion(version: string): boolean {
  return cleanVersion(version) !== null;
}

function splitCleaned(cleaned: string) {
  const dash = cleaned.indexOf("-");
  if (dash < 0) return { core: cleaned.split("."), prerelease: null };
  return {
    core: cleaned.slice(0, dash).split("."),
    prerelease: cleaned.slice(dash + 1).split("."),
  };
}

function compareIdentifiers(a: string, b: string): number {
  if (a === b) return 0;
  const aNumeric = DIGITS_RE.test(a);
  const bNumeric = DIGITS_RE.test(b);
  if (aNumeric && bNumeric) {
    // Validated canonical (no leading zeros), so length-then-lexicographic
    // is numeric order without integer bounds (npm allows huge numeric
    // prerelease identifiers).
    if (a.length !== b.length) return a.length < b.length ? -1 : 1;
    return a < b ? -1 : 1;
  }
  // Numeric identifiers sort below alphanumeric ones.
  if (aNumeric) return -1;
  if (bNumeric) return 1;
  return a < b ? -1 : 1;
}

function compareCores(a: ReadonlyArray<string>, b: ReadonlyArray<string>): number {
  for (let i = 0; i < 3; i++) {
    const cmp = compareIdentifiers(a[i] ?? "0", b[i] ?? "0");
    if (cmp !== 0) return cmp;
  }
  return 0;
}

function comparePrereleaseLists(a: ReadonlyArray<string>, b: ReadonlyArray<string>): number {
  const shared = Math.min(a.length, b.length);
  for (let i = 0; i < shared; i++) {
    const cmp = compareIdentifiers(a[i] ?? "", b[i] ?? "");
    if (cmp !== 0) return cmp;
  }
  // Equal prefix: the shorter prerelease list sorts first.
  if (a.length === b.length) return 0;
  return a.length < b.length ? -1 : 1;
}

function compareCleaned(a: string, b: string): number {
  const parsedA = splitCleaned(a);
  const parsedB = splitCleaned(b);
  const coreCmp = compareCores(parsedA.core, parsedB.core);
  if (coreCmp !== 0) return coreCmp;
  const preA = parsedA.prerelease;
  const preB = parsedB.prerelease;
  if (preA === null && preB === null) return 0;
  // A release outranks every prerelease of the same core.
  if (preA === null) return 1;
  if (preB === null) return -1;
  return comparePrereleaseLists(preA, preB);
}

/**
 * npm `semver.compare` parity (on the cleaned forms, as the previous
 * implementation did): -1/0/1, prerelease-aware. Throws TypeError on any
 * input that does not clean to a strict version.
 */
export function compareVersions(a: string, b: string): number {
  const cleanA = cleanVersion(a);
  if (cleanA === null) throw new TypeError(`Invalid Version: ${a}`);
  const cleanB = cleanVersion(b);
  if (cleanB === null) throw new TypeError(`Invalid Version: ${b}`);
  return compareCleaned(cleanA, cleanB);
}

/**
 * npm `semver.coerce` parity for range/pin-shaped inputs: take the first
 * numeric version-ish run, pad missing minor/patch with 0, drop any
 * prerelease/build suffix. Null when there is no digit run, when a present
 * component has a leading zero (`01.2.3`), or on unsafe integers (npm
 * returns a 0.0.0 SemVer there; failing loudly is safer for pin checks).
 */
export function coerceVersion(input: string): string | null {
  const match = /(\d+)(?:\.(\d+))?(?:\.(\d+))?/.exec(input);
  if (match === null) return null;
  const parts = [match[1] ?? "0", match[2] ?? "0", match[3] ?? "0"];
  for (const part of parts) {
    if (part.length > 1 && part.startsWith("0")) return null;
    if (!Number.isSafeInteger(Number(part))) return null;
  }
  return parts.join(".");
}

// One comparator token of a range set: optional operator + partial version
// with optional wildcards/prerelease/build. Used only to reject garbage
// ranges (`latest`, `not-a-range`, `>=garbage`) that Bun.semver.satisfies
// would otherwise pass as true while npm returns false.
const RANGE_TOKEN_RE =
  /^[<>=~^v]*(\d+|[xX*])(?:\.(\d+|[xX*]))?(?:\.(\d+|[xX*]))?(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;

function rangeLooksValid(range: string): boolean {
  const trimmed = range.trim();
  if (trimmed === "") return true; // npm treats an empty range as `*`
  return trimmed
    .split(/\s+/)
    .every((token) => token === "-" || token === "||" || RANGE_TOKEN_RE.test(token));
}

/**
 * npm `semver.satisfies` parity for the ranges this repo checks: the
 * version must clean to a strict version (Bun alone accepts `01.2.3` etc.)
 * and the range must look like a range (Bun alone passes garbage ranges).
 * The range grammar itself delegates to `Bun.semver.satisfies`, which
 * matches npm on every probed range (caret/tilde/exact/x/hyphen/||/sets,
 * including prerelease gating). False when Bun is unavailable.
 */
export function satisfiesRange(version: string, range: string): boolean {
  const cleaned = cleanVersion(version);
  if (cleaned === null) return false;
  if (!rangeLooksValid(range)) return false;
  if (!globalThis.Bun) return false;
  try {
    return globalThis.Bun.semver.satisfies(cleaned, range);
  } catch {
    return false;
  }
}
