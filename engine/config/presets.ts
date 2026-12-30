/**
 * Tier 0 operator presets (`docs/config-layers.md` §8).
 *
 * Presets are pure Tier 0 bundles shipped as tiny TOML snippets (data, not
 * code) so `prism.toml` expansion, `prism setup --preset`, and a future pack
 * `[config]` section all share one table. No Tier 1 formulas and no Tier 2
 * research flags live here.
 */

export const TIER0_PRESET_NAMES = ["conservative", "balanced", "research"] as const;
export type Tier0Preset = (typeof TIER0_PRESET_NAMES)[number];

export const DEFAULT_TIER0_PRESET: Tier0Preset = "balanced";

export const TIER0_PRESET_TOML: Readonly<Record<Tier0Preset, string>> = {
  conservative: `schema_version = 1
preset = "conservative"

[risk]
max_position_size_pct = 0.025
max_open_positions = 3
max_pool_exposure_pct = 0.25
max_daily_drawdown_pct = 5
max_loss_pct = 0.15
stop_loss_pct = 0.15
min_pool_tvl_usd = 100000
capital_policy_enabled = true
capital_per_position_pct = 0.025
capital_deployed_pct = 0.25
rebalance_direction = "up"
position_risk_poll_ms = 30000

[trading]
paper = true
min_ticket_usd = 10

[lanes]
market_scan = true
ladder = false
runner = false
launch = false
hot_window = false
fallen_angel = false

[kill_switches]
pool_loss_breaker = true
max_consecutive_failures = 3

[data]
dexscreener = true
geckoterminal = true

[rpc]
provider = "keyless"
`,
  balanced: `schema_version = 1
preset = "balanced"

[risk]
max_position_size_pct = 0.05
max_open_positions = 5
max_pool_exposure_pct = 0.25
max_daily_drawdown_pct = 8
max_loss_pct = 0.15
stop_loss_pct = 0.15
min_pool_tvl_usd = 50000
capital_policy_enabled = true
capital_per_position_pct = 0.05
capital_deployed_pct = 0.25
rebalance_direction = "up"
position_risk_poll_ms = 30000

[trading]
paper = true
min_ticket_usd = 10

[lanes]
market_scan = true
ladder = false
runner = false
launch = false
hot_window = false
fallen_angel = false

[kill_switches]
pool_loss_breaker = true
max_consecutive_failures = 3

[data]
dexscreener = true
geckoterminal = true

[rpc]
provider = "keyless"
`,
  research: `schema_version = 1
preset = "research"

[risk]
max_position_size_pct = 0.01
max_open_positions = 5
max_pool_exposure_pct = 0.2
max_daily_drawdown_pct = 5
max_loss_pct = 0.15
stop_loss_pct = 0.15
min_pool_tvl_usd = 50000
capital_policy_enabled = true
capital_per_position_pct = 0.01
capital_deployed_pct = 0.2
rebalance_direction = "up"
position_risk_poll_ms = 30000

[trading]
paper = true
min_ticket_usd = 10

[lanes]
market_scan = true
ladder = true
runner = true
launch = true
hot_window = true
fallen_angel = true

[kill_switches]
pool_loss_breaker = true
max_consecutive_failures = 3

[data]
dexscreener = true
geckoterminal = true

[rpc]
provider = "keyless"
`,
};

export function isTier0Preset(value: string): value is Tier0Preset {
  return TIER0_PRESET_NAMES.some((preset) => preset === value);
}
