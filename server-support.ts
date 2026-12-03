import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";
import { MACHINE_PROVIDER_ID, codespaceNameSchema, codespaceSchema, createInputSchema, type Codespace, type CreateInput } from "./contract";
import { CodespacesError, validateCodespaceName, type CodespacesClient } from "./codespaces";

export const resourceSchema = z.object({
  name: codespaceNameSchema,
  key: z.string().min(1).max(200),
}).strict();

const claimSchema = z.object({ key: z.string().min(1).max(200) }).strict();

const creationJournalSchema = z.object({
  request: createInputSchema,
  status: z.enum(["pending", "success", "uncertain"]),
  result: z.object({
    name: codespaceNameSchema,
    displayName: z.string(),
    repository: z.string(),
    state: z.string(),
    machineName: z.string(),
    url: z.string().url(),
    hostId: z.string().nullable(),
    hostStatus: z.enum(["connected", "disconnected"]).nullable(),
    hostPhase: z.enum(["creating", "active", "suspending", "suspended", "resuming", "removing", "destroyed"]).nullable(),
  }).optional(),
}).strict();

export type LinkedHost = Awaited<ReturnType<BbPluginApi["sdk"]["hosts"]["list"]>>[number];
export type LinkedMachine = { host: LinkedHost; resource: z.infer<typeof resourceSchema> };
export type ExclusiveLock = <T>(name: string, work: () => Promise<T>) => Promise<T>;

export function createLockMap(): ExclusiveLock {
  const locks = new Map<string, Promise<void>>();
  return async <T>(name: string, work: () => Promise<T>): Promise<T> => {
    const previous = locks.get(name) ?? Promise.resolve();
    let release!: () => void;
    const next = new Promise<void>(resolve => {
      release = resolve;
    });
    locks.set(name, next);
    await previous;
    try {
      return await work();
    } finally {
      release();
      if (locks.get(name) === next) {
        locks.delete(name);
      }
    }
  };
}

export function createClaimStore(kv: BbPluginApi["storage"]["kv"]) {
  async function getClaim(name: string) {
    const raw = await kv.get<unknown>(`claim:${name}`);
    if (raw === undefined) {
      return undefined;
    }
    const parsed = claimSchema.safeParse(raw);
    if (!parsed.success) {
      throw new CodespacesError("The saved Codespace link is invalid. Remove its BB machine before reconnecting.");
    }
    return parsed.data;
  }

  return {
    getClaim,
    async claim(name: string, key: string) {
      const current = await getClaim(name);
      if (current && current.key !== key) {
        throw new CodespacesError("This Codespace already has a BB connection or pending setup. Use its existing machine, or remove that BB machine before reconnecting.");
      }
      await kv.set(`key:${key}`, name);
      await kv.set(`claim:${name}`, { key });
    },
    async releaseClaim(name: string, key: string) {
      if ((await getClaim(name))?.key === key) {
        await kv.delete(`claim:${name}`);
      }
      await kv.delete(`key:${key}`);
    },
  };
}

export async function listLiveHostIds(bb: BbPluginApi): Promise<ReadonlySet<string> | null> {
  try {
    const hosts = await bb.sdk.hosts.list({ includeCreating: true });
    return new Set(hosts.filter(host => host.lifecycle.phase !== "destroyed").map(host => host.id));
  } catch {
    return null;
  }
}

export async function listLinkedMachines(bb: BbPluginApi): Promise<LinkedMachine[]> {
  const hosts = await bb.sdk.hosts.list({ includeCreating: true });
  const providerHosts = hosts.filter(host => host.machineProviderId === MACHINE_PROVIDER_ID && host.lifecycle.phase !== "destroyed");
  const pairs = await Promise.all(
    providerHosts.map(async host => ({
      host,
      resource: resourceSchema.safeParse(await bb.experimental_machines.getResource(host.id)),
    })),
  );
  return pairs.flatMap(pair => (pair.resource.success ? [{ host: pair.host, resource: pair.resource.data }] : []));
}

export async function hasUncheckpointedCreatingHost(bb: BbPluginApi): Promise<boolean | null> {
  try {
    const hosts = await bb.sdk.hosts.list({ includeCreating: true });
    const creating = hosts.filter(host => host.machineProviderId === MACHINE_PROVIDER_ID && host.lifecycle.phase === "creating");
    const resources = await Promise.all(creating.map(host => bb.experimental_machines.getResource(host.id)));
    return resources.some(item => item === null);
  } catch {
    return null;
  }
}

export async function findCodespace(client: CodespacesClient, name: string, signal: AbortSignal): Promise<Codespace> {
  validateCodespaceName(name);
  const item = (await client.list(signal)).find(entry => entry.name === name);
  if (!item) {
    throw new CodespacesError("This Codespace was not found for the active GitHub account (it may have been deleted or belong to a different GitHub login). Refresh the Codespaces list.");
  }
  return item;
}

function waitAbortable(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) {
    return Promise.reject(new CodespacesError("Codespaces operation cancelled."));
  }
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(new CodespacesError("Codespaces operation cancelled."));
    };
    timer.unref();
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

export const DEFAULT_READY_TIMEOUT_MS = 10 * 60_000;
const STARTABLE_STATES = ["shutdown", "stopped"];

export async function ensureCodespaceRunning(
  client: CodespacesClient,
  name: string,
  signal: AbortSignal,
  pollIntervalMs = 2000,
  readyTimeoutMs = DEFAULT_READY_TIMEOUT_MS,
): Promise<Codespace> {
  const deadline = Date.now() + readyTimeoutMs;
  let started = false;
  let item = await findCodespace(client, name, signal);
  for (;;) {
    const state = item.state.toLowerCase();
    if (state === "available") {
      return item;
    }
    // A Codespace that is still shutting down rejects start; wait until it is stopped, then start it once.
    if (!started && STARTABLE_STATES.includes(state)) {
      await client.start(name, signal);
      started = true;
    }
    if (Date.now() >= deadline) {
      throw new CodespacesError(
        `Codespace ${name} did not become available within the ${Math.ceil(readyTimeoutMs / 60_000)}-minute startup limit. Check its state in GitHub, then retry.`,
      );
    }
    await waitAbortable(pollIntervalMs, signal);
    item = await findCodespace(client, name, signal);
  }
}

function resolveSavedJournalEntry(previous: unknown, input: CreateInput): Codespace {
  const saved = creationJournalSchema.safeParse(previous);
  if (!saved.success) {
    throw new CodespacesError("The saved creation request is invalid. Inspect your Codespaces inventory before submitting a new request.");
  }
  if (JSON.stringify(saved.data.request) !== JSON.stringify(input)) {
    throw new CodespacesError("This creation request ID was already used for different settings. Inspect your Codespaces inventory before submitting a new request.");
  }
  if (saved.data.status === "success" && saved.data.result) {
    return saved.data.result;
  }
  throw new CodespacesError("This creation request is pending or its outcome is uncertain. Refresh your Codespaces inventory before submitting a new request; it will not be sent again automatically.");
}

async function recordAndCreateCodespace(
  bb: BbPluginApi,
  client: CodespacesClient,
  input: CreateInput,
  signal: AbortSignal,
  changed: () => void,
): Promise<Codespace> {
  const journalKey = `creation:${input.requestId}`;
  const previous = await bb.storage.kv.get<unknown>(journalKey);
  if (previous !== undefined) {
    return resolveSavedJournalEntry(previous, input);
  }
  signal.throwIfAborted();
  await bb.storage.kv.set(journalKey, { request: input, status: "pending" });
  try {
    const created = await client.create(input, signal);
    const result: Codespace = codespaceSchema.parse({ ...created, hostId: null, hostStatus: null, hostPhase: null });
    await bb.storage.kv.set(journalKey, { request: input, status: "success", result });
    changed();
    return result;
  } catch (error) {
    await bb.storage.kv.set(journalKey, { request: input, status: "uncertain" }).catch(() => {});
    const detail = error instanceof CodespacesError ? ` ${error.message}` : "";
    throw new CodespacesError(`Codespace creation did not finish reliably and may already have completed. Refresh your inventory before submitting another request.${detail}`);
  }
}

export function createCreationHandler(
  bb: BbPluginApi,
  client: CodespacesClient,
  exclusive: ExclusiveLock,
  signal: AbortSignal,
  changed: () => void,
) {
  return async (rawInput: CreateInput) => {
    const parsed = createInputSchema.safeParse(rawInput);
    if (!parsed.success) {
      throw new CodespacesError("Codespace creation settings are invalid.");
    }
    return exclusive(`creation:${parsed.data.requestId}`, () =>
      recordAndCreateCodespace(bb, client, parsed.data, signal, changed),
    );
  };
}
