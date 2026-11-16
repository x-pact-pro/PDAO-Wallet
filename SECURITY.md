# Security Policy

PDAO Wallet is self-custody software. Never send a seed phrase, private key, encrypted backup, or recovery secret to PrivateDAO support.

## Key storage answer

The user is responsible for the recovery phrase and recovery secret. The browser stores only an AES-256-GCM encrypted wallet payload in IndexedDB. Auth0 stores identity credentials and passkey metadata, not wallet keys. AWS serves static application files and does not receive plaintext wallet keys.

## Beta limitations

This beta has not completed an independent smart-contract or wallet security audit. Use a low-value wallet for evaluation. Mainnet transfers are irreversible. Cloud backup, social recovery of cryptographic keys, swaps, card services, and PrivatePAY settlement are not claimed as active until their providers are configured and verified end-to-end.
