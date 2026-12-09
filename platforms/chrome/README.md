# Chrome application

This application builds the wallet UI into the extension package. Wallet storage
belongs to the extension origin, separate from website storage. The “Find browser
wallets” action inspects the active dApp after the user opens the extension and
approves the optional script permission. It reads public addresses only; it does
not import private keys or use the dApp to sign transactions.

Build: `npm run typecheck && npm run build:chrome`.
Load `dist-chrome` using Chrome's Load unpacked button. The toolbar action opens
the wallet in Chrome's Side Panel alongside the active website. PDAO does not yet
inject a signing provider into third-party dApps, so they cannot initiate PDAO
transactions. Browser-wallet discovery uses Chrome's temporary `activeTab`
grant plus the optional `scripting` permission; it does not retain access to
the inspected site after the tab is closed.

## Identity configuration

This build pins the unpacked extension ID to
`abaojepdpaahppmjjiaclbpldkccpide`. Register its exact callback
`https://abaojepdpaahppmjjiaclbpldkccpide.chromiumapp.org/callback` and origin
`chrome-extension://abaojepdpaahppmjjiaclbpldkccpide` in the existing Auth0 SPA
application. Do not use wildcard callbacks. Keep the matching signing key at
`/home/x-pact/.config/privateDAO/chrome-wallet/extension-signing-key.pem`; never
commit it. A Chrome Web Store upload may assign a different ID and require its
own exact Auth0 entries.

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
and transaction review on a live Chrome profile. A successful build alone does
not establish these behaviors.
