---
"prism-liquidity-agent": patch
---

Regenerate Blood boundary fixtures: fee-IL above/below probes cross the 100-nano quantization bucket (so strict transitions are exercised), and wallet-reserve short rows use the largest representable float below the exact lamport requirement instead of collapsing to the exact value.
