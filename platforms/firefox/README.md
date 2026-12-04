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
for Android 154 or later is explicitly enabled through `gecko_android`. The
package uses the Manifest V3 `background.scripts` form and the new add-on identity
`pdaowallet-firefox-v2@pdaowallet.com`; it does not reuse Chrome's extension key.
This is a separate Firefox listing identity and does not update installations
made from the retired identity. The install
prompt discloses that the wallet sends authentication data to its identity/API
services and wallet/transaction data to the selected RPC and quote providers.

The Auth0 identity return is derived from this Gecko ID and registered by
`scripts/register-wallet-web-origins.mjs`. That workflow must pass before an
authenticated Firefox release. OAuth returns are pinned to this add-on
identity; the wallet API never accepts a caller-supplied callback URL.

AMO is the update channel for this package. Once Mozilla signs and accepts a
listed release, Firefox and Firefox for Android check AMO for updates
automatically. The local XPI is only an unsigned review candidate; it cannot
install in normal Firefox or receive signed updates until Mozilla signs it.
