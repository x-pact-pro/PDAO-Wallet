# PDAO Wallet Service Hub for Jira Cloud

Forge app source for a Jira Cloud global page that gives teams a direct PDAO Wallet website reachability check, the published service-level objective, and official support links.

## Data and access

- Makes one public `GET https://pdaowallet.com/` request when the page opens or a user selects **Check again**.
- Shows the HTTP status and local check time. It does not retain check history.
- Does not read Jira issues, users, projects, wallet addresses, balances, credentials, or transaction data.
- Does not request Jira scopes, store app data, or initiate wallet actions.
- A successful website check is a current reachability snapshot, not a monthly uptime measurement.

## Local setup

1. Install Node.js 22 or later and npm.
2. Create an Atlassian scoped API token in your account security settings and include only the Forge access shown by Atlassian for Forge CLI. Keep the token out of chat and source control.
3. Run `npm install` in this directory, then `npm run login:forge`. The helper asks for your email and reads the API token through a hidden terminal prompt; it passes the token to Forge CLI over standard input and clears the shell variable afterward. It then lists the Developer Spaces available to your account.
4. Register this new app in the PDAO Wallet publisher's Developer Space with Forge CLI. The command writes the generated app ID into `manifest.yml`; do not choose a personal space for a Marketplace-bound app.
5. Run `npm run lint`, deploy to the development environment, and install it in a Jira Cloud test site.
6. Verify the website check, SLA link, support links, latest-build display, and the app’s no-data/no-Jira-scope behavior in the test site.
7. Deploy to the production environment only after the Marketplace listing details, privacy policy, terms, support contact, screenshots, and security review are complete.

## Wallet release shown in the panel

The panel identifies Android `1.0.967` as the Google Play testing candidate dated 27 December 2026, based on the supplied `PDAO-Wallet-Android-1.0.967-Google-Play-SIGNED.aab`. The AAB remains in the local release archive; the Jira app does not expose a local filesystem path or claim a public download URL.

## Marketplace listing draft

- **Name:** PDAO Wallet Service Hub
- **Tagline:** PDAO Wallet service status and support, in Jira.
- **Description:** Give your Jira team a clear view of PDAO Wallet website reachability, the service-level objective, and official support resources. The page checks the public wallet website on demand and links directly to the published SLA and support center. It does not request Jira data permissions or wallet access.
- **Support:** `https://pdaowallet.com/support`
- **Privacy:** `https://pdaowallet.com/privacy.html`
- **Terms:** `https://pdaowallet.com/terms.html`
- **SLA:** `https://pdaowallet.com/sla`

Marketplace submission and publication require the PDAO publisher's Atlassian developer account and completion of Atlassian's app review and listing requirements.
