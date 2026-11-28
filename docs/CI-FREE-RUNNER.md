# Zero-hosted-minute CI runner

The wallet repository is private. The optional local runner avoids GitHub
hosted-runner minutes without making the source public or weakening CI gates.
GitHub-hosted runners remain the default when the repository variable below is
unset.

## Isolation model

- The host supervisor uses the existing `gh` login only to request a short-lived
  runner registration token. It writes that token to a mode-`0600` file under
  the user's runtime directory, deletes the file immediately after Docker
  creates the isolated container, and only then starts the runner process.
- Each GitHub job gets a new one-job runner container. `--ephemeral` deregisters
  the runner after that job; the container is removed and the supervisor then
  registers a fresh runner.
- Jobs receive no mount of the host home directory, Docker socket, AWS
  credentials, or persistent workspace. AWS deployment continues to use the
  existing GitHub OIDC role.
- The image pins the Ubuntu base digest, GitHub runner archive digest, and
  Android command-line-tools digest.
- Android emulator smoke stays on GitHub-hosted Ubuntu because the job requires
  KVM and a network namespace. It is reported separately and is not one of the
  three required checks consumed by the production deploy workflow.

The workstation must remain online for queued GitHub jobs to run. The container
uses the project-required Node.js `24.10.0` through `actions/setup-node`; Java
and Android SDK packages are installed by the existing workflow.

## Enable

Build the image and install the host supervisor as a user service:

```sh
docker build --tag pdao-wallet-ephemeral-runner:2026-11-28 ci/ephemeral-runner
install -Dm755 ci/ephemeral-runner/supervisor.py \
  "$HOME/.local/libexec/pdao-wallet-ephemeral-runner.py"
install -Dm644 ci/ephemeral-runner/pdao-wallet-runner.service \
  "$HOME/.config/systemd/user/pdao-wallet-runner.service"
systemctl --user daemon-reload
systemctl --user enable --now pdao-wallet-runner.service
```

Route the wallet CI and protected production jobs to the online runner:

```sh
gh variable set PDAO_WALLET_CI_RUNNER_LABELS \
  --body '["self-hosted","linux","x64","pdao-wallet-ci"]' \
  --repo x-pact-pro/PDAO-Wallet
```

Remove the variable to return those jobs to GitHub-hosted runners:

```sh
gh variable delete PDAO_WALLET_CI_RUNNER_LABELS \
  --repo x-pact-pro/PDAO-Wallet
```

Stop the local service with:

```sh
systemctl --user disable --now pdao-wallet-runner.service
```
