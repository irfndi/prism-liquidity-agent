---
"prism-liquidity-agent": minor
---

Add the opt-in `config-layers` Blood parity prototype: a Blood subcommand that reads the same `config.toml` + `.env` + env inputs as the TS loader's layer pipeline and emits the normalized layer document (flattened TOML leaves, admitted leaves, dotenv entries, effective env with source provenance and secret redaction, loader warnings). A new TS oracle and fixture table diff it against the real `engine/config-toml.ts` functions; no runtime caller is switched.
