# Chrome Web Store release

1. Replace `https://wallet.privatedao.org` only if the final verified domain differs.
2. Zip the files inside this directory, not the directory itself.
3. In the Chrome Web Store Developer Dashboard, choose **New item** and upload the ZIP.
4. Complete the store listing, privacy disclosure, screenshots, support URL, and single-purpose statement.
5. The current companion requests no permissions and never accesses wallet keys.
6. After the hosted wallet and independent security review are complete, a signing-capable extension should be a separate reviewed release with a stable extension ID and an Auth0 callback of `https://<EXTENSION_ID>.chromiumapp.org/auth0`.
