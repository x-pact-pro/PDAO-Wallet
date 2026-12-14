# Firefox Add-ons submission handoff

## Candidate package

The current source-matched Firefox XPI is the exact CI artifact
`release-artifacts/owner-qa/pr-114/current/firefox-mv3.xpi` from PR #114,
source commit `cf7a0ba6750780de70068cc708d631f2a621ca08` (version 1.0.641).
SHA-256: `f8a21f3701b3ded96c563d1f74721446c009af54aa963b5268f9c2a09dd08f14`.
It retains the existing add-on ID `pdaowallet-firefox-v2@pdaowallet.com`.
This owner-QA artifact is unsigned by Mozilla and is not a production update.

The candidate has passed the repository Firefox provider gate, SPR asset
integrity gate, package preflight, and ZIP validation. Mozilla Add-ons signing
is not performed by the local package step.

## Mozilla lint review

Firefox candidate `1.0.641` passed the repository-pinned Mozilla
`addons-linter` 7.18.0 with **0 errors, 0 notices, and 18 warnings**. The exact
CI artifact is in the owner-QA bundle; the warnings are CSP and bundled
dependency findings documented below. The CI command enables the data-consent
validator:

```sh
npx --yes addons-linter@7.18.0 --enable-data-collection-permissions \
  --output text "$XPI"
```

The validator flag is required because the linter's default compatibility mode
still reports the Gecko `data_collection_permissions` key as reserved. The
Firefox 154+ package intentionally declares that key for the current Firefox
data-consent flow. Keep the explicit validator flag in CI. The supplied AMO
report separately shows 0 errors and 0 warnings in its Security, Extension,
Localization, and Compatibility test panels.

AMO accepts Firefox add-on packages (`.xpi` or `.zip`), not Android `.apk` or
`.aab` files. For version 1.0.641, upload
`release-artifacts/owner-qa/pr-114/current/firefox-mv3.xpi`; do not select an
Android package. Verify it with `sha256sum -c SHA256SUMS` from that bundle.

- The manifest warning is the custom CSP for the SPR prover's isolated sandbox.
  Its CSP denies network access and allows only a hash-pinned bootstrap script,
  a blob worker, and WebAssembly needed for local proof generation. Before the
  worker starts, the bootstrap verifies the packaged worker, WASM, and key
  against pinned SHA-256 digests. Keep these controls intact and explain them
  during Mozilla review; removing them would change the privacy feature's
  security boundary.
- The `innerHTML` and dynamic-import warnings are in bundled React, Lit,
  Stencil/MetaMask, and provider dependency code. The wallet source does not
  directly assign user or provider text to `innerHTML`, use
  `dangerouslySetInnerHTML`, or construct import paths from user input.
- `Function`/`eval` warnings come from bundled dependency compatibility code,
  including Persona and Socket.IO helpers. They do not evaluate wallet input
  or transaction data.

These are lint warnings, not proof of an exploitable vulnerability. Keep the
lint report with the exact package and dependency versions for reviewer
follow-up. Ready-to-paste, package-specific notes for the Mozilla reviewer are
in [AMO_REVIEW_NOTES.md](AMO_REVIEW_NOTES.md).

## Current AMO status

On 5 December 2026, the owner reported that Developer Hub marked the existing
add-on listing **Disabled by Mozilla** and version `1.0.423` **Restricted**.
The release workflow's AMO approval poll timed out after submission. New
versions cannot be submitted while AMO keeps this state. Resolve the existing
restriction through its review or appeal process before another release
attempt; do not create a duplicate listing to work around it.

On 12 December 2026, a newly generated AMO API credential authenticated to the
read-only profile endpoint (HTTP 200), but a direct read of this Gecko add-on
returned HTTP 403, “You do not have permission to perform this action.” The
preflight checks the authenticated account's author-only add-on collection,
then verifies the listing identity and enabled public state. A generally
readable add-on detail page cannot satisfy the author-access gate. The
client-release workflow repeats these checks before Firefox signing. Keep
`AMO_NETWORK_BLOCK_CLEARED=false` until the AMO account that owns this listing
is confirmed and Mozilla clears the listing restriction. Rotate credentials
exposed in screenshots before the next publication attempt; never use Google
backup codes as AMO API credentials.

On 13 December 2026, AMO validation reported **Duplicate add-on ID found** for
`PDAO-Wallet-Firefox-1.0.604.xpi`. That XPI has one manifest and the stable
Gecko ID `pdaowallet-firefox-v2@pdaowallet.com`; do not change the ID to work
around the message, because it would break this listing's update identity.
Firefox candidate `1.0.641` supersedes `1.0.604` and is the current
source-matched package for the submission gate. Upload it from the existing PDAO Wallet
listing's **Manage Status and Versions → Add New Version** page, not from
**Submit a New Add-on**. If AMO still reports the duplicate on that existing
listing's version page, capture the full validation report and verify the
listing's Gecko ID with Mozilla; do not create another listing. The existing
Mozilla restriction/account-access gate still applies.

## Listing details

- Name: **PDAO Wallet**
- Summary: **A self-custody wallet and market workspace for Solana and EVM networks.**
- Gecko add-on ID: `pdaowallet-firefox-v2@pdaowallet.com`
- This new listing ID replaced the previous source ID
  `wallet@pdaowallet.com` on 4 December 2026. It is now the stable ID for
  this listing. Firefox installations using the old ID will not receive
  updates from it; changing the ID again would create another distinct add-on.
- For a public Firefox and Firefox for Android listing, select **On this site**
  in AMO. **Enterprise add-on** is for managed enterprise distribution and
  does not make the extension publicly listed.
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
- Support: the PDAO Wallet website at `https://pdaowallet.com`.
- The listed submission metadata, including the MIT version license and
  Firefox/Android category, is maintained in `.github/amo-metadata.json` and
  supplied by the production client-release workflow.
- The workflow requires separate GitHub Actions secrets `AMO_API_KEY` (the
  Mozilla JWT issuer/key ID) and `AMO_API_SECRET` (its signing secret). It also
  requires repository variable `AMO_NETWORK_BLOCK_CLEARED=true`; set that only
  after Mozilla confirms the current account/listing restriction is cleared.
  The issuer alone is not a signed JWT and cannot replace the API secret.
- Do not submit a duplicate listing or use a different distribution mode to
  work around Mozilla's restriction. Resume public submission only after the
  existing AMO restriction is cleared.

## Rebuild

The 1.0.641 XPI is the current owner-QA artifact. A local Arc direct-payment
configuration fix is being reviewed separately and is not included in this
package. Do not submit this XPI as an update until the current PR source is
approved, the Mozilla listing restriction is cleared, and a source-matched
signed submission artifact is produced by the guarded workflow. Do not create
manual or duplicate version builds.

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
