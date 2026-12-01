# Firefox extension

Build the local Firefox package with:

```sh
npm run typecheck
npm run build:firefox
node scripts/spr-prover/verify.mjs dist-firefox dist-firefox/manifest.json
npx --yes web-ext lint --source-dir dist-firefox
```

The build produces `dist-firefox`. CI packages that exact output as
`firefox-mv3.xpi` and includes its hash in the candidate release manifest.
Firefox 154 or later is required for the isolated local prover sandbox. Firefox
uses the Manifest V3 `background.scripts` form and the stable add-on identity
`firefox-wallet@pdaowallet.com`; it does not reuse Chrome's extension key. The install
prompt discloses that the wallet sends authentication data to its identity/API
services and wallet/transaction data to the selected RPC and quote providers.

The static identity return for Auth0 and Coinbase is registered by
`scripts/register-wallet-web-origins.mjs`. That workflow must pass before an
authenticated Firefox release. OAuth returns are fixed to this add-on identity;
the wallet API never accepts a caller-supplied callback URL.

This is a review and installation candidate, not an AMO-signed public release.
Publishing through Firefox Add-ons requires Mozilla signing and a maintainer
release decision.
