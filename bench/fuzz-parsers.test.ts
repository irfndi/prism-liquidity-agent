/**
 * Seeded fuzz/property invariants for Prism parsers and decoders (AX-X).
 *
 * Deterministic mulberry32 PRNG (fixed seeds, no Math.random). Fixtures derive
 * from the real valid shapes pinned in bench/meteora-datapi.test.ts
 * (SAMPLE_POOL_RESPONSE), bench/position-layout.test.ts (PositionV2 slices),
 * bench/tx-history-reconcile.test.ts (instruction fixtures), and
 * bench/pnl-accounting.test.ts-adjacent pool builders (makePool).
 *
 * Runtime-tag helpers use Object.prototype.toString tags (the repo pattern),
 * never `typeof` narrowing on untrusted values.
 */
import { describe, expect, it } from "vitest";
import bs58 from "bs58";
import { PublicKey } from "@solana/web3.js";
import { enrichPoolWithDatapi, parseMeteoraPoolStats } from "../engine/meteora-datapi-service.js";
import {
  POSITION_LB_PAIR_OFFSET,
  POSITION_OWNER_OFFSET,
  POSITION_V2_DISCRIMINATOR,
  decodePositionHead,
  decodePositionOwner,
  decodePositionTail,
} from "../engine/position-layout.js";
import type { JsonValue, MeteoraPoolStats } from "../engine/services.js";
import {
  anchorDiscriminator,
  applyTxHistoryEvents,
  decodeDlmmInstruction,
  dlmmProgramId,
  type RawInstruction,
  type TxHistoryEvent,
} from "../engine/tx-history-reconcile.js";
import { makePool } from "./helpers.js";

// ─── Seeded PRNG (mulberry32) ────────────────────────────────────────────────

type Rng = () => number;

function mulberry32(seed: number): Rng {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function randInt(rng: Rng, min: number, max: number): number {
  return min + Math.floor(rng() * (max - min + 1));
}

function pick<T>(rng: Rng, values: readonly T[]): T {
  return values[randInt(rng, 0, values.length - 1)]!;
}

function chance(rng: Rng, p: number): boolean {
  return rng() < p;
}

/** JSON-shaped fuzz payload values (plus explicit undefined = absent). */
type FuzzValue = JsonValue | undefined;

type FuzzRecord = { [key: string]: FuzzValue };

function tagIs<T>(value: T, tag: string): boolean {
  return Object.prototype.toString.call(value) === tag;
}

function isFiniteNumberValue<T>(value: T): boolean {
  // SAFETY: the number tag check establishes a number primitive before the finite test reads it.
  return tagIs(value, "[object Number]") && Number.isFinite(value as number);
}

function isNonEmptyStringValue<T>(value: T): boolean {
  // SAFETY: the string tag check establishes a string primitive before the length read.
  return tagIs(value, "[object String]") && (value as string).length > 0;
}

function boolOrNull<T>(value: T): boolean | null {
  if (!tagIs(value, "[object Boolean]")) return null;
  // SAFETY: the boolean tag check establishes a boolean primitive before this read.
  return value as boolean;
}

function describeFuzz<T>(value: T): string {
  return JSON.stringify(value) ?? "undefined";
}

/** Non-null object (arrays included, functions excluded), mirroring the parser guard. */
function asRecordValue<T>(value: T): FuzzRecord | null {
  if (value === null || !(value instanceof Object) || value instanceof Function) return null;
  // SAFETY: the instanceof checks above establish a non-null, non-function object.
  return value as FuzzRecord;
}

function randomBytes(rng: Rng, length: number): Uint8Array {
  return Uint8Array.from({ length }, () => randInt(rng, 0, 255));
}

// ─── parseMeteoraPoolStats fuzz ──────────────────────────────────────────────

// Mirrors SAMPLE_POOL_RESPONSE in bench/meteora-datapi.test.ts.
const SAMPLE_POOL_RESPONSE = {
  address: "PoolABC111",
  name: "SOL-USDC",
  token_x: {
    address: "So11111111111111111111111111111111111111112",
    symbol: "SOL",
    freeze_authority_disabled: true,
    is_verified: false,
  },
  token_y: {
    address: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v",
    symbol: "USDC",
    freeze_authority_disabled: false,
    is_verified: true,
  },
  pool_config: { bin_step: 10, base_fee_pct: 0.2, max_fee_pct: 0, protocol_fee_pct: 5 },
  dynamic_fee_pct: 0.05,
  tvl: 1_234_567.89,
  current_price: 151.25,
  apr: 0.0042,
  apy: 4.63,
  has_farm: true,
  farm_apr: 12.5,
  farm_apy: 13,
  volume: { "30m": 10, "1h": 20, "2h": 40, "4h": 80, "12h": 200, "24h": 456_789.12 },
  fees: { "30m": 1, "1h": 2, "2h": 4, "4h": 8, "12h": 20, "24h": 1_234.56 },
  fee_tvl_ratio: {
    "30m": 0.0001,
    "1h": 0.0002,
    "2h": 0.0004,
    "4h": 0.0008,
    "12h": 0.002,
    "24h": 0.001,
  },
  is_blacklisted: false,
  launchpad: "",
  tags: [],
};

function cloneSample(): FuzzRecord {
  const rec = asRecordValue(structuredClone(SAMPLE_POOL_RESPONSE));
  if (rec === null) throw new Error("SAMPLE_POOL_RESPONSE clone must be an object");
  return rec;
}

const MUTANTS: readonly FuzzValue[] = [
  1e308,
  -1e308,
  Number.MAX_VALUE,
  -Number.MAX_VALUE,
  Number.MIN_VALUE,
  Number.NaN,
  Infinity,
  -Infinity,
  0,
  -0,
  1,
  -1,
  1.5,
  -0.0001,
  "1.5",
  "true",
  "",
  "SOL",
  "🚀COIN",
  true,
  false,
  null,
  undefined,
  {},
  [],
  [1, 2],
  { symbol: "X" },
  { "24h": 5 },
];

const NUMERIC_MUTANTS: readonly FuzzValue[] = [
  1e308,
  -1e308,
  Number.MAX_VALUE,
  Number.NaN,
  Infinity,
  -Infinity,
  0,
  -0,
  1,
  -1,
  "123",
  "",
  true,
  null,
  undefined,
  {},
  [],
];

const TOP_KEYS: readonly string[] = [
  "address",
  "name",
  "tvl",
  "current_price",
  "apr",
  "apy",
  "has_farm",
  "farm_apr",
  "farm_apy",
  "dynamic_fee_pct",
  "is_blacklisted",
  "token_x",
  "token_y",
  "pool_config",
  "volume",
  "fees",
  "fee_tvl_ratio",
];

const WINDOW_MAPS: readonly string[] = ["volume", "fees", "fee_tvl_ratio"];
const WINDOWS: readonly string[] = ["30m", "1h", "2h", "4h", "12h", "24h"];
const TOKEN_FIELDS: readonly string[] = [
  "address",
  "symbol",
  "freeze_authority_disabled",
  "is_verified",
];
const CORE_KEYS: readonly string[] = ["address", "name", "tvl", "apr"];

function childRecord(payload: FuzzRecord, key: string): FuzzRecord | null {
  return asRecordValue(payload[key]);
}

function mutateTopLevel(rng: Rng, payload: FuzzRecord): void {
  const key = pick(rng, TOP_KEYS);
  if (chance(rng, 0.15)) {
    delete payload[key];
    return;
  }
  payload[key] = pick(rng, MUTANTS);
}

function mutateNestedField(
  rng: Rng,
  payload: FuzzRecord,
  parentKey: string,
  fields: readonly string[],
): void {
  const rec = childRecord(payload, parentKey);
  if (rec === null) {
    payload[parentKey] = pick(rng, MUTANTS);
    return;
  }
  const key = pick(rng, fields);
  if (chance(rng, 0.15)) {
    delete rec[key];
    return;
  }
  rec[key] = pick(rng, MUTANTS);
}

function mutateWindowField(rng: Rng, payload: FuzzRecord): void {
  mutateNestedField(rng, payload, pick(rng, WINDOW_MAPS), WINDOWS);
}

function mutateCore(rng: Rng, payload: FuzzRecord): void {
  const key = pick(rng, CORE_KEYS);
  if (chance(rng, 0.1)) {
    delete payload[key];
    return;
  }
  payload[key] = pick(rng, NUMERIC_MUTANTS);
}

function applyMutation(rng: Rng, payload: FuzzRecord, mode: number): void {
  if (mode === 0) mutateTopLevel(rng, payload);
  else if (mode === 1) mutateWindowField(rng, payload);
  else if (mode === 2)
    mutateNestedField(rng, payload, pick(rng, ["token_x", "token_y"]), TOKEN_FIELDS);
  else if (mode === 3) mutateNestedField(rng, payload, "pool_config", ["base_fee_pct", "bin_step"]);
  else if (mode === 4) mutateCore(rng, payload);
}

function mutatePayload(rng: Rng, payload: FuzzRecord): void {
  const rounds = randInt(rng, 1, 3);
  for (let i = 0; i < rounds; i++) {
    applyMutation(rng, payload, randInt(rng, 0, 5));
  }
}

function windowNumberValue(mapValue: FuzzValue, window: string): FuzzValue {
  const rec = asRecordValue(mapValue);
  return rec === null ? undefined : rec[window];
}

/** Oracle for the parser's null contract over JSON-shaped (unboxed) values. */
function coreValid(payload: FuzzRecord): boolean {
  return (
    isNonEmptyStringValue(payload.address) &&
    isFiniteNumberValue(payload.tvl) &&
    isFiniteNumberValue(windowNumberValue(payload.volume, "24h")) &&
    isFiniteNumberValue(windowNumberValue(payload.fees, "24h")) &&
    isFiniteNumberValue(payload.apr)
  );
}

function assertFiniteField(value: number, ctx: string): void {
  expect(Number.isFinite(value), ctx).toBe(true);
}

function assertNullableFiniteField(value: number | null, ctx: string): void {
  if (value === null) return;
  expect(Number.isFinite(value), ctx).toBe(true);
}

function assertPositivePriceField(value: number | null, ctx: string): void {
  // #325: a token USD price is either unknown (null) or finite-positive.
  expect(value === null || (Number.isFinite(value) && value > 0), ctx).toBe(true);
}

function expectedTokenPrice(value: FuzzValue): number | null {
  if (!isFiniteNumberValue(value)) return null;
  // SAFETY: isFiniteNumberValue established the number primitive above.
  const num = value as number;
  return num > 0 ? num : null;
}

function assertNullableBoolField(value: boolean | null, ctx: string): void {
  if (value === null) return;
  expect(tagIs(value, "[object Boolean]"), ctx).toBe(true);
}

function assertSymbolField(value: string | null | undefined, ctx: string): void {
  if (value === null || value === undefined) return;
  expect(tagIs(value, "[object String]") && value.length > 0, ctx).toBe(true);
}

function assertStatsContract(stats: MeteoraPoolStats | null, ctx: string): void {
  if (stats === null) return;
  assertFiniteField(stats.tvlUsd, `${ctx} tvlUsd`);
  assertFiniteField(stats.volume24hUsd, `${ctx} volume24hUsd`);
  assertFiniteField(stats.fees24hUsd, `${ctx} fees24hUsd`);
  assertFiniteField(stats.apr, `${ctx} apr`);
  assertFiniteField(stats.apy, `${ctx} apy`);
  assertFiniteField(stats.currentPrice, `${ctx} currentPrice`);
  assertNullableFiniteField(stats.feeTvlRatio24h, `${ctx} feeTvlRatio24h`);
  assertNullableFiniteField(stats.feeTvlRatio12h, `${ctx} feeTvlRatio12h`);
  assertNullableFiniteField(stats.feeTvlRatio4h, `${ctx} feeTvlRatio4h`);
  assertNullableFiniteField(stats.feeTvlRatio2h, `${ctx} feeTvlRatio2h`);
  assertNullableFiniteField(stats.feeTvlRatio1h, `${ctx} feeTvlRatio1h`);
  assertNullableFiniteField(stats.feeTvlRatio30m, `${ctx} feeTvlRatio30m`);
  assertNullableFiniteField(stats.dynamicFeePct, `${ctx} dynamicFeePct`);
  assertNullableFiniteField(stats.baseFeePct, `${ctx} baseFeePct`);
  assertNullableFiniteField(stats.farmApr, `${ctx} farmApr`);
  assertNullableFiniteField(stats.farmApy, `${ctx} farmApy`);
  assertNullableBoolField(stats.hasFarm, `${ctx} hasFarm`);
  assertNullableBoolField(stats.isBlacklisted, `${ctx} isBlacklisted`);
  assertNullableBoolField(stats.tokenXFreezeAuthorityDisabled, `${ctx} tokenXFreeze`);
  assertNullableBoolField(stats.tokenYFreezeAuthorityDisabled, `${ctx} tokenYFreeze`);
  assertNullableBoolField(stats.tokenXVerified, `${ctx} tokenXVerified`);
  assertNullableBoolField(stats.tokenYVerified, `${ctx} tokenYVerified`);
  assertSymbolField(stats.tokenXSymbol, `${ctx} tokenXSymbol`);
  assertSymbolField(stats.tokenYSymbol, `${ctx} tokenYSymbol`);
  assertPositivePriceField(stats.tokenXPriceUsd, `${ctx} tokenXPriceUsd`);
  assertPositivePriceField(stats.tokenYPriceUsd, `${ctx} tokenYPriceUsd`);
  expect(tagIs(stats.name, "[object String]"), `${ctx} name`).toBe(true);
  expect(stats.address.length, `${ctx} address`).toBeGreaterThan(0);
}

function setWindowValue(
  payload: FuzzRecord,
  mapKey: string,
  window: string,
  value: FuzzValue,
): void {
  const rec = childRecord(payload, mapKey);
  if (rec !== null) rec[window] = value;
}

function setTokenField(
  payload: FuzzRecord,
  tokenKey: string,
  field: string,
  value: FuzzValue,
): void {
  const rec = childRecord(payload, tokenKey);
  if (rec !== null) rec[field] = value;
}

function assertOptionalDegrades(bad: FuzzValue): void {
  const ctx = describeFuzz(bad);
  const byApy = cloneSample();
  byApy.apy = bad;
  byApy.current_price = bad;
  const apyStats = parseMeteoraPoolStats(byApy);
  expect(apyStats, ctx).not.toBeNull();
  if (apyStats === null) return;
  expect(apyStats.apy, ctx).toBe(0);
  expect(apyStats.currentPrice, ctx).toBe(0);
  const byWindow = cloneSample();
  setWindowValue(byWindow, "fee_tvl_ratio", "24h", bad);
  expect(parseMeteoraPoolStats(byWindow)?.feeTvlRatio24h, ctx).toBeNull();
  const byOptional = cloneSample();
  byOptional.dynamic_fee_pct = bad;
  byOptional.farm_apr = bad;
  byOptional.farm_apy = bad;
  const optStats = parseMeteoraPoolStats(byOptional);
  expect(optStats, ctx).not.toBeNull();
  if (optStats === null) return;
  expect(optStats.dynamicFeePct, ctx).toBeNull();
  expect(optStats.farmApr, ctx).toBeNull();
  expect(optStats.farmApy, ctx).toBeNull();
  const byFlag = cloneSample();
  byFlag.has_farm = bad;
  byFlag.is_blacklisted = bad;
  const flagStats = parseMeteoraPoolStats(byFlag);
  expect(flagStats, ctx).not.toBeNull();
  if (flagStats === null) return;
  expect(flagStats.hasFarm, ctx).toBe(boolOrNull(bad));
  expect(flagStats.isBlacklisted, ctx).toBe(boolOrNull(bad));
}

function assertTokenCase(tokenValue: FuzzValue, expectedSymbol: string | null): void {
  const payload = cloneSample();
  payload.token_x = tokenValue;
  const ctx = describeFuzz(tokenValue);
  const stats = parseMeteoraPoolStats(payload);
  expect(stats, ctx).not.toBeNull();
  if (stats === null) return;
  expect(stats.tokenXSymbol, ctx).toBe(expectedSymbol);
  if (expectedSymbol === null) {
    expect(stats.tokenXFreezeAuthorityDisabled, ctx).toBeNull();
    expect(stats.tokenXVerified, ctx).toBeNull();
  }
}

function assertBadTokenFlags(bad: FuzzValue): void {
  const payload = cloneSample();
  setTokenField(payload, "token_x", "freeze_authority_disabled", bad);
  setTokenField(payload, "token_x", "is_verified", bad);
  const stats = parseMeteoraPoolStats(payload);
  expect(stats, describeFuzz(bad)).not.toBeNull();
  if (stats === null) return;
  expect(stats.tokenXFreezeAuthorityDisabled).toBeNull();
  expect(stats.tokenXVerified).toBeNull();
}

function assertBadPoolConfig(bad: FuzzValue): void {
  const payload = cloneSample();
  payload.pool_config = bad;
  expect(parseMeteoraPoolStats(payload)?.baseFeePct, describeFuzz(bad)).toBeNull();
}

describe("fuzz: parseMeteoraPoolStats", () => {
  it("never throws, honors the typed contract, and nulls exactly on oracle-invalid cores (2500 iters, seed 987654321)", () => {
    const rng = mulberry32(987654321);
    for (let i = 0; i < 2500; i++) {
      const payload = cloneSample();
      mutatePayload(rng, payload);
      const ctx = `iter ${i}: ${JSON.stringify(payload)}`;
      const stats = parseMeteoraPoolStats(payload);
      assertStatsContract(stats, ctx);
      expect(stats === null, ctx).toBe(!coreValid(payload));
    }
  });

  it("returns null for non-object inputs without throwing", () => {
    const inputs: readonly unknown[] = [null, undefined, 42, "pool", true, [], [1, 2], () => 1];
    for (const input of inputs) {
      expect(parseMeteoraPoolStats(input), String(input)).toBeNull();
    }
  });

  it("nulls when any required core field is corrupted or missing", () => {
    const bads: readonly FuzzValue[] = [
      Number.NaN,
      Infinity,
      -Infinity,
      "1.5",
      null,
      undefined,
      {},
      [],
      true,
    ];
    for (const bad of bads) {
      const ctx = describeFuzz(bad);
      for (const key of ["tvl", "apr"] as const) {
        const payload = cloneSample();
        payload[key] = bad;
        expect(parseMeteoraPoolStats(payload), `${key}=${ctx}`).toBeNull();
      }
      for (const mapKey of ["volume", "fees"] as const) {
        const payload = cloneSample();
        setWindowValue(payload, mapKey, "24h", bad);
        expect(parseMeteoraPoolStats(payload), `${mapKey}.24h=${ctx}`).toBeNull();
      }
    }
    const badAddresses: readonly FuzzValue[] = ["", 42, null, {}, [], Number.NaN];
    for (const badAddress of badAddresses) {
      const payload = cloneSample();
      payload.address = badAddress;
      expect(parseMeteoraPoolStats(payload), `address=${describeFuzz(badAddress)}`).toBeNull();
    }
    for (const key of ["address", "tvl", "apr", "volume", "fees"]) {
      const payload = cloneSample();
      delete payload[key];
      expect(parseMeteoraPoolStats(payload), `missing ${key}`).toBeNull();
    }
  });

  it("degrades corrupted optional fields to null/0 while keeping valid stats", () => {
    const bads: readonly FuzzValue[] = [Number.NaN, Infinity, -Infinity, "x", null, {}, [], true];
    for (const bad of bads) assertOptionalDegrades(bad);
    const nameCases: readonly (readonly [FuzzValue, string])[] = [
      [42, ""],
      [null, ""],
      [{}, ""],
      [[], ""],
      [true, ""],
      ["CUSTOM", "CUSTOM"],
      ["", ""],
    ];
    for (const [rawName, expectedName] of nameCases) {
      const byName = cloneSample();
      byName.name = rawName;
      expect(parseMeteoraPoolStats(byName)?.name).toBe(expectedName);
    }
  });

  it("blacklist flag is strictly boolean-or-null, never truthy-non-boolean", () => {
    for (const [raw, expected] of [
      [true, true],
      [false, false],
      ["true", null],
      [1, null],
      [{}, null],
    ] as const) {
      const payload = cloneSample();
      payload.is_blacklisted = raw;
      expect(parseMeteoraPoolStats(payload)?.isBlacklisted).toBe(expected);
    }
  });

  it("truncated token objects yield null flags/symbols, and bad symbols never leak", () => {
    const cases: readonly (readonly [FuzzValue, string | null])[] = [
      ["SOL", null],
      [42, null],
      [null, null],
      [[], null],
      [{ symbol: 42 }, null],
      [{ symbol: "" }, null],
      [{ symbol: null }, null],
      [{ symbol: true }, null],
      [{}, null],
      [{ symbol: "OK", freeze_authority_disabled: true, is_verified: false }, "OK"],
    ];
    for (const [tokenValue, expectedSymbol] of cases) {
      assertTokenCase(tokenValue, expectedSymbol);
    }
  });

  it("bad token flags and truncated pool_config degrade to null", () => {
    const badFlags: readonly FuzzValue[] = ["yes", 1, {}, [], Number.NaN];
    for (const badFlag of badFlags) assertBadTokenFlags(badFlag);
    const badConfigs: readonly FuzzValue[] = ["x", 42, null, [], { base_fee_pct: Number.NaN }];
    for (const badConfig of badConfigs) assertBadPoolConfig(badConfig);
  });

  it("token prices accept only finite-positive numbers, else null (#325)", () => {
    for (const bad of MUTANTS) {
      const payload = cloneSample();
      setTokenField(payload, "token_x", "price", bad);
      setTokenField(payload, "token_y", "price", bad);
      const stats = parseMeteoraPoolStats(payload);
      const ctx = describeFuzz(bad);
      expect(stats, ctx).not.toBeNull();
      if (stats === null) continue;
      expect(stats.tokenXPriceUsd, ctx).toBe(expectedTokenPrice(bad));
      expect(stats.tokenYPriceUsd, ctx).toBe(expectedTokenPrice(bad));
    }
  });

  it("keeps finite numeric extremes verbatim (no clamping, no fabrication)", () => {
    const payload = cloneSample();
    payload.tvl = 1e308;
    payload.apr = -1e308;
    setWindowValue(payload, "volume", "24h", Number.MIN_VALUE);
    const stats = parseMeteoraPoolStats(payload);
    expect(stats?.tvlUsd).toBe(1e308);
    expect(stats?.apr).toBe(-1e308);
    expect(stats?.volume24hUsd).toBe(Number.MIN_VALUE);
  });
});

// ─── Position layout decoders fuzz ──────────────────────────────────────────

const BOUNDARY_LENS: readonly number[] = [0, 1, 7, 8, 9, 31, 39, 40, 41, 63, 71, 72, 73, 128];

function genLen(rng: Rng): number {
  return chance(rng, 0.5) ? pick(rng, BOUNDARY_LENS) : randInt(rng, 0, 160);
}

function withDisc(rng: Rng, length: number): Uint8Array {
  const bytes = randomBytes(rng, length);
  if (length >= 8) {
    POSITION_V2_DISCRIMINATOR.forEach((byte, i) => {
      bytes[i] = byte;
    });
  }
  return bytes;
}

function withWrongDisc(rng: Rng, length: number): Uint8Array {
  const bytes = withDisc(rng, length);
  if (length >= 1) bytes[0] = bytes[0]! ^ 0xff;
  return bytes;
}

function embedSlice(rng: Rng, slice: Uint8Array): Uint8Array {
  const offset = randInt(rng, 1, 13);
  const total = offset + slice.length + randInt(rng, 0, 20);
  const full = randomBytes(rng, total);
  full.set(slice, offset);
  return full.subarray(offset, offset + slice.length);
}

function genPositionData(rng: Rng): Uint8Array {
  const kind = randInt(rng, 0, 4);
  if (kind === 0) return randomBytes(rng, genLen(rng));
  if (kind === 1) return withDisc(rng, 40 + randInt(rng, 0, 80));
  if (kind === 2) return withDisc(rng, randInt(rng, 0, 39));
  if (kind === 3) return withWrongDisc(rng, 40 + randInt(rng, 0, 80));
  return embedSlice(rng, withDisc(rng, pick(rng, [8, 40, 72])));
}

function discMatches(data: Uint8Array): boolean {
  if (data.length < 8) return false;
  return POSITION_V2_DISCRIMINATOR.every((byte, i) => data[i] === byte);
}

function assertHeadContract(data: Uint8Array, ctx: string): void {
  const result = decodePositionHead(data);
  const expected = data.length >= 40 && discMatches(data);
  expect(result !== null, ctx).toBe(expected);
  if (result === null) return;
  expect(result.toBase58(), ctx).toBe(new PublicKey(data.subarray(8, 40)).toBase58());
  expect(result.toBuffer().length, ctx).toBe(32);
}

function assertOwnerContract(data: Uint8Array, ctx: string): void {
  const result = decodePositionOwner(data);
  const expected = data.length >= 72 && discMatches(data);
  expect(result !== null, ctx).toBe(expected);
  if (result === null) return;
  expect(result.toBase58(), ctx).toBe(new PublicKey(data.subarray(40, 72)).toBase58());
}

function assertTailContract(data: Uint8Array, ctx: string): void {
  const result = decodePositionTail(data);
  if (data.length < 8) {
    expect(result, ctx).toBeNull();
    return;
  }
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  const lower = view.getInt32(0, true);
  const upper = view.getInt32(4, true);
  if (lower > upper) {
    expect(result, ctx).toBeNull();
    return;
  }
  expect(result, ctx).not.toBeNull();
  if (result === null) return;
  expect(result.lowerBinId, ctx).toBe(lower);
  expect(result.upperBinId, ctx).toBe(upper);
  expect(Number.isInteger(result.lowerBinId), ctx).toBe(true);
  expect(Number.isInteger(result.upperBinId), ctx).toBe(true);
  expect(result.lowerBinId, ctx).toBeGreaterThanOrEqual(-2147483648);
  expect(result.upperBinId, ctx).toBeLessThanOrEqual(2147483647);
}

describe("fuzz: PositionV2 layout decoders", () => {
  it("head/owner/tail never throw and match an independent offset oracle (3000 iters, seed 5551212)", () => {
    const rng = mulberry32(5551212);
    for (let i = 0; i < 3000; i++) {
      const data = genPositionData(rng);
      const ctx = `iter ${i}: len=${data.length} disc=${discMatches(data)}`;
      assertHeadContract(data, ctx);
      assertOwnerContract(data, ctx);
      assertTailContract(data, ctx);
    }
  });

  it("honors exact boundary lengths and int32 extremes", () => {
    const rng = mulberry32(99);
    for (const length of [0, 7, 8, 39]) {
      expect(decodePositionHead(withDisc(rng, length)), `len ${length}`).toBeNull();
    }
    const zeroPoolHead = withDisc(rng, 40);
    zeroPoolHead.fill(0, 8);
    expect(decodePositionHead(zeroPoolHead)?.toBase58()).toBe(
      new PublicKey(new Uint8Array(32)).toBase58(),
    );
    expect(decodePositionOwner(withDisc(rng, 71))).toBeNull();
    const owner72 = withDisc(rng, 72);
    expect(decodePositionOwner(owner72)?.toBase58()).toBe(
      new PublicKey(owner72.subarray(40, 72)).toBase58(),
    );

    const extremes = Buffer.alloc(8);
    extremes.writeInt32LE(-2147483648, 0);
    extremes.writeInt32LE(2147483647, 4);
    expect(decodePositionTail(extremes)).toEqual({
      lowerBinId: -2147483648,
      upperBinId: 2147483647,
    });
    const equal = Buffer.alloc(8);
    equal.writeInt32LE(5, 0);
    equal.writeInt32LE(5, 4);
    expect(decodePositionTail(equal)).toEqual({ lowerBinId: 5, upperBinId: 5 });
    const reversed = Buffer.alloc(8);
    reversed.writeInt32LE(6, 0);
    reversed.writeInt32LE(5, 4);
    expect(decodePositionTail(reversed)).toBeNull();
    expect(decodePositionTail(extremes.subarray(0, 7))).toBeNull();
    // Sanity: the exported offsets used above are the layout constants.
    expect(POSITION_LB_PAIR_OFFSET).toBe(8);
    expect(POSITION_OWNER_OFFSET).toBe(40);
  });
});

// ─── enrichPoolWithDatapi symbol/number fuzz ────────────────────────────────

const FAUCAT_MINT = "AUNQGCVWy4kXuaYmrpx9qgNibc3Ze2fS5oPnUTQiDBEo";
const SOL_MINT = "So11111111111111111111111111111111111111112";

function baseStats(): MeteoraPoolStats {
  return {
    address: "PoolABC111",
    name: "SOL-USDC",
    tvlUsd: 1_000_000,
    volume24hUsd: 456_789.12,
    fees24hUsd: 1_234.56,
    apr: 0.0042,
    apy: 4.63,
    currentPrice: 151.25,
    feeTvlRatio24h: 0.001,
    feeTvlRatio12h: 0.002,
    feeTvlRatio4h: null,
    feeTvlRatio2h: null,
    feeTvlRatio1h: 0.0002,
    feeTvlRatio30m: null,
    dynamicFeePct: 0.05,
    baseFeePct: 0.2,
    hasFarm: true,
    farmApr: 0,
    farmApy: 0,
    isBlacklisted: false,
    tokenXFreezeAuthorityDisabled: true,
    tokenYFreezeAuthorityDisabled: false,
    tokenXVerified: false,
    tokenYVerified: true,
    tokenXSymbol: "SOL",
    tokenYSymbol: "USDC",
    tokenXMint: SAMPLE_POOL_RESPONSE.token_x.address,
    tokenYMint: SAMPLE_POOL_RESPONSE.token_y.address,
    tokenXDecimals: 9,
    tokenYDecimals: 6,
    tokenXPriceUsd: 150,
    tokenYPriceUsd: 1,
  };
}

function genAdapterSymbol(rng: Rng, mint: string): string {
  const kind = randInt(rng, 0, 3);
  if (kind === 0) return mint.slice(0, 4);
  if (kind === 1) return "REALCOIN";
  if (kind === 2) return pick(rng, ["🚀COIN", "éTOKEN", "🪙PEPE"]);
  return pick(rng, ["So11", "EPjF", "FAUCAT"]);
}

const STATS_SYMBOLS: readonly (string | null)[] = ["FAUCAT", "REALCOIN", "🚀COIN", "", null];

function genStatsSymbol(rng: Rng): string | null {
  return pick(rng, STATS_SYMBOLS);
}

function isMintPrefix(adapterSym: string, mint: string): boolean {
  return adapterSym.length > 0 && adapterSym === mint.slice(0, 4);
}

function assertEnrichSymbol(
  adapterSym: string,
  statsSym: string | null,
  mint: string,
  resultSym: string,
  ctx: string,
): void {
  if (isMintPrefix(adapterSym, mint) && statsSym !== null && statsSym.length > 0) {
    expect(resultSym, ctx).toBe(statsSym);
  } else {
    expect(resultSym, ctx).toBe(adapterSym);
  }
  if (adapterSym.length > 0) {
    expect(resultSym.length, ctx).toBeGreaterThan(0);
  }
}

function assertEnrichNumbers(
  poolTvl: number,
  poolApr: number,
  statsTvl: number,
  statsFees: number,
  result: ReturnType<typeof enrichPoolWithDatapi>,
  ctx: string,
): void {
  expect(result.tvlUsd, ctx).toBe(statsTvl > 0 ? statsTvl : poolTvl);
  if (statsTvl > 0 && statsFees > 0) {
    expect(result.apr, ctx).toBe(((statsFees * 365) / statsTvl) * 100);
  } else {
    expect(result.apr, ctx).toBe(poolApr);
  }
  expect(result.statsSource, ctx).toBe("datapi");
}

describe("fuzz: enrichPoolWithDatapi", () => {
  it("symbol upgrade + numeric replacement invariants over typed symbols (1200 iters, seed 314159)", () => {
    const rng = mulberry32(314159);
    for (let i = 0; i < 1200; i++) {
      const mint = pick(rng, [FAUCAT_MINT, SOL_MINT]);
      const adapterSym = genAdapterSymbol(rng, mint);
      const statsSym = genStatsSymbol(rng);
      const statsTvl = pick(rng, [0, -5, 0.01, 1, 1000, 1e9, 1e12]);
      const statsFees = pick(rng, [0, -1, 0.5, 10, 1e6, 1e9]);
      const pool = makePool({
        tokenX: mint,
        tokenXSymbol: adapterSym,
        tokenY: SOL_MINT,
        tokenYSymbol: "SOL",
        tvlUsd: 50_000,
        apr: 60,
      });
      const stats: MeteoraPoolStats = {
        ...baseStats(),
        tvlUsd: statsTvl,
        fees24hUsd: statsFees,
        tokenXSymbol: statsSym,
        tokenYSymbol: null,
      };
      const result = enrichPoolWithDatapi(pool, stats);
      const ctx = `iter ${i}: mint=${mint} adapter=${adapterSym} stats=${String(statsSym)}`;
      assertEnrichSymbol(adapterSym, statsSym, mint, result.tokenXSymbol, ctx);
      expect(result.tokenYSymbol, ctx).toBe("SOL");
      expect(result.tokenX, ctx).toBe(mint);
      expect(result.activeBinId, ctx).toBe(pool.activeBinId);
      expect(result.currentPrice, ctx).toBe(pool.currentPrice);
      assertEnrichNumbers(pool.tvlUsd, pool.apr, statsTvl, statsFees, result, ctx);
    }
  });

  it("empty adapter symbol never throws and the result stays within {adapter, stats} (250 iters, seed 271828)", () => {
    // Characterizes current tolerance: an empty adapter symbol is not treated
    // as the mint-prefix placeholder, so enrichment keeps it. Production
    // adapters always supply the prefix fallback, making this unreachable.
    const rng = mulberry32(271828);
    for (let i = 0; i < 250; i++) {
      const statsSym = genStatsSymbol(rng);
      const pool = makePool({ tokenX: FAUCAT_MINT, tokenXSymbol: "" });
      const stats: MeteoraPoolStats = { ...baseStats(), tokenXSymbol: statsSym };
      const result = enrichPoolWithDatapi(pool, stats);
      const allowed: readonly (string | null)[] = ["", statsSym];
      expect(allowed.includes(result.tokenXSymbol), `iter ${i}: stats=${String(statsSym)}`).toBe(
        true,
      );
    }
  });

  it("non-string runtime stats symbols never throw and leak at most the injected value (250 iters, seed 141421)", () => {
    // parseMeteoraPoolStats never emits non-strings; this probes enrich's
    // runtime tolerance with cast fixtures outside the typed contract.
    const rng = mulberry32(141421);
    for (let i = 0; i < 250; i++) {
      const injected = genInjectedSymbol(rng);
      const adapterSym = genAdapterSymbol(rng, FAUCAT_MINT);
      const pool = makePool({ tokenX: FAUCAT_MINT, tokenXSymbol: adapterSym });
      const stats: MeteoraPoolStats = Object.assign(baseStats(), { tokenXSymbol: injected });
      const result = enrichPoolWithDatapi(pool, stats);
      const kept = result.tokenXSymbol === adapterSym || Object.is(result.tokenXSymbol, injected);
      expect(kept, `iter ${i}: adapter=${adapterSym} injected=${describeFuzz(injected)}`).toBe(
        true,
      );
    }
  });
});

function genInjectedSymbol(rng: Rng) {
  const kind = randInt(rng, 0, 5);
  if (kind === 0) return 42;
  if (kind === 1) return true;
  if (kind === 2) return 0;
  if (kind === 3) return 1e308;
  if (kind === 4) return { symbol: "X" };
  return [1, 2];
}

// ─── TX-history instruction decode fuzz ─────────────────────────────────────

const KNOWN_NAMES: readonly string[] = [
  "initialize_position",
  "initialize_position2",
  "initialize_position_pda",
  "initialize_position_by_operator",
  "add_liquidity",
  "add_liquidity2",
  "add_liquidity_by_strategy",
  "add_liquidity_by_strategy2",
  "add_liquidity_by_strategy_one_side",
  "add_liquidity_by_weight",
  "add_liquidity_by_weight2",
  "add_liquidity_one_side",
  "add_liquidity_one_side_precise",
  "add_liquidity_one_side_precise2",
  "remove_liquidity",
  "remove_liquidity2",
  "remove_liquidity_by_range",
  "remove_liquidity_by_range2",
  "close_position",
  "close_position2",
  "close_position_if_empty",
  "claim_fee",
  "claim_fee2",
  "claim_fee_operator",
  "claim_reward",
  "claim_reward2",
  "rebalance_liquidity",
];

const KNOWN_DISCS: ReadonlySet<string> = new Set(
  KNOWN_NAMES.map((name) => Buffer.from(anchorDiscriminator(name)).toString("hex")),
);

const WIDTHS: readonly number[] = [0, 1, 2, 99, 100_000, 100_001, -1];

interface TxGen {
  readonly ix: RawInstruction;
  readonly expectedRange: { readonly lowerBinId: number; readonly upperBinId: number } | null;
  readonly rangeAssertable: boolean;
}

interface GenData {
  readonly dataBase58?: string;
  readonly expectedRange: { readonly lowerBinId: number; readonly upperBinId: number } | null;
  readonly rangeAssertable: boolean;
}

function hexOf(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString("hex");
}

function concatBytes(parts: readonly Uint8Array[]): Uint8Array {
  return Buffer.concat(parts.map((part) => Buffer.from(part)));
}

function genAccounts(rng: Rng): readonly string[] {
  const length = randInt(rng, 0, 6);
  return Array.from({ length }, (_, i) => `acct${i}`);
}

function genProgramId(rng: Rng): string {
  if (chance(rng, 0.7)) return dlmmProgramId();
  return pick(rng, [
    "Tokenkeg1111111111111111111111111111111111",
    "1111111111111111111111111111111111111111",
    "",
  ]);
}

function unknownDiscBytes(rng: Rng): Uint8Array {
  for (let attempt = 0; attempt < 16; attempt++) {
    const bytes = randomBytes(rng, 8);
    if (!KNOWN_DISCS.has(hexOf(bytes))) return bytes;
  }
  return randomBytes(rng, 8);
}

function genInitializeData(rng: Rng): GenData {
  const lowerBinId = randInt(rng, -2147483648, 2147483647);
  const width = pick(rng, WIDTHS);
  // DLMM IDL: initialize_position args are lower_bin_id:i32 ‖ width:i32 (16 bytes total).
  const args = Buffer.alloc(8);
  args.writeInt32LE(lowerBinId, 0);
  args.writeInt32LE(width, 4);
  const bytes = concatBytes([anchorDiscriminator("initialize_position"), args]);
  if (chance(rng, 0.25)) {
    const truncated = bytes.subarray(0, randInt(rng, 8, 15));
    return {
      dataBase58: bs58.encode(truncated),
      expectedRange: null,
      rangeAssertable: true,
    };
  }
  const valid = width >= 1 && width <= 100_000;
  return {
    dataBase58: bs58.encode(bytes),
    expectedRange: valid ? { lowerBinId, upperBinId: lowerBinId + width - 1 } : null,
    rangeAssertable: true,
  };
}

function genPlainData(rng: Rng, kind: number): GenData {
  const none: GenData = { expectedRange: null, rangeAssertable: false };
  if (kind === 0) return none;
  if (kind === 1) {
    return {
      ...none,
      dataBase58: pick(rng, ["0OIl!", "====", "not base58", " ", ""]),
    };
  }
  if (kind === 2)
    return { ...none, dataBase58: bs58.encode(randomBytes(rng, randInt(rng, 0, 24))) };
  if (kind === 3) {
    const disc = anchorDiscriminator(pick(rng, KNOWN_NAMES));
    const bytes = concatBytes([disc, randomBytes(rng, randInt(rng, 0, 16))]);
    return { ...none, dataBase58: bs58.encode(bytes) };
  }
  const bytes = concatBytes([unknownDiscBytes(rng), randomBytes(rng, randInt(rng, 0, 16))]);
  return { ...none, dataBase58: bs58.encode(bytes) };
}

function genData(rng: Rng): GenData {
  const kind = randInt(rng, 0, 5);
  return kind === 5 ? genInitializeData(rng) : genPlainData(rng, kind);
}

function genParsedType(rng: Rng): string | undefined {
  const roll = rng();
  if (roll < 0.4) return undefined;
  if (roll < 0.6) return pick(rng, KNOWN_NAMES);
  if (roll < 0.8) {
    return pick(rng, [
      "addLiquidityByStrategy",
      "removeLiquidity",
      "claimFee2",
      "initializePosition",
      "closePosition2",
      "rebalanceLiquidity",
      "claimReward",
    ]);
  }
  return pick(rng, [
    "swap",
    "",
    "unknownThing",
    "transfer",
    "myRemoveLiquidityPlus",
    "ADD_LIQUIDITY",
  ]);
}

interface MutableIx {
  programId: string;
  accounts: readonly string[];
  dataBase58?: string;
  parsedType?: string;
}

function genTx(rng: Rng): TxGen {
  const data = genData(rng);
  const parsedType = genParsedType(rng);
  const ix: MutableIx = { programId: genProgramId(rng), accounts: genAccounts(rng) };
  if (data.dataBase58 !== undefined) ix.dataBase58 = data.dataBase58;
  if (parsedType !== undefined) ix.parsedType = parsedType;
  return { ix, expectedRange: data.expectedRange, rangeAssertable: data.rangeAssertable };
}

function decodeBs58OrNull(text: string | undefined): Uint8Array | null {
  if (text === undefined) return null;
  try {
    return bs58.decode(text);
  } catch {
    return null;
  }
}

function dataClassifiable(ix: RawInstruction): boolean {
  const bytes = decodeBs58OrNull(ix.dataBase58);
  if (bytes === null || bytes.length < 8) return false;
  return KNOWN_DISCS.has(hexOf(bytes.subarray(0, 8)));
}

const PARSED_NEEDLES: readonly string[] = [
  "remove_liquidity",
  "close_position",
  "add_liquidity",
  "initialize_position",
  "claim_fee",
  "claim_reward",
];

function parsedClassifiable(ix: RawInstruction): boolean {
  if (ix.parsedType === undefined) return false;
  const normalized = ix.parsedType.replace(/([a-z0-9])([A-Z])/g, "$1_$2").toLowerCase();
  if (KNOWN_NAMES.includes(normalized)) return true;
  return PARSED_NEEDLES.some((needle) => normalized.includes(needle));
}

interface ExpectedAccounts {
  readonly poolAddress: string | null;
  readonly positionPubKey: string | null;
}

function expectedAccounts(name: string, accounts: readonly string[]): ExpectedAccounts {
  const at = (index: number): string | null => accounts[index] ?? null;
  if (name.startsWith("claim_")) return { poolAddress: at(0), positionPubKey: at(1) };
  if (name === "close_position_if_empty" || name === "close_position2") {
    return { poolAddress: null, positionPubKey: at(0) };
  }
  if (name === "initialize_position_by_operator") {
    return { poolAddress: at(3), positionPubKey: at(2) };
  }
  if (name.startsWith("initialize_position")) return { poolAddress: at(2), positionPubKey: at(1) };
  return { poolAddress: at(1), positionPubKey: at(0) };
}

type DecodedIx = NonNullable<ReturnType<typeof decodeDlmmInstruction>>;

function assertTxLayout(result: DecodedIx, accounts: readonly string[], ctx: string): void {
  const expected = expectedAccounts(result.instructionName, accounts);
  expect(result.poolAddress, ctx).toBe(expected.poolAddress);
  expect(result.positionPubKey, ctx).toBe(expected.positionPubKey);
}

function assertTxRange(result: DecodedIx, ctx: string): void {
  if (result.lowerBinId === null || result.upperBinId === null) {
    expect(result.lowerBinId, ctx).toBe(result.upperBinId);
    return;
  }
  expect(Number.isInteger(result.lowerBinId), ctx).toBe(true);
  expect(Number.isInteger(result.upperBinId), ctx).toBe(true);
  expect(result.lowerBinId, ctx).toBeGreaterThanOrEqual(-2147483648);
  expect(result.upperBinId, ctx).toBeGreaterThanOrEqual(result.lowerBinId);
  expect(result.upperBinId - result.lowerBinId, ctx).toBeLessThanOrEqual(99999);
}

function assertTxExpectedRange(result: DecodedIx, gen: TxGen, ctx: string): void {
  if (gen.expectedRange === null) {
    expect(result.lowerBinId, ctx).toBeNull();
    expect(result.upperBinId, ctx).toBeNull();
    return;
  }
  expect(result.lowerBinId, ctx).toBe(gen.expectedRange.lowerBinId);
  expect(result.upperBinId, ctx).toBe(gen.expectedRange.upperBinId);
}

function assertTxGen(gen: TxGen, ctx: string): void {
  const result = decodeDlmmInstruction(gen.ix);
  if (gen.ix.programId !== dlmmProgramId()) {
    expect(result, ctx).toBeNull();
    return;
  }
  if (!dataClassifiable(gen.ix) && !parsedClassifiable(gen.ix)) {
    expect(result, ctx).toBeNull();
    return;
  }
  if (result === null) {
    expect(result, ctx).not.toBeNull();
    return;
  }
  expect(["open", "close", "activity"].includes(result.kind), ctx).toBe(true);
  expect(result.instructionName.length, ctx).toBeGreaterThan(0);
  assertTxLayout(result, gen.ix.accounts, ctx);
  assertTxRange(result, ctx);
  if (gen.rangeAssertable) assertTxExpectedRange(result, gen, ctx);
}

function makeInitializeIx(lowerBinId: number, width: number): RawInstruction {
  const args = Buffer.alloc(8);
  args.writeInt32LE(lowerBinId, 0);
  args.writeInt32LE(width, 4);
  const bytes = concatBytes([anchorDiscriminator("initialize_position"), args]);
  return {
    programId: dlmmProgramId(),
    accounts: ["payer", "Pos111", "Pool111"],
    dataBase58: bs58.encode(bytes),
  };
}

function assertInitializeWidth(
  width: number,
  expectedLower: number | null,
  expectedUpper: number | null,
): void {
  const decoded = decodeDlmmInstruction(makeInitializeIx(-50, width));
  expect(decoded).not.toBeNull();
  if (decoded === null) return;
  expect(decoded.kind).toBe("open");
  expect(decoded.positionPubKey).toBe("Pos111");
  expect(decoded.poolAddress).toBe("Pool111");
  expect(decoded.lowerBinId).toBe(expectedLower);
  expect(decoded.upperBinId).toBe(expectedUpper);
}

function assertTruncatedInitialize(): void {
  const full = makeInitializeIx(-50, 21);
  const truncatedBytes = bs58.decode(full.dataBase58 ?? "");
  const truncated: RawInstruction = {
    ...full,
    dataBase58: bs58.encode(truncatedBytes.subarray(0, 12)),
  };
  const decoded = decodeDlmmInstruction(truncated);
  expect(decoded).not.toBeNull();
  if (decoded === null) return;
  expect(decoded.kind).toBe("open");
  expect(decoded.lowerBinId).toBeNull();
  expect(decoded.upperBinId).toBeNull();
}

describe("fuzz: decodeDlmmInstruction", () => {
  it("never throws; unknown discriminators/programs ignored; layouts and ranges hold (2500 iters, seed 60606)", () => {
    const rng = mulberry32(60606);
    for (let i = 0; i < 2500; i++) {
      const gen = genTx(rng);
      assertTxGen(gen, `iter ${i}: ${JSON.stringify(gen.ix)}`);
    }
  });

  it("initialize range: width bounds and truncation decode exactly", () => {
    const cases: readonly (readonly [number, number | null, number | null])[] = [
      [0, null, null],
      [1, -50, -50],
      [100_000, -50, 99949],
      [100_001, null, null],
      [-1, null, null],
    ];
    for (const [width, expectedLower, expectedUpper] of cases) {
      assertInitializeWidth(width, expectedLower, expectedUpper);
    }
    assertTruncatedInitialize();
  });

  it("invalid base58 falls back to parsed type only; other programs always null", () => {
    expect(
      decodeDlmmInstruction({
        programId: dlmmProgramId(),
        accounts: ["Pos111", "Pool111"],
        dataBase58: "0OIl!",
      }),
    ).toBeNull();
    const parsed = decodeDlmmInstruction({
      programId: dlmmProgramId(),
      accounts: ["Pos111", "Pool111"],
      dataBase58: "0OIl!",
      parsedType: "addLiquidityByStrategy",
    });
    expect(parsed?.kind).toBe("open");
    expect(parsed?.positionPubKey).toBe("Pos111");
    expect(parsed?.poolAddress).toBe("Pool111");
    expect(
      decodeDlmmInstruction({ ...makeInitializeIx(0, 1), programId: "Tokenkeg111" }),
    ).toBeNull();
  });

  it("unknown discriminator with a classifiable parsed type still decodes by fallback", () => {
    const rng = mulberry32(7);
    const bytes = concatBytes([unknownDiscBytes(rng), randomBytes(rng, 4)]);
    const decoded = decodeDlmmInstruction({
      programId: dlmmProgramId(),
      accounts: ["Pos111", "Pool111"],
      dataBase58: bs58.encode(bytes),
      parsedType: "rebalanceLiquidity",
    });
    expect(decoded?.kind).toBe("activity");
    expect(decoded?.positionPubKey).toBe("Pos111");
  });

  it("anchorDiscriminator always yields 8 deterministic bytes (200 iters, seed 70707)", () => {
    const rng = mulberry32(70707);
    const alphabet: readonly string[] = ["a", "b", "c", "X", "Y", "Z", "_", "0", "9", "é", "🚀"];
    for (let i = 0; i < 200; i++) {
      const length = randInt(rng, 0, 40);
      const name = Array.from({ length }, () => pick(rng, alphabet)).join("");
      const first = anchorDiscriminator(name);
      expect(first.length, `iter ${i}: name=${name}`).toBe(8);
      expect([...anchorDiscriminator(name)], `iter ${i}: name=${name}`).toEqual([...first]);
    }
  });
});

// ─── applyTxHistoryEvents light fuzz ────────────────────────────────────────

const TX_PUBKEYS: readonly string[] = ["PosA", "PosB", "PosC"];

interface RangePair {
  readonly lowerBinId: number | null;
  readonly upperBinId: number | null;
}

function genRangePair(rng: Rng): RangePair {
  if (chance(rng, 0.5)) return { lowerBinId: null, upperBinId: null };
  const lowerBinId = randInt(rng, -1000, 1000);
  return { lowerBinId, upperBinId: lowerBinId + randInt(rng, 0, 500) };
}

function genTxEvents(rng: Rng): TxHistoryEvent[] {
  const count = randInt(rng, 0, 12);
  const events: TxHistoryEvent[] = [];
  let ts = randInt(rng, 0, 1000);
  for (let i = 0; i < count; i++) {
    ts += randInt(rng, 0, 1000);
    events.push({
      signature: `sig${i}`,
      timestampMs: ts,
      kind: pick(rng, ["open", "close", "activity"] as const),
      poolAddress: pick(rng, ["PoolA", null] as const),
      positionPubKey: pick(rng, TX_PUBKEYS),
      incompleteTx: chance(rng, 0.3),
      ...genRangePair(rng),
      tokenDeltas: [],
    });
  }
  return events;
}

describe("fuzz: applyTxHistoryEvents", () => {
  it("counts stay consistent and closed rows keep chronological, paired ranges (600 iters, seed 80808)", () => {
    const rng = mulberry32(80808);
    for (let i = 0; i < 600; i++) {
      const events = genTxEvents(rng);
      const result = applyTxHistoryEvents(events);
      const ctx = `iter ${i}: ${JSON.stringify(events)}`;
      expect(result.closed.length, ctx).toBeLessThanOrEqual(events.length);
      expect(result.stillOpen, ctx).toBeLessThanOrEqual(TX_PUBKEYS.length);
      expect(result.closeOnly, ctx).toBeLessThanOrEqual(events.length);
      for (const closed of result.closed) {
        expect(closed.closedAtMs, ctx).toBeGreaterThanOrEqual(closed.openedAtMs);
        expect(TX_PUBKEYS.includes(closed.positionPubKey), ctx).toBe(true);
        expect(tagIs(closed.poolAddress, "[object String]"), ctx).toBe(true);
        expect(closed.lowerBinId === null, ctx).toBe(closed.upperBinId === null);
        if (closed.lowerBinId !== null && closed.upperBinId !== null) {
          expect(closed.upperBinId, ctx).toBeGreaterThanOrEqual(closed.lowerBinId);
        }
      }
    }
  });
});
