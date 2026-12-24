---
"prism-liquidity-agent": patch
---

`prism tui` now fails honestly when a poll cannot render and no Blood frame has ever rendered: it restores the terminal, prints the repair guidance, and exits 1 instead of sitting on the waiting message. A later render failure still keeps the last good frame when one exists.
