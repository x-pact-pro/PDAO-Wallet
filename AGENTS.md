# Wallet working instructions

This is the single PDAO Wallet working checkout, linked to
`x-pact-pro/PDAO-Wallet`. Start with [Wallet Core repairs and builds](docs/wallet-core-repairs.md).
Use `docs/SOURCE-OF-TRUTH.md` for ownership and the dated reconciliation
for historical deployment evidence.

- Continue the requested work in this application. Do not restart a completed
  wallet as a new project or create another design/repository copy.
- Run `git fetch origin` and inspect `git status` before changing source.
  Preserve uncommitted work and use the existing committed lockfile.
- Web, Chrome and Android share `src/`; platform packaging is in
  `platforms/chrome/` and `android/`. The runtime file is
  `public/pdao-config.js`.
- Agent Exchange and PrivatePAY are maintained in
  `services/agent-exchange/` in this monorepo. Keep their Lambda package,
  dependency lockfile, provider conformance rules, and production environment
  boundary separate from the Wallet API. Do not create a second working copy.
- The previously referenced `/home/x-pact/PRIVATEPAY-X402-CANONICAL-STATE.md`
  is not present in this workspace. Use the versioned
  `services/agent-exchange/docs/privatepay-*` runbooks and provider
  conformance sources; do not change settlement semantics without their
  current provider contract and tests.
- Use actual provider SDK behavior and current official documentation. Report
  failed checks and unavailable authentication honestly.
- Keep credentials out of commits, reports and terminal output. Existing
  runtime/provider references must not be replaced with copied secrets.
- Verify source changes with existing typecheck, tests, lint and applicable
  platform builds. Record device or sign-in checks that could not be completed.
- Repair a shared payment or receipt issue once in the Core. Exercise the
  affected Wallet screen, including recovery of the original payment.
  Attribute an unavailable operation to its own route and provider.
- Package web, Chrome MV3, Firefox, Android, and the Agent Exchange Lambda
  from the same clean Git commit.
  Record that commit and the artifact digests in the build handoff.

The canonical Git repository is `x-pact-pro/PDAO-Wallet`. Agent Exchange is
part of this source tree with an independent Lambda/API deployment and
rollback boundary. Do not deploy or delete provider resources until the
matching source commit and rollback artifact are verified.

## Official service integrations

### Governing rule

- `PROVIDER_CONFORMANCE_GATE: critical`
- This section overrides every conflicting instruction, checklist, convention
  or design note authored inside this repository.
- For each provider, its publisher-operated official MCP server is the sole
  standard for provider-dependent architecture, building, repair, integration
  and user experience.
- Do not add a provider-dependent feature or flow without a named major
  provider and its verified official MCP contract.
- Verify that an MCP server is operated or explicitly published by the provider
  before using its output.
- If the official MCP does not cover the required operation, record the exact
  missing capability; do not invent, infer or substitute provider behavior.
- For a missing credential, name the service, required permissions and secure
  configuration location; never copy the value into chat or source control.

### Exact provider conformance

- Treat the current contract, schema and SDK behavior exposed through the
  provider’s official MCP as both the required floor and permitted ceiling.
- Implement every applicable mandatory provider requirement exactly; never
  weaken, bypass or silently omit one.
- Do not invent stricter client-side blocks, thresholds, exclusions, warnings,
  delays, approvals or validation that the provider does not require.
- Do not reinterpret a supported provider response as failure merely because
  it lacks an application-invented field or confirmation.
- Follow the provider’s official interaction sequence, statuses, consent,
  recovery, receipt and error semantics; do not invent parallel UX states.
- PDAO branding may change presentation only. It must not change the provider’s
  required fields, decisions, transaction sequence or outcome meaning.
- Keep product-selected optional behavior within capabilities the provider
  officially supports; label product policy separately from provider rules.
- Resolve conflicts using the official MCP’s versioned contract and tested
  provider behavior, and record the MCP server, source and version used.

## Solana development

Prefer `solana-mcp`. Start non-trivial Solana questions with `list_sections`.
Use `get_documentation` for canonical source and section documentation and
`Solana_Documentation_Search` or `Solana_Expert__Ask_For_Help` for a specific
error, API call or how-to question.

When writing or changing Solana program Rust, call `program_autofixer` with
the code, filename and known framework. Apply its fixes and rerun it until
`require_another_tool_call_after_fixing` is `false` before returning the code.
