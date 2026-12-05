---
name: codespaces
description: Sign in to GitHub, sign out, create or list Codespaces, connect one as a BB machine, change its machine type, and start, stop, or delete it through the Codespaces plugin.
---

# Codespaces for BB

This plugin manages GitHub Codespaces using `gh` on the BB server. It adds a
Codespaces sidebar page, in-plugin sign-in and creation, machine resizing,
deletion, and a machine provider.

## Sign in and sign out

The plugin owns the GitHub CLI session on the BB server: sign in through the
device flow, sign out with `gh auth logout`, and create or connect Codespaces.
Sign out returns the plugin to its signed-out state; the inventory refreshes and
prompts for sign-in again. The GitHub CLI session is shared by everything on the
BB server, so signing out (or switching accounts) affects every `gh` user of that
machine, not just this plugin. Confirm with the user before signing out.

## Inspect before changing

```sh
bb codespaces list --json
```

Use the exact stable Codespace `name` from the inventory, not the display name.
The inventory includes state and the linked BB host ID. Listing does not start
compute. If access is missing, explain the returned setup message. The user
can choose Sign in to GitHub in the plugin and approve the displayed device
code on GitHub. Terminal recovery is `gh auth refresh -h github.com -s codespace`
on the BB server. Do not print GitHub tokens or enrollment credentials.

## Sign in and create through the GUI

The Codespaces sidebar page has Sign in to GitHub, sign out, and, after authorization,
New Codespace controls. Device authorization must be approved by the user on
GitHub. Never request their password or copy the one-time device code to chat,
logs, or files.

To sign out, choose **Sign out** (or run `bb codespaces auth logout`). The plugin
runs `gh auth logout` on the BB server and returns to the signed-out state; the
inventory refreshes and prompts for sign-in again.

Creation lets the user select recent repositories or enter owner/repo, then
select an available machine type supplied by GitHub. Optional inputs are a
branch/ref, display name, and idle timeout. Creating starts billable compute
and storage usage and requires user intent to provision that environment.

If a create request fails or its result is uncertain, the form's Retry creation
retains the request ID and settings. Do not issue a different request merely to
retry. Before starting a new request, inspect inventory for the prior result.
After a page reload the form's retry state is gone, so inspect inventory first.

## Connect

When asked to use a particular Codespace as a remote BB machine:

```sh
bb codespaces connect <codespace-name> --json
bb machine show <returned-host-id> --json
```

Connection can start a stopped Codespace and consume its compute allowance.
The connect response acknowledges provisioning; inspect the machine before
claiming it is online. BB must be reachable from the Codespace through BB
Connect or a configured direct URL. Remote SSH, Node.js, npm, and curl are
required for daemon enrollment.

Once online, attach the existing `/workspaces/...` checkout to the intended BB
project, or use BB's normal source cloning. Install/sign in to the desired
agent CLIs and prepare project dependencies separately. Do not claim enrollment
alone made the repository agent-ready.

## Start and stop

```sh
bb codespaces start <codespace-name> --json
bb codespaces stop <codespace-name> --json
```

Start reconnects a linked BB daemon; it does not automatically resume interrupted
agent turns. Stop interrupts agents, builds, terminals, and servers. Invoke it
only when the user's request authorizes stopping that Codespace. Linked-machine
stops go through BB's suspension lifecycle; unlinked stops go directly to GitHub.

Removing a BB machine detaches it without deleting or stopping the GitHub
Codespace. Normal BB-managed environment cleanup can still remove its managed
worktrees. Never translate a request to disconnect BB into a GitHub deletion.

## Machine type

```sh
bb codespaces machine <codespace-name> --json
bb codespaces machine <codespace-name> <machine-type> --json
```

Without a type, lists the machine types the Codespace can use. With a type, it
changes the Codespace's hardware; the change applies the next time the
Codespace starts, so a running Codespace keeps its current machine until it is
stopped and started again. Files are preserved. Larger machines consume compute
allowance faster, so change it only when the user asks.

## Delete

```sh
bb codespaces delete <codespace-name> --json
```

Delete permanently removes the Codespace and its unpushed files from GitHub; it
cannot be undone. Invoke it only when the user explicitly asks to delete that
Codespace. A linked BB machine is detached first. Deletion is refused while BB
machine setup is still pending.

## Constraints

- GitHub's account permissions, compute allowance, idle timeout, session limit,
  and retention policy apply. This plugin does not send keepalives or bypass them.
- A stopped Codespace preserves saved files but terminates running processes.
- The main BB server must stay awake and reachable for remote work.
- For container startup reconnection, follow BB's own existing-machine startup
  guidance and use the actual server URL and host ID. Never commit a one-time
  enrollment command or token.
- CLI failures and accepted lifecycle requests need verification; report actual
  state, not assumptions.
