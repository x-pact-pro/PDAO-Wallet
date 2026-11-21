# PrivateDAO Cursor environment

These are native Cursor rules, subagents, skills and Cloud environment files.
They configure development work; they are not application implementation or
evidence that a cloud environment has already been registered or built.

The assigned Cursor specialist model is `composer-2.5`. Confirm account
availability with `cursor-agent models` after native browser login. Record
the actual model used: Cursor may substitute a model due to account policy.
Bedrock inference profile IDs are separate from Cursor model IDs.

Use `/pdao-github-start` for the first source/workflow inventory, then the
assigned `/pdao-ci-repair`, `/pdao-pr-review` or `/pdao-release-handoff`.
Subagent `pdao-github-ops` coordinates only its assigned GitHub operation;
Codex ORCH remains the overall coordinator.

Local commands:

```bash
cursor-agent login
cursor-agent models
cursor-agent --model composer-2.5 --workspace /home/x-pact/PDAO-Wallet-Unified
```

Inside the agent, request `/pdao-github-start`. No terminal-permission,
sandbox, forced-approval or provider override is part of these commands.
GitHub CLI uses its existing local authentication. Authenticate each native
MCP separately where required; never copy tokens between clients.

For Cloud Agents, connect this existing repository in Cursor and select the
revision containing `.cursor/`. The native environment recipe uses Node 26,
the publisher's GitHub CLI APT source, and `npm ci`. Select the specialist
model in the Cloud Agent UI; `environment.json` is not a model-selection API.
Review the actual Build result before assigning work. Personal/team saved
environment configuration can override the repository recipe.

The recipe covers GitHub work and Node-based checks. Android device/release
builds still use the existing Android toolchain and assigned release task.
No production credentials, signing keys or `.env` files belong in an image.
Cloud workers do not inherit local tools, paths, OAuth or AWS access.

Task contract on the owner's workstation:
`/home/x-pact/Desktop/PDAO-EXECUTION-TEAM-2026-11-21/CURSOR-OPERATIONS.md`.
