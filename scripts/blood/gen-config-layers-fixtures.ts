// Generates the Blood parity fixture table for the config-loader layer
// normalization prototype (`native/blood/config_layers.blood`).
//
// Cases are drawn from the repository's bundled profiles (config fixtures) plus
// a synthetic production-shaped operator config. Every secret below is a
// placeholder; no real credential is committed.
//
// Expected documents are computed by `scripts/blood/oracle-config-layers.ts`
// (the real TS loader functions), so the fixture cannot drift from TS.
//
// Regenerate with: bun run scripts/blood/gen-config-layers-fixtures.ts

import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { normalizeConfigLayers, type ConfigLayersCase } from "./oracle-config-layers.js";

const root = join(fileURLToPath(new URL(".", import.meta.url)), "../..");
const FIXTURE_PATH = join(root, "native/blood/fixtures/config-layers-cases.json");

function profile(name: string): string {
  return readFileSync(join(root, "profiles", `${name}.toml`), "utf8");
}

const PRODUCTION_ENV = `# production-shaped operator .env (synthetic values only, never real secrets)
HELIUS_API_KEY=fake-helius-key-0001
SOLANA_RPC_URL=https://mainnet.helius-rpc.com/?api-key=fake-helius-key-0001
SOLANA_RPC_FALLBACK_URL=https://solana-rpc.publicnode.com
WALLET_PRIVATE_KEY=fake-wallet-private-key-not-real
TELEGRAM_BOT_TOKEN=fake-telegram-token:notreal
ALERT_WEBHOOK_URL=https://hooks.example.test/services/fake-webhook-id
RPC_MIN_INTERVAL_MS=250
`;

const PRODUCTION_TOML = `# config.toml — nested tables are organizational; every leaf is an ENV key
schema_version = 2

[scan]
SCAN_INTERVAL_MS = 600000
PAPER_TRADING = true

[risk]
MIN_POOL_TVL_USD = 75000
MAX_OPEN_POSITIONS = 4
MAX_ENTRY_SIZE_PCT = 0.05
MAX_PER_POOL_ALLOCATION_PCT = 0.25
STOP_LOSS_PCT = 0.15
MAX_LOSS_PCT = 0.15
REBALANCE_DIRECTION = "up"

[strategy]
ENTRY_STRATEGY_TYPE = "spot"
CONFIDENCE_THRESHOLD = 0.7
VOLUME_AUTH_THRESHOLD = 0.75
IL_PROTECTION_ENABLED = true
MIN_FEE_IL_RATIO = 1.2
WATCHLIST_POOLS = ["EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v", "Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB"]

[market_scan]
MARKET_SCAN_ENABLED = true
MARKET_SCAN_MIN_TVL_USD = 50000
MARKET_SCAN_MIN_FEE_APR = 100.0
MARKET_SCAN_UNIVERSE_SORT = "tvl"
MARKET_SCAN_UNIVERSE_PAGES = 3

[lanes]
LADDER_ENABLED = false
MARKET_SCAN_RUNNER_ENABLED = false
LAUNCH_EXECUTION_ENABLED = false
HOT_WINDOW_ENABLED = false

[kill_switches]
POOL_PNL_KILL_SWITCH_ENABLED = true
MAX_CONSECUTIVE_EXECUTION_FAILURES = 3

[data]
DEXSCREENER_ENABLED = true
GECKO_TERMINAL_ENABLED = true

[venues.raydium]
RAYDIUM_PAPER_ENABLED = false
RAYDIUM_PAPER_PORTFOLIO_USD = 1000

[alerts]
ALERT_COOLDOWN_MS = 300000
`;

const EDGE_TYPES_TOML = `# scalar + container type coverage from the flatten rules
[scan]
SCAN_INTERVAL_MS = 600000
WHOLES = 2.0
NEG_FLOAT = -1.5
PAPER_TRADING = true
ENTRY_STRATEGY_TYPE = "spot"
BIG_INT = 9007199254740991
WATCHLIST_POOLS = ["PoolA", "PoolB"]
EMPTY_LIST = []

[unsupported]
NUMERIC_LIST = [1, 2]
MIXED_LIST = ["a", 1]
CREATED_AT = 2024-01-01T00:00:00Z

[deep.a.b.c.d.e.f.g.h.i]
TOO_DEEP = 1

[dup]
SCAN_INTERVAL_MS = 5

[lowercase]
bad = 1

[nested.inline]
INLINE_KEY = "ok"
`;

const EDGE_ADMISSION_TOML = `# admission + secret-refusal rules
RISK_NOTE = "https://user:fake-pass@rpc.example.test/path"
SOLANA_RPC_URL = "https://rpc.example.test"
HELIUS_API_KEY = "fake-key-in-toml"
TELEGRAM_BOT_TOKEN = "fake-token-in-toml"
WALLET_PRIVATE_KEY = "fake-wallet-key-in-toml"
MAX_POSITIONS_PER_TOKEN = 10
STABLECOIN_MINTS = ""
HEDGE_SHADOW_ALLOWLIST_MINTS = ""
MAX_ENTRY_SIZE_PCT = ""
`;

const EDGE_DOTENV = `# .env parser coverage
PLAIN=value
SPACED = value with spaces
QUOTED="value with spaces"
SINGLE='literal\\n\\t" # keep'
DQ_ESCAPES="a\\nb\\rc\\td\\"e\\\\f"
MULTI="first
second"
EMPTY=
INLINE=value # note
export EXPORTED=from-export
DUPLICATE=first
DUPLICATE=second
URL_WITHOUT_HASH=https://rpc.example.test/path
`;

const EDGE_ADAPTERS_TOML = `# f64 formatting adapter coverage
[floats]
INTEGRAL_FLOAT = 2.0
NEGATIVE_FLOAT = -1.5
EXPONENT_FLOAT = 1e21
SMALL_FLOAT = 1e-7
FRACTION_FLOAT = 0.1
`;

const EDGE_ADAPTERS_DOTENV = `# dotenv '#'-in-value and escape adapter coverage
URL_WITH_HASH=https://rpc.example.test/path#frag
HASH_ONLY=#only
TRAILING_HASH=value#
INLINE_COMMENT=value # note
DQ_ESCAPES="a\\nb\\rc\\td\\"e\\\\f"
SQ_LITERAL='literal\\n\\t" # keep'
`;

const cases: ConfigLayersCase[] = [
  {
    name: "profiles-default",
    config_toml: profile("default"),
    dotenv: "PAPER_TRADING=true\nSCAN_INTERVAL_MS=600000\n",
    env: [],
  },
  {
    name: "profiles-balanced",
    config_toml: profile("balanced"),
    dotenv: `${PRODUCTION_ENV}AUTO_COMPOUND_FEES=false\n`,
    env: [
      { key: "SCAN_INTERVAL_MS", value: "300000" },
      { key: "MAX_OPEN_POSITIONS", value: "6" },
    ],
  },
  {
    name: "profiles-conservative",
    config_toml: profile("conservative"),
    dotenv: PRODUCTION_ENV,
    env: [{ key: "MIN_POOL_TVL_USD", value: "150000" }],
  },
  {
    name: "production-shaped",
    config_toml: PRODUCTION_TOML,
    dotenv: PRODUCTION_ENV,
    env: [
      { key: "PAPER_TRADING", value: "true" },
      { key: "SCAN_INTERVAL_MS", value: "300000" },
      { key: "MARKET_SCAN_MIN_FEE_APR", value: "120" },
      { key: "HELIUS_API_KEY", value: "fake-helius-key-process-env" },
    ],
  },
  {
    name: "edge-types",
    config_toml: EDGE_TYPES_TOML,
    dotenv: null,
    env: [],
  },
  {
    name: "edge-admission",
    config_toml: EDGE_ADMISSION_TOML,
    dotenv: null,
    env: [],
  },
  {
    name: "edge-dotenv",
    config_toml: "[strategy]\nCONFIDENCE_THRESHOLD = 0.65\n",
    dotenv: EDGE_DOTENV,
    env: [
      { key: "DUPLICATE", value: "env-wins" },
      { key: "EMPTY", value: "filled-from-env" },
    ],
  },
  {
    name: "edge-adapters",
    config_toml: EDGE_ADAPTERS_TOML,
    dotenv: EDGE_ADAPTERS_DOTENV,
    env: [],
  },
  {
    name: "precedence-empty",
    config_toml: `[precedence]
VALUE_EMPTY_ENV = "toml-wins"
STABLECOIN_MINTS = "MintA,MintB"
[other]
ONLY_TOML = "yes"
`,
    dotenv: 'VALUE_EMPTY_ENV="dotenv-shadows-toml"\nSTABLECOIN_MINTS=""\nDOTENV_EMPTY=\n',
    env: [
      { key: "STABLECOIN_MINTS", value: "" },
      { key: "DOTENV_EMPTY", value: "" },
      { key: "ONLY_TOML", value: "" },
    ],
  },
  {
    name: "url-redaction",
    config_toml: `COPY_SIGNALS_ENDPOINT = "https://api.example/?%74oken=demo"
`,
    dotenv: `SOLANA_RPC_URL=https://solana-mainnet.g.alchemy.com/v2/demo-secret
SOLANA_RPC_FALLBACK_URL=https://example.quiknode.pro/abcdefghijklmnopqrstuvwxyz123456/
TX_HISTORY_RPC_URL=https://rpc.example/token/demo-secret
COPY_SIGNALS_ENDPOINT=https://api.example/?%74oken=demo
`,
    env: [],
  },
  {
    name: "parse-error",
    config_toml: "[scan\nSCAN_INTERVAL_MS = 600000\n",
    dotenv: "SCAN_INTERVAL_MS=600000\n",
    env: [],
  },
];

const rows = cases.map((c) => ({
  ...c,
  expected: normalizeConfigLayers(c),
}));
writeFileSync(FIXTURE_PATH, `${JSON.stringify({ cases: rows }, null, 2)}\n`);
process.stdout.write(`wrote ${FIXTURE_PATH} (${rows.length} cases)\n`);
