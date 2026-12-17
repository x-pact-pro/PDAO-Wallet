# PDAO Wallet account deletion operations

This runbook is for trained PDAO Wallet support and service operators. The public request path is `https://pdaowallet.com/account-deletion.html`; requests are handled manually by support. Do not describe the request flow as automated.

## Request verification

1. Accept a request from the email address associated with the PDAO Wallet sign-in account. If that is unavailable, use a documented identity-provider verification method. Never ask for a password, one-time code, recovery phrase, private key, wallet signature, or access token.
2. Locate the Auth0 user in the PDAO Wallet tenant (`auth.pdaowallet.com`) and verify the requester against the account. Record the Auth0 `user_id` (`sub`) only in the restricted support case.
3. Confirm the request is to delete the PDAO Wallet sign-in account and its eligible PDAO service data. Tell the user that local self-custody wallet data and public blockchain records are separate.

## Active PDAO records to remove

Use the owner identity from the verified Auth0 account. Restrict each query to that exact owner; do not delete a table, partition, or rows based only on an email match.

- In the wallet data table (`pdao-wallet-beta` in `us-east-1`), find and delete records whose `ownerSub` exactly matches the verified Auth0 `sub`. Current account-bound records include `PASSKEY_VAULT` and `CARD_EARLY_ACCESS` items. The passkey vault stores ciphertext plus public wallet metadata, not plaintext keys or recovery phrases.
- If the requester also asks to remove a separate public early-access registration, verify the account email and delete only the matching `EARLY#<sha256(email)>` record. That registration is keyed by email and is not automatically linked to the Auth0 account.
- Delete the Auth0 PDAO Wallet user after the service records have been removed. Confirm the user cannot obtain a new PDAO Wallet access token through that account.
- Do not remove agent records, other users' records, transactions, public addresses, or unrelated provider accounts as part of this request.

## Retention and completion

- DynamoDB point-in-time recovery is enabled for the wallet data table with a 35-day recovery window. Deleted items can remain in those encrypted recovery snapshots until the window expires. Do not restore a snapshot for routine deletion work; if a recovery is required, repeat deletion for completed cases before restoring service.
- The wallet Lambda security log group retains events for 90 days. The API Gateway access log group retains events for 14 days. Security events use a deterministic hash of the Auth0 subject (`subjectTag`); keep access restricted and allow normal retention expiry. Do not copy log contents into the support ticket.
- If legal preservation applies, record the specific basis and retain only the required data for that period. Otherwise, do not create a second copy of deleted account data.
- Verify that no active wallet-table rows remain for the `ownerSub` and that the Auth0 user is deleted. Send the requester a completion notice and state the applicable backup/log retention windows.

## What the product cannot delete

- Wallet records stored locally on the user's browser or device. The user must remove those separately; deleting them may permanently remove access if no safe recovery backup exists.
- Public blockchain transactions or records held directly by third-party identity, wallet, payment, RPC, or market-data providers. Direct the user to the relevant provider for those records.

## Release gate

The in-app Settings link and public page only provide the request path; this runbook is the manual fulfillment process. Before telling Play Console that the feature is live, publish the page and an app build containing the in-app link, confirm support coverage for the steps above, and rehearse the process against a non-production account. Do not answer that data can be deleted independently of the PDAO account unless a separate data-only deletion process is implemented.
