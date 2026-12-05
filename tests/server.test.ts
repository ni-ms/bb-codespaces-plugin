import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { createFakePluginHost, makeHostResponse } from "@get-bb/plugin-sdk/testing";
import type { JsonValue } from "@get-bb/plugin-sdk";
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createPlugin } from "../server.ts";
import { CodespacesError, type CodespacesClient } from "../codespaces.ts";
import type { Codespace, CreateInput, Inventory } from "../contract.ts";
import { createCreationHandler } from "../server-support.ts";

const space: Codespace = {
  name: "friendly-space",
  displayName: "Development",
  repository: "owner/repo",
  state: "Available",
  machineName: "basicLinux32gb",
  url: "https://friendly-space.github.dev",
  hostId: null,
  hostStatus: null,
  hostPhase: null,
};
const machineOptions = [
  { name: "basicLinux32gb", displayName: "2 cores", cpus: 2, memoryBytes: 8589934592 },
  { name: "standardLinux32gb", displayName: "4 cores", cpus: 4, memoryBytes: 17179869184 },
];
const report = { step(_text: string) {}, log(_text: string) {} };
const resource = { name: space.name, key: "stable-enrollment-key" };

function defaultClient(transportCalls: string[]): CodespacesClient {
  return {
    async list() { transportCalls.push("list"); return [space]; },
    async start(name) { transportCalls.push(`start:${name}`); },
    async stop(name) { transportCalls.push(`stop:${name}`); },
    async delete(name) { transportCalls.push(`delete:${name}`); },
    async codespaceMachines() { return machineOptions; },
    async changeMachine(name, machine) { transportCalls.push(`machine:${name}:${machine}`); },
    executor(name) { transportCalls.push(`executor:${name}`); return { exec: async () => ({ exitCode: 0 }) }; },
    async repositories() { return { repositories: ["owner/repo"], truncated: false }; },
    async machines() { return [{ name: "basicLinux32gb", displayName: "2 cores", cpus: 2, memoryBytes: 8589934592 }]; },
    async create() { transportCalls.push("create"); return space; },
  };
}

function fixture(t: TestContext, overrides: Partial<CodespacesClient> = {}) {
  const transportCalls: string[] = [];
  const client: CodespacesClient = { ...defaultClient(transportCalls), ...overrides };
  const { bb, harness } = createFakePluginHost({ pluginId: "codespaces", sdk: { hosts: { list: async () => [] } } });
  t.after(() => harness.lifecycle.dispose());
  return { bb, harness, client, transportCalls };
}

function connectedHost(phase = "active", status = "connected") {
  const original = makeHostResponse();
  return makeHostResponse({
    id: "host-linked",
    machineProviderId: "codespaces",
    status: status as typeof original.status,
    lifecycle: { ...original.lifecycle, phase: phase as typeof original.lifecycle.phase },
  });
}

test("provider availability reports available and setup-required states", async t => {
  const ok = fixture(t);
  await createPlugin(ok.bb, ok.client);
  const okProvider = ok.harness.registrations.machineProviders.get("codespaces")!;
  assert.deepEqual(await okProvider.availability!(), { status: "available" });

  const failingAuth = fixture(t, { async list() { throw new CodespacesError("missing auth"); } });
  await createPlugin(failingAuth.bb, failingAuth.client);
  assert.deepEqual(
    await failingAuth.harness.registrations.machineProviders.get("codespaces")!.availability!(),
    { status: "setup-required", message: "missing auth" },
  );

  const failingUnknown = fixture(t, { async list() { throw new Error("network"); } });
  await createPlugin(failingUnknown.bb, failingUnknown.client);
  assert.match(
    ((await failingUnknown.harness.registrations.machineProviders.get("codespaces")!.availability!()) as { message: string }).message,
    /Check GitHub CLI/,
  );
});

test("provider checkpoints before bootstrap and replays with the same enrollment key", async t => {
  const { bb, harness, client } = fixture(t);
  const order: string[] = [];
  const keys: string[] = [];
  bb.experimental_machines.bootstrap = async request => { order.push("bootstrap"); keys.push(request.key); return { hostId: "host-linked" }; };
  await createPlugin(bb, client);
  const provider = harness.registrations.machineProviders.get("codespaces");
  assert.ok(provider);
  assert.equal(provider.ephemeral, false);
  const args = {
    inputs: { name: space.name }, key: resource.key, attempt: 1, signal: new AbortController().signal, report,
    checkpoint: async (next: JsonValue) => { assert.deepEqual(next, resource); order.push("checkpoint"); },
  };
  assert.deepEqual(await provider.create(args), { status: "created", name: `Codespaces · ${space.name}`, resource });
  await provider.create({ ...args, attempt: 2 });
  assert.deepEqual(order, ["checkpoint", "bootstrap", "checkpoint", "bootstrap"]);
  assert.deepEqual(keys, [resource.key, resource.key]);
  await assert.rejects(provider.create({ ...args, key: "different-key" }), /already has a BB connection|pending setup/);
  assert.equal(keys.length, 2);
});

test("failed enrollment preserves a recoverable claim and cleanup releases it without touching compute", async t => {
  const { bb, harness, client, transportCalls } = fixture(t);
  let shouldFail = true;
  bb.experimental_machines.bootstrap = async () => {
    if (shouldFail) throw new Error("enrollment transport failed");
    return { hostId: "host-linked" };
  };
  await createPlugin(bb, client);
  const provider = harness.registrations.machineProviders.get("codespaces")!;
  const args = { inputs: { name: space.name }, key: resource.key, attempt: 1, signal: new AbortController().signal, report, checkpoint: async () => {} };
  await assert.rejects(provider.create(args), /enrollment transport failed/);
  assert.deepEqual(await bb.storage.kv.get(`claim:${space.name}`), { key: resource.key });
  shouldFail = false;
  assert.equal((await provider.create({ ...args, attempt: 2 })).status, "created");
  assert.deepEqual(await provider.remove({ hostId: "host-linked", resource, report, signal: args.signal }), { status: "removed" });
  assert.equal(await bb.storage.kv.get(`claim:${space.name}`), undefined);
  assert.equal(await bb.storage.kv.get(`key:${resource.key}`), undefined);
  assert.equal(transportCalls.some(call => /^(stop|start):/.test(call)), false);
  assert.equal((await provider.create({ ...args, key: "replacement-key" })).status, "created");
});

test("reconcileCleanup releases a pre-checkpoint claim, ignores unknown keys, and is safe to repeat", async t => {
  const { bb, harness, client, transportCalls } = fixture(t);
  await createPlugin(bb, client);
  await bb.storage.kv.set(`key:${resource.key}`, space.name);
  await bb.storage.kv.set(`claim:${space.name}`, { key: resource.key });
  const provider = harness.registrations.machineProviders.get("codespaces")!;
  const args = { key: resource.key, report, signal: new AbortController().signal };
  assert.deepEqual(await provider.reconcileCleanup(args), { status: "removed" });
  assert.deepEqual(await provider.reconcileCleanup(args), { status: "removed" });
  assert.deepEqual(await provider.reconcileCleanup({ ...args, key: "unknown-key" }), { status: "removed" });
  assert.equal(await bb.storage.kv.get(`claim:${space.name}`), undefined);
  assert.deepEqual(transportCalls, []);
});

test("concurrent connect requests share one durable core idempotency key and clean up orphan claims on create failure", async t => {
  const { bb, harness, client } = fixture(t);
  const keys: (string | undefined)[] = [];
  harness.sdk.stub("hosts.experimental_create", async (input: Parameters<typeof bb.sdk.hosts.experimental_create>[0]) => {
    keys.push(input.key);
    assert.equal(input.wait, false);
    assert.deepEqual(input.inputs, { name: space.name });
    return connectedHost("creating", "disconnected");
  });
  await createPlugin(bb, client);
  const outputs = await Promise.all([
    harness.behavior.callRpc("connect", { name: space.name }),
    harness.behavior.callRpc("connect", { name: space.name }),
  ]);
  assert.deepEqual(outputs, [{ hostId: "host-linked" }, { hostId: "host-linked" }]);
  assert.equal(new Set(keys).size, 1);
  assert.equal(typeof keys[0], "string");

  const failing = fixture(t);
  failing.harness.sdk.stub("hosts.experimental_create", async () => { throw new Error("server unavailable"); });
  await createPlugin(failing.bb, failing.client);
  await assert.rejects(failing.harness.behavior.callRpc("connect", { name: space.name }), /Check Settings/);
  assert.equal(await failing.bb.storage.kv.get(`claim:${space.name}`), undefined);
});

test("connect refuses while previous machine removal is pending", async t => {
  const { bb, harness, client } = fixture(t);
  harness.sdk.stub("hosts.list", async () => [connectedHost("removing", "disconnected")]);
  bb.experimental_machines.getResource = async () => resource;
  await createPlugin(bb, client);
  await assert.rejects(harness.behavior.callRpc("connect", { name: space.name }), /still being removed/i);
});

test("existing links are returned without spawning another BB machine and expose host status", async t => {
  const { bb, harness, client } = fixture(t);
  harness.sdk.stub("hosts.list", async () => [connectedHost("active", "disconnected")]);
  bb.experimental_machines.getResource = async () => resource;
  await createPlugin(bb, client);
  assert.deepEqual(await harness.behavior.callRpc("connect", { name: space.name }), { hostId: "host-linked" });
  assert.equal(harness.sdk.callsTo("hosts.experimental_create").length, 0);
  const inventory = await harness.behavior.callRpc("list") as Inventory;
  assert.equal(inventory.ready, true);
  assert.equal(inventory.codespaces[0]?.hostId, "host-linked");
  assert.equal(inventory.codespaces[0]?.hostStatus, "disconnected");
  assert.equal(inventory.codespaces[0]?.hostPhase, "active");
});

test("linked stop and suspended start/reconnect use core lifecycle coordination", async t => {
  const { bb, harness, client, transportCalls } = fixture(t);
  let phase = "active";
  harness.sdk.stub("hosts.list", async () => [connectedHost(phase)]);
  harness.sdk.stub("hosts.experimental_suspend", async () => connectedHost("suspending"));
  harness.sdk.stub("hosts.experimental_resume", async () => connectedHost("resuming"));
  bb.experimental_machines.getResource = async () => resource;
  await createPlugin(bb, client);
  assert.deepEqual(await harness.behavior.callRpc("stop", { name: space.name }), { accepted: true });
  phase = "suspended";
  assert.deepEqual(await harness.behavior.callRpc("stop", { name: space.name }), { accepted: true });
  assert.deepEqual(await harness.behavior.callRpc("start", { name: space.name }), { accepted: true });
  assert.deepEqual(await harness.behavior.callRpc("reconnect", { name: space.name }), { accepted: true });
  assert.equal(harness.sdk.callsTo("hosts.experimental_suspend").length, 1);
  assert.equal(harness.sdk.callsTo("hosts.experimental_resume").length, 2);
  assert.deepEqual(transportCalls, []);
});

test("disconnected active machines reconnect cleanly via start and reconnect RPCs and deduplicate in-flight runs", async t => {
  const { bb, harness, client, transportCalls } = fixture(t);
  let status: "connected" | "disconnected" = "disconnected";
  harness.sdk.stub("hosts.list", async () => [connectedHost("active", status)]);
  bb.experimental_machines.getResource = async () => resource;
  const bootstrapKeys: string[] = [];
  bb.experimental_machines.bootstrap = async request => {
    request.report.step("Reconnecting");
    request.report.log("Bootstrap requested");
    bootstrapKeys.push(request.key);
    return { hostId: "host-linked" };
  };
  await createPlugin(bb, client);
  assert.deepEqual(await harness.behavior.callRpc("start", { name: space.name }), { accepted: true });
  assert.deepEqual(await harness.behavior.callRpc("reconnect", { name: space.name }), { accepted: true });
  status = "connected";
  assert.deepEqual(await harness.behavior.callRpc("reconnect", { name: space.name }), { accepted: true });
  assert.deepEqual(bootstrapKeys, [resource.key, resource.key]);
  assert.equal(harness.sdk.callsTo("hosts.experimental_create").length, 0);
  assert.deepEqual(transportCalls, ["list", `executor:${space.name}`, "list", `executor:${space.name}`]);

  const slow = fixture(t);
  let releaseBootstrap!: () => void;
  slow.harness.sdk.stub("hosts.list", async () => [connectedHost("active", "disconnected")]);
  slow.bb.experimental_machines.getResource = async () => resource;
  let calls = 0;
  slow.bb.experimental_machines.bootstrap = () => {
    calls++;
    return new Promise<{ hostId: string }>(resolve => { releaseBootstrap = () => resolve({ hostId: "host-linked" }); });
  };
  await createPlugin(slow.bb, slow.client, undefined, { reconnectGraceMs: 25, pollIntervalMs: 1 });
  const p1 = slow.harness.behavior.callRpc("reconnect", { name: space.name });
  const p2 = slow.harness.behavior.callRpc("reconnect", { name: space.name });
  assert.deepEqual(await Promise.all([p1, p2]), [{ accepted: true }, { accepted: true }]);
  assert.equal(calls, 1);
  releaseBootstrap();
});

test("reconnect rejects unlinked or transitioning machines", async t => {
  const unlinked = fixture(t);
  await createPlugin(unlinked.bb, unlinked.client);
  await assert.rejects(unlinked.harness.behavior.callRpc("reconnect", { name: space.name }), /not connected to BB/i);

  const removing = fixture(t);
  removing.harness.sdk.stub("hosts.list", async () => [connectedHost("removing", "disconnected")]);
  removing.bb.experimental_machines.getResource = async () => resource;
  await createPlugin(removing.bb, removing.client);
  await assert.rejects(removing.harness.behavior.callRpc("reconnect", { name: space.name }), /already changing state/i);
});

test("cold-resuming a Shutdown Codespace starts compute and waits until Available before SSH bootstrap", async t => {
  let state = "Shutdown";
  let listCount = 0;
  const order: string[] = [];
  const { bb, harness, client } = fixture(t, {
    async list() {
      listCount++;
      if (state === "Starting" && listCount >= 3) {
        state = "Available";
      }
      order.push(`list:${state}`);
      return [{ ...space, state }];
    },
    async start(name) {
      order.push(`start:${name}`);
      state = "Starting";
    },
  });
  bb.experimental_machines.bootstrap = async () => { order.push("bootstrap"); return { hostId: "host-linked" }; };
  await createPlugin(bb, client, undefined, { pollIntervalMs: 1 });
  const provider = harness.registrations.machineProviders.get("codespaces")!;
  await provider.resume!({ hostId: "host-linked", resource, checkpoint: async () => {}, report, signal: new AbortController().signal });
  assert.deepEqual(order, ["list:Shutdown", "start:friendly-space", "list:Starting", "list:Available", "bootstrap"]);

  let stuckPolls = 0;
  const stuck = fixture(t, {
    async list() { stuckPolls++; return [{ ...space, state: "Queued" }]; },
  });
  let bootstraps = 0;
  stuck.bb.experimental_machines.bootstrap = async () => { bootstraps++; return { hostId: "host-linked" }; };
  await createPlugin(stuck.bb, stuck.client, undefined, { pollIntervalMs: 1, readyTimeoutMs: 30 });
  await assert.rejects(stuck.harness.registrations.machineProviders.get("codespaces")!.resume!({
    hostId: "host-linked", resource, checkpoint: async () => {}, report, signal: new AbortController().signal,
  }), /did not become available within the 1-minute startup limit/);
  assert.ok(stuckPolls > 1);
  assert.equal(bootstraps, 0);
});

test("provider resume waits for a shutting-down Codespace to stop before starting it once", async t => {
  const order: string[] = [];
  const states = ["ShuttingDown", "ShuttingDown", "Shutdown", "Shutdown", "Starting", "Available"];
  let listCount = 0;
  const { bb, harness, client } = fixture(t, {
    async list() {
      const state = states[Math.min(listCount++, states.length - 1)]!;
      order.push(`list:${state}`);
      return [{ ...space, state }];
    },
    async start(name) { order.push(`start:${name}`); },
  });
  bb.experimental_machines.bootstrap = async () => { order.push("bootstrap"); return { hostId: "host-linked" }; };
  await createPlugin(bb, client, undefined, { pollIntervalMs: 1 });
  await harness.registrations.machineProviders.get("codespaces")!.resume!({
    hostId: "host-linked", resource, checkpoint: async () => {}, report, signal: new AbortController().signal,
  });
  assert.deepEqual(order, [
    "list:ShuttingDown", "list:ShuttingDown", "list:Shutdown", "start:friendly-space",
    "list:Shutdown", "list:Starting", "list:Available", "bootstrap",
  ]);
});

test("provider suspend checkpoints before stopping; resume reuses the same bootstrap key", async t => {
  const order: string[] = [];
  const { bb, harness, client } = fixture(t, {
    async stop(name) { assert.equal(name, space.name); order.push("stop"); },
  });
  bb.experimental_machines.bootstrap = async request => { assert.equal(request.key, resource.key); order.push("bootstrap"); return { hostId: "host-linked" }; };
  await createPlugin(bb, client);
  const provider = harness.registrations.machineProviders.get("codespaces")!;
  const args = { hostId: "host-linked", resource, checkpoint: async () => { order.push("checkpoint"); }, report, signal: new AbortController().signal };
  assert.deepEqual(await provider.suspend!(args), { resource });
  assert.deepEqual(await provider.resume!(args), { resource });
  assert.deepEqual(order, ["checkpoint", "stop", "checkpoint", "bootstrap"]);
});

test("unlinked start and stop validate membership and avoid redundant vendor changes", async t => {
  let state = "Shutdown";
  const { bb, harness, client, transportCalls } = fixture(t, {
    async list() { return [{ ...space, state }]; },
    async start(name) { transportCalls.push(`start:${name}`); state = "Available"; },
  });
  await createPlugin(bb, client, undefined, { pollIntervalMs: 1 });
  await harness.behavior.callRpc("start", { name: space.name });
  state = "Available";
  await harness.behavior.callRpc("start", { name: space.name });
  await harness.behavior.callRpc("stop", { name: space.name });
  state = "Shutdown";
  await harness.behavior.callRpc("stop", { name: space.name });
  assert.deepEqual(transportCalls.filter(call => call !== "list"), [`start:${space.name}`, `stop:${space.name}`]);
  await assert.rejects(harness.behavior.callRpc("start", { name: "unlisted-space" }), /not found/);
  assert.equal(transportCalls.filter(call => call !== "list").length, 2);
});

test("delete detaches a linked BB machine then removes the Codespace, and deletes unlinked Codespaces directly", async t => {
  const { bb, harness, client, transportCalls } = fixture(t);
  const deletedHosts: string[] = [];
  harness.sdk.stub("hosts.list", async () => [connectedHost("active", "connected")]);
  harness.sdk.stub("hosts.delete", async ({ hostId }: { hostId: string }) => { deletedHosts.push(hostId); return { ok: true }; });
  bb.experimental_machines.getResource = async () => resource;
  await createPlugin(bb, client);
  assert.deepEqual(await harness.behavior.callRpc("delete", { name: space.name }), { accepted: true });
  assert.deepEqual(deletedHosts, ["host-linked"]);
  assert.deepEqual(transportCalls.filter(call => call !== "list"), [`delete:${space.name}`]);

  const unlinked = fixture(t);
  await createPlugin(unlinked.bb, unlinked.client);
  assert.deepEqual(await unlinked.harness.behavior.callRpc("delete", { name: space.name }), { accepted: true });
  assert.deepEqual(unlinked.transportCalls.filter(call => call !== "list"), [`delete:${space.name}`]);

  const pending = fixture(t);
  await pending.bb.storage.kv.set(`claim:${space.name}`, { key: resource.key });
  pending.harness.sdk.stub("hosts.list", async () => [connectedHost("creating", "disconnected")]);
  pending.bb.experimental_machines.getResource = async () => null;
  await createPlugin(pending.bb, pending.client);
  await assert.rejects(pending.harness.behavior.callRpc("delete", { name: space.name }), /pending/);
  assert.deepEqual(pending.transportCalls.filter(call => call !== "list"), []);
});

test("machine type changes validate availability and skip no-op changes", async t => {
  const { bb, harness, client, transportCalls } = fixture(t);
  await createPlugin(bb, client);
  assert.deepEqual(await harness.behavior.callRpc("codespace_machines", { name: space.name }), { machines: machineOptions });
  assert.deepEqual(await harness.behavior.callRpc("change_machine", { name: space.name, machine: "standardLinux32gb" }), { accepted: true });
  assert.deepEqual(await harness.behavior.callRpc("change_machine", { name: space.name, machine: space.machineName }), { accepted: true });
  await assert.rejects(harness.behavior.callRpc("change_machine", { name: space.name, machine: "premiumLinux" }), /not available/);
  await assert.rejects(harness.behavior.callRpc("change_machine", { name: "unlisted-space", machine: "standardLinux32gb" }), /not found/);
  assert.deepEqual(transportCalls.filter(call => call !== "list"), [`machine:${space.name}:standardLinux32gb`]);

  const list = await harness.behavior.runCli(["machine", space.name]);
  assert.equal(list.exitCode, 0);
  assert.equal(list.stdout, "basicLinux32gb\t2 cores\nstandardLinux32gb\t4 cores");
  const listJson = await harness.behavior.runCli(["machine", space.name, "--json"]);
  assert.deepEqual(JSON.parse(listJson.stdout), { machines: machineOptions });
  const change = await harness.behavior.runCli(["machine", space.name, "standardLinux32gb"]);
  assert.match(change.stdout, /Codespace operation accepted/);
  const invalid = await harness.behavior.runCli(["machine", space.name, "--all"]);
  assert.equal(invalid.exitCode, 1);
  assert.match(invalid.stderr, /Invalid machine type/);
});

test("stale claims without live creating hosts self-heal cleanly", async t => {
  let state = "Shutdown";
  const { bb, harness, client, transportCalls } = fixture(t, {
    async list() { return [{ ...space, state }]; },
    async start(name) { transportCalls.push(`start:${name}`); state = "Available"; },
  });
  await bb.storage.kv.set(`claim:${space.name}`, { key: resource.key });
  await createPlugin(bb, client, undefined, { pollIntervalMs: 1 });
  assert.deepEqual(await harness.behavior.callRpc("start", { name: space.name }), { accepted: true });
  assert.equal(await bb.storage.kv.get(`claim:${space.name}`), undefined);
  assert.deepEqual(transportCalls.filter(call => call !== "list"), [`start:${space.name}`]);

  await bb.storage.kv.set(`claim:${space.name}`, "corrupt-claim");
  await assert.rejects(harness.behavior.callRpc("stop", { name: space.name }), /saved Codespace link is invalid/i);
});

test("inventory and CLI cover empty, error, text, and JSON outputs without logging credentials", async t => {
  const failing = fixture(t, {
    async list() { throw new CodespacesError("Run gh auth refresh -h github.com -s codespace"); },
  });
  await createPlugin(failing.bb, failing.client);
  const inv = await failing.harness.behavior.callRpc("list") as Inventory;
  assert.equal(inv.ready, false);
  assert.match(inv.message!, /gh auth refresh/);
  const jsonErr = await failing.harness.behavior.runCli(["list", "--json"]);
  assert.equal(jsonErr.exitCode, 1);
  assert.equal(JSON.parse(jsonErr.stdout).ready, false);
  const textErr = await failing.harness.behavior.runCli(["list"]);
  assert.equal(textErr.exitCode, 1);
  assert.match(textErr.stdout, /gh auth refresh/);

  const nonCodErr = fixture(t, { async list() { throw new Error("secret"); } });
  await createPlugin(nonCodErr.bb, nonCodErr.client);
  const unknownInv = await nonCodErr.harness.behavior.callRpc("list") as Inventory;
  assert.match(unknownInv.message!, /Check the server connection/);

  const empty = fixture(t, { async list() { return []; } });
  await createPlugin(empty.bb, empty.client);
  const emptyList = await empty.harness.behavior.runCli(["list"]);
  assert.equal(emptyList.exitCode, 0);
  assert.match(emptyList.stdout, /No Codespaces found/);

  const ok = fixture(t);
  ok.harness.sdk.stub("hosts.experimental_create", async () => connectedHost());
  await createPlugin(ok.bb, ok.client);
  const help = await ok.harness.behavior.runCli(["help"]);
  assert.equal(help.exitCode, 0);
  assert.match(help.stdout, /bb codespaces reconnect/);
  const listed = await ok.harness.behavior.runCli(["list"]);
  assert.match(listed.stdout, /friendly-space\tAvailable\towner\/repo\tNot connected to BB/);
  const jsonStart = await ok.harness.behavior.runCli(["start", space.name, "--json"]);
  assert.deepEqual(JSON.parse(jsonStart.stdout), { accepted: true });
  const textConnect = await ok.harness.behavior.runCli(["connect", space.name]);
  assert.match(textConnect.stdout, /BB machine setup accepted/);
  const textLogout = await ok.harness.behavior.runCli(["auth", "logout"]);
  assert.match(textLogout.stdout, /Signed out|GitHub sign-out/i);
  const jsonLogout = await ok.harness.behavior.runCli(["auth", "logout", "--json"]);
  assert.equal(typeof JSON.parse(jsonLogout.stdout).status, "string");
  assert.deepEqual(ok.harness.logEntries, []);
});

test("CLI rejects extra arguments, invalid names, and maps unexpected errors", async t => {
  const { bb, harness, client, transportCalls } = fixture(t);
  harness.sdk.stub("hosts.experimental_create", async () => { throw new Error("unexpected"); });
  await createPlugin(bb, client);
  for (const argv of [["delete", "../other"], ["stop", space.name, "--all"], ["start", "--all"], ["connect", "../other"]]) {
    const result = await harness.behavior.runCli(argv);
    assert.equal(result.exitCode, 1, argv.join(" "));
  }
  const errText = await harness.behavior.runCli(["connect", space.name]);
  assert.equal(errText.exitCode, 1);
  assert.match(errText.stderr, /Check Settings/);
  const errJson = await harness.behavior.runCli(["connect", space.name, "--json"]);
  assert.equal(errJson.exitCode, 1);
  assert.match(JSON.parse(errJson.stdout).error, /Check Settings/);
  assert.deepEqual(transportCalls, ["list", "list"]);
});

test("plugin disposal and aborted signal stop remote work cleanly", async t => {
  let inventorySignal: AbortSignal | undefined;
  const { bb, harness, client } = fixture(t, {
    async list(signal) { inventorySignal = signal; return [{ ...space, state: "Shutdown" }]; },
  });
  await createPlugin(bb, client, undefined, { pollIntervalMs: 500 });
  await harness.behavior.callRpc("list");
  assert.equal(inventorySignal?.aborted, false);
  const provider = harness.registrations.machineProviders.get("codespaces")!;
  const controller = new AbortController();
  const pendingResume = provider.resume!({ hostId: "host-linked", resource, checkpoint: async () => {}, report, signal: controller.signal });
  setTimeout(() => controller.abort(), 10);
  await assert.rejects(pendingResume, /cancelled/i);

  controller.abort();
  await assert.rejects(
    provider.resume!({ hostId: "host-linked", resource, checkpoint: async () => {}, report, signal: controller.signal }),
    /cancelled/i,
  );
  await harness.lifecycle.dispose();
  assert.equal(inventorySignal?.aborted, true);
});

test("pending enrollment claims block raw cloud start and stop before resource checkpoint", async t => {
  const { bb, harness, client, transportCalls } = fixture(t, {
    async list() { return [{ ...space, state: "Shutdown" }]; },
  });
  harness.sdk.stub("hosts.list", async () => [connectedHost("creating", "disconnected")]);
  bb.experimental_machines.getResource = async () => null;
  await bb.storage.kv.set(`claim:${space.name}`, { key: resource.key });
  await createPlugin(bb, client);
  for (const method of ["start", "stop"]) {
    await assert.rejects(harness.behavior.callRpc(method, { name: space.name }), /pending|setup|changing|progress|connection/i);
  }
  assert.deepEqual(transportCalls, []);

  harness.sdk.stub("hosts.list", async () => { throw new Error("down"); });
  await assert.rejects(harness.behavior.callRpc("start", { name: space.name }), /pending/);
  await bb.storage.kv.delete(`claim:${space.name}`);
  await assert.rejects(harness.behavior.callRpc("start", { name: space.name }), /Check Settings/);
});

test("provider suspension is idempotent if GitHub already stopped the Codespace", async t => {
  const { bb, harness, client, transportCalls } = fixture(t, {
    async list() { return [{ ...space, state: "Shutdown" }]; },
  });
  await createPlugin(bb, client);
  const provider = harness.registrations.machineProviders.get("codespaces")!;
  const checkpoints: JsonValue[] = [];
  const args = {
    hostId: "host-linked", resource, report, signal: new AbortController().signal,
    checkpoint: async (next: JsonValue) => { checkpoints.push(next); },
  };
  assert.deepEqual(await provider.suspend!(args), { resource });
  assert.deepEqual(await provider.suspend!(args), { resource });
  assert.deepEqual(checkpoints, [resource, resource]);
  assert.equal(transportCalls.some(call => call.startsWith("stop:")), false);
});

const createRequest = {
  requestId: "624737f8-b9f2-4723-a42a-550a4f5a13aa", repository: "owner/repo", machine: "basicLinux32gb", idleTimeoutMinutes: 30,
};

test("creation journals intent before allocation and replays a successful request without another POST", async t => {
  let creates = 0;
  const { bb, harness, client } = fixture(t, {
    async create(input) {
      creates++;
      assert.deepEqual(await bb.storage.kv.get(`creation:${input.requestId}`), { request: input, status: "pending" });
      return { ...space, state: "Queued" };
    },
  });
  await createPlugin(bb, client);
  const first = await harness.behavior.callRpc("create", createRequest);
  const replay = await harness.behavior.callRpc("create", createRequest);
  assert.deepEqual(first, { ...space, state: "Queued" });
  assert.deepEqual(replay, first);
  assert.equal(creates, 1);
  await assert.rejects(harness.behavior.callRpc("create", { ...createRequest, machine: "different-machine" }), /different settings/);
  assert.equal(creates, 1);

  await bb.storage.kv.set(`creation:${createRequest.requestId}`, "corrupt");
  await assert.rejects(harness.behavior.callRpc("create", createRequest), /saved creation request is invalid/i);
});

test("concurrent identical creation submissions allocate one Codespace", async t => {
  let creates = 0;
  const { bb, harness, client } = fixture(t, { async create() { creates++; return space; } });
  await createPlugin(bb, client);
  const results = await Promise.all([
    harness.behavior.callRpc("create", createRequest),
    harness.behavior.callRpc("create", createRequest),
  ]);
  assert.deepEqual(results, [space, space]);
  assert.equal(creates, 1);
});

test("a lost creation response is recorded as uncertain and cannot be retried automatically", async t => {
  let creates = 0;
  const { bb, harness, client } = fixture(t, {
    async create() { creates++; throw new Error("private-transport-details"); },
  });
  await createPlugin(bb, client);
  await assert.rejects(harness.behavior.callRpc("create", createRequest), (error: Error) => {
    assert.match(error.message, /may already have completed/);
    assert.doesNotMatch(error.message, /private-transport-details/);
    return true;
  });
  assert.deepEqual(await bb.storage.kv.get(`creation:${createRequest.requestId}`), { request: createRequest, status: "uncertain" });
  await assert.rejects(harness.behavior.callRpc("create", createRequest), /uncertain/);
  assert.equal(creates, 1);
  const replacement = await harness.lifecycle.reload(next => createPlugin(next, client));
  t.after(() => replacement.harness.lifecycle.dispose());
  await assert.rejects(replacement.harness.behavior.callRpc("create", createRequest), /uncertain/);
  assert.equal(creates, 1);
});

test("pending creation after a server reload fails closed and invalid input is rejected", async t => {
  const { bb, harness, client, transportCalls } = fixture(t);
  await bb.storage.kv.set(`creation:${createRequest.requestId}`, { request: createRequest, status: "pending" });
  await createPlugin(bb, client);
  await assert.rejects(harness.behavior.callRpc("create", createRequest), /pending|uncertain/);
  await assert.rejects(harness.behavior.callRpc("create", { ...createRequest, idleTimeoutMinutes: 0 }), /validation/i);
  assert.deepEqual(transportCalls, []);
});

test("a successful cloud allocation followed by an invalid response blocks retry", async t => {
  let creates = 0;
  const { bb, harness, client } = fixture(t, {
    async create() { creates++; return { ...space, name: "--invalid-api-name" }; },
  });
  await createPlugin(bb, client);
  await assert.rejects(harness.behavior.callRpc("create", createRequest), /may already have completed/);
  await assert.rejects(harness.behavior.callRpc("create", createRequest), /uncertain/);
  assert.equal(creates, 1);
});

test("repository discovery and machine choices are exposed through validated RPC methods", async t => {
  const { bb, harness, client } = fixture(t);
  await createPlugin(bb, client);
  assert.deepEqual(await harness.behavior.callRpc("repositories"), { repositories: ["owner/repo"], truncated: false });
  assert.deepEqual(await harness.behavior.callRpc("machines", { repository: "owner/repo" }), {
    machines: [{ name: "basicLinux32gb", displayName: "2 cores", cpus: 2, memoryBytes: 8589934592 }],
  });
  await assert.rejects(harness.behavior.callRpc("machines", { repository: "owner/repo/../outside" }));
});

test("provider create passes live host IDs to executor while resume and start do not", async t => {
  const executorCalls: { name: string; liveHostIds?: ReadonlySet<string> | null }[] = [];
  const { bb, harness, client } = fixture(t, {
    executor(name, options) {
      executorCalls.push({ name, liveHostIds: options?.liveHostIds });
      return { exec: async () => ({ exitCode: 0 }) };
    },
  });
  harness.sdk.stub("hosts.list", async () => [
    connectedHost("active", "connected"),
    { ...connectedHost("creating", "disconnected"), id: "host-creating" },
    { ...connectedHost("destroyed", "disconnected"), id: "host-destroyed" },
  ]);
  bb.experimental_machines.getResource = async id => (id === "host-linked" ? resource : null);
  bb.experimental_machines.bootstrap = async () => ({ hostId: "host-creating" });
  await createPlugin(bb, client);
  const provider = harness.registrations.machineProviders.get("codespaces")!;
  await provider.create({
    inputs: { name: space.name }, key: resource.key, attempt: 1, signal: new AbortController().signal, report, checkpoint: async () => {},
  });
  assert.equal(executorCalls.length, 1);
  assert.deepEqual([...executorCalls[0]!.liveHostIds!].sort(), ["host-creating", "host-linked"]);
  await provider.resume!({
    hostId: "host-linked", resource, checkpoint: async () => {}, report, signal: new AbortController().signal,
  });
  assert.equal(executorCalls[1]?.liveHostIds, undefined);
});

test("provider create tolerates hosts.list failure and resume fails cleanly when Codespace is missing", async t => {
  let bootstrapped = 0;
  const executorLive: (ReadonlySet<string> | null | undefined)[] = [];
  const { bb, harness, client } = fixture(t, {
    async list() { return []; },
    executor(_name, opts) { executorLive.push(opts?.liveHostIds); return { exec: async () => ({ exitCode: 0 }) }; },
  });
  bb.experimental_machines.bootstrap = async () => { bootstrapped++; return { hostId: "host-linked" }; };
  await createPlugin(bb, client);
  const provider = harness.registrations.machineProviders.get("codespaces")!;
  await assert.rejects(
    provider.resume!({ hostId: "host-linked", resource, checkpoint: async () => {}, report, signal: new AbortController().signal }),
    /not found for the active GitHub account/i,
  );
  assert.equal(bootstrapped, 0);

  const degraded = fixture(t, {
    executor(_name, opts) { executorLive.push(opts?.liveHostIds); return { exec: async () => ({ exitCode: 0 }) }; },
  });
  degraded.harness.sdk.stub("hosts.list", async () => { throw new Error("temporary failure"); });
  degraded.bb.experimental_machines.bootstrap = async () => ({ hostId: "host-linked" });
  await createPlugin(degraded.bb, degraded.client);
  await degraded.harness.registrations.machineProviders.get("codespaces")!.create({
    inputs: { name: space.name }, key: resource.key, attempt: 1, signal: new AbortController().signal, report, checkpoint: async () => {},
  });
  assert.equal(executorLive[0], null);
});

test("reconnect surfaces background bootstrap failure and clears its pending work", async t => {
  const { bb, harness, client } = fixture(t);
  harness.sdk.stub("hosts.list", async () => [connectedHost("active", "disconnected")]);
  bb.experimental_machines.getResource = async () => resource;
  bb.experimental_machines.bootstrap = async () => { throw new Error("connection lost"); };
  await createPlugin(bb, client, undefined, { reconnectGraceMs: 25, pollIntervalMs: 1 });
  await assert.rejects(harness.behavior.callRpc("reconnect", { name: space.name }), /Check Settings/);
  await assert.rejects(harness.behavior.callRpc("reconnect", { name: space.name }), /Check Settings/);
});

test("pending claims fail closed when creating-host status cannot be checked", async t => {
  const { bb, harness, client, transportCalls } = fixture(t);
  let hostLists = 0;
  harness.sdk.stub("hosts.list", async () => {
    hostLists++;
    if (hostLists > 1) throw new Error("status unavailable");
    return [];
  });
  await bb.storage.kv.set(`claim:${space.name}`, { key: resource.key });
  await createPlugin(bb, client);
  await assert.rejects(harness.behavior.callRpc("start", { name: space.name }), /pending/);
  assert.deepEqual(transportCalls, []);
});

test("creation still reports uncertainty when its failure journal cannot be saved", async t => {
  const { bb, harness, client } = fixture(t, {
    async create() { throw new CodespacesError("vendor unavailable"); },
  });
  const set = bb.storage.kv.set;
  bb.storage.kv.set = async (key, value) => {
    if (typeof value === "object" && value !== null && "status" in value && value.status === "uncertain") {
      throw new Error("storage unavailable");
    }
    return set(key, value);
  };
  await createPlugin(bb, client);
  await assert.rejects(harness.behavior.callRpc("create", createRequest), /may already have completed.*vendor unavailable/);
});

test("creation handler validates direct callers before taking the creation lock", async t => {
  const { bb, client } = fixture(t);
  const handler = createCreationHandler(bb, client, async (_name, work) => work(), new AbortController().signal, () => {});
  await assert.rejects(handler({ ...createRequest, idleTimeoutMinutes: 0 } as CreateInput), /settings are invalid/i);
});

test("default plugin wiring executes inventory through the GitHub runner", async t => {
  const directory = await mkdtemp(join(tmpdir(), "bb-codespaces-default-"));
  const executable = join(directory, "gh");
  await writeFile(executable, `#!${process.execPath}\nprocess.stdout.write('{"codespaces":[]}');\n`);
  await chmod(executable, 0o755);
  const oldPath = process.env.PATH;
  process.env.PATH = directory;
  t.after(async () => { process.env.PATH = oldPath; await rm(directory, { recursive: true, force: true }); });
  const { bb, harness } = createFakePluginHost({ pluginId: "codespaces", sdk: { hosts: { list: async () => [] } } });
  t.after(() => harness.lifecycle.dispose());
  const auth = {
    begin() { return { status: "idle" as const, code: null, url: null, message: null }; },
    status() { return { status: "idle" as const, code: null, url: null, message: null }; },
    cancel() { return { status: "idle" as const, code: null, url: null, message: null }; },
    async logout() { return { status: "idle" as const, code: null, url: null, message: null }; },
    dispose() {},
  };
  await createPlugin(bb, undefined, auth);
  assert.deepEqual(await harness.registrations.machineProviders.get("codespaces")!.availability!(), { status: "available" });
});

test("authentication RPC delegates to the manager and disposes it with the plugin", async t => {
  const { bb, harness, client } = fixture(t);
  let begins = 0, cancels = 0, logouts = 0, disposes = 0;
  const auth = {
    begin() { begins++; return { status: "pending" as const, code: "ABCD-EFGH", url: "https://github.com/login/device", message: "Approve access" }; },
    status() { return { status: "idle" as const, code: null, url: null, message: null }; },
    cancel() { cancels++; return { status: "cancelled" as const, code: null, url: null, message: "Cancelled" }; },
    async logout() { logouts++; return { status: "idle" as const, code: null, url: null, message: "Signed out of GitHub on the BB server." }; },
    dispose() { disposes++; },
  };
  await createPlugin(bb, client, auth);
  assert.equal((await harness.behavior.callRpc("auth_begin") as { status: string }).status, "pending");
  assert.equal((await harness.behavior.callRpc("auth_status") as { status: string }).status, "idle");
  assert.equal((await harness.behavior.callRpc("auth_cancel") as { status: string }).status, "cancelled");
  assert.equal((await harness.behavior.callRpc("auth_logout") as { status: string }).status, "idle");
  assert.equal(begins, 1);
  assert.equal(cancels, 1);
  assert.equal(logouts, 1);
  await harness.lifecycle.dispose();
  assert.equal(disposes, 1);
});
