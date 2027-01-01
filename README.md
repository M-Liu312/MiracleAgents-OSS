# MiracleAgents NG

**A desktop workspace for multi-agent projects.** Give a team a goal, choose the model behind each role, and follow the work from the first assignment to verified files.

[Quick start](#quick-start) · [How it works](#how-it-works) · [Testing](#testing) · [Roadmap](#roadmap) · [MIT license](LICENSE)

This repository contains a standalone, sanitized source snapshot of **0.7.3**. Windows x64 is the primary development target. The application UI and much of the test suite are currently in Simplified Chinese. This guide is in English.

## A task you can try

> Design a booking system for a photography studio. Write a requirements document and a technical design. Include a test for overlapping reservations.

Create a team with a coordinator, a writer, an engineer, and a reviewer. Choose a model for each role and give the team a disposable project directory. Ask the engineer to read the approved requirements before drafting the design.

In the run monitor, check which steps ran in parallel, which ones waited for earlier results, and which files were read back. Open both documents and verify that the design actually tests the booking rule. A model review is useful evidence, but it does not replace an executable test.

## How it works

| Capability | What you control |
| --- | --- |
| Project chat | Ask questions, plan changes, or execute a task in a selected workspace. |
| Team coordination | Assign models and supported reasoning levels per member. The coordinator can delegate work, request input, adjust dependencies, and send results back for revision. |
| Run monitor | Inspect step status, timelines, tool activity, review evidence, and reported usage. |
| File operations | Review proposed changes on supported paths. Conflicting edits and high-risk actions can require intervention. |
| Recovery | Resume eligible checkpoints after validating files and permissions. An uncertain command result needs investigation before another attempt. |
| Cost controls | Set limits and inspect usage by member. Missing usage and unpriced requests must not be treated as free. |
| Extensions | Use local skill instructions and configured stdio MCP services. Catalog discovery is separate from installation and execution. |

## Quick start

Use Git, Node.js 24 LTS, and npm on Windows. Run the following in PowerShell.

```powershell
git clone https://github.com/M-Liu312/MiracleAgents-OSS.git
cd MiracleAgents-OSS
npm ci
npm run dev
```

The development command starts Vite on port 5179 and opens Electron. To run a production renderer build locally, use `npm run build` followed by `npm start`.

1. Open **Settings → Model connections**.
2. Choose a compatible local Codex installation with an existing sign-in, or configure a model API endpoint and credentials you control.
3. Check model availability, pricing, and context limits. Custom gateway URLs ending in `.invalid` are placeholders. Replace them before use. Bundled catalog entries are examples, and availability depends on your provider.
4. Start in a test folder with a read-only task. Move to **Team collaboration** when the connection works.

The source tree includes packaging scripts. Building an installer additionally requires a separately built MetaBot Bridge/Core tree specified by `METABOT_SOURCE_DIR`. This repository does not distribute that runtime, third-party accounts, API credits, or a signed installer.

## Privacy and permissions

- Electron stores application data locally. A development build may share the installed application's user profile. Back up your profile and project files before testing changes.
- Prompts, selected files, and tool output can reach the configured provider. Team members may use different providers. Explicitly sharing new documents for review can send another copy to the reviewer's provider.
- Shell commands run with your operating system privileges. A project directory does not isolate a shell. Check commands and file targets before approval.
- Never commit credentials, conversation archives, or personal configuration. Use synthetic data when reporting issues. Live provider scripts can use configured accounts and incur charges.

## Testing

```powershell
npm test
npm run verify
node scripts/bench-acceptance.cjs --all
```

The verification command runs Node tests, TypeScript checks, a Vite build, and a portable-path scan. The acceptance benchmark uses simulated model responses with real temporary files and local test processes. It exercises paired documents, application startup, and a multi-file bug fix. It does not benchmark live model quality.

## Architecture

| Directory | Responsibility |
| --- | --- |
| [src/main/team](src/main/team) | Planning, step dependencies, consultation, review, delivery, and checkpoints |
| [src/main/adapters](src/main/adapters) | Model API clients and local Codex integration |
| [src/main/permissions](src/main/permissions) | Tool execution, write previews, approvals, and workspace conflicts |
| [src/main/services](src/main/services) | Context budgets, attachments, project state, and usage accounting |
| [src/preload](src/preload) | The typed Electron bridge between the renderer and main process |
| [src/renderer](src/renderer) | React and TypeScript desktop interface |
| [tests](tests) | Unit and integration coverage |

## Roadmap

- Bind resume actions to the exact checkpoint shown to the user.
- Persist task ownership and action receipts across interruptions.
- Let waiting agents release capacity and keep unaffected work when decisions change.
- Track deliverable versions and expose consistent execution evidence across engines.
- Add versioned extension installation, permission revocation, and rollback.

## Contributing

Open an issue with a minimal reproduction, expected behavior, operating system, and application version. For pull requests, keep changes focused, add regression coverage, and include the verification steps you ran. Remove personal information from logs and screenshots.

## License

Original project code is available under the [MIT License](LICENSE). The adapted liquid-glass component retains its [upstream MIT notice](src/renderer/public/licenses/liquid-glass.txt). Third-party dependencies and external services have their own licensing and access terms.
