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

## Official service integrations

Consult the publisher’s official MCP server for work that depends on a service
or framework. Verify the publisher before registering a server. When its tools
do not cover a requirement, consult the publisher’s documentation and record
the gap. For a missing credential, name the service, permissions and secure
configuration location. Ask the owner to confirm configuration and keep the
value outside chat and source control.

## Solana development

Prefer `solana-mcp`. Start non-trivial Solana questions with `list_sections`.
Use `get_documentation` for canonical source and section documentation and
`Solana_Documentation_Search` or `Solana_Expert__Ask_For_Help` for a specific
error, API call or how-to question.

When writing or changing Solana program Rust, call `program_autofixer` with
the code, filename and known framework. Apply its fixes and rerun it until
`require_another_tool_call_after_fixing` is `false` before returning the code.
