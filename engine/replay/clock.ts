// oxlint-disable anti-slop/no-chained-type-assertions, anti-slop/require-safety-comment-for-type-assertion, anti-slop/no-unknown-parameters -- this module patches the process globals themselves (Date, Math.random, performance.now, crypto.randomUUID); the swapped values are structurally identical to what they replace, which no local type can express.
/**
 * Frozen wall clock for cycle replay.
 *
 * The scan loop reads `Date.now()` in hundreds of places — cooldowns, trailing
 * confirmations, OOR grace, snapshot velocities, age-based exits — so a replayed
 * cycle is only reproducible if "now" is a constant. The capture records the
 * instant it froze (the fixture's `frozenAtMs`) and replay re-installs the same
 * value, which makes time-dependent gates evaluate identically on any machine.
 *
 * The patch is installed for the duration of one cycle and restored after, so
 * it never leaks into a long-lived process.
 */
export interface FrozenClock {
  readonly frozenAtMs: number;
  restore(): void;
}

interface ClockGlobals {
  date: DateConstructor | undefined;
  random: (() => number) | undefined;
  performanceNow: (() => number) | undefined;
  cryptoRandomUUID: (() => string) | undefined;
}

function makeFrozenDate(frozenAtMs: number): DateConstructor {
  const RealDate = Date;
  function FrozenDate(this: unknown, ...args: unknown[]): Date {
    if (args.length === 0) return new RealDate(frozenAtMs);
    // SAFETY: Date's constructor forwards its arguments verbatim to the native implementation.
    return new (RealDate as unknown as new (...inner: unknown[]) => Date)(...args);
  }
  FrozenDate.now = () => frozenAtMs;
  FrozenDate.parse = RealDate.parse;
  FrozenDate.UTC = RealDate.UTC;
  FrozenDate.prototype = RealDate.prototype;
  return FrozenDate as unknown as DateConstructor;
}

/** Small deterministic PRNG (mulberry32) so `Math.random` is reproducible. */
function makeSeededRandom(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * Install a frozen clock, a seeded `Math.random`, and a counter-backed
 * `crypto.randomUUID`. Call `restore()` in an `ensuring` so a failing cycle
 * cannot leave the process with a stopped clock.
 */
export function installFrozenClock(frozenAtMs: number): FrozenClock {
  const perf = globalThis.performance as Performance | undefined;
  const cryptoImpl = globalThis.crypto as Crypto | undefined;
  const snapshot: ClockGlobals = {
    date: globalThis.Date,
    random: Math.random,
    // Bind now: after the patch these lookups would return the patched methods
    // and restore() would install a self-recursive global.
    performanceNow: perf === undefined ? undefined : perf.now.bind(perf),
    cryptoRandomUUID: cryptoImpl === undefined ? undefined : cryptoImpl.randomUUID.bind(cryptoImpl),
  };

  globalThis.Date = makeFrozenDate(frozenAtMs);
  Math.random = makeSeededRandom(frozenAtMs);

  if (globalThis.performance !== undefined) {
    Object.defineProperty(globalThis.performance, "now", {
      value: () => 0,
      configurable: true,
      writable: true,
    });
  }

  let uuidCounter = 0;
  if (globalThis.crypto !== undefined) {
    Object.defineProperty(globalThis.crypto, "randomUUID", {
      value: () => {
        uuidCounter += 1;
        const suffix = uuidCounter.toString(16).padStart(12, "0");
        return `00000000-0000-4000-8000-${suffix}`;
      },
      configurable: true,
      writable: true,
    });
  }

  return {
    frozenAtMs,
    restore() {
      if (snapshot.date !== undefined) globalThis.Date = snapshot.date;
      if (snapshot.random !== undefined) Math.random = snapshot.random;
      if (snapshot.performanceNow !== undefined && globalThis.performance !== undefined) {
        Object.defineProperty(globalThis.performance, "now", {
          value: snapshot.performanceNow,
          configurable: true,
          writable: true,
        });
      }
      if (snapshot.cryptoRandomUUID !== undefined && globalThis.crypto !== undefined) {
        Object.defineProperty(globalThis.crypto, "randomUUID", {
          value: snapshot.cryptoRandomUUID,
          configurable: true,
          writable: true,
        });
      }
    },
  };
}
