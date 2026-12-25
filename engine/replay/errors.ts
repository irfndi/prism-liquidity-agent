// oxlint-disable anti-slop/no-runtime-typeof, anti-slop/require-safety-comment-for-type-assertion, anti-slop/no-unsafe-dictionary-type, anti-slop/no-known-value-widening, anti-slop/no-unknown-parameters, anti-slop/no-unknown-returns, anti-slop/no-chained-type-assertions, anti-slop/no-object-parameters -- a captured error is an arbitrary thrown value: its class and its fields exist only at runtime, so the props bag handed back to a domain error constructor has no static shape that the compiler or a schema could check here.
/**
 * Domain errors across the replay boundary.
 *
 * A recorded failure carries the shape a handler branches on: the loop's
 * recovery paths check `instanceof BlacklistError` (fail closed), read
 * `EntryPrepError.partialPreparation`, `AdapterError.legResults`, and walk a
 * wrapped `cause` to decide whether an ENTER is unresolved. A plain `Error` with
 * the right `name` fails every one of those checks — so the recorder stores the
 * error's own fields and the replay rebuilds the same class with them.
 */
import {
  AdapterError,
  BlacklistError,
  ConfigError,
  DiscoverPoolsError,
  EntryPrepError,
  PersistenceContractError,
  PositionCloseError,
  PositionEnterError,
  SwapQuoteError,
  SwapValidationError,
  TxConfirmError,
  TxSendAmbiguityError,
  TxUnresolvedError,
} from "../errors.js";
import { encodeCaptured, type Captured, type RecordedOutcome } from "./cycle-fixture.js";

/** Error classes whose identity (not just its text) selects a recovery path. */
const REBUILDABLE: Record<string, (props: Record<string, unknown>) => Error> = {
  AdapterError: (props) => new AdapterError(bag(props)),
  BlacklistError: (props) => new BlacklistError(bag(props)),
  ConfigError: (props) => new ConfigError(bag(props)),
  DiscoverPoolsError: (props) => new DiscoverPoolsError(bag(props)),
  EntryPrepError: (props) => new EntryPrepError(bag(props)),
  PersistenceContractError: (props) => new PersistenceContractError(bag(props)),
  PositionCloseError: (props) => new PositionCloseError(bag(props)),
  PositionEnterError: (props) => new PositionEnterError(bag(props)),
  SwapQuoteError: (props) => new SwapQuoteError(bag(props)),
  SwapValidationError: (props) => new SwapValidationError(bag(props)),
  TxConfirmError: (props) => new TxConfirmError(bag(props)),
  TxSendAmbiguityError: (props) => new TxSendAmbiguityError(bag(props)),
  TxUnresolvedError: (props) => new TxUnresolvedError(bag(props)),
};

/** Keys never carried as data: the error's identity, its trace, or engine plumbing. */
const SKIPPED_KEYS = new Set([
  "name",
  "_tag",
  "stack",
  "message",
  "originalLine",
  "originalColumn",
  "line",
  "column",
  "sourceURL",
]);

/** The props bag a tagged error's constructor takes. */
const bag = (props: Record<string, unknown>): never => props as never;

/** A recorded value as text (failures record their message as a string). */
function textOf(value: Captured | undefined): string {
  return typeof value === "string" ? value : "";
}

function fieldReader(source: object): (key: string) => unknown {
  return (key: string) => {
    try {
      return (source as Record<string, unknown>)[key];
    } catch {
      return undefined;
    }
  };
}

/**
 * Every field name an error exposes, walking the prototype chain: a
 * `Schema.TaggedError` keeps its fields on the prototype as accessors, so
 * `Object.entries` sees only `_tag`.
 */
function fieldNames(value: object): ReadonlyArray<string> {
  const names: string[] = [];
  const seen = new Set<unknown>();
  for (
    let current: object | null = value;
    current !== null && current !== Object.prototype && !seen.has(current);
    current = Object.getPrototypeOf(current) as object | null
  ) {
    seen.add(current);
    for (const key of Object.getOwnPropertyNames(current)) {
      if (SKIPPED_KEYS.has(key) || key.startsWith("~") || names.includes(key)) continue;
      names.push(key);
    }
  }
  return names;
}

/**
 * A wrapped error's `cause`, recorded as the identity record it needs to rebuild.
 * `seen` carries the chain already captured so a self-referential cause (or an
 * a→b→a loop) stops instead of overflowing the recorder's stack.
 */
function captureCause(
  read: (key: string) => unknown,
  seen: ReadonlySet<unknown>,
): Captured | undefined {
  const cause = read("cause");
  if (cause === null || typeof cause !== "object" || seen.has(cause)) return undefined;
  const identity = errorIdentityOf(cause);
  if (identity === undefined) return undefined;
  const fields = captureErrorFields(cause, seen);
  const record: Record<string, unknown> = {
    kind: identity.kind,
    message: identity.value,
  };
  if (identity.errorName !== undefined) record.errorName = identity.errorName;
  if (identity.errorTag !== undefined) record.errorTag = identity.errorTag;
  if (fields !== undefined) record.fields = fields;
  return encodeCaptured(record);
}

/** The recorded identity of a failing value: its name, tag and message. */
function errorIdentityOf(value: unknown): RecordedOutcome | undefined {
  if (value === null || typeof value !== "object") return undefined;
  const read = fieldReader(value);
  const identity: { kind: "fail"; value: string; errorName?: string; errorTag?: string } = {
    kind: "fail",
    value: textOf(read("message") as Captured),
  };
  const name = read("name");
  const tag = read("_tag");
  if (typeof name === "string") identity.errorName = name;
  if (typeof tag === "string") identity.errorTag = tag;
  return identity;
}

/** One recorded field, or undefined when the value is not data. */
function encodeField(field: unknown): Captured | undefined {
  // oxlint-disable-next-line anti-slop/no-runtime-typeof -- an error's field set
  // is arbitrary: methods are not data.
  if (field === undefined || typeof field === "function") return undefined;
  const encoded = encodeCaptured(field);
  if (encoded === null && field !== null) return undefined;
  return encoded;
}

/** Plain JSON-safe fields of a caught error, or undefined when it has none. */
export function captureErrorFields(
  value: unknown,
  seen: ReadonlySet<unknown> = new Set<unknown>(),
): Record<string, Captured> | undefined {
  if (value === null || typeof value !== "object" || seen.has(value)) return undefined;
  const chain = new Set(seen);
  chain.add(value);
  const read = fieldReader(value);
  const fields: Record<string, Captured> = {};
  for (const key of fieldNames(value)) {
    const encoded = key === "cause" ? captureCause(read, chain) : encodeField(read(key));
    if (encoded !== undefined) fields[key] = encoded;
  }
  return Object.keys(fields).length === 0 ? undefined : fields;
}

/**
 * A recorded cause as the outcome `rebuildDomainError` takes. The nested fields
 * are passed still-encoded: decoding the cause record first would decode them
 * too, and a second decode flattens Dates, Maps, Sets and byte arrays.
 */
function recordedCause(encoded: Captured): RecordedOutcome | undefined {
  if (encoded === null || typeof encoded !== "object" || Array.isArray(encoded)) return undefined;
  const record = encoded as { readonly [key: string]: Captured };
  const identity: { kind: "fail"; value: string; errorName?: string; errorTag?: string } = {
    kind: "fail",
    value: typeof record.message === "string" ? record.message : "",
  };
  if (typeof record.errorName === "string") identity.errorName = record.errorName;
  if (typeof record.errorTag === "string") identity.errorTag = record.errorTag;
  const fields = record.fields;
  if (fields === null || typeof fields !== "object" || Array.isArray(fields)) return identity;
  return { ...identity, fields: fields as { readonly [key: string]: Captured } };
}

/** Recorded fields as constructor props, rebuilding a nested cause as an Error. */
function propsFromFields(
  outcome: Pick<RecordedOutcome, "fields">,
  message: string,
  decode: (value: Captured) => unknown,
): Record<string, unknown> {
  const props: Record<string, unknown> = { message };
  for (const [key, encoded] of Object.entries(outcome.fields ?? {})) {
    if (key !== "cause") {
      props[key] = decode(encoded);
      continue;
    }
    const nested = recordedCause(encoded);
    if (nested !== undefined)
      props.cause = rebuildDomainError(nested, nested.value as string, decode);
  }
  return props;
}

/** An `Error` carrying the recorded identity, for classes we cannot rebuild. */
function plainError(
  outcome: Pick<RecordedOutcome, "errorName" | "errorTag">,
  message: string,
): Error {
  const error = new Error(message);
  if (outcome.errorName !== undefined) error.name = outcome.errorName;
  const tag = outcome.errorTag ?? outcome.errorName;
  if (tag !== undefined) {
    Object.defineProperty(error, "_tag", {
      value: tag,
      enumerable: true,
      configurable: true,
      writable: true,
    });
  }
  return error;
}

/**
 * Rebuild a recorded failure. A rebuildable domain error comes back as itself —
 * prototype, schema fields and all — so handler branches replay identically;
 * anything else keeps the name/tag-only reconstruction.
 */
export function rebuildDomainError(
  outcome: Pick<RecordedOutcome, "errorName" | "errorTag" | "fields">,
  message: string,
  decode: (value: Captured) => unknown,
): Error {
  const tag = outcome.errorTag ?? outcome.errorName;
  const factory = tag === undefined ? undefined : REBUILDABLE[tag];
  if (factory === undefined) return plainError(outcome, message);
  try {
    return factory(propsFromFields(outcome, message, decode));
  } catch {
    // A field set this schema no longer accepts: the plain error still carries
    // the text the report shows.
    return plainError(outcome, message);
  }
}
