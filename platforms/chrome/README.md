# Chrome application

This application builds the wallet UI into the extension package. Wallet storage
belongs to the extension origin, separate from website storage. The “Find browser
wallets” action inspects the active dApp and reads public addresses only. The “Add
PDAO to active dApp” action injects an EIP-6963 / EIP-1193 provider into the
selected top-level document after the user grants optional script and RPC-host
access. Site connection is approved in an extension-owned screen; each direct
native EVM transfer has its own review and signature. Solana dApps can discover
PDAO through Wallet Standard and request a separately reviewed message or
legacy/v0 transaction signature. PDAO returns that signature to the requesting
dApp and does not broadcast Solana transactions. EVM contract calls, EVM message
signing, chain switching, and unsupported networks fail closed.

Build: `npm run typecheck && npm run build:chrome`.
Load `dist-chrome` using Chrome's Load unpacked button. The toolbar action opens
the wallet in Chrome's Side Panel alongside the active website. Provider access is
limited to the active tab/document and supported EVM RPC hosts. Requests are
discarded on page navigation or tab closure; a service-worker restart also
discards pending approvals. No site receives wallet keys or recovery material.
Browser-wallet discovery still uses Chrome's temporary `activeTab` grant plus
optional scripting permission.

Automated provider tests and CI do not replace a real external dApp/device
check. Before publication, verify discovery, connect/reject/disconnect,
signature review, page navigation, tab closure, and service-worker restart with
a disposable wallet and a non-funded test account.

## Identity configuration

This build pins the unpacked extension ID to
`abaojepdpaahppmjjiaclbpldkccpide`. Register its exact callback
`https://abaojepdpaahppmjjiaclbpldkccpide.chromiumapp.org/callback` and origin
`chrome-extension://abaojepdpaahppmjjiaclbpldkccpide` in the existing Auth0 SPA
application. Do not use wildcard callbacks. Keep the matching signing key at
`/home/x-pact/.config/privateDAO/chrome-wallet/extension-signing-key.pem`; never
commit it. The unpacked development build uses its own ID and matching Auth0
callback; the published store item retains its existing ID when updating.

The published Chrome Web Store item uses ID
`ckjgdmmkajjebofnmjmpfjlibkhpfdgh`. Its callback is
`https://ckjgdmmkajjebofnmjmpfjlibkhpfdgh.chromiumapp.org/callback`. The Auth0
deployment workflow registers this callback and matching extension origin on
the existing SPA application; the unpacked development ID is separate.

The selected Auth0 SPA application's callback and origin must match the
installed build. The published store package and unpacked development package
have different extension IDs.

Authentication uses the Auth0 SDK's authorization code flow with PKCE through
Chrome identity. Tokens stay in memory; closing the page ends the local session.
Expired API authorization requires signing in again. Secrets are never passed
through extension messages or stored in Chrome sync storage.

Outstanding: loaded-extension authentication, WebAuthn, account creation/import,
and external dApp connection/signature acceptance on a live Chrome profile. The
store package builder removes the development manifest key; the Chrome Web
Store item ID remains `ckjgdmmkajjebofnmjmpfjlibkhpfdgh`. A successful build
alone does not establish these behaviors.
