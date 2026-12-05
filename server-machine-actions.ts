import { CodespacesError, validateCodespaceName, validateMachineName } from "./codespaces";
import type { PluginActionDeps } from "./server-actions";
import { findCodespace } from "./server-support";

export async function listCodespaceMachines(deps: PluginActionDeps, name: string) {
  validateCodespaceName(name);
  return deps.client.codespaceMachines(name, deps.signal);
}

export async function changeCodespaceMachine(deps: PluginActionDeps, name: string, machine: string) {
  validateCodespaceName(name);
  validateMachineName(machine);
  return deps.exclusive(name, async () => {
    const item = await findCodespace(deps.client, name, deps.signal);
    if (item.machineName === machine) {
      return { accepted: true };
    }
    const available = await deps.client.codespaceMachines(name, deps.signal);
    if (!available.some(option => option.name === machine)) {
      throw new CodespacesError("That machine type is not available for this Codespace. Reload the machine choices and pick another.");
    }
    await deps.client.changeMachine(name, machine, deps.signal);
    deps.changed();
    return { accepted: true };
  });
}
