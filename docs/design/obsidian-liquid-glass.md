# Obsidian Liquid Glass

Stitch source project: `projects/5608632149344492123`

- Dashboard screen: `projects/5608632149344492123/screens/46ee9560de6e468d8f007dfe90d0ce45`
- Trade screen: `projects/5608632149344492123/screens/0c3afa49a56a470e92f896f4e9d56ead`
- PrivatePAY desktop: `projects/5608632149344492123/screens/5e3a8cc6399e4ab0b7dd55115792f229`
- Mobile Overview: `projects/5608632149344492123/screens/4e8696f51dd34368b3dc32af8dbdcadb`
- Mobile Trade: `projects/5608632149344492123/screens/117b5837ba2c45ac850f438a99b75163`
- Mobile PrivatePAY: `projects/5608632149344492123/screens/b97eaee9ed83469aa898713d3d4fc921`
- Design-system asset: `2e8699dc053642c8be14997cf28185a0`

## Shared implementation

`src/index.css` and `src/SpatialWalletTheme.css` are the shared visual source
for the hosted wallet, PWA/Linux install, browser extensions, and Android
WebView. The Wallet retains its existing view and transaction logic; these
files map the Stitch system onto the existing components.

| Purpose | Token |
|---|---|
| Canvas | `#0B080F` |
| Raised surface | `#140F1C` |
| Primary text | `#F5F3F7` |
| Secondary text | `#A39BB0` |
| Primary action | `#C8283E` |
| Hover/focus | `#E11D48` |
| Glass fill | `rgba(255, 255, 255, 0.04)`–`0.08` |
| Glass outline | `rgba(255, 255, 255, 0.08)` |
| Card radius | `16px` |

Keep balances and token amounts tabular and legible. Display the USD total only
when the loaded balance snapshot supports it; keep unpriced/partial states
explicit. Use the glass surface as depth, not as a substitute for spacing or
information hierarchy. Respect `prefers-reduced-motion` and reduce animated
background effects on narrow screens.

The Stitch screens are design references, not wallet data sources. Do not copy
illustrative prices, balances, network health, or provider status from them.
