---
"prism-liquidity-agent": patch
---

Add Lean kernels/laws and parity coverage for runner-lane provenance (#599) and scale-in band legs (#600): `runner_provenance` (runner identity requires runner mode + launch decision + managed-lane membership, never a dip offset alone), `scale_in_band_side_c` (tokenY-only at/below the active bin including the touching upper edge, tokenX-only above, both legs straddling), and `scale_in_topup_x_c`/`scale_in_topup_y_c` cent splits, with live winner scale-in and paper below-market scale-in leg-credit tests.
