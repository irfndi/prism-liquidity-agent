// Generates the Blood parity fixture table for the Wave 5 `quote-allowlist`
// entry gate (`native/blood/quote_allowlist_kernels.blood`).
//
// Oracle: `scripts/blood/oracle-quote-allowlist.ts`, the integer twin of
// `evaluateQuoteAllowlist` in `engine/quote-allowlist.ts`. Every expected value
// is recomputed on each parity run (a stale fixture fails the gate).
// Deterministic: the seeded rows come from a fixed PRNG, so regeneration is
// byte-for-byte.
//
// Regenerate with: bun run scripts/blood/gen-quote-allowlist-fixtures.ts

import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expectedOfRow, type QuoteAllowlistFixtureRow } from "./oracle-quote-allowlist.js";

const FIXTURE_PATH = join(
  fileURLToPath(new URL(".", import.meta.url)),
  "../../native/blood/fixtures/quote-allowlist-cases.json",
);

/**
 * The kernel is a pure string-set membership check, so the table uses opaque
 * mint labels rather than live on-chain addresses: the production defaults
 * (`DEFAULT_ALLOWED_QUOTE_MINTS`) are exercised by the wrapper test, and a
 * committed fixture never carries long base58 mint literals.
 */
const SOL_MINT = "quote-mint-sol";
const USDC_MINT = "quote-mint-usdc";
const USDT_MINT = "quote-mint-usdt";
const PYUSD_MINT = "quote-mint-pyusd";
const EURC_MINT = "quote-mint-eurc";
const HYPE_MINT = "meme-mint-hype";
const SPCX_MINT = "meme-mint-spcx";
const WIF_MINT = "base-mint-wif";
const BONK_MINT = "meme-mint-bonk";

const DEFAULT_MAJORS: ReadonlyArray<string> = [
  SOL_MINT,
  USDC_MINT,
  USDT_MINT,
  PYUSD_MINT,
  EURC_MINT,
];

const MEME_MINTS: ReadonlyArray<string> = [HYPE_MINT, SPCX_MINT, WIF_MINT, BONK_MINT];

interface CaseInput {
  readonly name: string;
  readonly token_x?: string;
  readonly token_y?: string;
  readonly allowed_quote_mints?: ReadonlyArray<string>;
}

function row(spec: CaseInput): QuoteAllowlistFixtureRow {
  const token_x = spec.token_x ?? WIF_MINT;
  const token_y = spec.token_y ?? SOL_MINT;
  const allowed_quote_mints = spec.allowed_quote_mints ?? DEFAULT_MAJORS;
  const candidate: QuoteAllowlistFixtureRow = {
    name: spec.name,
    token_x,
    token_y,
    allowed_quote_mints: [...allowed_quote_mints],
    expected_allowed: false,
    expected_code: 0,
  };
  const expected = expectedOfRow(candidate);
  return { ...candidate, expected_allowed: expected.allowed, expected_code: expected.code };
}

function seeded(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function namedRows(): QuoteAllowlistFixtureRow[] {
  return [
    row({ name: "wif-sol-quote-major", token_x: WIF_MINT, token_y: SOL_MINT }),
    row({ name: "hype-usdc-quote-major", token_x: HYPE_MINT, token_y: USDC_MINT }),
    row({ name: "usdt-quote-major", token_x: WIF_MINT, token_y: USDT_MINT }),
    row({ name: "pyusd-quote-major", token_x: WIF_MINT, token_y: PYUSD_MINT }),
    row({ name: "eurc-quote-major", token_x: WIF_MINT, token_y: EURC_MINT }),
    row({ name: "sol-hype-exotic-quote", token_x: SOL_MINT, token_y: HYPE_MINT }),
    row({ name: "meme-spcx-exotic-quote", token_x: BONK_MINT, token_y: SPCX_MINT }),
    row({ name: "meme-meme-exotic-quote", token_x: WIF_MINT, token_y: BONK_MINT }),
    row({ name: "empty-allowlist-disables-gate", token_y: HYPE_MINT, allowed_quote_mints: [] }),
    row({ name: "empty-allowlist-admits-blank-quote", token_y: "", allowed_quote_mints: [] }),
    row({ name: "single-mint-allowlist-hit", allowed_quote_mints: [SOL_MINT] }),
    row({
      name: "single-mint-allowlist-miss",
      token_y: USDC_MINT,
      allowed_quote_mints: [SOL_MINT],
    }),
    row({ name: "blank-quote-leg-fails-closed", token_y: "" }),
    row({ name: "whitespace-quote-leg-fails-closed", token_y: "   " }),
    row({
      name: "blank-allowlist-entry-never-matches",
      token_y: "  ",
      allowed_quote_mints: ["  "],
    }),
    row({
      name: "blank-entries-only-rejects",
      token_y: SOL_MINT,
      allowed_quote_mints: ["", " ", "\t"],
    }),
    row({
      name: "blank-entry-beside-major-still-admits",
      token_y: SOL_MINT,
      allowed_quote_mints: ["", SOL_MINT],
    }),
    row({
      name: "case-sensitive-mint-compare",
      token_y: SOL_MINT,
      allowed_quote_mints: [SOL_MINT.toLowerCase()],
    }),
    row({
      name: "long-exotic-allowlist-rejects-misnamed-major",
      token_y: SPCX_MINT,
      allowed_quote_mints: [...DEFAULT_MAJORS, HYPE_MINT, WIF_MINT],
    }),
    row({
      name: "full-major-plus-meme-allowlist-admits",
      token_y: HYPE_MINT,
      allowed_quote_mints: [...DEFAULT_MAJORS, HYPE_MINT],
    }),
  ];
}

function seededRows(): QuoteAllowlistFixtureRow[] {
  const rand = seeded(0xa11);
  const allMints = [...DEFAULT_MAJORS, ...MEME_MINTS];
  const rows: QuoteAllowlistFixtureRow[] = [];
  for (let i = 0; i < 120; i += 1) {
    const listLength = Math.floor(rand() * 5);
    const allowlist: string[] = [];
    for (let j = 0; j < listLength; j += 1) {
      const pick = allMints[Math.floor(rand() * allMints.length)] ?? SOL_MINT;
      if (!allowlist.includes(pick)) allowlist.push(pick);
    }
    const quote = allMints[Math.floor(rand() * allMints.length)] ?? SOL_MINT;
    const base = allMints[Math.floor(rand() * allMints.length)] ?? WIF_MINT;
    rows.push(
      row({ name: `seeded-${i}`, token_x: base, token_y: quote, allowed_quote_mints: allowlist }),
    );
  }
  return rows;
}

const rows = [...namedRows(), ...seededRows()];

writeFileSync(FIXTURE_PATH, `${JSON.stringify({ cases: rows }, null, 2)}\n`);
process.stdout.write(`quote-allowlist fixture: ${rows.length} rows\n`);
