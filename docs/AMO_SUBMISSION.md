# Firefox Add-ons submission handoff

## Candidate artifacts

These files were produced from Wallet-Core commit
`85cf8ce9b528c0b322085f972a6fde3591c0dc37` using Node.js `24.10.0` and npm
`11.6.1`.

- Unsigned XPI:
  `/home/x-pact/Desktop/PDAO Wallet/PDAO-Wallet-Firefox-AMO-Candidate-20261128-r6.xpi`
- XPI SHA-256:
  `0aef0ff0c14ac7f5e63f9187bfe18f4996c9e199b9929374c04d685b755cb117`
- Source archive:
  `/home/x-pact/Desktop/PDAO Wallet/PDAO-Wallet-Firefox-Source-20261128-85cf8ce.zip`
- Source archive SHA-256:
  `a0e741169f5545691be54019556091fb386c35b0d4b520a7c8b4939d45c939b7`

The XPI matches the previously built candidate byte-for-byte. The project
Firefox manifest and pinned privacy WASM assets passed the repository's
`package-firefox.py` checks. Mozilla's `web-ext lint` did not complete in this
environment, so the candidate has not received Mozilla validation or signing.

## Proposed listing metadata

- Name: **PrivateDAO Wallet**
- Summary: **A self-custody wallet and market workspace for Solana and EVM networks.**
- Support: use the support channel linked from `privatedao.org`.
- Privacy policy: `https://pdaowallet.com/privacy.html`
- Gecko add-on ID: `wallet@pdaowallet.com`
- Minimum Firefox version: `154.0`, required by the package's isolated WASM sandbox and Firefox data-collection declarations.
- License: MIT, matching the repository `LICENSE`.
- Data categories disclosed in `manifest.json`: authentication information, financial and payment information, and personally identifying information.

## Rebuild from source

The source archive includes the tracked source at the candidate commit,
`package-lock.json`, and these build steps:

```sh
npm ci --no-audit
npm run build:firefox
python3 scripts/package-firefox.py /tmp/pdaowallet-firefox.xpi
```

## Remaining submission gates

1. Finalize the public privacy policy. `public/privacy.html` still says “Draft
   for product launch”; do not represent that draft as a final policy.
2. Sign in to the PDAO Mozilla Add-ons developer account in the browser.
3. Upload the XPI and source archive, complete the data-collection disclosure,
   and submit it for Mozilla review. Mozilla signing and AMO review are not
   included in the local packaging step.
4. After AMO accepts the candidate, install the signed package in Firefox and
   verify sign-in, wallet connection, and read-only portfolio behavior before
   claiming the extension is released.
