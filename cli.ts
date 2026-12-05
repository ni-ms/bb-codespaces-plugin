import type { createAuthManager } from "./auth";
import { CodespacesError } from "./codespaces";
import type { Inventory } from "./contract";

export type CliActions = Record<
  "connect" | "start" | "reconnect" | "stop" | "delete",
  (name: string) => Promise<{ hostId?: string; accepted?: boolean }>
>;

export const CLI_USAGE = [
  "Usage:",
  "  bb codespaces list [--json]",
  "  bb codespaces auth logout [--json]",
  "  bb codespaces connect <name> [--json]",
  "  bb codespaces start <name> [--json]",
  "  bb codespaces reconnect <name> [--json]",
  "  bb codespaces stop <name> [--json]",
  "  bb codespaces delete <name> [--json]",
  "Stop interrupts remote processes. Removing a BB connection preserves the Codespace. Delete permanently removes the Codespace.",
].join("\n");

function formatListCliOutput(result: Inventory, json: boolean) {
  const lines = result.codespaces.map(item => `${item.name}\t${item.state}\t${item.repository}\t${item.hostId ?? "Not connected to BB"}`);
  if (json) {
    return { exitCode: result.ready ? 0 : 1, stdout: JSON.stringify(result) };
  }
  if (!result.ready) {
    return { exitCode: 1, stdout: result.message ?? "Could not list Codespaces." };
  }
  return {
    exitCode: 0,
    stdout: lines.join("\n") || "No Codespaces found. Open Codespaces in the BB sidebar to create one.",
  };
}

function formatActionCliOutput(result: { hostId?: string; accepted?: boolean }, json: boolean) {
  if (json) {
    return { exitCode: 0, stdout: JSON.stringify(result) };
  }
  const stdout = "hostId" in result
    ? `BB machine setup accepted: ${result.hostId}. Follow progress in Settings → Machines.`
    : "Codespace operation accepted. Refresh to check progress.";
  return { exitCode: 0, stdout };
}

async function dispatchCliCommand(
  args: string[],
  json: boolean,
  auth: ReturnType<typeof createAuthManager>,
  inventory: () => Promise<Inventory>,
  actions: CliActions,
) {
  if (args[0] === "list" && args.length === 1) {
    return formatListCliOutput(await inventory(), json);
  }
  if (args.length === 2 && args[0]! in actions) {
    const result = await actions[args[0] as keyof CliActions](args[1]!);
    return formatActionCliOutput(result, json);
  }
  if (args[0] === "auth" && args[1] === "logout" && args.length === 2) {
    const state = await auth.logout();
    return { exitCode: 0, stdout: json ? JSON.stringify(state) : state.message ?? "Signed out of GitHub on the BB server." };
  }
  return { exitCode: 1, stderr: CLI_USAGE };
}

export function createCliHandler(
  auth: ReturnType<typeof createAuthManager>,
  inventory: () => Promise<Inventory>,
  actions: CliActions,
) {
  return async (argv: string[]) => {
    const json = argv.includes("--json");
    const args = argv.filter(arg => arg !== "--json");
    if (!args.length || args.includes("help") || args.includes("--help")) {
      return { exitCode: 0, stdout: CLI_USAGE };
    }
    try {
      return await dispatchCliCommand(args, json, auth, inventory, actions);
    } catch (error) {
      const message = error instanceof CodespacesError
        ? error.message
        : "BB could not complete this machine operation. Check Settings → Machines for setup requirements and progress.";
      return { exitCode: 1, ...(json ? { stdout: JSON.stringify({ error: message }) } : { stderr: message }) };
    }
  };
}
