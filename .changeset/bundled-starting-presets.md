---
"prism-liquidity-agent": minor
---

Ship the three starting-point presets and let setup install one

A fresh profile had no "pick a profile" step: `prism setup` wrote `.env` only,
and the one bundled profile (`profiles/default.toml`) enables no pool source,
so a new keyless user had to hand-write a TOML profile to change anything.

`profiles/conservative.toml`, `profiles/balanced.toml`, and
`profiles/research.toml` now ship the presets specified in
`docs/config-layers.md` §8 in the ENV-style form `prism config profile`
accepts today: market scan on, paper trading, conservative/balanced with every
speculative lane OFF, research paper-only with every lane ON.

`prism setup --preset conservative|balanced|research` installs the chosen
preset as `config.toml` and the setup summary names it (without `--preset`
the profile is unchanged and the summary points at the command). Existing
configured profiles are untouched.
