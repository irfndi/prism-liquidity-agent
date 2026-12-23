---
"prism-liquidity-agent": minor
---

Make the flat dollar caps stop binding so sizing scales with equity

Stage 1 derived the capital policy from equity, then the A/B showed it was
INERT at the shipped defaults: a $500 per-entry ceiling clamped the derived
ticket and the static position count capped total deployment, so a $5k book
and a $500k book committed the same $1,500. The derived policy needs the flat
caps to stop being the source of truth before it can do anything.

The per-entry ceiling is now a fraction of equity by default. MAX_ENTRY_SIZE_PCT
defaults to 0.05, so the ticket is min(equity x 0.05, MAX_ENTRY_SIZE_USD) and the
existing wallet-fraction and pool-TVL-fraction terms still bound it per pool (a
$100k pool still caps a ticket at $500; only deep pools get bigger tickets).
MAX_ENTRY_SIZE_USD keeps exactly one job and changes meaning to do it: the
absolute clamp no percentage can cross, defaulting to $10,000. It bounds a
pathological input — a mis-set percentage or a bad equity read: $1e9 x 5%
would otherwise size a $5e7 ticket — and binds only above a $200k book at the
default. Raising it is the operator's explicit choice; no percentage can.

The same treatment reaches the other flat caps where the derived policy already
has an equivalent. The launch, idle-redeploy and mint-authority-runner lane
ceilings each gain a percentage form (IDLE_REDEPLOY_MAX_SIZE_PCT,
LAUNCH_POSITION_MAX_SIZE_PCT, MARKET_SCAN_MINT_AUTHORITY_RUNNER_MAX_SIZE_PCT,
all 0 = off) and every lane ceiling is now additionally clamped by the derived
ticket, so no lane can exceed the per-position limit. They default to off on
purpose: a lane cap is a deliberate SMALLER bet than the ticket, not the general
sizing rule. The per-pool ceiling already scaled (MAX_PER_POOL_ALLOCATION_PCT is
a fraction of portfolio value), and the position count stays the derived value
with MAX_OPEN_POSITIONS as its absolute clamp.

A launch scale-in — a REBALANCE carrying rebalanceParams.topUp — never reached
the ENTER gate, so it was sized off a flat per-lane dollar cap and the derived
policy had no vote. evaluateCapitalPolicyGate gains a top-up arm: the derived
count is not re-checked (the position already exists), the ticket is measured
against the position's RESULTING size so a full position gets no room, and a
top-up the policy will not fund is dropped while the band move still executes —
a clamped scale-in can never block a reposition.

Measured with the production sizing math, equal position ceilings and a
wallet-bounded cash model: the pre-change defaults deploy $1,500 at every
equity from $5k to $500k, while the stage-2 defaults deploy $750 / $3,750 /
$7,500 / $15,000 as equity grows to $100k and then hold at $29,000 where the
$10,000 absolute clamp binds. Raising that one number to $50,000 restores
scaling to $55,000 at $500k equity.

Three review findings on the mechanism, fixed here:

- The idle-redeploy lane is EXEMPT from the per-entry percentage ceiling. Its size
  is its own IDLE_REDEPLOY_MAX_SIZE_USD (or the equity-scaled
  IDLE_REDEPLOY_MAX_SIZE_PCT) plus the per-pool allocation. Applying the
  percentage capped the lane's widened size to a normal entry, so its
  widened-size guard skipped it every cycle: at a 5% default on a $10k book a
  $2,000 redeploy ceiling met a $500 pct-capped normal entry and deployed nothing
  where it used to deploy $2,000.
- A band-only scale-in (the policy dropped the top-up) leaves the entry legs
  exactly as they were. A reconciled runner can carry null legs, and the old
  `?? 0` rewrote "unknown" as a measured zero cost basis.
- The entry-cap warning resolves CAPITAL_TIER before comparing, so a tier's
  dollar ceiling is the one the warning judges.
