import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createFakePluginHost, makeHostResponse } from "@get-bb/plugin-sdk/testing";
import { renderSlot } from "@get-bb/plugin-sdk/testing/app";
import { fireEvent } from "@testing-library/react";
import "./dom.ts";
import { CodespacesPage } from "../app.tsx";
import { createPlugin } from "../server.ts";
import { createCodespacesClient } from "../codespaces.ts";
import type { Codespace, CodespaceMachine, Inventory, rpcContract } from "../contract.ts";

test("integration: full disconnect, reconnect, removal, and in-plugin terminal workflow", async t => {
  const fakeHome = await mkdtemp(join(tmpdir(), "bb-codespaces-int-"));
  t.after(async () => { await rm(fakeHome, { recursive: true, force: true }); });

  let remoteState: "Available" | "Shutdown" = "Available";
  let machineName = "basicLinux32gb";
  let hostPhase: "creating" | "active" | "suspended" | "removing" | "destroyed" = "active";
  let hostStatus: "connected" | "disconnected" = "connected";
  let currentHostId: string | null = null;
  let resource: { name: string; key: string } | null = null;
  let providerWork = Promise.resolve();

  const client = createCodespacesClient(async argv => {
    if (argv[0] === "api" && argv.at(-1)?.startsWith("/user/codespaces?")) {
      return {
        exitCode: 0,
        stdout: JSON.stringify({
          codespaces: [{
            name: "int-space-1",
            display_name: "Integration Space",
            state: remoteState,
            repository: { full_name: "owner/integration" },
            machine: { name: machineName },
          }],
        }),
        stderr: "",
      };
    }
    if (argv[0] === "api" && argv.at(-1) === "/user/codespaces/int-space-1/machines") {
      return {
        exitCode: 0,
        stdout: JSON.stringify({
          machines: [
            { name: "basicLinux32gb", display_name: "2 cores", cpus: 2, memory_in_bytes: 8589934592 },
            { name: "standardLinux32gb", display_name: "4 cores", cpus: 4, memory_in_bytes: 17179869184 },
          ],
        }),
        stderr: "",
      };
    }
    if (argv[0] === "codespace" && argv[1] === "edit") {
      machineName = "standardLinux32gb";
      return { exitCode: 0, stdout: "", stderr: "" };
    }
    if (argv.includes("--method") && argv.includes("POST") && argv.at(-1)?.endsWith("/start")) {
      remoteState = "Available";
      return { exitCode: 0, stdout: "", stderr: "" };
    }
    if (argv[0] === "codespace" && argv[1] === "stop") {
      remoteState = "Shutdown";
      return { exitCode: 0, stdout: "", stderr: "" };
    }
    if (argv[0] === "codespace" && argv[1] === "ssh") {
      hostStatus = "connected";
      return { exitCode: 0, stdout: "", stderr: "" };
    }
    return { exitCode: 1, stdout: "", stderr: "unexpected call" };
  });

  const { bb, harness } = createFakePluginHost({ pluginId: "codespaces", sdk: { hosts: { list: async () => [] } } });
  t.after(() => harness.lifecycle.dispose());

  const original = makeHostResponse();
  harness.sdk.stub("hosts.list", async () => {
    if (!currentHostId || hostPhase === "destroyed") {
      return [];
    }
    return [makeHostResponse({
      id: currentHostId,
      machineProviderId: "codespaces",
      status: hostStatus as typeof original.status,
      lifecycle: { ...original.lifecycle, phase: hostPhase as typeof original.lifecycle.phase },
    })];
  });
  harness.sdk.stub("hosts.experimental_create", async (input: Parameters<typeof bb.sdk.hosts.experimental_create>[0]) => {
    currentHostId = "host_int_1";
    hostPhase = "creating";
    hostStatus = "disconnected";
    const provider = harness.registrations.machineProviders.get("codespaces")!;
    providerWork = (async () => {
      await new Promise<void>(resolve => setImmediate(resolve));
      await provider.create({
        inputs: input.inputs as { name: string },
        key: input.key!,
        attempt: 1,
        signal: new AbortController().signal,
        report: { step() {}, log() {} },
        checkpoint: async next => { resource = next as { name: string; key: string }; },
      });
      hostPhase = "active";
      hostStatus = "connected";
    })();
    return makeHostResponse({ id: currentHostId, status: "disconnected" });
  });
  harness.sdk.stub("hosts.experimental_suspend", async () => {
    const provider = harness.registrations.machineProviders.get("codespaces")!;
    await provider.suspend!({
      hostId: currentHostId!,
      resource: resource!,
      checkpoint: async () => {},
      report: { step() {}, log() {} },
      signal: new AbortController().signal,
    });
    hostPhase = "suspended";
    hostStatus = "disconnected";
    return makeHostResponse({ id: currentHostId! });
  });
  harness.sdk.stub("hosts.experimental_resume", async () => {
    const provider = harness.registrations.machineProviders.get("codespaces")!;
    await provider.resume!({
      hostId: currentHostId!,
      resource: resource!,
      checkpoint: async () => {},
      report: { step() {}, log() {} },
      signal: new AbortController().signal,
    });
    hostPhase = "active";
    hostStatus = "connected";
    return makeHostResponse({ id: currentHostId!, status: "connected" });
  });
  bb.experimental_machines.getResource = async id => (id === currentHostId ? resource : null);
  bb.experimental_machines.bootstrap = async request => {
    const res = await request.executor.exec({
      command: ["sh", "-s", "--", "--start", "--host-id", "host_int_1"],
      stdin: JSON.stringify({ hostId: "host_int_1", serverUrl: "https://example.getbb.app" }),
      timeoutMs: 30_000,
      signal: request.signal,
      onOutput() {},
    });
    assert.equal(res.exitCode, 0);
    return { hostId: "host_int_1" };
  };

  await createPlugin(bb, client, undefined, { pollIntervalMs: 1 });

  const termCalls: unknown[] = [];
  const page = renderSlot<Record<string, never>, typeof rpcContract>({ component: CodespacesPage }, {}, {
    rpc: {
      list: async () => (await harness.behavior.callRpc("list")) as Inventory,
      connect: async input => (await harness.behavior.callRpc("connect", input)) as { hostId: string },
      start: async input => (await harness.behavior.callRpc("start", input)) as { accepted: boolean },
      reconnect: async input => (await harness.behavior.callRpc("reconnect", input)) as { accepted: boolean },
      stop: async input => (await harness.behavior.callRpc("stop", input)) as { accepted: boolean },
      delete: async input => (await harness.behavior.callRpc("delete", input)) as { accepted: boolean },
      codespace_machines: async input => (await harness.behavior.callRpc("codespace_machines", input)) as { machines: CodespaceMachine[] },
      change_machine: async input => (await harness.behavior.callRpc("change_machine", input)) as { accepted: boolean },
      auth_status: async () => ({ status: "success", code: null, url: null, message: "Signed in." }),
      auth_begin: async () => ({ status: "idle", code: null, url: null, message: null }),
      auth_cancel: async () => ({ status: "idle", code: null, url: null, message: null }),
      auth_logout: async () => ({ status: "idle", code: null, url: null, message: null }),
      repositories: async () => ({ repositories: [], truncated: false }),
      machines: async () => ({ machines: [] }),
      create: async () => ({} as Codespace),
    },
    sdk: {
      terminals: {
        create: (async (args: unknown) => {
          termCalls.push(args);
          return { id: "term_int_1", title: "Codespace · Integration Space" };
        }) as never,
      },
      system: { config: (async () => ({ primaryHostId: "host_mac" })) as never },
    },
    openTerminal: () => true,
  });

  await page.findByRole("button", { name: "Connect to BB" });
  fireEvent.click(page.getByRole("button", { name: "Connect to BB" }));
  await page.findByText(/BB machine setup requested/);
  await providerWork;
  fireEvent.click(page.getByRole("button", { name: "Refresh Codespaces" }));
  await page.findByText(/Connected/);

  fireEvent.click(page.getByRole("button", { name: "Terminal" }));
  await page.findByRole("button", { name: "Stop…" });
  assert.equal(termCalls.length, 1);

  fireEvent.click(page.getByRole("button", { name: "Machine…" }));
  await page.findByRole("option", { name: /standardLinux32gb/ });
  fireEvent.change(page.getByLabelText("New machine type"), { target: { value: "standardLinux32gb" } });
  fireEvent.click(page.getByRole("button", { name: "Change machine" }));
  await page.findByText(/Machine type change to standardLinux32gb requested/);
  assert.equal(machineName, "standardLinux32gb");

  remoteState = "Shutdown";
  hostStatus = "disconnected";
  fireEvent.click(page.getByRole("button", { name: "Refresh Codespaces" }));
  await page.findByRole("button", { name: "Reconnect" });
  fireEvent.click(page.getByRole("button", { name: "Reconnect" }));
  await page.findByText(/Connected/);
  assert.equal(remoteState, "Available");

  await harness.registrations.machineProviders.get("codespaces")!.remove({
    hostId: currentHostId!,
    resource: resource!,
    report: { step() {}, log() {} },
    signal: new AbortController().signal,
  });
  hostPhase = "destroyed";
  fireEvent.click(page.getByRole("button", { name: "Refresh Codespaces" }));
  await page.findByRole("button", { name: "Connect to BB" });
});
