# Firefox Add-ons submission handoff

## Candidate package

The latest unsigned Firefox XPI, matching rebuildable source archive, SHA-256
digests, and listing draft are kept in the workspace `release-artifacts/`
directory beside this repository. The XPI is built with the repository's
required Node.js `24.10.0` runtime.

The candidate has passed the repository Firefox provider gate, SPR asset
integrity gate, package preflight, and ZIP validation. Mozilla Add-ons signing
is not performed by the local package step.

## Mozilla lint review

The byte-identical Firefox application build previously passed `web-ext lint`
with **0 errors and 18 warnings**:

- The manifest and inline-script warnings refer to the hash-pinned private
  proof sandbox bootstrap. The sandbox has no network access and allows
  WebAssembly for the local proof worker.
- React and Lit warnings refer to bundled framework template handling.
- `Function`/`eval` warnings originate in bundled dependency compatibility
  fallbacks. The required Firefox runtime does not use those fallbacks.
- The dynamic-import warning refers to the bundled Stencil component loader.

These warnings remain visible for Mozilla review.

## Listing details

- Name: **PrivateDAO Wallet**
- Summary: **A self-custody wallet and market workspace for Solana and EVM networks.**
- Gecko add-on ID: `firefox-wallet@pdaowallet.com`
- Minimum Firefox version: `154.0`
- License: MIT
- Privacy policy: `https://pdaowallet.com/privacy.html`
- Data categories declared by the manifest: authentication information,
  financial and payment information, and personally identifying information.
- Support: the channel linked from `privatedao.org`.

## Rebuild

From the matching source archive:

```sh
npm ci --no-audit
npm run build:firefox
python3 scripts/package-firefox.py /tmp/pdaowallet-firefox.xpi
```

## Remaining release steps

1. The product owner approved the updated privacy policy wording on 28 November
   2026. Production still serves the prior page with its draft banner; deploy
   the approved version before submitting the listing.
2. The account owner signs in to Mozilla Add-ons, uploads the XPI and matching
   source archive, completes the data-collection disclosure, and submits the
   listing. The account owner completes any CAPTCHA in the browser.
3. Mozilla reviews and signs the package.
4. After acceptance, install the signed add-on in Firefox and verify sign-in,
   wallet connection, and read-only portfolio behavior before announcing it.
