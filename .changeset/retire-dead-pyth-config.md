---
"prism-liquidity-agent": patch
---

Retire the dead Pyth config surface

`PYTH_ENABLED`, `PYTH_MAX_STALENESS_MS`, `PYTH_BASE_URL` and `PYTH_API_KEY` were
read into `AppConfig` and consumed by nothing: `rg '\bpythEnabled\b' engine cli
ops` matched only the loader and the type declaration, and the Pyth module takes
its staleness and endpoint from per-call options rather than from config. The
two CLI price-repair paths already read `PYTH_API_KEY`/`PYTH_BASE_URL` straight
from the process environment (`.env` is loaded into it), so they keep working
unchanged.

The four reads and their `AppConfig` fields are deleted and the names move to
`RETIRED_CONFIG_KEYS`, so an existing `.env`, profile or DB sidecar carrying one
now gets the retired-key diagnostic (`retired and ignored — safe to delete`)
instead of silence. `docs/config-audit.md` records the evidence for this and for
every other knob on the surface.
