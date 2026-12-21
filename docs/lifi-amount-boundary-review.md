# LI.FI quote amount and fee boundaries

Review base: `2fbc21750a45759000511231b7d7ad792b57642b`.

The Wallet API accepted some malformed LI.FI quote fields before handing the
quote to the client. Reproduced cases include zero output/minimum pairs,
JSON-number output amounts, an output above uint256, and an extra base unit
of integrator fee when the configured percentage required no rounding.
Floating-point comparison also accepted a percentage just outside its existing
1e-8 tolerance. An input above uint256 reached the provider instead of failing
request validation. These are server validation findings, not evidence of a
funded exploit; the client has additional transaction checks.

The repair requires positive uint256 base-unit strings at the quote boundary,
uses exact integer arithmetic for fee comparison, and preserves the existing
percentage tolerance with a bounded decimal/scientific parser. Provider floor
or ceiling rounding is accepted only when the fee is actually fractional.
The existing 25-basis-point integrator fee, slippage policy, API authentication,
signing flow and runtime configuration are unchanged.

Six malformed provider-response cases returned HTTP 200 before the repair;
the seventh regression (input above uint256) reached provider processing.
The tests also cover exact tolerance endpoints, scientific notation, provider
rounding, the existing slippage floor, values above JavaScript integer precision,
and the uint256 maximum. They exercise the packaged Wallet API with mocked
provider responses; no transaction is signed or broadcast.

Validation after repair: 343 tests passed across 13 Wallet/AI backend suites,
including 40 EVM-market cases on the clean candidate. Syntax and the web provider
conformance gate passed. Targeted lint reported only five pre-existing warnings.

## Provider and treasury boundaries

Official LI.FI MCP health returned connected at server version
`2b426a9c9fdc108616f0b2d1741f690c02d5e0f2`. Its token lookup recognizes mint
`9isGuumtaqvJeJeyLF44fvfskk2cv5mYsopexMBfpump` as PDAO with six decimals;
the provider labels it unverified. This is metadata, not an endorsement.
The MCP does not expose integrator fee-wallet settings or legacy balances.

The publisher's FeeForwarder documentation explains that current EVM fees
forward to configured recipient wallets during execution; only legacy
FeeCollector balances require withdrawal. Current collection does not require
deploying a PDAO collector contract. The separate direct-merchant router has
its own purpose and does not perform downstream PDAO conversion.

Source: https://docs.li.fi/introduction/integrating-lifi/fee-forwarder

The documented integrator-balance read returned HTTP 403 with
`browser_signature_banned`, `retryable:false`, and `owner_action_required:true`.
It was not retried. Current fee-wallet ownership/configuration and actual
forwarded receipts were therefore not established by this review. A quote's
integrator label alone is not proof that a project treasury received revenue.
Automatic treasury conversion still needs attributable project revenue,
provider-supported routes, the owner's local signer, and reconciled purchase
and treasury receipts. Customer principal, seller proceeds and validator gas
are not available project revenue.

No external Certora audit, store acceptance, funded settlement, or broad wallet
security certification is claimed by this scoped repair.
