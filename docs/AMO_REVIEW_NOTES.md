# AMO reviewer notes — PDAO Wallet Firefox 1.0.1

The submitted XPI passed AMO validation with **0 errors**. The remaining 18
general-test warnings are static-analysis findings in the packaged prover
sandbox and bundled third-party UI/runtime code. They are not reported as
security-test failures.

## Sandbox and WebAssembly warning

The SPR proof feature runs only in a dedicated sandbox page. Its policy denies
network connections and URL-loaded scripts, permits one hash-pinned bootstrap,
and permits WebAssembly because the proof is computed locally. The bootstrap
accepts only the two supported proof actions, checks the SHA-256 digests of the
packaged worker, WASM, and proving key, and starts a worker from those verified
bytes. The wallet also pins and verifies the packaged assets before opening the
sandbox. No server response or user-provided URL is executed as code.

The checks are reproducible with:

```sh
node scripts/spr-prover/verify.mjs dist-firefox dist-firefox/manifest.json
```

The warning that inline scripts are blocked by default refers to this
hash-authorized sandbox bootstrap. The hash in the document CSP and the
extension's sandbox CSP is checked against the exact bootstrap by the verifier.
The inline form is also used when embedding the same offline sandbox document
in the web and Android builds.

## Bundled `innerHTML`, `Function`/`eval`, and dynamic-import warnings

The reported assignments and code-generation patterns occur in bundled
third-party runtimes, including React DOM, Lit, Stencil, and compatibility
helpers included by authentication and wallet-provider SDKs. They implement
framework template parsing/style setup, function-binding or global-object
compatibility, and loading of bundled UI components. They do not consume wallet
recovery phrases, signing keys, transaction payloads, token metadata, or API
responses as executable source.

The application source does not assign wallet or provider data to
`innerHTML`/`dangerouslySetInnerHTML`, construct functions from wallet data, or
derive import paths from user-controlled values. The dynamic import warning is
from the generated Stencil component loader and resolves package components
from the extension's local bundle.

These are scanner warnings, not a claim that every dependency has been
independently security-audited. They are retained for reviewer inspection;
framework internals and the prover's CSP are not weakened solely to make the
static scanner silent.

## Package identity

- Product: PDAO Wallet
- Version: 1.0.1
- Gecko add-on ID: `pdaowallet-firefox-v2@pdaowallet.com`
- Android Firefox minimum: 154.0
- XPI SHA-256: `a58e6c83ec0aad514a8e6818caab5a6515e20afd0f70744f94a65aa317dcd189`
- Source commit: `26b55a51a4c8cf8afef3c0694c002c235cfae659`
