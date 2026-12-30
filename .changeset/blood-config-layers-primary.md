---
"prism-liquidity-agent": patch
---

Make the Blood `config-layers` kernel the primary path for the config loader's `config.toml` + `.env` document normalization (TOML parse/flatten/admission, dotenv parse, TOML/.env/env precedence and redaction), with the TypeScript loader kept as the fallback on outage and the parity oracle. The emitted document is byte-identical between both paths on every fixture; typed AppConfig validation, defaults, derived policy and the prism.toml/preset/DB layers stay TS. Adds a fallback/primary parity regression suite and documents the dotenv/f64 adapters and the known `-0.0` / >safe-integer divergences.
