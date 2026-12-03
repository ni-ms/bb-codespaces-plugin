import type { PluginMachineProviderDeclaration } from "@get-bb/plugin-sdk";
import { z } from "zod";
import { MACHINE_PROVIDER_ID, codespaceNameSchema } from "./contract";
import { CodespacesError, validateCodespaceName } from "./codespaces";
import type { PluginActionDeps } from "./server-actions";
import { ensureCodespaceRunning, findCodespace, listLiveHostIds, resourceSchema } from "./server-support";

const inputsSchema = z.object({ name: codespaceNameSchema }).strict();
type ProviderDeclaration = PluginMachineProviderDeclaration<typeof inputsSchema>;
type CreateContext = Parameters<ProviderDeclaration["create"]>[0];
type ResourceContext = Parameters<NonNullable<ProviderDeclaration["suspend"]>>[0];
type RemoveContext = Parameters<ProviderDeclaration["remove"]>[0];
type CleanupContext = Parameters<ProviderDeclaration["reconcileCleanup"]>[0];

async function providerAvailability(deps: PluginActionDeps) {
  try {
    await deps.client.list(deps.signal);
    return { status: "available" } as const;
  } catch (error) {
    return {
      status: "setup-required" as const,
      message: error instanceof CodespacesError ? error.message : "Check GitHub CLI authentication on the BB server.",
    };
  }
}

function createMachine(deps: PluginActionDeps, { inputs, key, checkpoint, report, signal }: CreateContext) {
  return deps.exclusive(inputs.name, async () => {
    const combined = AbortSignal.any([signal, deps.signal]);
    await findCodespace(deps.client, inputs.name, combined);
    await deps.claims.claim(inputs.name, key);
    const resource = { name: inputs.name, key };
    await checkpoint(resource);
    report.step("Starting Codespace and connecting BB over GitHub SSH");
    await ensureCodespaceRunning(deps.client, inputs.name, combined, deps.pollIntervalMs, deps.readyTimeoutMs);
    await deps.bb.experimental_machines.bootstrap({
      key,
      executor: deps.client.executor(inputs.name, { liveHostIds: await listLiveHostIds(deps.bb) }),
      report,
      signal: combined,
    });
    deps.changed();
    return { status: "created" as const, name: `Codespaces · ${inputs.name}`, resource };
  });
}

function suspendMachine(deps: PluginActionDeps, { resource: raw, checkpoint, report, signal }: ResourceContext) {
  const resource = resourceSchema.parse(raw);
  return deps.exclusive(resource.name, async () => {
    await checkpoint(resource);
    const combined = AbortSignal.any([signal, deps.signal]);
    const item = await findCodespace(deps.client, resource.name, combined);
    if (item.state === "Shutdown") {
      report.step("Codespace is already stopped; saved files are preserved");
    } else {
      report.step("Stopping Codespace; saved files are preserved");
      await deps.client.stop(resource.name, combined);
    }
    deps.changed();
    return { resource };
  });
}

function resumeMachine(deps: PluginActionDeps, { resource: raw, checkpoint, report, signal }: ResourceContext) {
  const resource = resourceSchema.parse(raw);
  return deps.exclusive(resource.name, async () => {
    const combined = AbortSignal.any([signal, deps.signal]);
    await checkpoint(resource);
    report.step("Starting Codespace and reconnecting its existing BB machine");
    await ensureCodespaceRunning(deps.client, resource.name, combined, deps.pollIntervalMs, deps.readyTimeoutMs);
    await deps.bb.experimental_machines.bootstrap({
      key: resource.key,
      executor: deps.client.executor(resource.name),
      report,
      signal: combined,
    });
    deps.changed();
    return { resource };
  });
}

function removeMachine(deps: PluginActionDeps, { resource: raw, report }: RemoveContext) {
  const resource = resourceSchema.parse(raw);
  return deps.exclusive(resource.name, async () => {
    await deps.claims.releaseClaim(resource.name, resource.key);
    report.step("Detached from BB; the GitHub Codespace was preserved");
    deps.changed();
    return { status: "removed" } as const;
  });
}

async function reconcileCleanup(deps: PluginActionDeps, { key }: CleanupContext) {
  const name = await deps.bb.storage.kv.get<unknown>(`key:${key}`);
  if (typeof name === "string") {
    validateCodespaceName(name);
    await deps.exclusive(name, () => deps.claims.releaseClaim(name, key));
  }
  deps.changed();
  return { status: "removed" } as const;
}

export function registerCodespacesMachineProvider(deps: PluginActionDeps): void {
  deps.bb.experimental_machines.register({
    id: MACHINE_PROVIDER_ID,
    displayName: "GitHub Codespaces",
    description: "Connect an existing GitHub Codespace as a persistent BB machine. Uses Codespaces compute while running.",
    icon: "Cloud",
    ephemeral: false,
    inputs: inputsSchema,
    availability: () => providerAvailability(deps),
    create: context => createMachine(deps, context),
    suspend: context => suspendMachine(deps, context),
    resume: context => resumeMachine(deps, context),
    remove: context => removeMachine(deps, context),
    reconcileCleanup: context => reconcileCleanup(deps, context),
  });
}
