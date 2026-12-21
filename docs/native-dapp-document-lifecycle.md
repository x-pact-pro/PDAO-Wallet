# Android dApp approval document lifetime

The native dApp browser must return an approval only to the document that
requested it. A full navigation, including a same-origin navigation or reload,
ends that document's pending approvals. A fragment change keeps the document
and its requests alive.

## Change

`NativeDappBrowser` cancels pending requests in `onPageStarted`, gives each
approval a native-generated correlation ID, and retains the originating
`JavaScriptReplyProxy`. The website's ID is used only in the response sent back
through that proxy. A reused website ID cannot consume a stale native approval.
The provider receives those responses on its injected bridge's `onmessage`.
Replies are no longer evaluated in the current top-level document.
Network changes refresh the document-start provider configuration while keeping
the live message listener and its reply proxies intact. The transport test
exercises both a network-bearing approval response and `setNetwork` while
another request is pending, then checks the network after a new document loads.

No human/agent authentication provider, signer, key storage, transaction
simulation, dependency, deployment registry or other platform changes here.

## Provider contract

AndroidX WebKit 1.14.0 is already pinned in `android/variables.gradle`.
Its `WEB_MESSAGE_LISTENER` support is already checked before opening the browser.
The existing `WebMessageListener` supplies a `JavaScriptReplyProxy` for the
sender. Android documents a one-to-one relationship with the injected object
in its frame and the `onmessage` event for receiving `postMessage` replies.
`WebViewClient.onPageStarted` represents a main-frame load, not a fragment change.

There is no Android publisher MCP in this session; the official Android API
documentation and the pinned library are the integration sources:

- https://developer.android.com/reference/androidx/webkit/JavaScriptReplyProxy
- https://developer.android.com/reference/androidx/webkit/WebViewCompat#addWebMessageListener(android.webkit.WebView,java.lang.String,java.util.Set,androidx.webkit.WebViewCompat.WebMessageListener)
- https://developer.android.com/reference/android/webkit/WebViewClient#onPageStarted(android.webkit.WebView,java.lang.String,android.graphics.Bitmap)

## Validation and limits

The `Android dApp document lifecycle acceptance` workflow builds the original
native browser/provider from `1bb94e78062896ed2fc4bb7e512621f443842c17` with the
same instrumentation tests, then builds the repaired source. In a disposable
API 35 emulator with no network egress, it requires the baseline to fail the
two navigation/reload cancellation cases at the expected assertion and the
repair to pass all seven tests:

1. EVM provider connection reply and Solana connection rejection.
2. Same-origin navigation cancellation.
3. Reload cancellation.
4. Reused website ID isolation from a stale approval.
5. Cross-origin navigation cancellation.
6. Fragment navigation preserves the same-document request.
7. Browser close cancels the pending approval.

The tests use the actual native plugin and WebView with in-memory HTTPS dApp
responses. They record the application/test APK digests and source commit.
The new Node transport test and existing EVM/Solana provider suite additionally
check response correlation, malformed input and rejection handling.

This is transport/lifecycle instrumentation. It does not create a wallet, sign
transactions, validate funded execution, establish real TLS/provider network
interoperability, test an owner login, install a signed release or prove store
delivery. CI run results must be retained separately; a written test alone is
not a passing result or a security certificate.
