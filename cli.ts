import type { createAuthManager } from "./auth";
import { CodespacesError } from "./codespaces";
import type { CodespaceMachine, Inventory } from "./contract";

export type CliActions = Record<
  "connect" | "start" | "reconnect" | "stop" | "delete",
  (name: string) => Promise<{ hostId?: string; accepted?: boolean }>
>;

export type CliMachineActions = {
  list: (name: string) => Promise<CodespaceMachine[]>;
  change: (name: string, machine: string) => Promise<{ accepted: boolean }>;
};

export const CLI_USAGE = [
  "Usage:",
  "  bb codespaces list [--json]",
  "  bb codespaces auth logout [--json]",
  "  bb codespaces connect <name> [--json]",
  "  bb codespaces start <name> [--json]",
  "  bb codespaces reconnect <name> [--json]",
  "  bb codespaces stop <name> [--json]",
  "  bb codespaces delete <name> [--json]",
  "  bb codespaces machine <name> [<type>] [--json]",
  "Stop interrupts remote processes. Removing a BB connection preserves the Codespace. Delete permanently removes the Codespace.",
  "Machine lists the types a Codespace can use; with a type it changes the machine, applied the next time the Codespace starts.",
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

function formatMachinesCliOutput(machines: CodespaceMachine[], json: boolean) {
  if (json) {
    return { exitCode: 0, stdout: JSON.stringify({ machines }) };
  }
  const lines = machines.map(item => `${item.name}\t${item.displayName || `${item.cpus} cores, ${Math.round(item.memoryBytes / 1024 ** 3)} GB RAM`}`);
  return { exitCode: 0, stdout: lines.join("\n") || "No machine types are available for this Codespace." };
}

async function dispatchMachineCommand(name: string, machine: string | undefined, json: boolean, machines: CliMachineActions) {
  if (machine === undefined) {
    return formatMachinesCliOutput(await machines.list(name), json);
  }
  return formatActionCliOutput(await machines.change(name, machine), json);
}

type CliHandlers = {
  auth: ReturnType<typeof createAuthManager>;
  inventory: () => Promise<Inventory>;
  actions: CliActions;
  machines: CliMachineActions;
};

async function dispatchCliCommand(args: string[], json: boolean, { auth, inventory, actions, machines }: CliHandlers) {
  if (args[0] === "list" && args.length === 1) {
    return formatListCliOutput(await inventory(), json);
  }
  if (args[0] === "machine" && (args.length === 2 || args.length === 3)) {
    return dispatchMachineCommand(args[1]!, args[2], json, machines);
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
  machines: CliMachineActions,
) {
  return async (argv: string[]) => {
    const json = argv.includes("--json");
    const args = argv.filter(arg => arg !== "--json");
    if (!args.length || args.includes("help") || args.includes("--help")) {
      return { exitCode: 0, stdout: CLI_USAGE };
    }
    try {
      return await dispatchCliCommand(args, json, { auth, inventory, actions, machines });
    } catch (error) {
      const message = error instanceof CodespacesError
        ? error.message
        : "BB could not complete this machine operation. Check Settings → Machines for setup requirements and progress.";
      return { exitCode: 1, ...(json ? { stdout: JSON.stringify({ error: message }) } : { stderr: message }) };
    }
  };
}
