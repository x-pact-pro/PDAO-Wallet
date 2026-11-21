# Wallet working instructions

This is the single PDAO Wallet working checkout, linked to
`x-pact-pro/PDAO-Wallet`. Read `docs/SOURCE-OF-TRUTH.md` first and use
`docs/RECONCILIATION-2026-11-21.md` for the verified source/deployment map.

- Continue the requested work in this application. Do not restart a completed
  wallet as a new project or create another design/repository copy.
- Run `git fetch origin` and inspect `git status` before changing source.
  Preserve uncommitted work and use the existing committed lockfile.
- Web, Chrome and Android share `src/`; platform packaging is in
  `platforms/chrome/` and `android/`. The runtime file is
  `public/pdao-config.js`.
- Agent Exchange is a separate repository and API integration. Its source
  does not belong inside this repository.
- Before a wallet/payment/agent task, read
  `/home/x-pact/PRIVATEPAY-X402-CANONICAL-STATE.md`, as required by the workspace.
- Use actual provider SDK behavior and current official documentation. Report
  failed checks and unavailable authentication honestly.
- Keep credentials out of commits, reports and terminal output. Existing
  runtime/provider references must not be replaced with copied secrets.
- Verify source changes with existing typecheck, tests, lint and applicable
  platform builds. Record device or sign-in checks that could not be completed.

Source consolidation ends when the selected source is synchronized, preserved
work is accounted for, and checks and remaining gaps are handed off. Further
feature development is a subsequent owner-directed task.
