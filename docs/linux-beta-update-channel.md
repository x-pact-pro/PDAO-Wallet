# Linux beta update channel

The desktop shell remains a sandboxed window for `https://pdaowallet.com`.
Auth0 human login and Descope agent/backend identity are unchanged.

## Reproduced failure

On 2026-12-21, GitHub's repository Atom feed contained ten `wallet-v*` releases
and no Linux semantic-version release. The published Linux 0.1.3-beta.1 client's
`electron-updater` 6.8.11 GitHub provider returned
`ERR_UPDATER_NO_PUBLISHED_VERSIONS` against that live feed. Linux packages still
existed; the mixed release feed had displaced them from the provider's view.

## Repair

Linux 0.1.4-beta.1 packages the official GenericProvider configuration:

```text
https://github.com/x-pact-pro/PDAO-Wallet/releases/download/linux-update-feed/beta-linux.yml
```

The small channel file points to the AppImage on its versioned release. It is
generated only after verifying the package's detached signature with the public
key already embedded in the desktop shell. Package URLs are absolute, and the
SHA-512 is encoded in the format consumed by the official updater. JSON is used
as a valid YAML representation of its schema. The channel does not enumerate
unrelated Wallet release tags.

The publication workflow serializes Linux publications, creates the versioned
release first, then updates only the beta channel metadata. AppImage and DEB
assets remain on immutable versioned releases. The beta channel is mutable by
design; previous signed releases remain available for manual recovery. Stable
releases need their own explicit channel/publication setup before promotion.
If channel publication fails after package publication, retrying verifies the
existing release's source and all asset digests, then resumes only the channel
upload. A different source or different asset is rejected without replacement.
Before either publication step, the workflow checks the existing live channel:
an older beta cannot replace a newer beta, and the same version cannot acquire
different metadata. The publication concurrency group keeps that read and upload
serialized with other Linux publications.
A successful, fully paginated GitHub release snapshot establishes whether the
channel exists. Lookup or download errors stop publication. If a failed channel
replacement removed its asset, the highest published Linux beta remains the
version watermark; the same or a newer verified release can restore the missing
asset. Publication orchestration and these failure cases have isolated tests.

The 0.1.3 client still uses the old Atom provider. It can discover the new Linux
release while that tag remains in the visible feed; otherwise users must install
the newer signed AppImage manually once. Changing server metadata alone cannot
rewrite an older installed updater.

## Manual update menu regression

The unchanged published 0.1.3 package exposed an undefined `checkManually`
callback when the real application menu was exercised. The same callback was
present in 0.1.4. Version 0.1.5 connects that menu to the existing manual-check
handler. Regression tests invoke the installed menu for both an up-to-date
response and a network failure. Packaged acceptance also invokes the menu and
requires a visible-result dialog. Signature verification, download consent,
installation consent, and authentication settings are unchanged.

## Verification boundaries

Unit tests exercise the installed official GenericProvider, absolute package URL
resolution, changed-package rejection, wrong-key rejection and beta-channel
selection. Existing consent and second verification before installation remain
unchanged; extra regressions cover Later and changes between verification passes.

The CI runtime harness launches the actual packaged AppImage through the
publisher's `--appimage-extract` command, then launches the packaged `AppRun`
entry point in Xvfb. This supports older AppImage runtimes without FUSE and avoids
argument ordering when Playwright prepends debugger flags. The report records
this extracted-package launch mode. Playwright enables Chromium
sandboxing and checks packaged state, WebView isolation, no renderer Node access,
the public guest Wallets screen and the packaged beta-channel configuration.
It also records live feed discovery separately. An unavailable feed does not
block creating or repairing that feed: the publication job instead requires an
exact readback of the newly uploaded channel metadata before it succeeds.
No owner wallet, login credential or funded transaction is used. The report binds
the result to the AppImage SHA-256. A failed assertion fails the build.

This is CI Linux launch/update-discovery evidence. It does not prove owner-device
login or an actual install/restart from an older signed version. Those results
must be recorded separately before declaring the entire platform accepted.

## Publisher sources

- Electron's official automated-testing guide and Microsoft's Playwright Electron
  API document packaged executable launch and main/renderer inspection. The
  harness uses `chromiumSandbox: true`, because the automation default is false.
- AppImage's official FUSE troubleshooting guide documents extract-and-run.
- The installed publisher package `electron-updater` 6.8.11 supplies
  `GenericProvider`, channel filename resolution and update-info parsing.
  `electron-builder` 26.18.1 generates `app-update.yml` from the generic publish
  configuration. The electron.build documentation host was unreachable during
  this repair; the exact locked SDK implementation and regression tests were
  used to verify this contract. No official Electron-specific MCP was available.
