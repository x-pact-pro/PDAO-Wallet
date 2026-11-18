# PDAO Wallet

PrivateDAO Wallet is a self-custody wallet interface for desktop browsers,
Chrome, and Android. The project is licensed under MIT; third-party code and
assets retain their own licenses.

## Applications

- **Web:** React + TypeScript + Vite, deployed at
  [wallet.privatedao.org](https://wallet.privatedao.org).
- **Chrome:** a minimal Manifest V3 companion that opens the verified wallet
  site. See [`extension/README.md`](extension/README.md).
- **Android:** a WebView app that bundles the built interface locally. Native
  code serves only packaged assets, protects the screen from screenshots,
  handles the Auth0 return link, and opens external HTTPS links in the system
  browser. It does not expose wallet keys through a JavaScript bridge. See
  [`platforms/android/README.md`](platforms/android/README.md).

## Local development

Requirements: Node.js 26 recommended (Node 22+ supported), npm 10+, and JDK 17+
for Android.

```sh
npm ci
npm run dev
```

## Build and verify

```sh
npm run typecheck
npm test
npm run build
npm run build:chrome
npm run build:android-ui
cd platforms/android && ./gradlew assembleDebug
```

Chrome and Android build instructions are in their platform READMEs. Android
debug APKs are for device testing; they are not release-signed. F-Droid
distribution requires a public source repository and a successful source build
and maintainer review. This repository is currently private; no F-Droid listing
or approval is claimed.

## Runtime and security boundaries

- `public/runtime-config.js` contains public client identifiers and public
  endpoints. Never add an Auth0 client secret or wallet key there.
- Auth0 is enabled for the configured SPA, with platform callbacks registered
  separately. Access tokens are held in memory.
- Wallet private keys remain in the client. Do not send keys or seed phrases to
  Auth0, Agent Exchange, or other APIs.
- Prices and balances come from configured external APIs/RPCs. When a source is
  unavailable the interface should show that state; it must not invent prices,
  balances, or transaction results.
- PrivatePAY uses the public Agent Exchange contract. This UI does not claim a
  payment is settled until authenticated settlement evidence is returned.

See [`docs/PUBLISHING.md`](docs/PUBLISHING.md) for store and F-Droid
distribution notes.
