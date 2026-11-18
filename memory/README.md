# PDAO Wallet — Memory

Auto-updating project memory. Every push regenerates `snapshot.json` and
appends to `state.md`. Sessions record decisions so future agents never
lose context.

## Files

| File | Updated by | Purpose |
|---|---|---|
| `snapshot.json` | CI on every push | Machine-readable SHA fingerprint of full project state |
| `state.md` | CI on every push | Human-readable current state log |
| `decisions.md` | Agent / manual | Architecture decisions and rationale |
| `sessions/YYYY-MM-DD.md` | Agent on session end | Per-session work log |

## Recovery

If the entire workspace is lost, restore from:
1. `gh repo clone x-pact-pro/PDAO-Wallet`
2. `memory/snapshot.json` has all SHA references for every system
3. `memory/state.md` has the last known working state
