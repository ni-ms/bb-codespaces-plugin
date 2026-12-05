# Codespaces plugin architecture

## Purpose

This BB plugin creates and connects GitHub Codespaces, manages their BB machine lifecycle, and opens remote terminals. The implementation favors small modules, explicit ports, validated boundaries, and deterministic tests so new behavior can be added without changing the machine-enrollment security model.

## Design goals

- Use only public BB Plugin SDK APIs.
- Keep GitHub credentials and BB enrollment bundles out of logs, arguments, browser state, and machine inputs.
- Make cloud operations idempotent and preserve Codespaces when a BB machine is removed.
- Keep GitHub transport, BB lifecycle coordination, RPC/CLI adapters, and React rendering separate.
- Inject external behavior so unit and integration tests never require real cloud resources.
- Enforce type safety, 100% coverage, Qlty lint, and zero Qlty smells in local CI and GitHub Actions.

## Repository map

```text
.
├── app.tsx                     BB app registration, page composition, machine-input picker
├── server.ts                   Backend composition root and RPC/CLI registration
├── contract.ts                 Shared Zod schemas, RPC contract, and domain types
├── shared.ts                   SDK-free constants the frontend imports at runtime
├── codespaces.ts               GitHub Codespaces API client and machine-executor adapter
├── gh-runner.ts                Bounded, cancellable GitHub CLI process runner
├── remote-exec.ts              SSH command construction, preflight, cleanup, redacted diagnostics
├── auth.ts                     GitHub device authorization state machine
├── provider.ts                 BB machine-provider lifecycle implementation
├── server-actions.ts           Connect/start/reconnect/stop/delete use cases and inventory projection
├── server-machine-actions.ts   Per-Codespace machine listing and machine-type change use cases
├── server-support.ts           Claims, locks, readiness polling, creation journal, host lookups
├── cli.ts                      CLI parsing and output formatting
├── ui/
│   ├── inventory.ts            Inventory hook, refresh synchronization, terminal launcher
│   ├── codespace-card.tsx      Codespace status and lifecycle/terminal actions
│   ├── codespace-page-parts.tsx Page sections, notices, list, empty states
│   ├── machine-panel.tsx       Inline machine-type picker and confirmation panel
│   ├── create-codespace-form.tsx Creation state and submission idempotency
│   ├── create-form-fields.tsx   Repository/machine loaders and form controls
│   └── github-sign-in.tsx      Device authorization UI and polling
├── components/ui/              Small shared presentation primitives
├── lib/                        Presentation utilities
├── skills/codespaces/          Agent-facing operating instructions
├── tests/
│   ├── *.test.ts               Unit and integration suites
│   ├── integration.test.ts      End-to-end fake-host lifecycle and terminal workflow
│   └── dom.ts                  Shared UI test environment
├── .qlty/qlty.toml             Qlty lint, actionlint, and smell configuration
├── .github/workflows/ci.yml    Pull-request and main-branch quality gates
├── .github/workflows/release.yml Tag verification, packaging, and GitHub Release deployment
└── dist/                       Generated BB server/app bundles
```

Generated `dist/` content is built, not edited by hand. Public entry points are `server.ts` and `app.tsx`, selected by the `bb` manifest in `package.json`.

## Composition and dependency flow

`server.ts` is the backend composition root. It constructs the production GitHub client and authentication manager, then injects them into lifecycle and action modules. Tests pass fake clients or fake authentication managers through the same `createPlugin` arguments.

```text
React page ──► typed RPC contract ──► server actions ──► Codespaces client ──► gh runner
                                      │                         │
                                      ├─► BB host SDK           └─► remote SSH executor
                                      ├─► claim/journal storage
                                      └─► BB machine provider

CLI ─────────► same server actions and inventory projection
```

The dependency direction is intentional: domain use cases do not import React, presentation code does not spawn processes, and GitHub transport does not know about BB storage.

## Core workflows

### Inventory

`readInventory` loads GitHub Codespaces and BB hosts concurrently. `listLinkedMachines` validates each provider resource before joining a host to a Codespace. The shared schema in `contract.ts` is the only browser-facing inventory shape.

### Connect and bootstrap

1. `connectCodespace` validates the name and checks existing links and pending claims.
2. A durable claim and BB idempotency key prevent duplicate machine creation.
3. `provider.create` checkpoints the public resource before starting compute.
4. `ensureCodespaceRunning` starts stopped compute and polls for `Available` every `pollIntervalMs` (2 seconds) for up to `readyTimeoutMs` (10 minutes) before failing with a retryable error. A `ShuttingDown` Codespace is started once, after it reaches `Shutdown`.
5. `createExecutorForCodespace` sends the BB enrollment bundle only over SSH stdin.
6. `buildRemoteExecCommand` handles non-systemd containers and removes only verified orphaned state.
7. The same durable host and resource are reused after failures.

### Disconnect and reconnect

`startCodespace` and `reconnectCodespace` share `syncLinkedWake`. Suspended hosts use BB's coordinated resume operation. Active but disconnected hosts use `launchReconnect`, which starts stopped compute when needed, deduplicates in-flight work, reuses the enrollment key, and bootstraps the existing daemon.

The start preflight preserves a healthy connected daemon. It removes stale PID state and terminates a disconnected daemon only after verifying its host identity and installation ownership. It must never kill an unrelated process merely because its command contains `host-daemon`.

### Terminal

`openCodespaceTerminal` has two explicit paths:

- An active, connected BB host receives a native BB remote shell.
- Other running or stopped Codespaces use `gh codespace ssh` on the primary BB host. Stopped compute is started and readiness is checked first.

The button opens BB's terminal panel; the plugin does not implement a second PTY or terminal emulator.

### Creation

Creation uses a request UUID and a persistent journal. The same request ID and settings are retained for a retry after an uncertain result. A different request requires an explicit user action. Invalid successful responses are marked uncertain rather than replayed as successful creations.

## Extension points

### Add an RPC operation

1. Add input/output schemas to `rpcContract` in `contract.ts`.
2. Implement the use case in `server-actions.ts` or a new focused module.
3. Register a thin handler in `server.ts`.
4. Add UI calls through the existing typed `useRpc` hook.
5. Add contract, server, UI, failure, cancellation, and integration tests.

### Add a CLI operation

1. Add the action to `CliActions` and `CLI_USAGE` in `cli.ts`.
2. Register its command metadata and handler in `server.ts`.
3. Reuse the same server action as RPC; do not create a second lifecycle implementation.
4. Test text, JSON, usage, invalid arguments, and redacted errors.

### Add a Codespace card action

1. Extend `CardAction` in `ui/codespace-card.tsx`.
2. Add the action's rendering and pending label.
3. Wire it through `usePageActions` in `app.tsx`.
4. Keep transport in RPC functions; card components should remain presentational.
5. Test enabled/disabled states, pending deduplication, success, and failure.

### Add another remote transport

Implement the `CodespacesClient` surface in a new adapter and inject it into `createPlugin`. Preserve `MachineExecutor.exec` semantics: private stdin, bounded execution, abort handling, sanitized output, and stable exit codes. Existing lifecycle and UI modules should not need changes.

### Add another machine provider

Create a separate registration module rather than adding branches to the Codespaces provider. Reuse generic helpers only when their semantics are provider-neutral. Keep resource schemas, claim keys, and provider IDs isolated.

### Extend validation or diagnostics

Use Zod at every external boundary. Add redaction-safe rules that map known remote output to fixed messages; never return raw enrollment output to the browser. Add hostile and secret-leak regression cases with each new rule.

## Invariants for contributors

- Do not place tokens, enrollment JSON, or credentials in argv, URLs, logs, resources, RPC output, or screenshots.
- Do not delete a GitHub Codespace when removing its BB machine.
- Do not start or stop real compute in automated tests.
- Do not bypass BB's suspend/resume coordination for linked machines.
- Do not use blind reconnect loops. Poll explicit states with bounded attempts and abort signals.
- Do not weaken the 100% coverage thresholds or exclude source files to make a change pass.
- Keep source functions small and Qlty smells at zero.

## Moving a project onto a Codespace

BB separates a machine connection from a project checkout. Connecting a Codespace does not move or copy a project automatically.

For a project already tracked by BB:

```sh
bb codespaces connect <codespace-name>
bb project source add <project-id> --machine <host-id> --path /workspaces/<repository>
```

If the repository is not already present remotely, clone the project's Git remote instead:

```sh
bb project source add <project-id> --machine <host-id> --clone
```

For a new BB project whose checkout already exists in the Codespace:

```sh
bb project create --name <project-name> --root /workspaces/<repository> --machine <host-id>
```

Push local commits before cloning elsewhere. Uncommitted local files are not transferred by machine connection. Existing local checkouts remain in place; the Codespace becomes an additional project source and machine for new environments and threads. GitHub CLI and agent CLI authentication are separate from project Git access.

## Direct BB connection

Use **Connect to BB** in the sidebar or:

```sh
bb codespaces connect <codespace-name> --json
bb machine show <host-id> --json
```

The Codespace then appears as a persistent BB machine and can be selected for project sources, environments, workflows, and threads. **Terminal** on its card opens a terminal directly from BB.

## Quality and release automation

`npm run check` runs TypeScript, unit and integration tests, 100% line/branch/function coverage, Qlty lint and smells, and BB frontend/backend builds. Qlty does not publish an official npm package, so local development uses the Qlty CLI and GitHub Actions installs it with the official `qltysh/qlty-action/install` action.

CI runs for pull requests, pushes to `main`, and manual dispatches. Releases run for tags matching `v*.*.*`. The release workflow verifies that the tag and `package.json` versions match, reruns every gate, creates an npm package containing the built plugin and documentation, and publishes that package plus `dist/` assets to a GitHub Release.

To deploy a release after pushing the repository and desired version:

```sh
git tag v0.1.0
git push origin v0.1.0
```

The workflow uses only `GITHUB_TOKEN`; no additional release secret is required. Protect `main` and tags in GitHub so releases can only originate from reviewed commits.
