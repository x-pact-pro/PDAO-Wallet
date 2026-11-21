# Chrome application

This new application builds the wallet UI into the extension package. It does not
load executable application code from a website or use the old extension bridge.
Wallet storage belongs to the extension origin, separate from website storage.

Build: `npm run typecheck && npm run build:chrome`.
Load `dist-chrome` using Chrome's Load unpacked button. The toolbar action opens
the locally packaged wallet. No content scripts or external signing messages are
registered. The wallet's own reviewed transaction flows run in its local tab.

## Identity configuration

This build pins the unpacked extension ID to
`abaojepdpaahppmjjiaclbpldkccpide`. Register its exact callback
`https://abaojepdpaahppmjjiaclbpldkccpide.chromiumapp.org/callback` and origin
`chrome-extension://abaojepdpaahppmjjiaclbpldkccpide` in the existing Auth0 SPA
application. Do not use wildcard callbacks. Keep the matching signing key at
`/home/x-pact/.config/privateDAO/chrome-wallet/extension-signing-key.pem`; never
commit it. A Chrome Web Store upload may assign a different ID and require its
own exact Auth0 entries.

The selected Auth0 SPA application's extension callback and origin must be
verified before release; the current repository has conflicting SPA client ID
references, so do not assume the existing registration matches this build. The
current ZIP is an unpacked-install package, not a Chrome Web Store release.

Authentication uses the Auth0 SDK's authorization code flow with PKCE through
Chrome identity. Tokens stay in memory; closing the page ends the local session.
Expired API authorization requires signing in again. Secrets are never passed
through extension messages or stored in Chrome sync storage.

Outstanding: loaded-extension authentication, WebAuthn, account creation/import,
and transaction review on a live Chrome profile. A successful build alone does
not establish these behaviors.
