import { type BbPluginApi, experimental_PluginRpcRefusal } from "@get-bb/plugin-sdk";
import { createAuthManager } from "./auth";
import { createCliHandler } from "./cli";
import { CodespacesError, createCodespacesClient, runGh, type CodespacesClient } from "./codespaces";
import { rpcContract } from "./contract";
import { registerCodespacesMachineProvider } from "./provider";
import { changeCodespaceMachine, listCodespaceMachines } from "./server-machine-actions";
import {
  connectCodespace,
  deleteCodespace,
  readInventory,
  reconnectCodespace,
  startCodespace,
  stopCodespace,
  type PluginActionDeps,
} from "./server-actions";
import { DEFAULT_READY_TIMEOUT_MS, createClaimStore, createCreationHandler, createLockMap } from "./server-support";

export interface PluginTestOptions {
  reconnectGraceMs?: number;
  pollIntervalMs?: number;
  readyTimeoutMs?: number;
}

const RECONNECT_SETTLE_GRACE_MS = 20_000;

async function rpcAction<T>(work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (error) {
    if (error instanceof CodespacesError) {
      throw new experimental_PluginRpcRefusal({ code: "invalid", message: error.message });
    }
    throw new experimental_PluginRpcRefusal({
      code: "conflict",
      message: "BB could not complete this machine operation. Check Settings → Machines for setup requirements and lifecycle progress.",
    });
  }
}

export async function createPlugin(
  bb: BbPluginApi,
  injectedClient?: CodespacesClient,
  injectedAuth?: ReturnType<typeof createAuthManager>,
  testOptions: PluginTestOptions = {},
) {
  const lifetime = new AbortController();
  const client = injectedClient ?? createCodespacesClient((argv, options = {}) => runGh(argv, {
    ...options,
    signal: options.signal,
  }));
  const changed = () => bb.realtime.publish("codespaces-changed", {});
  const auth = injectedAuth ?? createAuthManager({ onChange: changed, signal: lifetime.signal });
  bb.onDispose(() => {
    lifetime.abort();
    auth.dispose();
  });

  const deps: PluginActionDeps = {
    bb,
    client,
    exclusive: createLockMap(),
    claims: createClaimStore(bb.storage.kv),
    signal: lifetime.signal,
    changed,
    graceMs: testOptions.reconnectGraceMs ?? RECONNECT_SETTLE_GRACE_MS,
    pollIntervalMs: testOptions.pollIntervalMs ?? 2000,
    readyTimeoutMs: testOptions.readyTimeoutMs ?? DEFAULT_READY_TIMEOUT_MS,
    pendingReconnects: new Map(),
  };

  const inventory = () => readInventory(bb, client, lifetime.signal);
  const createCodespace = createCreationHandler(bb, client, deps.exclusive, lifetime.signal, changed);
  const actionHandlers = {
    connect: (name: string) => connectCodespace(deps, name),
    start: (name: string) => startCodespace(deps, name),
    reconnect: (name: string) => reconnectCodespace(deps, name),
    stop: (name: string) => stopCodespace(deps, name),
    delete: (name: string) => deleteCodespace(deps, name),
  };
  const machineHandlers = {
    list: (name: string) => listCodespaceMachines(deps, name),
    change: (name: string, machine: string) => changeCodespaceMachine(deps, name, machine),
  };

  registerCodespacesMachineProvider(deps);

  bb.rpc.register(rpcContract, {
    auth_begin: () => rpcAction(async () => auth.begin()),
    auth_status: () => auth.status(),
    auth_cancel: () => auth.cancel(),
    auth_logout: () => rpcAction(async () => auth.logout()),
    repositories: () => rpcAction(() => client.repositories(lifetime.signal)),
    machines: ({ repository }) => rpcAction(async () => ({ machines: await client.machines(repository, lifetime.signal) })),
    create: input => rpcAction(() => createCodespace(input)),
    list: inventory,
    connect: ({ name }) => rpcAction(() => actionHandlers.connect(name)),
    start: ({ name }) => rpcAction(() => actionHandlers.start(name)),
    reconnect: ({ name }) => rpcAction(() => actionHandlers.reconnect(name)),
    stop: ({ name }) => rpcAction(() => actionHandlers.stop(name)),
    delete: ({ name }) => rpcAction(() => actionHandlers.delete(name)),
    codespace_machines: ({ name }) => rpcAction(async () => ({ machines: await machineHandlers.list(name) })),
    change_machine: ({ name, machine }) => rpcAction(() => machineHandlers.change(name, machine)),
  });

  bb.cli.register({
    name: "codespaces",
    summary: "List, connect, start, stop, resize, and delete GitHub Codespaces as BB machines",
    commands: [
      { name: "list", summary: "List Codespaces and BB links", usage: "bb codespaces list [--json]" },
      { name: "auth", summary: "Manage GitHub CLI sign-in for Codespaces", usage: "bb codespaces auth logout [--json]" },
      ...(["connect", "start", "reconnect", "stop", "delete"] as const).map(name => ({
        name,
        summary: `${name[0]!.toUpperCase()}${name.slice(1)} a Codespace`,
        usage: `bb codespaces ${name} <name> [--json]`,
      })),
      { name: "machine", summary: "List or change a Codespace's machine type", usage: "bb codespaces machine <name> [<type>] [--json]" },
    ],
    run: createCliHandler(auth, inventory, actionHandlers, machineHandlers),
  });
}

export default createPlugin;
