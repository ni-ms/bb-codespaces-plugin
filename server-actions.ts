import { randomUUID } from "node:crypto";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { CodespacesError, validateCodespaceName, type CodespacesClient } from "./codespaces";
import { MACHINE_PROVIDER_ID, type Inventory } from "./contract";
import {
  ensureCodespaceRunning,
  findCodespace,
  hasUncheckpointedCreatingHost,
  listLinkedMachines,
  type ExclusiveLock,
  type LinkedMachine,
  type createClaimStore,
} from "./server-support";

export interface PluginActionDeps {
  bb: BbPluginApi;
  client: CodespacesClient;
  exclusive: ExclusiveLock;
  claims: ReturnType<typeof createClaimStore>;
  signal: AbortSignal;
  changed: () => void;
  graceMs: number;
  pollIntervalMs: number;
  readyTimeoutMs: number;
  pendingReconnects: Map<string, Promise<void>>;
}

function waitForGraceOrSettled(work: Promise<void>, graceMs: number): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<void>(resolve => {
    timer = setTimeout(resolve, graceMs);
    timer.unref();
  });
  return Promise.race([work, timeout]).finally(() => {
    if (timer) {
      clearTimeout(timer);
    }
  });
}

export async function readInventory(bb: BbPluginApi, client: CodespacesClient, signal: AbortSignal): Promise<Inventory> {
  try {
    const [codespaces, linked] = await Promise.all([client.list(signal), listLinkedMachines(bb)]);
    return {
      ready: true,
      message: null,
      codespaces: codespaces.map(item => {
        const match = linked.find(pair => pair.resource.name === item.name)?.host;
        return {
          ...item,
          hostId: match?.id ?? null,
          hostStatus: match?.status ?? null,
          hostPhase: match?.lifecycle.phase ?? null,
        };
      }),
    };
  } catch (error) {
    return {
      ready: false,
      codespaces: [],
      message: error instanceof CodespacesError ? error.message : "Could not load Codespaces or BB machine status. Check the server connection and retry.",
    };
  }
}

async function resolveLiveClaim(deps: PluginActionDeps, name: string): Promise<boolean> {
  const existing = await deps.claims.getClaim(name);
  if (!existing) {
    return false;
  }
  if ((await hasUncheckpointedCreatingHost(deps.bb)) === false) {
    await deps.claims.releaseClaim(name, existing.key);
    return false;
  }
  return true;
}

async function findLinkedMachine(deps: PluginActionDeps, name: string): Promise<LinkedMachine | undefined> {
  try {
    return (await listLinkedMachines(deps.bb)).find(pair => pair.resource.name === name);
  } catch (error) {
    if (await deps.claims.getClaim(name)) {
      throw new CodespacesError("BB machine setup is pending, but BB machine status is unavailable. Retry after the server connection recovers.");
    }
    throw error;
  }
}

async function launchReconnect(deps: PluginActionDeps, name: string, linked: LinkedMachine): Promise<void> {
  const existing = deps.pendingReconnects.get(name);
  if (existing) {
    await waitForGraceOrSettled(existing, deps.graceMs);
    return;
  }
  const activeWork = (async () => {
    try {
      await ensureCodespaceRunning(deps.client, name, deps.signal, deps.pollIntervalMs, deps.readyTimeoutMs);
      await deps.bb.experimental_machines.bootstrap({
        key: linked.resource.key,
        executor: deps.client.executor(name),
        signal: deps.signal,
        report: { step() {}, log() {} },
      });
    } finally {
      deps.pendingReconnects.delete(name);
      deps.changed();
    }
  })();
  deps.pendingReconnects.set(name, activeWork);
  activeWork.catch(() => {});
  await waitForGraceOrSettled(activeWork, deps.graceMs);
}

export async function connectCodespace(deps: PluginActionDeps, name: string) {
  validateCodespaceName(name);
  return deps.exclusive(name, async () => {
    await findCodespace(deps.client, name, deps.signal);
    const linked = await findLinkedMachine(deps, name);
    if (linked?.host.lifecycle.phase === "removing") {
      throw new CodespacesError("This Codespace's previous BB machine is still being removed. Finish or force-remove it in Settings → Machines before reconnecting.");
    }
    if (linked) {
      return { hostId: linked.host.id };
    }
    const key = (await deps.claims.getClaim(name))?.key ?? `codespaces-${randomUUID()}`;
    await deps.claims.claim(name, key);
    try {
      const host = await deps.bb.sdk.hosts.experimental_create({
        machineProviderId: MACHINE_PROVIDER_ID,
        inputs: { name },
        key,
        wait: false,
      });
      deps.changed();
      return { hostId: host.id };
    } catch (error) {
      if ((await hasUncheckpointedCreatingHost(deps.bb)) === false) {
        await deps.claims.releaseClaim(name, key);
      }
      throw error;
    }
  });
}

async function startUnlinkedCodespace(deps: PluginActionDeps, name: string): Promise<void> {
  if (await resolveLiveClaim(deps, name)) {
    throw new CodespacesError("BB machine setup is pending. Wait for setup to complete, or remove the pending machine in Settings → Machines before retrying.");
  }
  await ensureCodespaceRunning(deps.client, name, deps.signal, deps.pollIntervalMs, deps.readyTimeoutMs);
}

async function syncLinkedWake(deps: PluginActionDeps, name: string, linked: LinkedMachine): Promise<void> {
  const { phase } = linked.host.lifecycle;
  if (phase === "suspended") {
    await deps.bb.sdk.hosts.experimental_resume({ hostId: linked.host.id });
    return;
  }
  if (phase === "active") {
    if (linked.host.status === "disconnected") {
      await launchReconnect(deps, name, linked);
    }
    return;
  }
  throw new CodespacesError("The BB machine is already changing state. Wait for setup or its current operation to finish in Settings → Machines.");
}

export async function startCodespace(deps: PluginActionDeps, name: string) {
  validateCodespaceName(name);
  return deps.exclusive(name, async () => {
    const linked = await findLinkedMachine(deps, name);
    if (!linked) {
      await startUnlinkedCodespace(deps, name);
    } else {
      await syncLinkedWake(deps, name, linked);
    }
    deps.changed();
    return { accepted: true };
  });
}

export async function reconnectCodespace(deps: PluginActionDeps, name: string) {
  validateCodespaceName(name);
  return deps.exclusive(name, async () => {
    const linked = await findLinkedMachine(deps, name);
    if (!linked) {
      throw new CodespacesError("This Codespace is not connected to BB yet. Choose Connect to BB first.");
    }
    await syncLinkedWake(deps, name, linked);
    deps.changed();
    return { accepted: true };
  });
}

export async function stopCodespace(deps: PluginActionDeps, name: string) {
  validateCodespaceName(name);
  return deps.exclusive(name, async () => {
    const linked = await findLinkedMachine(deps, name);
    if (linked) {
      if (linked.host.lifecycle.phase !== "suspended") {
        await deps.bb.sdk.hosts.experimental_suspend({ hostId: linked.host.id });
      }
    } else {
      if (await resolveLiveClaim(deps, name)) {
        throw new CodespacesError("BB machine setup is pending. Wait for setup to complete, or remove the pending machine in Settings → Machines before retrying.");
      }
      const item = await findCodespace(deps.client, name, deps.signal);
      if (item.state !== "Shutdown") {
        await deps.client.stop(name, deps.signal);
      }
    }
    deps.changed();
    return { accepted: true };
  });
}

export async function deleteCodespace(deps: PluginActionDeps, name: string) {
  validateCodespaceName(name);
  const linked = await deps.exclusive(name, async () => {
    const machine = await findLinkedMachine(deps, name);
    if (!machine && (await resolveLiveClaim(deps, name))) {
      throw new CodespacesError("BB machine setup is pending. Wait for setup to complete, or remove the pending machine in Settings → Machines before retrying.");
    }
    await findCodespace(deps.client, name, deps.signal);
    return machine;
  });
  // Detach outside the lock: host removal can call back into this plugin's provider, which takes the same lock.
  if (linked) {
    await deps.bb.sdk.hosts.delete({ hostId: linked.host.id });
  }
  return deps.exclusive(name, async () => {
    await deps.client.delete(name, deps.signal);
    deps.changed();
    return { accepted: true };
  });
}
