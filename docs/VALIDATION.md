# Validation record

Validated locally on BB 0.50.1 / Plugin SDK 0.6.157 with Node 24.

## Automated checks

Final automated result: **94 tests passed**, TypeScript passed, **100% line, branch, and function coverage**, Qlty lint and smells reported no issues, and frontend/backend bundles built successfully.

Run `npm run check` for all automated gates. Tests inject GitHub command results and BB SDK behavior. They do not mutate real Codespaces. `npm run coverage` enforces the 100% thresholds, and `npm run qlty` runs Qlty lint and smells across the repository.

The tests cover:

- RPC input boundaries, malicious names, and public SDK imports.
- Inventory parsing, pagination, GitHub authorization and missing CLI failures.
- GitHub sign-in and sign-out RPC delegation, device flow, cancel, and fixed diagnostics.
- SSH argument quoting, private enrollment stdin, redacted diagnostics, cancellation, timeout, and bounded output.
- Bootstrap setup-command timeout floor (10 minutes) so daemon install scripts are not killed at the short host default.
- Machine enrollment checkpoints, repeat and concurrent connections, stop/resume coordination, and preservation on removal.
- Sidebar setup/empty/error states, stop confirmation, connection acknowledgment, machine input validation, and native/SSH terminal launching.
- Cold resume from Shutdown, readiness polling, disconnected-daemon preflight, reconnect deduplication, and failure recovery.

## Live local smoke test

- `bb plugin types --check` matches the installed SDK.
- `bb plugin install . --yes` loads plugin `codespaces` from this repository.
- `bb codespaces --help` exposes list/connect/start/reconnect/stop.
- `bb machine providers --json` includes GitHub Codespaces with required name input and suspend support.
- `bb codespaces list --json` and `bb plugin rpc call codespaces list --json` return a ready inventory with the current GitHub CLI login.
- Opened the installed sidebar in BB, inspected its setup message and layout, and saved [a screenshot](screenshots/auth-setup.jpg).

## Live cloud validation

Validated on December 2, 2026 against the existing blank Codespace `friendly-doodle-qvqr7prwjrw9246p6` (`github/codespaces-blank`), linked to BB host `host_hvs3vbfwub`.

- `bb plugin reload codespaces` loaded `codespaces@0.1.0` successfully.
- The initial state was GitHub `Shutdown` with the BB host active but disconnected.
- `bb codespaces reconnect friendly-doodle-qvqr7prwjrw9246p6 --json` returned `{"accepted":true}`.
- The same host then reported `status: "connected"` and `lifecycle.phase: "active"`; inventory reported GitHub `Available` with `hostStatus: "connected"`.
- For the active-disconnect case, only the identity-verified BB daemon was stopped while GitHub remained `Available`. BB reported the host `active` and `disconnected`.
- `bb codespaces reconnect friendly-doodle-qvqr7prwjrw9246p6 --json` again returned `{"accepted":true}`, and the same host returned to `active`/`connected`.
- `bb codespaces stop friendly-doodle-qvqr7prwjrw9246p6 --json` returned `{"accepted":true}`. BB reported the same host suspended and disconnected; final inventory confirmed GitHub `Shutdown`.

No Codespace was created or deleted during this validation. The existing blank Codespace was stopped after the reconnect checks to avoid leaving compute running.

## Packaging and workflow validation

- `npm pack --dry-run` produced a 12-file package containing the built BB bundles, manifest, agent skill, and architecture/usage documentation.
- Qlty `actionlint` validated both GitHub Actions workflows with no issues.
- CI runs all quality gates and dependency auditing; tag releases additionally verify package/tag parity before creating a GitHub Release.
