# Codespaces for BB

Create GitHub Codespaces or connect existing ones as remote BB machines, with start, stop, machine-type, delete, and terminal controls from the BB sidebar or the `bb codespaces` command.

## Quick install

```sh
bb plugin install https://github.com/ni-ms/bb-codespaces-plugin
```

Then:

1. Make sure [GitHub CLI](https://cli.github.com/) (`gh`) is installed on the machine running your BB server.
2. Open **Codespaces** in the BB sidebar and choose **Sign in to GitHub**.
3. Pick a Codespace (or choose **New Codespace**) and choose **Connect to BB**.

## Requirements

- BB 0.50 or later.
- A recent GitHub CLI on the BB server (one that supports `gh auth login --clipboard`).
- A GitHub account with Codespaces access.
- A BB server the Codespace can reach (BB Connect or a direct URL).
- A Codespace dev container with SSH, Node.js 22.19+, npm, and curl.

> Signing in or out changes the BB server's shared `gh` login, not just this plugin's.

## Command line

```sh
bb codespaces list [--json]
bb codespaces connect|start|reconnect|stop|delete <codespace-name> [--json]
bb codespaces machine <codespace-name> [<machine-type>] [--json]
bb codespaces auth logout [--json]
```

## Learn more

- [GUIDE.md](GUIDE.md): full usage, troubleshooting, and development
- [ARCHITECTURE.md](ARCHITECTURE.md): module map and lifecycle flows

## License

[MIT](LICENSE)
