# Firefox Add-ons submission handoff

## Candidate

The unsigned Firefox package and source archive were built from Wallet-Core
commit `d979f2d` using Node.js `24.10.0`.

- XPI: `/home/x-pact/Desktop/PDAO Wallet/PDAO-Wallet-Firefox-AMO-Candidate-20261128-r7.xpi`
- XPI SHA-256: `378858d4d5d806c1ce3147b8b471a43f8464e0e7cba4d7885b38eef92f716780`
- Source archive: `/home/x-pact/Desktop/PDAO Wallet/PDAO-Wallet-Firefox-Source-20261128-d979f2d.zip`
- Source archive SHA-256: `7bbec0addb8f1a2eb911d4d756aea62d27ab4ee3e4ee962eb4a2172d8686de63`

The Firefox build, provider conformance gate, SPR asset integrity gate,
package preflight, and `web-ext lint` completed. The package is unsigned and
has not been submitted to Mozilla.

## Mozilla lint review

`web-ext lint` reported **0 errors and 18 warnings**:

- The manifest warning is for the private-proof sandbox CSP. The sandbox has
  no network access, accepts only the pinned inline bootstrap script, and
  allows WebAssembly for the local proof worker.
- The inline-script warning is the same hash-pinned sandbox bootstrap.
- React and Lit warnings point into their bundled framework template handling.
  The wallet source contains no direct `innerHTML` or
  `dangerouslySetInnerHTML` assignments.
- `Function`/`eval` warnings originate in bundled compatibility fallbacks
  from dependencies. The affected fallbacks check `globalThis` or
  `Function.prototype.bind` first; they are not used in the required Firefox
  runtime. The dynamic-import warning points to the bundled Stencil component
  loader, which resolves local component entry modules.

These warnings remain visible to Mozilla reviewers and require human review;
they were not hidden or suppressed.

## Proposed listing details

- Name: **PrivateDAO Wallet**
- Summary: **A self-custody wallet and market workspace for Solana and EVM networks.**
- Gecko add-on ID: `wallet@pdaowallet.com`
- Minimum Firefox version: `154.0`
- License: MIT
- Privacy policy: `https://pdaowallet.com/privacy.html`
- Data categories declared by the manifest: authentication information,
  financial and payment information, and personally identifying information.
- Support: use the support channel linked from `privatedao.org`.

## Source rebuild

From the archived source:

```sh
npm ci --no-audit
npm run build:firefox
python3 scripts/package-firefox.py /tmp/pdaowallet-firefox.xpi
```

## Remaining submission steps

1. `public/privacy.html` still identifies itself as a draft. The product owner
   must approve and publish the final policy before this listing is submitted.
2. Sign in to the PDAO Mozilla Add-ons developer account, upload the XPI and
   matching source archive, complete Mozilla's data-collection disclosure,
   and submit for review. Account login and any CAPTCHA must be completed by
   the account owner in the browser.
3. Mozilla must sign and review the submitted package.
4. After acceptance, install the signed add-on in Firefox and verify sign-in,
   wallet connection, and read-only portfolio behavior before announcing the
   extension as released.
