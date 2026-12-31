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

## Connecting an external dApp on Firefox

Open the dApp and click the PDAO toolbar button. Firefox grants `activeTab` to
that website; the wallet opens in a separate tab. The background records only
the source and wallet tab IDs in `storage.session`, which survives event-page
suspension and is cleared when the browser/extension stops. The wallet resolves
its own association through a message whose sender tab and extension page are
checked by the background. A message cannot choose another target tab. Closing
either tab removes the association; no website URLs or wallet secrets are stored.
In Wallets, choose **Add PDAO to active dApp** and approve the optional
`scripting` permission. Reloading or navigating the dApp ends Firefox's grant;
click the toolbar again to reconnect. No all-sites injection permission is used.

Firefox Android does not support `tabs.create.openerTabId`. Its toolbar omits
that option and uses the same session association as desktop Firefox. The
`storage` permission enables this in-memory tab association. Desktop dApp
connection acceptance must not be presented as Firefox Android acceptance;
that platform remains a separate device gate.

The package loads the shared EVM/Solana provider and approval background module,
including per-document request binding and explicit approval/rejection. Firefox
Auth0 callbacks retain their existing checks and ignore unrelated provider
messages. The build validator compares all packaged provider files against the
shared source. Connection or unit-test success does not prove funded execution.

Publisher references: MDN `activeTab_permission`, `API/tabs/create`,
`API/scripting/executeScript`, `manifest.json/background`,
`API/runtime/onMessage` and `API/runtime/getBackgroundPage`.
The Android-compatible association follows MDN `API/storage/session`,
`API/runtime/MessageSender`, `API/tabs/onRemoved` and `Background_scripts`.
