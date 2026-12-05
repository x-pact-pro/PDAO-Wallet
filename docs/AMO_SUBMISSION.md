# Firefox Add-ons submission handoff

## Candidate package

The latest unsigned Firefox XPI, matching rebuildable source archive, SHA-256
digests, and listing draft are kept in the workspace `release-artifacts/`
directory beside this repository. The XPI is built with the repository's
required Node.js `24.23.0` runtime.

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
- Gecko add-on ID: `pdaowallet-firefox-v2@pdaowallet.com`
- This is a new listing identity. Existing installs using the retired ID will
  not receive updates from this listing.
- Coinbase account API authorization is not part of this candidate. Import a
  Coinbase Exchange balance-only CSV as a read-only snapshot, or watch a public
  Coinbase Wallet address. Neither option needs a Coinbase API key; neither
  grants signing or trading access.
- Minimum Firefox version: `154.0`
- Minimum Firefox for Android version: `154.0` (declared explicitly in
  `browser_specific_settings.gecko_android`)
- Update channel: public AMO listing; Firefox and Firefox for Android deliver
  future signed versions automatically after Mozilla accepts each release.
- License: MIT
- Privacy policy: `https://pdaowallet.com/privacy.html`
- Data categories declared by the manifest: authentication information,
  financial and payment information, and personally identifying information.
- Support: the channel linked from `privatedao.org`.
- The listed submission metadata, including the MIT version license and
  Firefox/Android category, is maintained in `.github/amo-metadata.json` and
  supplied by the production client-release workflow.

## Rebuild

From the matching source archive:

```sh
npm ci --no-audit
npm run build:firefox
python3 scripts/package-firefox.py /tmp/pdaowallet-firefox.xpi
```

## Release flow

1. The approved privacy policy is live at
   `https://pdaowallet.com/privacy.html` (verified 3 December 2026; effective
   19 November 2026).
2. The production client-release workflow submits the source-matched XPI to
   Mozilla AMO using the listing metadata above. The owner must complete any
   account CAPTCHA or approval prompt if Mozilla requires one.
3. Mozilla reviews and signs the package; submission alone does not make it
   publicly installable.
4. Install the signed add-on in Firefox and Firefox for Android, then verify
   sign-in, wallet connection, and read-only portfolio behavior before
   announcing it. No local Android device is currently connected for this
   release check.
