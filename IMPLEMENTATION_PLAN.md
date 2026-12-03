# Codespaces integration plan

## Scope

Create GitHub Codespaces or connect existing ones to BB as persistent remote machines. Add GitHub device-flow sign-in and sign-out, a sidebar inventory, an explicit New Codespace form, explicit start/stop/connect actions, a BB machine input selector, and `bb codespaces` CLI commands. Use the GitHub CLI account on the BB server and public BB Plugin SDK APIs. Billable resources are created only by an explicit user request with a compute/storage notice; never create them automatically, and never delete Codespaces. Removing a BB connection preserves the Codespace.

## Work split

1. Backend: GitHub command adapter, input validation, bounded process execution, private bootstrap transport, BB machine lifecycle, RPC and CLI.
2. Frontend and documentation: sidebar inventory, setup and errors, lifecycle controls, machine selector, README and agent skill.
3. Independent testing: fake GitHub commands and BB SDK harness; review failure recovery, ownership, authentication, cancellation, command arguments and secrets handling.
4. Integration: review interfaces and lifecycle, fix integration defects, typecheck, test, build, install locally and smoke test read-only behavior.

## Validation

- Unit tests: parsing, hostile names, shell quoting, missing CLI/auth scope, failed commands, timeout and abort handling.
- Lifecycle tests: checkpoint before bootstrap, stable keys, duplicate connect, SDK-coordinated stop/resume, safe removal, recoverable failed bootstrap.
- Wire and UI checks: invalid RPC input refused, loading/empty/auth/error states, pending actions and stop confirmation.
- Build checks: exact SDK types, manifest metadata, frontend/backend bundles and public SDK boundaries.
- Local smoke: load plugin in BB; run help and inventory without changing cloud resources.
- Live cloud validation: when account scope and a target Codespace are available, enroll, verify online, attach checkout, then explicitly test stop/resume. Report these as unverified until actually exercised.

## Limits

This integration cannot remove GitHub idle/session limits. BB's main server must remain reachable. Agent CLI installation/login and repository dependencies are separate setup steps. Codespace startup reconnect automation must preserve credentials and machine identity; no secret is persisted in public machine inputs or resources.

## Outcome

All implementation workstreams are complete. The plugin now covers enrollment recovery, disconnected-daemon preflight, cold resume, deduplicated reconnects, native and SSH terminal launching, creation journaling, and defensive UI/RPC behavior. All 94 unit and integration tests pass with 100% line, branch, and function coverage; TypeScript, Qlty lint and smells, and frontend/backend builds pass. Live stop/reconnect validation against an existing blank Codespace is recorded in docs/VALIDATION.md.
