# Codespaces

Create GitHub Codespaces and connect them to BB as remote machines. Sign in through GitHub's device authorization page, choose a repository and available machine type, then connect the resulting environment without copying private enrollment credentials through chat.

Browse Codespaces in the sidebar, start or stop compute, change a Codespace's machine type, delete Codespaces, inspect the linked BB machine, and open a native BB shell or GitHub SSH terminal. Linked machines participate in BB's machine lifecycle; stopping uses BB's coordination, and removing the BB connection preserves the GitHub Codespace.

Requires a recent GitHub CLI on your BB server (one that supports `gh auth login --clipboard`), a reachable BB server, and SSH plus Node.js/npm/curl inside the Codespace. Agent CLI installation, sign-in, and project dependencies remain separate setup steps. GitHub compute billing, idle timeouts, retention, and session limits continue to apply.

The plugin owns the GitHub CLI session on the BB server: it signs in through a device flow, signs out through the plugin, creates Codespaces, and connects them. Sign out returns the plugin to its signed-out state; the inventory refreshes and prompts for sign-in again. Because the session is the server's shared GitHub CLI login, signing in, switching accounts, or signing out also affects other `gh` use on that machine.

The plugin does not keep Codespaces awake or automatically resume interrupted agent work. Creation is an explicit action with a compute/storage notice and request IDs for safe retries; stopping and deleting require confirmation.
