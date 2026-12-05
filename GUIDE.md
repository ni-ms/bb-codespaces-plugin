# Codespaces for BB: guide

Full usage, troubleshooting, and development notes. For a quick start, see [README.md](README.md); for internals, see [ARCHITECTURE.md](ARCHITECTURE.md).

## What it does

- Signs in to GitHub through a device authorization flow started in the plugin.
- Signs out of the GitHub CLI session on the BB server through the plugin.
- Lists the authenticated GitHub account's Codespaces, repositories, machine types, and states.
- Creates a Codespace from a selected repository, machine type, optional branch, and idle timeout.
- Starts, stops, resizes (changes machine type), and deletes existing Codespaces.
- Connects a Codespace to BB, installing BB's remote daemon over GitHub's SSH transport.
- Reuses the registered machine for subsequent starts instead of enrolling duplicates.
- Opens a native BB remote shell for a connected machine, or a GitHub SSH terminal for an unlinked or disconnected Codespace.
- Sends linked-machine stop requests through BB so it can coordinate running work before stopping compute.
- Preserves the GitHub Codespace when its BB machine connection is removed (whereas explicit Delete detaches any linked BB machine and permanently deletes the Codespace from GitHub). Normal cleanup of BB-managed environments can still remove their managed worktrees.

This release does not install your project toolchain, authenticate agent CLIs, or bypass GitHub runtime limits. Starting or connecting a stopped Codespace consumes your Codespaces compute allowance, and larger machine types consume compute allowance faster.

## Requirements

- BB 0.50 or later with Plugin SDK 0.6.157 or later.
- GitHub CLI (`gh`) on the **BB server machine**, recent enough to support `gh auth login --clipboard` (check with `gh auth login --help`). Older releases reject that flag and in-plugin sign-in fails; update `gh` or sign in from the terminal instead. The plugin starts GitHub sign-in if needed.
- A GitHub account permitted to use Codespaces and access the selected repository.
- BB Connect or a direct BB server URL reachable from the Codespace.
- A Codespace dev container with an SSH server and Node.js, npm, and curl available. The standard GitHub dev container commonly supplies these; custom images may need to add them.

The plugin uses the active GitHub CLI account on the server. It does not collect passwords or expose GitHub tokens in the browser. Signing in can change the server's active GitHub account; choose the intended account when authorizing on GitHub.

## Install from source

From a clone of this repository:

```sh
npm ci --include=dev
npm run typecheck
npm test
npm run build
bb plugin install .
```

Open **Codespaces** in the BB sidebar.

## Sign in from the plugin

1. Choose **Sign in to GitHub**. If you are already signed in, **Reauthorize / switch account** starts a fresh authorization flow.
2. The plugin displays a one-time device code and an **Authorize on GitHub** link. Open the link, choose the intended account, enter the displayed code, and approve access on GitHub.
3. Keep the plugin page open while it checks approval. After sign-in succeeds, the Codespaces inventory refreshes automatically. **Cancel sign-in** stops the pending flow.

The approval happens on GitHub, never in a plugin password form. The device code is displayed only while authorization is pending. GitHub CLI must be installed on the server; if it is missing, install it there and retry.

**Sign out** runs `gh auth logout --hostname github.com` on the BB server through the plugin and returns the plugin to its sign-in state; the Codespaces inventory refreshes and prompts for sign-in again.

> **Sign-out is server-wide.** The plugin shares the BB server user's GitHub CLI session; it does not keep a separate login. Signing out logs that account out of `gh` for everything on the server, including your own terminal sessions if BB runs on your workstation. Likewise, signing in or switching accounts changes the active `gh` account for every tool on that machine.

For terminal-based recovery, run this on the BB server:

```sh
gh auth login
gh auth refresh -h github.com -s codespace
```

For an existing login, only the second command may be necessary. An environment-provided GitHub token may need its permissions updated at its source instead.

## Create a Codespace in BB

1. Choose **New Codespace**.
2. Select a repository from the account's recent repositories. If it is absent, choose **Enter another repository…** and provide `owner/repository`.
3. Select a machine type from GitHub's available machines for that repository. The plugin does not guess a hardware identifier.
4. Optionally choose a branch/ref, display name, and idle timeout of 5–240 minutes. Leaving the branch blank uses the repository default. Organization policies may impose stricter settings.
5. Review the compute and storage notice, then choose **Create Codespace**.
6. The result shows the new environment and a **Connect created Codespace to BB** action. Allow GitHub to finish provisioning before using it.

Creation starts GitHub compute and storage usage. Included allowances and any account budget apply; overages can incur charges.

If creation fails or its result is uncertain, **Retry creation** sends the same request ID and settings. The form keeps that request when closed and reopened within the page. To change the requested settings, choose **Start a different request**; first check whether GitHub already created the previous Codespace. A page reload loses the browser's retry form state, so check the inventory before issuing a new request.

## Connect and use a Codespace

1. Open **Codespaces**, find the desired environment, and choose **Connect to BB**. A stopped Codespace will start as part of connection.
2. Follow provisioning under **Settings → Machines**. The plugin's response means setup was requested; wait for the machine to report online before running agents. Refresh the Codespaces page to update its link.
3. In your BB project's settings, add the existing `/workspaces/<repository>` folder as a checkout on that machine. Alternatively, let BB clone your project's remote into a separate checkout.
4. Install supported agent CLIs through BB's machine/update controls, then sign in to the agents you plan to use on the Codespace. Agent authentication is separate from GitHub CLI authentication.
5. Start a BB thread using the new machine and the appropriate project checkout or worktree.

You can also add the machine through **Settings → Machines → Add a machine**, choosing **GitHub Codespaces** and selecting an existing, unlinked Codespace.

Choose **Terminal** on a Codespace card to open BB's terminal panel. Connected machines use their BB remote shell directly. For other running or stopped Codespaces, the plugin starts stopped compute, waits until it is available, and opens `gh codespace ssh` on the primary BB host. The fallback requires GitHub CLI and the correct active account on that host.

The main BB server must remain awake and reachable while remote agents work. Moving compute into Codespaces does not move BB's database, plugin management, or server onto it.

## Move a project onto a Codespace

Connecting a machine does not copy a project. Push the repository to GitHub, clone it into the Codespace, then attach that checkout as another source for the existing BB project:

```sh
bb project source add <project-id> --machine <host-id> --path /workspaces/<repository>
```

Alternatively, `bb project source add <project-id> --machine <host-id> --clone` clones the configured Git remote directly onto the Codespace. For a new BB project, use `bb project create --name <project-name> --root /workspaces/<repository> --machine <host-id>`. Existing local checkouts remain intact; uncommitted files are not transferred automatically.

## Start, stop, and reconnect

**Start** starts compute and, for a linked machine, reconnects its existing BB daemon. It does not automatically resume interrupted agent turns. Refresh the list to see the latest GitHub state and check **Settings → Machines** for connection status.

**Stop…** asks for confirmation because it interrupts running processes. For linked machines BB coordinates suspension before the vendor stop. Saved files remain in the Codespace; a build or agent process does not survive the stop.

For unlinked Codespaces, Stop requests GitHub's stop operation directly. BB cannot coordinate processes belonging to other tools in an unlinked Codespace.

Codespaces can stop independently because of GitHub's idle policy or maximum session duration. The plugin does not send keepalives or automatically restart stopped compute. GitHub currently limits a running session to 12 hours; restarting the same Codespace preserves saved files. See [GitHub's lifecycle documentation](https://docs.github.com/en/codespaces/about-codespaces/understanding-the-codespace-lifecycle).

A container restart can stop BB's daemon without starting it again. If you want it to reconnect whenever the dev container starts, add the existing-machine **start command supplied by your BB setup** to the dev container's `postStartCommand`. Use your actual BB server URL and machine ID; do not put a one-time enrollment token in tracked files. See [BB's Codespaces startup guidance](https://getbb.app/guides/remote-dev-servers).

Removing the BB machine detaches it and revokes its BB access; it does not delete or stop the GitHub Codespace. Remove the remote daemon's installation separately if it is no longer needed.

**Machine…** loads the machine types GitHub allows for that Codespace and lets you request a resize. Files are preserved, and the new machine type applies the next time the Codespace starts; larger machines consume compute allowance faster.

**Delete…** asks for confirmation, detaches any linked BB machine first, and permanently removes the Codespace and its files from GitHub. This cannot be undone.

## Command line

Run commands from a terminal connected to the same BB server:

```sh
bb codespaces list
bb codespaces list --json
bb codespaces auth logout
bb codespaces auth logout --json
bb codespaces connect <codespace-name>
bb codespaces start <codespace-name>
bb codespaces reconnect <codespace-name>
bb codespaces stop <codespace-name>
bb codespaces delete <codespace-name>
bb codespaces machine <codespace-name> [<machine-type>]
```

The mutating commands also accept `--json`. Use the Codespace's stable `name` from `list`, rather than its editable display name. A connect response contains a BB host ID; follow that machine's provisioning with `bb machine show <host-id>`. `machine` without a type lists the machine types available for that Codespace; with a type it schedules the hardware change for the next time the Codespace starts.

Stop and delete are mutating commands that can interrupt or permanently remove work. The CLI does not provide the sidebar's confirmation step; invoke them only when intended.

Sign out runs `gh auth logout --hostname github.com` on the BB server and returns the CLI and sidebar to their signed-out state; the Codespaces inventory refreshes and prompts for sign-in again. This signs the server's GitHub CLI out for every tool on that machine, not only for this plugin.

## Troubleshooting

**No GitHub CLI:** install `gh` on the BB server machine, make it available on its PATH, and refresh. Installing it only inside the Codespace does not give the plugin server access to it.

**Missing `codespace` scope or HTTP 403:** run `gh auth refresh -h github.com -s codespace` on the BB server. Organization policies and account permissions can still restrict access.

**Wrong or empty list:** check `gh auth status` and the active GitHub account on the server. Refresh after changing accounts. Use **New Codespace** after signing in to create a new environment inside BB.

**Sign-in fails immediately:** your `gh` may be too old to accept `--clipboard`. Update GitHub CLI on the BB server, or sign in from its terminal with the commands above.

**Sign-out fails with several GitHub accounts:** GitHub CLI may refuse to choose which github.com account to sign out without a prompt. Run `gh auth logout --hostname github.com --user <login>` on the BB server.

**"did not become available within the 10-minute startup limit":** the plugin waits up to 10 minutes for a Codespace to reach `Available`, including cold starts and newly created Codespaces that are `Queued` or `Provisioning`. A Codespace that is still `ShuttingDown` is started once it has finished stopping. If the limit is reached, check the Codespace in GitHub (it may be `Failed` or `Archived`), then choose **Connect**, **Start**, or **Reconnect** again.

**SSH setup fails:** verify `gh codespace ssh -c <name>` works from the BB server. Custom dev containers may need an SSH server; GitHub documents an [sshd dev-container feature](https://cli.github.com/manual/gh_codespace_ssh). Check that Node.js, npm, and curl are available remotely.

**BB setup cannot connect back:** configure BB Connect or a reachable direct server URL. A loopback URL such as `127.0.0.1` on the Mac cannot be used by the Codespace to reach that Mac's BB server.

**Machine is online but agents cannot run:** check provider CLI installation, agent sign-in, project checkout, dependencies, and environment variables. Daemon enrollment alone does not prepare your application.

## Development and verification

```sh
npm ci --include=dev
npm run check
```

`npm run check` enforces TypeScript, unit and integration tests, 100% line/branch/function coverage, Qlty lint and smells, and frontend/backend bundles. Install the [Qlty CLI](https://qlty.sh/) to run the Qlty step. Qlty does not publish an official npm package; GitHub Actions uses the official Qlty install action. `npm run coverage` and `npm run qlty` can also be run separately.

The test suite uses mocked commands and SDK behavior; it should not sign in to GitHub, create, start, stop, or enroll real cloud resources. After installation, `bb plugin dev` rebuilds and reloads changes for local development.

For a live smoke test, first read the inventory and verify authentication. Test sign-in with the intended account; approve the device code only on GitHub. A live creation test must explicitly select a repository and machine, since it provisions billable resources. Use an explicitly selected disposable or otherwise safe existing Codespace for connection and stop/resume checks, since those operations consume quota and interrupt work. Verify the resulting machine in BB, run a harmless remote command, stop it through the plugin, start it again, and confirm the same BB host ID is used. Removing the BB machine should leave the Codespace listed on GitHub.

No live cloud verification is implied by a passing unit suite or bundle build. Record the environment, commands, and actual outcomes when performing a live test.

## GitHub Actions and releases

[CI](.github/workflows/ci.yml) runs all quality gates on pull requests, `main`, and manual dispatches. To deploy a GitHub Release, update `package.json` to the intended version, push that change, then push a matching `v*.*.*` tag. The [release workflow](.github/workflows/release.yml) verifies the version, reruns every gate, packages the plugin, and publishes the package and `dist/` assets using `GITHUB_TOKEN`. See [ARCHITECTURE.md](ARCHITECTURE.md#quality-and-release-automation) for the release layout and extension guidelines.

[Code insights](.github/workflows/code-insights.yml) posts a maintainability report on every pull request (one comment, updated on each push) and as a comment on every commit to `main`. Built from Qlty, it shows the share of code in each unit-size and unit-complexity risk band (SIG model thresholds), functions the change made larger or more complex, the most complex functions, and new lint issues and code smells. Lint and smell findings also appear as inline code-scanning annotations. Run it locally with `npm run insights`; it compares the current commit with its parent (requires git, the Qlty CLI, and Node.js 22.18 or later).

[SonarQube Cloud](https://sonarcloud.io/project/overview?id=ni-ms_bb-codespaces-plugin) analyses every pull request and every push to `main` through the [SonarQube workflow](.github/workflows/sonarqube.yml), using the settings in `sonar-project.properties` and the coverage report that `npm run coverage` writes to `coverage/lcov.info`. It grades maintainability, reliability, and security from A to E, checks a quality gate on new code, and reports back on pull requests. It needs the `SONAR_TOKEN` repository secret, and Automatic Analysis turned off in SonarQube Cloud.
