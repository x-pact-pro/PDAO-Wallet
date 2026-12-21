# Installed Firefox Android wallet acceptance

This harness exercises the unchanged Firefox 1.0.930 XPI from source
`1bb94e78062896ed2fc4bb7e512621f443842c17` in Mozilla Firefox 162.0.1 on an
Android API35 emulator. Artifact digest and manifest identity are checked
before Mozilla's temporary developer installation. The operating-system
network namespace has no default route; only a local dApp fixture is reachable.

The native Firefox extension menu and optional-permission prompt are exercised
through their UI. Wallet import, unlock, connection approval, message rejection
and message approval use the actual wallet interface. The only imported wallet
is the public BIP39 test vector; it must never be funded. No application storage
or permission grants are injected. Storage inspection returns metadata,
ciphertext digests and plaintext-absence booleans, never wallet secrets.
The harness selects tabs through Fenix's native tab tray and verifies the
address bar before content interaction. WebDriver context selection alone
does not establish which tab the Android browser is displaying.
Before an ordinary WebDriver click, buttons are scrolled into the center of
the viewport so Firefox's toolbar and the wallet's fixed header do not cover
the click point. Hit testing remains enabled; no JavaScript click is used.

The extended acceptance checks import and reload, wrong-passphrase rejection,
EVM/Solana connection consent, exact displayed Solana message signing, ordinary
Web Crypto verification with the returned public key, rejection of that signature
for different message bytes, navigation isolation, and preserved encrypted
records/unlock after signing. Completion before a visible approval is a failure.

This is functional interoperability testing of established APIs. It is not a
cryptographic security analysis, a funded transaction, a physical-handset test,
a store upgrade or AMO publication. Temporary installation does not establish
signed-extension persistence across browser restarts. Real Auth0, RPC-token
retrieval and transaction signing/broadcast remain separate acceptance gates.

Official references consulted:

- Mozilla geckodriver Android: `https://firefox-source-docs.mozilla.org/testing/geckodriver/Android.html`
- Mozilla Fenix `TabDrawerRobot.kt` and `TabsTrayTestTag.kt` in the publisher's `mozilla-firefox/firefox` source repository.
- MDN official MCP `search` and `get-doc`, `/en-US/docs/Web/API/SubtleCrypto/verify`.
- MDN official MCP `get_doc`, `/en-US/docs/Web/API/Element/scrollIntoView`.
- Solana Developer MCP `list_sections` and message-signing documentation search.

The workflow is on the existing branch
`codex/firefox-android-acceptance-2026-12-21`. Each run retains a sanitized
report and exact candidate provenance. A prior six-check report remains
historical evidence; only a successful expanded run closes the additional
import/message-signing checks described here.
